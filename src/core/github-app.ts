import crypto from "node:crypto";
import fs from "node:fs";
import {
  FindingError,
  normalizeFindingSeverity,
  parseDependabotFindings,
  type VulnerabilityFinding,
} from "./findings.js";

export class GitHubAppError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubAppError";
  }
}

export type FetchLike = typeof fetch;

export interface GitHubAppJwtOptions {
  appId: string | number;
  privateKeyPem: string;
  nowSeconds?: number;
}

export interface GitHubInstallationToken {
  token: string;
  expiresAt: string;
}

export interface GitHubAppEnvCredentials {
  appId: string;
  privateKeyPem: string;
  installationId?: number;
}

export interface GitHubWebhookInput {
  event: string;
  payloadRaw: string;
  signature: string | undefined;
  secret: string;
}

export interface GitHubPullRequestContext {
  number: number;
  title: string;
  body?: string;
  draft: boolean;
  state?: string;
  headRef: string;
  headSha: string;
  baseRef: string;
  baseSha: string;
  author?: string;
  isDependencyUpgrade: boolean;
  updateSources: string[];
}

export interface GitHubPullRequestWebhook {
  kind: "pull_request";
  action: string;
  repository: string;
  cloneUrl?: string;
  installationId?: number;
  pullRequest: GitHubPullRequestContext;
}

export interface GitHubDependabotAlertWebhook {
  kind: "dependabot_alert";
  action: string;
  repository?: string;
  installationId?: number;
  findings: VulnerabilityFinding[];
}

export interface GitHubIgnoredWebhook {
  kind: "ignored";
  event: string;
  reason: string;
}

export type GitHubWebhookEvent =
  | GitHubPullRequestWebhook
  | GitHubDependabotAlertWebhook
  | GitHubIgnoredWebhook;

export interface GitHubCheckRunRequest {
  name: string;
  headSha: string;
  status: "queued" | "in_progress" | "completed";
  conclusion?: "success" | "failure" | "neutral" | "cancelled" | "skipped" | "timed_out" | "action_required";
  title: string;
  summary: string;
  detailsUrl?: string;
  externalId?: string;
}

export interface GitHubCheckRunUpdate {
  status?: "queued" | "in_progress" | "completed";
  conclusion?: "success" | "failure" | "neutral" | "cancelled" | "skipped" | "timed_out" | "action_required";
  title?: string;
  summary?: string;
  detailsUrl?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  return undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value);
  return undefined;
}

function normalizePrivateKey(privateKeyPem: string): string {
  const normalized = privateKeyPem.includes("\\n")
    ? privateKeyPem.replace(/\\n/g, "\n")
    : privateKeyPem;
  if (!normalized.includes("-----BEGIN")) {
    throw new GitHubAppError("GitHub App private key is not a PEM document");
  }
  return normalized;
}

function base64UrlEncode(input: Buffer | string): string {
  const buffer = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function createGitHubAppJwt(options: GitHubAppJwtOptions): string {
  const appId = asString(options.appId);
  if (!appId) throw new GitHubAppError("GitHub App ID is required");
  const privateKey = normalizePrivateKey(options.privateKeyPem);
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId })
  );
  const signingInput = `${header}.${payload}`;
  let signature: Buffer;
  try {
    const signer = crypto.createSign("RSA-SHA256");
    signer.update(signingInput);
    signer.end();
    signature = signer.sign(privateKey);
  } catch (err) {
    throw new GitHubAppError(
      `could not sign GitHub App JWT: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

export function verifyGitHubWebhookSignature(input: {
  secret: string;
  payload: string | Buffer;
  signature: string | undefined;
}): boolean {
  if (!input.secret || !input.signature) return false;
  const match = input.signature.trim().match(/^sha256=([a-f0-9]{64})$/i);
  if (!match) return false;
  const expected = crypto.createHmac("sha256", input.secret).update(input.payload).digest();
  let provided: Buffer;
  try {
    provided = Buffer.from(match[1], "hex");
  } catch {
    return false;
  }
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}

export function signGitHubWebhookPayload(secret: string, payload: string | Buffer): string {
  if (!secret) throw new GitHubAppError("webhook secret is required");
  return `sha256=${crypto.createHmac("sha256", secret).update(payload).digest("hex")}`;
}

async function parseJsonResponse(response: Response, context: string): Promise<unknown> {
  const text = await response.text();
  if (!response.ok) {
    const excerpt = text.replace(/\s+/g, " ").trim().slice(0, 300);
    throw new GitHubAppError(
      `${context} failed with HTTP ${response.status}${excerpt ? `: ${excerpt}` : ""}`
    );
  }
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new GitHubAppError(`${context} returned invalid JSON`);
  }
}

function validateRepo(repo: string): string {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new GitHubAppError(`invalid GitHub repository "${repo}"; expected owner/name`);
  }
  return repo;
}

function validatePositiveInt(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new GitHubAppError(`${field} must be a positive integer`);
  }
  return value;
}

export async function requestGitHubInstallationToken(options: {
  appId: string | number;
  privateKeyPem: string;
  installationId: number | string;
  apiBase?: string;
  fetchImpl?: FetchLike;
  nowSeconds?: number;
}): Promise<GitHubInstallationToken> {
  const installationId = asNumber(options.installationId);
  if (installationId === undefined || installationId <= 0) {
    throw new GitHubAppError("GitHub App installation ID must be a positive integer");
  }
  const jwt = createGitHubAppJwt({
    appId: options.appId,
    privateKeyPem: options.privateKeyPem,
    ...(options.nowSeconds !== undefined ? { nowSeconds: options.nowSeconds } : {}),
  });
  const apiBase = (options.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(
    `${apiBase}/app/installations/${installationId}/access_tokens`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "relink-cli",
      },
      body: "{}",
    }
  );
  const data = asRecord(await parseJsonResponse(response, "GitHub App installation token request"));
  const token = asString(data?.token);
  if (!token) throw new GitHubAppError("GitHub App installation token response did not include a token");
  return { token, expiresAt: asString(data?.expires_at) ?? "" };
}

export function readGitHubAppCredentialsFromEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>
): GitHubAppEnvCredentials | undefined {
  const appId = env.GITHUB_APP_ID?.trim();
  const inlineKey = env.GITHUB_APP_PRIVATE_KEY?.trim();
  const keyPath = env.GITHUB_APP_PRIVATE_KEY_PATH?.trim();
  if (!appId && !inlineKey && !keyPath) return undefined;
  if (!appId) {
    throw new GitHubAppError(
      "GITHUB_APP_ID is required when GitHub App credentials are configured"
    );
  }
  let privateKeyPem: string | undefined;
  if (inlineKey) privateKeyPem = inlineKey;
  else if (keyPath) {
    try {
      privateKeyPem = fs.readFileSync(keyPath, "utf8");
    } catch (err) {
      throw new GitHubAppError(
        `could not read GITHUB_APP_PRIVATE_KEY_PATH (${keyPath}): ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  if (!privateKeyPem) {
    throw new GitHubAppError(
      "GITHUB_APP_PRIVATE_KEY or GITHUB_APP_PRIVATE_KEY_PATH is required when GitHub App credentials are configured"
    );
  }
  const installationRaw = env.GITHUB_APP_INSTALLATION_ID?.trim();
  let installationId: number | undefined;
  if (installationRaw) {
    const parsed = asNumber(installationRaw);
    if (parsed === undefined || parsed <= 0) {
      throw new GitHubAppError("GITHUB_APP_INSTALLATION_ID must be a positive integer");
    }
    installationId = parsed;
  }
  return { appId, privateKeyPem, ...(installationId !== undefined ? { installationId } : {}) };
}

export async function resolveGitHubTokenFromEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  options: { apiBase?: string; fetchImpl?: FetchLike } = {}
): Promise<{ token: string; source: "env" | "github-app" }> {
  const direct = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim();
  if (direct) return { token: direct, source: "env" };
  const credentials = readGitHubAppCredentialsFromEnv(env);
  if (!credentials) {
    throw new GitHubAppError(
      "no GitHub credentials found; set GITHUB_TOKEN/GH_TOKEN or GITHUB_APP_ID with GITHUB_APP_PRIVATE_KEY(_PATH) and GITHUB_APP_INSTALLATION_ID"
    );
  }
  if (credentials.installationId === undefined) {
    throw new GitHubAppError(
      "GITHUB_APP_INSTALLATION_ID is required when using GitHub App credentials"
    );
  }
  const token = await requestGitHubInstallationToken({
    appId: credentials.appId,
    privateKeyPem: credentials.privateKeyPem,
    installationId: credentials.installationId,
    ...(options.apiBase ? { apiBase: options.apiBase } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  return { token: token.token, source: "github-app" };
}

export class GitHubRestClient {
  private readonly token: string;
  private readonly apiBase: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: { token: string; apiBase?: string; fetchImpl?: FetchLike }) {
    if (!options.token) throw new GitHubAppError("GitHub token is required");
    this.token = options.token;
    this.apiBase = (options.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request(method: string, pathname: string, body?: Record<string, unknown>): Promise<unknown> {
    const response = await this.fetchImpl(`${this.apiBase}${pathname}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "relink-cli",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return parseJsonResponse(response, `GitHub API ${method} ${pathname.split("?")[0]}`);
  }

  async listDependabotAlerts(
    repo: string,
    options: { state?: "open" | "dismissed" | "fixed" | "auto_dismissed"; perPage?: number } = {}
  ): Promise<VulnerabilityFinding[]> {
    const safeRepo = validateRepo(repo);
    const perPage = Math.min(Math.max(options.perPage ?? 100, 1), 100);
    const state = options.state ?? "open";
    const data = await this.request(
      "GET",
      `/repos/${safeRepo}/dependabot/alerts?state=${encodeURIComponent(state)}&per_page=${perPage}`
    );
    if (!Array.isArray(data)) {
      throw new GitHubAppError("Dependabot alerts response was not an array");
    }
    return parseDependabotFindings(data);
  }

  async listPullRequestFiles(repo: string, pullNumber: number): Promise<string[]> {
    const safeRepo = validateRepo(repo);
    const pr = validatePositiveInt(pullNumber, "pull request number");
    const data = await this.request("GET", `/repos/${safeRepo}/pulls/${pr}/files?per_page=100`);
    if (!Array.isArray(data)) throw new GitHubAppError("pull request files response was not an array");
    return data
      .map((file) => asString(asRecord(file)?.filename))
      .filter((file): file is string => file !== undefined);
  }

  async createCheckRun(
    repo: string,
    request: GitHubCheckRunRequest
  ): Promise<{ id: number; htmlUrl?: string }> {
    const safeRepo = validateRepo(repo);
    const data = asRecord(
      await this.request("POST", `/repos/${safeRepo}/check-runs`, {
        name: request.name,
        head_sha: request.headSha,
        status: request.status,
        ...(request.conclusion ? { conclusion: request.conclusion } : {}),
        ...(request.detailsUrl ? { details_url: request.detailsUrl } : {}),
        ...(request.externalId ? { external_id: request.externalId } : {}),
        output: { title: request.title, summary: request.summary },
      })
    );
    const id = asNumber(data?.id);
    if (id === undefined) throw new GitHubAppError("check-run response did not include an id");
    return { id, ...(asString(data?.html_url) ? { htmlUrl: asString(data?.html_url) } : {}) };
  }

  async updateCheckRun(
    repo: string,
    checkRunId: number,
    update: GitHubCheckRunUpdate
  ): Promise<void> {
    const safeRepo = validateRepo(repo);
    const id = validatePositiveInt(checkRunId, "check run id");
    const payload: Record<string, unknown> = {};
    if (update.status) payload.status = update.status;
    if (update.conclusion) payload.conclusion = update.conclusion;
    if (update.detailsUrl) payload.details_url = update.detailsUrl;
    if (update.title || update.summary) {
      payload.output = {
        ...(update.title ? { title: update.title } : {}),
        ...(update.summary ? { summary: update.summary } : {}),
      };
    }
    await this.request("PATCH", `/repos/${safeRepo}/check-runs/${id}`, payload);
  }

  async upsertPullRequestComment(
    repo: string,
    pullNumber: number,
    body: string,
    marker = "<!-- relink-report -->"
  ): Promise<{ id: number; action: "created" | "updated" }> {
    const safeRepo = validateRepo(repo);
    const pr = validatePositiveInt(pullNumber, "pull request number");
    const existing = await this.request(
      "GET",
      `/repos/${safeRepo}/issues/${pr}/comments?per_page=100`
    );
    const comments = Array.isArray(existing) ? existing : [];
    let existingId: number | undefined;
    for (const comment of comments) {
      const record = asRecord(comment);
      const commentBody = asString(record?.body);
      if (commentBody?.includes(marker)) {
        existingId = asNumber(record?.id);
        if (existingId !== undefined) break;
      }
    }
    if (existingId !== undefined) {
      await this.request("PATCH", `/repos/${safeRepo}/issues/comments/${existingId}`, { body });
      return { id: existingId, action: "updated" };
    }
    const created = asRecord(
      await this.request("POST", `/repos/${safeRepo}/issues/${pr}/comments`, { body })
    );
    const id = asNumber(created?.id);
    if (id === undefined) throw new GitHubAppError("comment response did not include an id");
    return { id, action: "created" };
  }
}

export function detectDependencyUpdateSources(input: {
  headRef?: string;
  title?: string;
  body?: string;
  labels?: string[];
}): string[] {
  const sources: string[] = [];
  const add = (value: string) => {
    if (!sources.includes(value)) sources.push(value);
  };
  const head = (input.headRef ?? "").toLowerCase();
  if (head.startsWith("dependabot/")) add("dependabot");
  if (head.startsWith("renovate/")) add("renovate");
  const labels = (input.labels ?? []).map((label) => label.toLowerCase());
  if (labels.includes("dependencies") || labels.includes("security")) add("dependency-pr");
  const title = input.title ?? "";
  const body = input.body ?? "";
  const text = `${title}\n${body}`.toLowerCase();
  if (text.includes("dependabot")) add("dependabot");
  if (text.includes("renovate")) add("renovate");
  if (
    /^chore\(deps\):|^fix\(deps\):|^build\(deps\):/.test(title.toLowerCase()) ||
    /(?:update|upgrade|bump|pin)\s+(?:dependency\s+)?(?:@?[\w./-]+)\s+(?:from\s+\S+\s+)?to\s+v?\d/i.test(title)
  ) {
    add("dependency-pr");
  }
  return sources;
}

function parsePullRequestWebhook(payload: Record<string, unknown>): GitHubPullRequestWebhook {
  const pr = asRecord(payload.pull_request);
  if (!pr) throw new GitHubAppError("pull_request webhook payload is missing pull_request");
  const repository = asRecord(payload.repository);
  const base = asRecord(pr.base);
  const head = asRecord(pr.head);
  const baseRepo = asRecord(base?.repo);
  const headRepo = asRecord(head?.repo);
  const repositoryName =
    asString(repository?.full_name) ??
    asString(baseRepo?.full_name) ??
    asString(headRepo?.full_name);
  if (!repositoryName) {
    throw new GitHubAppError("pull_request webhook payload is missing repository.full_name");
  }
  const number = asNumber(payload.number) ?? asNumber(pr.number);
  if (number === undefined || number <= 0) {
    throw new GitHubAppError("pull_request webhook payload is missing pull request number");
  }
  const headSha = asString(head?.sha);
  const baseSha = asString(base?.sha);
  if (!headSha || !baseSha) {
    throw new GitHubAppError("pull_request webhook payload is missing head/base SHA");
  }
  const title = asString(pr.title) ?? "";
  const body = asString(pr.body);
  const labels: string[] = [];
  if (Array.isArray(pr.labels)) {
    for (const label of pr.labels) {
      const name = asString(asRecord(label)?.name) ?? asString(label);
      if (name) labels.push(name);
    }
  }
  const headRef = asString(head?.ref) ?? headSha;
  const baseRef = asString(base?.ref) ?? baseSha;
  const updateSources = detectDependencyUpdateSources({
    headRef,
    title,
    ...(body ? { body } : {}),
    labels,
  });
  const installationId = asNumber(asRecord(payload.installation)?.id);
  const cloneUrl = asString(repository?.clone_url) ?? asString(baseRepo?.clone_url);
  const author = asString(asRecord(pr.user)?.login);
  return {
    kind: "pull_request",
    action: asString(payload.action) ?? "unknown",
    repository: repositoryName,
    ...(cloneUrl ? { cloneUrl } : {}),
    ...(installationId !== undefined ? { installationId } : {}),
    pullRequest: {
      number,
      title,
      ...(body ? { body } : {}),
      draft: Boolean(pr.draft),
      ...(asString(pr.state) ? { state: asString(pr.state) } : {}),
      headRef,
      headSha,
      baseRef,
      baseSha,
      ...(author ? { author } : {}),
      isDependencyUpgrade: updateSources.length > 0,
      updateSources,
    },
  };
}

function parseLegacyVulnerabilityAlert(alert: Record<string, unknown>): VulnerabilityFinding[] {
  const packageName =
    asString(alert.affected_package_name) ??
    asString(alert.package_name) ??
    asString(asRecord(alert.package)?.name);
  if (!packageName) return [];
  const advisoryId =
    asString(alert.external_identifier) ?? asString(alert.ghsa_id) ?? asString(alert.cve_id);
  const fixedVersion = asString(alert.fixed_in) ?? asString(alert.first_patched_version);
  const vulnerableRange = asString(alert.affected_range) ?? asString(alert.vulnerable_range);
  const url = asString(alert.external_reference);
  const severityRaw = asString(alert.severity) ?? asString(asRecord(alert.security_advisory)?.severity);
  return [
    {
      source: "dependabot",
      advisoryIds: advisoryId ? [advisoryId] : [],
      ...(asString(alert.summary) ? { title: asString(alert.summary) } : {}),
      severity: normalizeFindingSeverity(severityRaw),
      ecosystem:
        asString(alert.package_ecosystem) ?? asString(asRecord(alert.package)?.ecosystem) ?? "unknown",
      packageName,
      ...(vulnerableRange ? { vulnerableRange } : {}),
      ...(fixedVersion ? { fixedVersion } : {}),
      ...(url ? { url } : {}),
    },
  ];
}

export function parseGitHubWebhookEvent(input: {
  event: string;
  payload: unknown;
}): GitHubWebhookEvent {
  const event = input.event.trim().toLowerCase();
  const payload = asRecord(input.payload);
  if (!payload) throw new GitHubAppError("webhook payload must be a JSON object");
  if (event === "ping") return { kind: "ignored", event, reason: "ping" };
  if (event === "pull_request") return parsePullRequestWebhook(payload);
  if (event === "dependabot_alert") {
    const action = asString(payload.action) ?? "unknown";
    const repository = asString(asRecord(payload.repository)?.full_name);
    const installationId = asNumber(asRecord(payload.installation)?.id);
    const findings = parseDependabotFindings([payload.alert]);
    return {
      kind: "dependabot_alert",
      action,
      ...(repository ? { repository } : {}),
      ...(installationId !== undefined ? { installationId } : {}),
      findings,
    };
  }
  if (event === "repository_vulnerability_alert") {
    const action = asString(payload.action) ?? "unknown";
    const repository = asString(asRecord(payload.repository)?.full_name);
    const installationId = asNumber(asRecord(payload.installation)?.id);
    const alert = asRecord(payload.alert);
    const findings = alert ? parseLegacyVulnerabilityAlert(alert) : [];
    return {
      kind: "dependabot_alert",
      action,
      ...(repository ? { repository } : {}),
      ...(installationId !== undefined ? { installationId } : {}),
      findings,
    };
  }
  return { kind: "ignored", event, reason: "unsupported event" };
}

export function handleGitHubWebhook(input: GitHubWebhookInput): GitHubWebhookEvent {
  if (!input.secret) throw new GitHubAppError("GitHub webhook secret is required");
  if (
    !verifyGitHubWebhookSignature({
      secret: input.secret,
      payload: input.payloadRaw,
      signature: input.signature,
    })
  ) {
    throw new GitHubAppError("invalid or missing GitHub webhook signature");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(input.payloadRaw) as unknown;
  } catch {
    throw new GitHubAppError("webhook payload is not valid JSON");
  }
  try {
    return parseGitHubWebhookEvent({ event: input.event, payload });
  } catch (err) {
    if (err instanceof FindingError) {
      throw new GitHubAppError(err.message);
    }
    throw err;
  }
}
