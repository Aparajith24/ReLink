import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  GitHubAppError,
  GitHubRestClient,
  parseGitHubWebhookEvent,
  readGitHubAppCredentialsFromEnv,
  requestGitHubInstallationToken,
  verifyGitHubWebhookSignature,
  type FetchLike,
  type GitHubAppEnvCredentials,
  type GitHubPullRequestWebhook,
} from "./github-app.js";

export class WebhookServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookServiceError";
  }
}

class WebhookHttpError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
    this.name = "WebhookHttpError";
  }
}

export type WebhookLogger = (level: "info" | "error", message: string) => void;

export interface WebhookVerificationOutputs {
  reportPath: string;
  summaryPath: string;
  evidencePath: string;
  artifactsDir: string;
}

export interface WebhookVerificationRequest {
  jobId: string;
  repository: string;
  pullRequestNumber: number;
  baseSha: string;
  headSha: string;
  baseRef: string;
  headRef: string;
  installationId?: number;
  cloneUrl: string;
  workspaceDir: string;
  repoDir: string;
  homeDir: string;
  outputs: WebhookVerificationOutputs;
  hasConfigAtBase: boolean;
  timeoutMs: number;
  token?: string;
}

export interface WebhookVerificationOutcome {
  decision: string;
  reportMarkdown?: string;
  summary?: Record<string, unknown>;
}

export type WebhookVerificationRunner = (
  request: WebhookVerificationRequest
) => Promise<WebhookVerificationOutcome>;

export interface WebhookServiceOptions {
  secret: string;
  host?: string;
  port?: number;
  workDir?: string;
  artifactsDir?: string;
  executor?: "docker" | "local";
  network?: "none" | "registry";
  maxConcurrency?: number;
  maxQueue?: number;
  jobTimeoutMs?: number;
  verifyAllPullRequests?: boolean;
  verifyDrafts?: boolean;
  checkName?: string;
  apiBase?: string;
  gitHost?: string;
  allowLocalClones?: boolean;
  maxBodyBytes?: number;
  token?: string;
  appCredentials?: GitHubAppEnvCredentials;
  passthroughEnv?: string[];
  cliEntry?: string;
  fetchImpl?: FetchLike;
  runner?: WebhookVerificationRunner;
  logger?: WebhookLogger;
  now?: () => number;
}

export interface WebhookServiceStats {
  queued: number;
  active: number;
  completed: number;
  failed: number;
  ignored: number;
}

export interface WebhookService {
  handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void;
  stats(): WebhookServiceStats;
  waitForIdle(): Promise<void>;
  close(): Promise<void>;
}

export interface StartedWebhookServer {
  url: string;
  host: string;
  port: number;
  service: WebhookService;
  server: http.Server;
  close(): Promise<void>;
}

interface QueuedJob {
  id: string;
  dedupeKey: string;
  event: GitHubPullRequestWebhook;
}

interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: Error;
}

const VERIFY_PULL_REQUEST_ACTIONS = new Set(["opened", "synchronize", "reopened", "ready_for_review"]);
const MAX_CAPTURED_OUTPUT = 512 * 1024;
const REPORT_MARKER = "<!-- relink-report -->";
const MAX_CHECK_SUMMARY = 60_000;

function defaultLogger(level: "info" | "error", message: string): void {
  const line = `[relink-webhook] ${new Date().toISOString()} ${level} ${message}`;
  if (level === "error") console.error(line);
  else console.log(line);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function firstHeader(req: http.IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  if (Array.isArray(value)) return value[0];
  return value;
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(payload));
  res.end(payload);
}

function readRequestBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer | string) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buffer.length;
      if (size > maxBytes) {
        tooLarge = true;
        return;
      }
      chunks.push(buffer);
    });
    req.on("end", () => {
      if (tooLarge) {
        reject(new WebhookHttpError(413, `request body exceeds ${maxBytes} bytes`));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => reject(err));
  });
}

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (process.platform !== "win32" && pid !== undefined) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall through to child.kill when the process group is unavailable.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process already exited.
  }
}

function spawnCaptured(
  command: string,
  args: string[],
  options: { cwd?: string; env: Record<string, string>; timeoutMs: number }
): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (err) {
      resolve({ code: null, signal: null, stdout: "", stderr: "", timedOut: false, error: err instanceof Error ? err : new Error(String(err)) });
      return;
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    const append = (current: string, chunk: Buffer): string => {
      const next = current + chunk.toString("utf8");
      return next.length > MAX_CAPTURED_OUTPUT ? next.slice(next.length - MAX_CAPTURED_OUTPUT) : next;
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, "SIGTERM");
      killTimer = setTimeout(() => killProcessTree(child, "SIGKILL"), 5000);
    }, Math.max(1, options.timeoutMs));

    const finish = (result: ProcessResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    };

    child.on("error", (err) => {
      finish({ code: null, signal: null, stdout, stderr, timedOut, error: err });
    });
    child.on("close", (code, signal) => {
      finish({ code, signal, stdout, stderr, timedOut });
    });
  });
}

function resolveCliEntryPath(explicit?: string): string {
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (!fs.existsSync(resolved)) {
      throw new WebhookServiceError(`RELINK_CLI_ENTRY does not exist: ${resolved}`);
    }
    return resolved;
  }
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(dir, "cli.js"),
    path.join(dir, "cli.ts"),
    path.join(dir, "..", "cli.ts"),
    path.join(dir, "..", "dist", "cli.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new WebhookServiceError(
    `cannot locate the ReLink CLI entry point (looked in ${candidates.join(", ")}); set RELINK_CLI_ENTRY`
  );
}

function createCliVerificationRunner(options: {
  executor: "docker" | "local";
  network: "none" | "registry";
  passthroughEnv: string[];
  cliEntry?: string;
}): WebhookVerificationRunner {
  return async (request) => {
    const entry = resolveCliEntryPath(options.cliEntry);
    const isTypeScript = entry.endsWith(".ts");
    const executable = isTypeScript
      ? process.versions.bun
        ? process.execPath
        : "bun"
      : process.execPath;
    const tmpDir = path.join(request.workspaceDir, "tmp");
    fs.mkdirSync(tmpDir, { recursive: true });
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: request.homeDir,
      TMPDIR: tmpDir,
      LANG: process.env.LANG ?? "C.UTF-8",
    };
    for (const key of ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"]) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    for (const name of options.passthroughEnv) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    const repoCwd = fs.realpathSync(request.repoDir);
    const args = [
      entry,
      "--repo",
      repoCwd,
      "--base",
      request.baseSha,
      "--candidate",
      request.headSha,
      "--out",
      request.outputs.reportPath,
      "--json",
      request.outputs.summaryPath,
      "--evidence",
      request.outputs.evidencePath,
      "--artifacts",
      request.outputs.artifactsDir,
      "--executor",
      options.executor,
      "--network",
      options.network,
    ];
    if (request.hasConfigAtBase) {
      args.push("--config", "relink.config.json", "--config-ref", request.baseSha);
    } else {
      args.push("--auto-config", "--ignore-discovery-blockers");
    }
    const startedAt = Date.now();
    const result = await spawnCaptured(executable, args, {
      cwd: repoCwd,
      env,
      timeoutMs: request.timeoutMs,
    });
    const durationMs = Date.now() - startedAt;
    try {
      fs.mkdirSync(request.outputs.artifactsDir, { recursive: true });
      fs.writeFileSync(
        path.join(request.outputs.artifactsDir, "cli.log"),
        `# command=${path.basename(executable)} ${entry} ...\n# exit=${result.code ?? "null"} signal=${result.signal ?? "null"} timedOut=${result.timedOut} durationMs=${durationMs}\n\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}\n`,
        "utf8"
      );
    } catch {
      // Best-effort debug log; verification artifacts are written by the CLI itself.
    }
    if (result.error) {
      throw new Error(`failed to start ReLink CLI: ${result.error.message}`);
    }
    if (result.timedOut) {
      throw new Error(`verification timed out after ${Math.round(request.timeoutMs / 1000)}s`);
    }
    let summary: Record<string, unknown> | undefined;
    if (fs.existsSync(request.outputs.summaryPath)) {
      const parsed = JSON.parse(fs.readFileSync(request.outputs.summaryPath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        summary = parsed as Record<string, unknown>;
      }
    }
    if (!summary) {
      const tail = result.stderr.trim().slice(-1200);
      throw new Error(
        `verification exited ${result.code ?? result.signal ?? "unknown"} without a summary${tail ? `: ${tail}` : ""}`
      );
    }
    const policy = summary.policy;
    const decision =
      policy && typeof policy === "object" && !Array.isArray(policy)
        ? (policy as Record<string, unknown>).decision
        : undefined;
    if (typeof decision !== "string" || decision.length === 0) {
      throw new Error("verification summary is missing policy.decision");
    }
    let reportMarkdown: string | undefined;
    if (fs.existsSync(request.outputs.reportPath)) {
      reportMarkdown = fs.readFileSync(request.outputs.reportPath, "utf8");
    }
    return {
      decision,
      ...(reportMarkdown !== undefined ? { reportMarkdown } : {}),
      summary,
    };
  };
}

function normalizeAllowedCloneUrl(
  raw: string,
  gitHost: string,
  allowLocalClones: boolean
): { url: string; isLocal: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) throw new WebhookServiceError("webhook payload is missing repository clone URL");
  if (trimmed.startsWith("file:")) {
    if (!allowLocalClones) {
      throw new WebhookServiceError(
        "local clone URLs are disabled; set RELINK_ALLOW_LOCAL_CLONES=1 only for local testing"
      );
    }
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "file:") {
      throw new WebhookServiceError(`unsupported clone URL protocol: ${parsed.protocol}`);
    }
    return { url: parsed.toString(), isLocal: true };
  }
  if (path.isAbsolute(trimmed)) {
    if (!allowLocalClones) {
      throw new WebhookServiceError(
        "local filesystem clone URLs are disabled; set RELINK_ALLOW_LOCAL_CLONES=1 only for local testing"
      );
    }
    return { url: trimmed, isLocal: true };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WebhookServiceError("repository clone URL is not a valid URL");
  }
  if (parsed.protocol !== "https:") {
    throw new WebhookServiceError(`unsupported clone URL protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new WebhookServiceError("repository clone URL must not contain credentials");
  }
  if (parsed.hostname.toLowerCase() !== gitHost.toLowerCase()) {
    throw new WebhookServiceError(
      `repository clone URL host ${parsed.hostname} is not allowed (expected ${gitHost})`
    );
  }
  return { url: parsed.toString(), isLocal: false };
}

function buildGitEnv(homeDir: string, authToken: string | undefined): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: homeDir,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: os.devNull,
    LANG: process.env.LANG ?? "C.UTF-8",
  };
  if (authToken) {
    const basic = Buffer.from(`x-access-token:${authToken}`, "utf8").toString("base64");
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = "http.extraHeader";
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basic}`;
  }
  return env;
}

async function gitOrThrow(
  args: string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  label: string
): Promise<string> {
  const result = await spawnCaptured("git", args, { cwd, env, timeoutMs });
  if (result.error) throw new Error(`git ${label} failed: ${result.error.message}`);
  if (result.timedOut) throw new Error(`git ${label} timed out after ${Math.round(timeoutMs / 1000)}s`);
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `git exited ${result.code}`;
    throw new Error(`git ${label} failed: ${detail.slice(-1000)}`);
  }
  return result.stdout;
}

async function gitCommitExists(
  sha: string,
  cwd: string,
  env: Record<string, string>
): Promise<boolean> {
  const result = await spawnCaptured("git", ["cat-file", "-e", `${sha}^{commit}`], {
    cwd,
    env,
    timeoutMs: 30_000,
  });
  return !result.error && !result.timedOut && result.code === 0;
}

async function clonePullRequestRepository(input: {
  cloneUrl: string;
  repoDir: string;
  homeDir: string;
  baseSha: string;
  headSha: string;
  baseRef: string;
  prNumber: number;
  token?: string;
  allowLocalClones: boolean;
  gitHost: string;
  timeoutMs: number;
}): Promise<{ hasConfigAtBase: boolean }> {
  const { url: cloneUrl, isLocal } = normalizeAllowedCloneUrl(
    input.cloneUrl,
    input.gitHost,
    input.allowLocalClones
  );
  if (!/^[0-9a-f]{40,64}$/i.test(input.baseSha) || !/^[0-9a-f]{40,64}$/i.test(input.headSha)) {
    throw new WebhookServiceError("webhook payload contains an invalid commit SHA");
  }
  const gitEnv = buildGitEnv(input.homeDir, isLocal ? undefined : input.token);
  fs.mkdirSync(input.repoDir, { recursive: true });
  const fetchTimeoutMs = Math.min(Math.max(input.timeoutMs, 30_000), 300_000);
  await gitOrThrow(["init", "-q", "."], input.repoDir, gitEnv, 30_000, "init");
  await gitOrThrow(["remote", "add", "origin", cloneUrl], input.repoDir, gitEnv, 15_000, "remote add");

  const shas = input.baseSha === input.headSha ? [input.baseSha] : [input.baseSha, input.headSha];
  let fetched = false;
  try {
    await gitOrThrow(["fetch", "--no-tags", "--depth=1", "origin", ...shas], input.repoDir, gitEnv, fetchTimeoutMs, "fetch");
    fetched = true;
  } catch {
    // Servers may refuse shallow fetches of unadvertised objects; try a normal fetch by SHA.
  }
  if (!fetched) {
    await gitOrThrow(["fetch", "--no-tags", "origin", ...shas], input.repoDir, gitEnv, fetchTimeoutMs, "fetch");
  }

  if (!(await gitCommitExists(input.baseSha, input.repoDir, gitEnv))) {
    if (/^[A-Za-z0-9._/-]+$/.test(input.baseRef) && !input.baseRef.startsWith("-")) {
      try {
        await gitOrThrow(
          ["fetch", "--no-tags", "--depth=1", "origin", `+refs/heads/${input.baseRef}:refs/relink/base`],
          input.repoDir,
          gitEnv,
          fetchTimeoutMs,
          "fetch base ref"
        );
      } catch {
        // Fall through to the commit-existence check below.
      }
    }
  }
  if (!(await gitCommitExists(input.headSha, input.repoDir, gitEnv))) {
    try {
      await gitOrThrow(
        ["fetch", "--no-tags", "origin", `+refs/pull/${input.prNumber}/head:refs/relink/pr-head`],
        input.repoDir,
        gitEnv,
        fetchTimeoutMs,
        "fetch pull request ref"
      );
    } catch {
      // Fall through to the commit-existence check below.
    }
  }
  const baseExists = await gitCommitExists(input.baseSha, input.repoDir, gitEnv);
  const headExists = await gitCommitExists(input.headSha, input.repoDir, gitEnv);
  if (!baseExists || !headExists) {
    throw new WebhookServiceError(
      `could not fetch the webhook commits (base=${baseExists ? "ok" : "missing"}, head=${headExists ? "ok" : "missing"})`
    );
  }
  await gitOrThrow(["checkout", "--detach", "--force", input.baseSha], input.repoDir, gitEnv, fetchTimeoutMs, "checkout base");
  const configCheck = await spawnCaptured("git", ["cat-file", "-e", `${input.baseSha}:relink.config.json`], {
    cwd: input.repoDir,
    env: gitEnv,
    timeoutMs: 30_000,
  });
  return { hasConfigAtBase: !configCheck.error && configCheck.code === 0 };
}

function readTextIfExists(file: string): string | undefined {
  if (!fs.existsSync(file)) return undefined;
  return fs.readFileSync(file, "utf8");
}

function readJsonIfExists(file: string): Record<string, unknown> | undefined {
  if (!fs.existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function persistArtifacts(options: {
  artifactDir: string;
  outputs: WebhookVerificationOutputs;
  reportMarkdown?: string;
  summary?: Record<string, unknown>;
}): void {
  const { artifactDir, outputs } = options;
  fs.mkdirSync(artifactDir, { recursive: true });
  if (fs.existsSync(outputs.reportPath)) {
    fs.copyFileSync(outputs.reportPath, path.join(artifactDir, "relink-report.md"));
  } else if (options.reportMarkdown !== undefined) {
    fs.writeFileSync(path.join(artifactDir, "relink-report.md"), options.reportMarkdown, "utf8");
  }
  if (fs.existsSync(outputs.summaryPath)) {
    fs.copyFileSync(outputs.summaryPath, path.join(artifactDir, "relink-summary.json"));
  } else if (options.summary !== undefined) {
    fs.writeFileSync(
      path.join(artifactDir, "relink-summary.json"),
      `${JSON.stringify(options.summary, null, 2)}\n`,
      "utf8"
    );
  }
  if (fs.existsSync(outputs.evidencePath)) {
    fs.copyFileSync(outputs.evidencePath, path.join(artifactDir, "relink-evidence.json"));
  }
  if (fs.existsSync(outputs.artifactsDir)) {
    fs.cpSync(outputs.artifactsDir, path.join(artifactDir, "relink-artifacts"), { recursive: true });
  }
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n...[truncated]`;
}

type CheckConclusion = "success" | "failure" | "neutral";

function conclusionForDecision(decision: string): CheckConclusion {
  switch (decision.toUpperCase()) {
    case "VERIFIED":
      return "success";
    case "REGRESSION":
      return "failure";
    default:
      return "neutral";
  }
}

function buildCompletedCheckSummary(
  decision: string,
  summary: Record<string, unknown> | undefined,
  reportMarkdown: string | undefined
): string {
  const lines: string[] = [`**Policy decision:** ${decision}`];
  if (summary) {
    if (typeof summary.ecosystem === "string") lines.push(`- Ecosystem: ${summary.ecosystem}`);
    if (Array.isArray(summary.regressions)) lines.push(`- Regressions: ${summary.regressions.length}`);
    if (typeof summary.baseCommit === "string") lines.push(`- Baseline: ${summary.baseCommit}`);
    if (typeof summary.candidateCommit === "string") lines.push(`- Candidate: ${summary.candidateCommit}`);
  }
  if (reportMarkdown) {
    lines.push("", "---", "", truncateText(reportMarkdown, MAX_CHECK_SUMMARY - 500));
  } else {
    lines.push("", "No markdown report was produced.");
  }
  return lines.join("\n");
}

function createTokenProvider(options: {
  token?: string;
  appCredentials?: GitHubAppEnvCredentials;
  apiBase: string;
  fetchImpl: FetchLike;
  now: () => number;
}): { tokenFor(installationId?: number): Promise<string> } {
  const cached = new Map<number, { token: string; expiresAtMs?: number }>();
  return {
    async tokenFor(installationId?: number): Promise<string> {
      if (installationId !== undefined && options.appCredentials) {
        const cachedToken = cached.get(installationId);
        if (
          cachedToken &&
          (cachedToken.expiresAtMs === undefined || cachedToken.expiresAtMs - 5 * 60_000 > options.now())
        ) {
          return cachedToken.token;
        }
        const issued = await requestGitHubInstallationToken({
          appId: options.appCredentials.appId,
          privateKeyPem: options.appCredentials.privateKeyPem,
          installationId,
          apiBase: options.apiBase,
          fetchImpl: options.fetchImpl,
          nowSeconds: Math.floor(options.now() / 1000),
        });
        const parsedExpiry = Date.parse(issued.expiresAt);
        const expiresAtMs = Number.isFinite(parsedExpiry) ? parsedExpiry : undefined;
        cached.set(installationId, {
          token: issued.token,
          ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
        });
        return issued.token;
      }
      if (options.token) return options.token;
      if (installationId !== undefined) {
        throw new GitHubAppError(
          "GitHub App credentials are required to obtain installation tokens; set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY(_PATH)"
        );
      }
      throw new GitHubAppError(
        "no GitHub App credentials or GITHUB_TOKEN/GH_TOKEN are configured"
      );
    },
  };
}

function sanitizeDeliveryId(value: string | undefined): string {
  if (!value) return "";
  return value.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 128);
}

function parseBooleanEnv(
  value: string | undefined,
  name: string,
  fallback: boolean
): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new WebhookServiceError(`${name} must be a boolean (true/false)`);
}

function parseIntegerEnv(
  value: string | undefined,
  name: string,
  fallback: number,
  min: number,
  max: number
): number {
  if (value === undefined || value.trim() === "") return fallback;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) throw new WebhookServiceError(`${name} must be an integer`);
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new WebhookServiceError(`${name} must be between ${min} and ${max}`);
  }
  return parsed;
}

export function loadWebhookServiceConfigFromEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env
): WebhookServiceOptions {
  const read = (key: string): string | undefined => {
    const value = env[key];
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };

  const secret = read("RELINK_WEBHOOK_SECRET") ?? read("GITHUB_WEBHOOK_SECRET");
  if (!secret) {
    throw new WebhookServiceError("RELINK_WEBHOOK_SECRET or GITHUB_WEBHOOK_SECRET is required");
  }
  const token = read("GITHUB_TOKEN") ?? read("GH_TOKEN");
  let appCredentials: GitHubAppEnvCredentials | undefined;
  try {
    appCredentials = readGitHubAppCredentialsFromEnv(env);
  } catch (err) {
    throw new WebhookServiceError(errorMessage(err));
  }
  if (!token && !appCredentials) {
    throw new WebhookServiceError(
      "GitHub App credentials (GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY(_PATH)) or GITHUB_TOKEN/GH_TOKEN are required"
    );
  }

  const executorRaw = (read("RELINK_EXECUTOR") ?? "docker").toLowerCase();
  if (executorRaw !== "docker" && executorRaw !== "local") {
    throw new WebhookServiceError("RELINK_EXECUTOR must be docker or local");
  }
  const networkRaw = (read("RELINK_NETWORK") ?? "registry").toLowerCase();
  if (networkRaw !== "none" && networkRaw !== "registry") {
    throw new WebhookServiceError("RELINK_NETWORK must be none or registry");
  }

  const passthroughEnv: string[] = [];
  const passthroughRaw = read("RELINK_CHILD_ENV_ALLOWLIST");
  if (passthroughRaw) {
    for (const name of passthroughRaw.split(",").map((item) => item.trim())) {
      if (!name) continue;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new WebhookServiceError(`RELINK_CHILD_ENV_ALLOWLIST contains an invalid variable name: ${name}`);
      }
      if (!passthroughEnv.includes(name)) passthroughEnv.push(name);
    }
  }

  const host = read("RELINK_HOST") ?? read("HOST") ?? "127.0.0.1";
  const portRaw = read("RELINK_PORT") ?? read("PORT");
  const port = parseIntegerEnv(portRaw, "RELINK_PORT/PORT", 3000, 0, 65535);
  const workDir = read("RELINK_WORK_DIR") ?? path.join(os.tmpdir(), "relink-webhook");
  const artifactsDir = read("RELINK_ARTIFACTS_DIR") ?? path.join(workDir, "artifacts");
  const cliEntry = read("RELINK_CLI_ENTRY");

  return {
    host,
    port,
    secret,
    workDir,
    artifactsDir,
    executor: executorRaw,
    network: networkRaw,
    maxConcurrency: parseIntegerEnv(read("RELINK_MAX_CONCURRENCY"), "RELINK_MAX_CONCURRENCY", 1, 1, 32),
    maxQueue: parseIntegerEnv(read("RELINK_MAX_QUEUE"), "RELINK_MAX_QUEUE", 100, 0, 10_000),
    jobTimeoutMs: parseIntegerEnv(read("RELINK_JOB_TIMEOUT_MS"), "RELINK_JOB_TIMEOUT_MS", 30 * 60_000, 1_000, 24 * 60 * 60_000),
    verifyAllPullRequests: parseBooleanEnv(read("RELINK_VERIFY_ALL_PRS"), "RELINK_VERIFY_ALL_PRS", false),
    verifyDrafts: parseBooleanEnv(read("RELINK_VERIFY_DRAFTS"), "RELINK_VERIFY_DRAFTS", false),
    checkName: read("RELINK_CHECK_NAME") ?? "ReLink verification",
    apiBase: read("RELINK_GITHUB_API_BASE") ?? "https://api.github.com",
    gitHost: read("RELINK_GIT_HOST") ?? "github.com",
    allowLocalClones: parseBooleanEnv(read("RELINK_ALLOW_LOCAL_CLONES"), "RELINK_ALLOW_LOCAL_CLONES", false),
    maxBodyBytes: parseIntegerEnv(read("RELINK_MAX_BODY_BYTES"), "RELINK_MAX_BODY_BYTES", 10 * 1024 * 1024, 1024, 100 * 1024 * 1024),
    ...(token ? { token } : {}),
    ...(appCredentials ? { appCredentials } : {}),
    passthroughEnv,
    ...(cliEntry ? { cliEntry } : {}),
  };
}

export function createWebhookService(options: WebhookServiceOptions): WebhookService {
  const secret = options.secret?.trim();
  if (!secret) throw new WebhookServiceError("webhook secret is required");
  const token = options.token?.trim() || undefined;
  const appCredentials = options.appCredentials;
  if (!token && !appCredentials) {
    throw new WebhookServiceError(
      "GitHub App credentials or GITHUB_TOKEN/GH_TOKEN are required"
    );
  }
  const workDir = path.resolve(options.workDir ?? path.join(os.tmpdir(), "relink-webhook"));
  const artifactsDir = path.resolve(options.artifactsDir ?? path.join(workDir, "artifacts"));
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(artifactsDir, { recursive: true });

  const executor = options.executor ?? "docker";
  if (executor !== "docker" && executor !== "local") {
    throw new WebhookServiceError("executor must be docker or local");
  }
  const network = options.network ?? "registry";
  if (network !== "none" && network !== "registry") {
    throw new WebhookServiceError("network must be none or registry");
  }
  const maxConcurrency = options.maxConcurrency ?? 1;
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 32) {
    throw new WebhookServiceError("maxConcurrency must be an integer between 1 and 32");
  }
  const maxQueue = options.maxQueue ?? 100;
  if (!Number.isInteger(maxQueue) || maxQueue < 0) {
    throw new WebhookServiceError("maxQueue must be a non-negative integer");
  }
  const jobTimeoutMs = options.jobTimeoutMs ?? 30 * 60_000;
  if (!Number.isInteger(jobTimeoutMs) || jobTimeoutMs < 1000) {
    throw new WebhookServiceError("jobTimeoutMs must be an integer >= 1000");
  }
  const maxBodyBytes = options.maxBodyBytes ?? 10 * 1024 * 1024;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1024) {
    throw new WebhookServiceError("maxBodyBytes must be an integer >= 1024");
  }
  const checkName = options.checkName ?? "ReLink verification";
  const apiBase = (options.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
  const gitHost = options.gitHost ?? "github.com";
  const allowLocalClones = options.allowLocalClones === true;
  const verifyAllPullRequests = options.verifyAllPullRequests === true;
  const verifyDrafts = options.verifyDrafts === true;
  const passthroughEnv = options.passthroughEnv ?? [];
  const fetchImpl = options.fetchImpl ?? fetch;
  const logger = options.logger ?? defaultLogger;
  const now = options.now ?? Date.now;
  const runner =
    options.runner ??
    createCliVerificationRunner({
      executor,
      network,
      passthroughEnv,
      ...(options.cliEntry ? { cliEntry: options.cliEntry } : {}),
    });

  const sensitiveValues = (): string[] => {
    const values = [secret];
    if (token) values.push(token);
    if (appCredentials) values.push(appCredentials.privateKeyPem);
    for (const name of passthroughEnv) {
      const value = process.env[name];
      if (value) values.push(value);
    }
    return values.filter((value) => value.length >= 4).sort((a, b) => b.length - a.length);
  };
  const redact = (text: string): string => {
    let output = text;
    for (const value of sensitiveValues()) {
      if (output.includes(value)) output = output.split(value).join("[REDACTED]");
    }
    return output;
  };

  const tokenProvider = createTokenProvider({
    ...(token ? { token } : {}),
    ...(appCredentials ? { appCredentials } : {}),
    apiBase,
    fetchImpl,
    now,
  });

  const pending: QueuedJob[] = [];
  const activePromises = new Set<Promise<void>>();
  const activeKeys = new Set<string>();
  const idleWaiters: Array<() => void> = [];
  let active = 0;
  let completed = 0;
  let failed = 0;
  let ignored = 0;
  let closed = false;
  const startedAt = now();

  const resolveIdleIfNeeded = (): void => {
    if (pending.length === 0 && activePromises.size === 0) {
      for (const resolve of idleWaiters.splice(0)) resolve();
    }
  };

  const runJob = async (job: QueuedJob): Promise<void> => {
    const started = now();
    const { event } = job;
    const pr = event.pullRequest;
    const repo = event.repository;
    const workspaceDir = fs.mkdtempSync(path.join(workDir, "job-"));
    const repoDir = path.join(workspaceDir, "repo");
    const homeDir = path.join(workspaceDir, "home");
    const outDir = path.join(workspaceDir, "out");
    for (const dir of [repoDir, homeDir, outDir]) fs.mkdirSync(dir, { recursive: true });
    const outputs: WebhookVerificationOutputs = {
      reportPath: path.join(outDir, "relink-report.md"),
      summaryPath: path.join(outDir, "relink-summary.json"),
      evidencePath: path.join(outDir, "relink-evidence.json"),
      artifactsDir: path.join(outDir, "relink-artifacts"),
    };
    const artifactDir = path.join(artifactsDir, job.id);
    let client: GitHubRestClient | undefined;
    let checkRunId: number | undefined;
    let tokenForJob: string | undefined;
    try {
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
        throw new WebhookServiceError(`invalid repository name from webhook: ${repo}`);
      }
      tokenForJob = await tokenProvider.tokenFor(event.installationId);
      client = new GitHubRestClient({ token: tokenForJob, apiBase, fetchImpl });
      try {
        const created = await client.createCheckRun(repo, {
          name: checkName,
          headSha: pr.headSha,
          status: "in_progress",
          title: `${checkName} running`,
          summary: `Verifying baseline ${pr.baseSha.slice(0, 12)} against candidate ${pr.headSha.slice(0, 12)} for pull request #${pr.number}.`,
          externalId: job.id,
        });
        checkRunId = created.id;
        logger("info", `job ${job.id}: started check run ${checkRunId} for ${repo}#${pr.number}`);
      } catch (err) {
        logger("error", `job ${job.id}: could not create check run: ${redact(errorMessage(err))}`);
      }
      const cloneUrl = event.cloneUrl ?? `https://${gitHost}/${repo}.git`;
      logger("info", `job ${job.id}: cloning ${repo} ${pr.baseSha.slice(0, 12)}..${pr.headSha.slice(0, 12)}`);
      const cloned = await clonePullRequestRepository({
        cloneUrl,
        repoDir,
        homeDir,
        baseSha: pr.baseSha,
        headSha: pr.headSha,
        baseRef: pr.baseRef,
        prNumber: pr.number,
        ...(tokenForJob ? { token: tokenForJob } : {}),
        allowLocalClones,
        gitHost,
        timeoutMs: jobTimeoutMs,
      });
      logger("info", `job ${job.id}: running verification (${cloned.hasConfigAtBase ? "config from base ref" : "auto-config"})`);
      const outcome = await runner({
        jobId: job.id,
        repository: repo,
        pullRequestNumber: pr.number,
        baseSha: pr.baseSha,
        headSha: pr.headSha,
        baseRef: pr.baseRef,
        headRef: pr.headRef,
        ...(event.installationId !== undefined ? { installationId: event.installationId } : {}),
        cloneUrl,
        workspaceDir,
        repoDir,
        homeDir,
        outputs,
        hasConfigAtBase: cloned.hasConfigAtBase,
        timeoutMs: jobTimeoutMs,
        ...(tokenForJob ? { token: tokenForJob } : {}),
      });
      const reportMarkdown = outcome.reportMarkdown ?? readTextIfExists(outputs.reportPath);
      const summary = outcome.summary ?? readJsonIfExists(outputs.summaryPath);
      try {
        persistArtifacts({
          artifactDir,
          outputs,
          ...(reportMarkdown !== undefined ? { reportMarkdown } : {}),
          ...(summary !== undefined ? { summary } : {}),
        });
      } catch (err) {
        logger("error", `job ${job.id}: failed to persist artifacts: ${redact(errorMessage(err))}`);
      }
      const durationSec = Math.round((now() - started) / 1000);
      logger("info", `job ${job.id}: ${outcome.decision} in ${durationSec}s`);
      if (client) {
        if (reportMarkdown !== undefined) {
          try {
            await client.upsertPullRequestComment(
              repo,
              pr.number,
              `${REPORT_MARKER}\n${truncateText(reportMarkdown, 60_000)}`
            );
          } catch (err) {
            logger("error", `job ${job.id}: failed to comment on pull request: ${redact(errorMessage(err))}`);
          }
        }
        if (checkRunId !== undefined) {
          try {
            await client.updateCheckRun(repo, checkRunId, {
              status: "completed",
              conclusion: conclusionForDecision(outcome.decision),
              title: `${checkName}: ${outcome.decision}`,
              summary: truncateText(
                buildCompletedCheckSummary(outcome.decision, summary, reportMarkdown),
                MAX_CHECK_SUMMARY
              ),
            });
          } catch (err) {
            logger("error", `job ${job.id}: failed to update check run: ${redact(errorMessage(err))}`);
          }
        }
      }
      completed++;
    } catch (err) {
      failed++;
      const message = redact(errorMessage(err));
      logger("error", `job ${job.id}: failed: ${message}`);
      if (client) {
        if (checkRunId !== undefined) {
          try {
            await client.updateCheckRun(repo, checkRunId, {
              status: "completed",
              conclusion: "failure",
              title: `${checkName} failed to run`,
              summary: truncateText(
                `ReLink could not complete verification.\n\n\`\`\`\n${message}\n\`\`\``,
                MAX_CHECK_SUMMARY
              ),
            });
          } catch (updateErr) {
            logger("error", `job ${job.id}: failed to record failure on check run: ${redact(errorMessage(updateErr))}`);
          }
        } else {
          try {
            await client.upsertPullRequestComment(
              repo,
              pr.number,
              `${REPORT_MARKER}\n**ReLink verification could not run.**\n\n\`\`\`\n${message}\n\`\`\``
            );
          } catch (commentErr) {
            logger("error", `job ${job.id}: failed to post failure comment: ${redact(errorMessage(commentErr))}`);
          }
        }
      }
    } finally {
      try {
        fs.rmSync(workspaceDir, { recursive: true, force: true });
      } catch (err) {
        logger("error", `job ${job.id}: workspace cleanup failed: ${redact(errorMessage(err))}`);
      }
    }
  };

  const pump = (): void => {
    while (!closed && active < maxConcurrency && pending.length > 0) {
      const job = pending.shift();
      if (!job) break;
      active++;
      const promise = runJob(job)
        .catch((err) => {
          logger("error", `job ${job.id}: unexpected failure: ${redact(errorMessage(err))}`);
        })
        .finally(() => {
          active--;
          activePromises.delete(promise);
          activeKeys.delete(job.dedupeKey);
          pump();
          resolveIdleIfNeeded();
        });
      activePromises.add(promise);
    }
    resolveIdleIfNeeded();
  };

  const enqueue = (job: QueuedJob): "queued" | "duplicate" | "full" | "closed" => {
    if (closed) return "closed";
    if (activeKeys.has(job.dedupeKey)) return "duplicate";
    if (pending.length >= maxQueue) return "full";
    activeKeys.add(job.dedupeKey);
    pending.push(job);
    pump();
    return "queued";
  };

  const handleWebhookRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> => {
    const body = await readRequestBody(req, maxBodyBytes);
    const payloadRaw = body.toString("utf8");
    const eventName = firstHeader(req, "x-github-event");
    if (!eventName) {
      sendJson(res, 400, { ok: false, error: "missing X-GitHub-Event header" });
      return;
    }
    const signature = firstHeader(req, "x-hub-signature-256");
    if (!verifyGitHubWebhookSignature({ secret, payload: payloadRaw, signature })) {
      logger("error", `rejected webhook with invalid signature (event=${eventName})`);
      sendJson(res, 401, { ok: false, error: "invalid or missing webhook signature" });
      return;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(payloadRaw) as unknown;
    } catch {
      sendJson(res, 400, { ok: false, error: "webhook payload is not valid JSON" });
      return;
    }
    let event;
    try {
      event = parseGitHubWebhookEvent({ event: eventName, payload });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: errorMessage(err) });
      return;
    }
    if (event.kind === "ignored") {
      ignored++;
      logger("info", `ignored ${event.event} webhook (${event.reason})`);
      sendJson(res, 200, { ok: true, ignored: true, reason: event.reason });
      return;
    }
    if (event.kind === "dependabot_alert") {
      ignored++;
      const reason = "dependabot_alert does not include pull request refs to verify";
      logger("info", `ignored dependabot_alert webhook (${event.action})`);
      sendJson(res, 200, { ok: true, ignored: true, reason });
      return;
    }
    const pr = event.pullRequest;
    if (!VERIFY_PULL_REQUEST_ACTIONS.has(event.action)) {
      ignored++;
      const reason = `pull_request action '${event.action}' does not trigger verification`;
      sendJson(res, 200, { ok: true, ignored: true, reason });
      return;
    }
    if (pr.draft && !verifyDrafts) {
      ignored++;
      sendJson(res, 200, { ok: true, ignored: true, reason: "draft pull request skipped" });
      return;
    }
    if (!pr.isDependencyUpgrade && !verifyAllPullRequests) {
      ignored++;
      sendJson(res, 200, {
        ok: true,
        ignored: true,
        reason: "pull request does not look like a dependency upgrade (set RELINK_VERIFY_ALL_PRS=1 to verify all pull requests)",
      });
      return;
    }
    const delivery = sanitizeDeliveryId(firstHeader(req, "x-github-delivery"));
    const jobId = `${delivery || "delivery"}-${crypto.randomBytes(3).toString("hex")}`;
    const job: QueuedJob = {
      id: jobId,
      dedupeKey: `${event.repository}#${pr.number}@${pr.headSha}`,
      event,
    };
    const queued = enqueue(job);
    if (queued === "duplicate") {
      sendJson(res, 200, {
        ok: true,
        duplicate: true,
        reason: "verification already queued or running for this commit",
      });
      return;
    }
    if (queued === "full") {
      sendJson(res, 503, { ok: false, error: "verification queue is full" });
      return;
    }
    if (queued === "closed") {
      sendJson(res, 503, { ok: false, error: "service is shutting down" });
      return;
    }
    logger(
      "info",
      `queued job ${jobId} for ${event.repository}#${pr.number} at ${pr.headSha.slice(0, 12)} (${pr.updateSources.join(",") || "dependency-pr"})`
    );
    sendJson(res, 202, { ok: true, accepted: true, jobId });
  };

  const handleRequest = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/health")) {
      sendJson(res, closed ? 503 : 200, {
        ok: !closed,
        service: "relink-webhook",
        closed,
        ...{ queued: pending.length, active, completed, failed, ignored },
        uptimeSeconds: Math.round((now() - startedAt) / 1000),
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/") {
      sendJson(res, 200, {
        ok: true,
        service: "relink-webhook",
        endpoints: ["POST /webhook", "GET /healthz"],
      });
      return;
    }
    if (url.pathname !== "/webhook") {
      sendJson(res, 404, { ok: false, error: "not found" });
      return;
    }
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      sendJson(res, 405, { ok: false, error: "method not allowed" });
      return;
    }
    if (closed) {
      sendJson(res, 503, { ok: false, error: "service is shutting down" });
      return;
    }
    void handleWebhookRequest(req, res).catch((err) => {
      if (err instanceof WebhookHttpError) {
        sendJson(res, err.statusCode, { ok: false, error: err.message });
        return;
      }
      logger("error", `webhook request failed: ${redact(errorMessage(err))}`);
      sendJson(res, 500, { ok: false, error: "internal error" });
    });
  };

  return {
    handleRequest,
    stats: () => ({ queued: pending.length, active, completed, failed, ignored }),
    waitForIdle: () => {
      if (pending.length === 0 && activePromises.size === 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        idleWaiters.push(resolve);
      });
    },
    close: async () => {
      if (closed) {
        await Promise.allSettled([...activePromises]);
        return;
      }
      closed = true;
      const dropped = pending.length;
      for (const job of pending) activeKeys.delete(job.dedupeKey);
      pending.length = 0;
      if (dropped > 0) logger("info", `dropping ${dropped} queued job(s) during shutdown`);
      await Promise.allSettled([...activePromises]);
    },
  };
}

export async function startWebhookServer(
  options: WebhookServiceOptions
): Promise<StartedWebhookServer> {
  const service = createWebhookService(options);
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 3000;
  const server = http.createServer((req, res) => service.handleRequest(req, res));
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
  const address = server.address() as AddressInfo | string | null;
  const actualPort = address && typeof address === "object" ? address.port : port;
  const displayHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const url = `http://${displayHost.includes(":") ? `[${displayHost}]` : displayHost}:${actualPort}`;
  let closing: Promise<void> | undefined;
  return {
    url,
    host,
    port: actualPort,
    service,
    server,
    close: () => {
      if (!closing) {
        closing = (async () => {
          const serverClosed = new Promise<void>((resolve) => {
            server.close(() => resolve());
            if (typeof server.closeIdleConnections === "function") server.closeIdleConnections();
          });
          await serverClosed;
          await service.close();
        })();
      }
      return closing;
    },
  };
}
