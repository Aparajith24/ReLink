import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "bun:test";
import { signGitHubWebhookPayload } from "../src/core/github-app.js";
import {
  loadWebhookServiceConfigFromEnv,
  startWebhookServer,
  type StartedWebhookServer,
  type WebhookServiceOptions,
  type WebhookVerificationRequest,
  type WebhookVerificationRunner,
} from "../src/core/webhook-service.js";
import {
  checkout,
  commitFiles,
  createBranch,
  initGitRepo,
  makeTempDir,
  readJson,
  removeDir,
  runGit,
} from "./helpers.js";

const SECRET = "test-webhook-secret-value";
const tempDirs: string[] = [];
const servers: StartedWebhookServer[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await server.close().catch(() => {});
  }
  while (tempDirs.length > 0) removeDir(tempDirs.pop()!);
});

function tempDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

interface ApiCall {
  url: string;
  path: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createGitHubMock(options: { installationToken?: string } = {}): {
  calls: ApiCall[];
  fetchImpl: typeof fetch;
} {
  const calls: ApiCall[] = [];
  let nextCheckRunId = 100;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? "GET").toUpperCase();
    const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawHeaders)) headers[key.toLowerCase()] = value;
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({
      url,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    if (method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(parsed.pathname)) {
      return jsonResponse({
        token: options.installationToken ?? "installation-token",
        expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
      });
    }
    if (method === "POST" && /^\/repos\/[^/]+\/[^/]+\/check-runs$/.test(parsed.pathname)) {
      const id = ++nextCheckRunId;
      return jsonResponse({ id, html_url: `https://github.example/check/${id}` });
    }
    if (method === "PATCH" && /^\/repos\/[^/]+\/[^/]+\/check-runs\/\d+$/.test(parsed.pathname)) {
      return jsonResponse({});
    }
    if (method === "GET" && /^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/.test(parsed.pathname)) {
      return jsonResponse([]);
    }
    if (method === "POST" && /^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/.test(parsed.pathname)) {
      return jsonResponse({ id: 900 });
    }
    return jsonResponse({ message: "not mocked" }, 404);
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

function createTinyRepo(
  baseFiles: Record<string, string> = { "relink.config.json": "{}\n", "README.md": "base\n" }
): { repo: string; baseSha: string; headSha: string; cloneUrl: string } {
  const root = tempDir("relink-webhook-repo-");
  const repo = path.join(root, "repo");
  initGitRepo(repo, baseFiles, "base commit");
  const baseSha = runGit(repo, ["rev-parse", "HEAD"]).trim();
  createBranch(repo, "upgrade");
  commitFiles(repo, { "README.md": "candidate\n" }, "candidate commit");
  const headSha = runGit(repo, ["rev-parse", "HEAD"]).trim();
  checkout(repo, "main");
  return { repo, baseSha, headSha, cloneUrl: pathToFileURL(repo).href };
}

function buildPrPayload(input: {
  cloneUrl: string;
  baseSha: string;
  headSha: string;
  number?: number;
  action?: string;
  draft?: boolean;
  installationId?: number;
  headRef?: string;
  title?: string;
  body?: string;
  labels?: Array<{ name: string }>;
}): Record<string, unknown> {
  const number = input.number ?? 7;
  return {
    action: input.action ?? "opened",
    number,
    installation: { id: input.installationId ?? 12345 },
    repository: { full_name: "octo/app", clone_url: input.cloneUrl },
    pull_request: {
      number,
      title: input.title ?? "Bump invoice-format from 1.0.0 to 2.0.0",
      body: input.body ?? "Bumps invoice-format from 1.0.0 to 2.0.0.",
      draft: input.draft ?? false,
      state: "open",
      user: { login: "dependabot[bot]" },
      labels: input.labels ?? [{ name: "dependencies" }],
      base: { ref: "main", sha: input.baseSha, repo: { full_name: "octo/app" } },
      head: {
        ref: input.headRef ?? "dependabot/npm_and_yarn/invoice-format-2.0.0",
        sha: input.headSha,
      },
    },
  };
}

async function postWebhook(
  url: string,
  event: string,
  payload: unknown,
  options: { signature?: string; delivery?: string } = {}
): Promise<Response> {
  const body = JSON.stringify(payload);
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-hub-signature-256": options.signature ?? signGitHubWebhookPayload(SECRET, body),
      "x-github-delivery": options.delivery ?? "delivery-test-1",
    },
    body,
  });
}

async function startTestServer(
  overrides: Partial<WebhookServiceOptions> & { fetchImpl: typeof fetch }
): Promise<{ started: StartedWebhookServer; workDir: string }> {
  const workDir = tempDir("relink-webhook-work-");
  const started = await startWebhookServer({
    host: "127.0.0.1",
    port: 0,
    secret: SECRET,
    token: "test-token",
    apiBase: "https://api.github.test",
    allowLocalClones: true,
    executor: "local",
    network: "none",
    workDir,
    logger: (level, message) => {
      if (process.env.RELINK_TEST_LOGS === "1") console.error(`[test-logger] ${level} ${message}`);
    },
    ...overrides,
  });
  servers.push(started);
  return { started, workDir };
}

const VERIFIED_REPORT = "# ReLink report\n\n**Policy decision:** VERIFIED\n";

function verifiedOutcome(): { decision: string; reportMarkdown: string; summary: Record<string, unknown> } {
  return {
    decision: "VERIFIED",
    reportMarkdown: VERIFIED_REPORT,
    summary: { policy: { decision: "VERIFIED" }, ecosystem: "node", regressions: [] },
  };
}

describe("GitHub App webhook service", () => {
  test("rejects invalid signatures, answers health checks, and ignores ping events", async () => {
    const mock = createGitHubMock();
    const runner: WebhookVerificationRunner = async () => {
      throw new Error("runner should not be invoked");
    };
    const { started } = await startTestServer({ fetchImpl: mock.fetchImpl, runner });

    const health = await fetch(`${started.url}/healthz`);
    expect(health.status).toBe(200);
    const healthBody = (await health.json()) as Record<string, unknown>;
    expect(healthBody.ok).toBe(true);
    expect(healthBody.service).toBe("relink-webhook");
    expect(healthBody.queued).toBe(0);

    const fixture = createTinyRepo();
    const payload = buildPrPayload({
      cloneUrl: fixture.cloneUrl,
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
    });
    const rejected = await postWebhook(`${started.url}/webhook`, "pull_request", payload, {
      signature: `sha256=${"0".repeat(64)}`,
    });
    expect(rejected.status).toBe(401);
    expect(mock.calls).toHaveLength(0);

    const ping = await postWebhook(`${started.url}/webhook`, "ping", { zen: "keep it simple" });
    expect(ping.status).toBe(200);
    const pingBody = (await ping.json()) as Record<string, unknown>;
    expect(pingBody.ignored).toBe(true);
    expect(pingBody.reason).toBe("ping");
    expect(started.service.stats().ignored).toBe(1);
  });

  test("ignores non-dependency PRs unless configured to verify all pull requests", async () => {
    const fixture = createTinyRepo();
    const mock = createGitHubMock();
    const requests: WebhookVerificationRequest[] = [];
    const runner: WebhookVerificationRunner = async (request) => {
      requests.push(request);
      return verifiedOutcome();
    };
    const { started } = await startTestServer({ fetchImpl: mock.fetchImpl, runner });
    const payload = buildPrPayload({
      cloneUrl: fixture.cloneUrl,
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      headRef: "feature/add-widget",
      title: "Add widget page",
      body: "Adds a new widget page.",
      labels: [],
    });
    const ignored = await postWebhook(`${started.url}/webhook`, "pull_request", payload);
    expect(ignored.status).toBe(200);
    const ignoredBody = (await ignored.json()) as Record<string, unknown>;
    expect(ignoredBody.ignored).toBe(true);
    expect(String(ignoredBody.reason)).toContain("does not look like a dependency upgrade");
    expect(requests).toHaveLength(0);

    const { started: allStarted } = await startTestServer({
      fetchImpl: mock.fetchImpl,
      runner,
      verifyAllPullRequests: true,
    });
    const accepted = await postWebhook(`${allStarted.url}/webhook`, "pull_request", payload);
    expect(accepted.status).toBe(202);
    await allStarted.service.waitForIdle();
    expect(requests).toHaveLength(1);
  });

  test(
    "clones PR commits, runs verification, posts a comment, updates the check run, and cleans up",
    async () => {
      const fixture = createTinyRepo();
      const mock = createGitHubMock();
      const requests: WebhookVerificationRequest[] = [];
      let checkedOutFiles: string[] = [];
      const runner: WebhookVerificationRunner = async (request) => {
        requests.push(request);
        checkedOutFiles = fs.readdirSync(request.repoDir).sort();
        expect(runGit(request.repoDir, ["cat-file", "-e", `${request.baseSha}^{commit}`])).toBeDefined();
        expect(runGit(request.repoDir, ["cat-file", "-e", `${request.headSha}^{commit}`])).toBeDefined();
        fs.mkdirSync(request.outputs.artifactsDir, { recursive: true });
        fs.writeFileSync(path.join(request.outputs.artifactsDir, "tool.log"), "tool output\n", "utf8");
        return {
          decision: "REGRESSION",
          reportMarkdown: "# ReLink report\n\n**Policy decision:** REGRESSION\n\nPOST /api/x: 200 -> 500\n",
          summary: {
            policy: { decision: "REGRESSION" },
            ecosystem: "node",
            regressions: ["POST /api/x: 200 -> 500"],
            baseCommit: request.baseSha,
            candidateCommit: request.headSha,
          },
        };
      };
      const { started, workDir } = await startTestServer({ fetchImpl: mock.fetchImpl, runner });
      const payload = buildPrPayload({
        cloneUrl: fixture.cloneUrl,
        baseSha: fixture.baseSha,
        headSha: fixture.headSha,
      });
      const response = await postWebhook(`${started.url}/webhook`, "pull_request", payload, {
        delivery: "delivery-job-1",
      });
      expect(response.status).toBe(202);
      const accepted = (await response.json()) as { jobId: string; accepted: boolean };
      expect(accepted.accepted).toBe(true);
      expect(accepted.jobId).toContain("delivery-job-1");

      await started.service.waitForIdle();
      expect(requests).toHaveLength(1);
      const request = requests[0]!;
      expect(request.repository).toBe("octo/app");
      expect(request.pullRequestNumber).toBe(7);
      expect(request.baseSha).toBe(fixture.baseSha);
      expect(request.headSha).toBe(fixture.headSha);
      expect(request.hasConfigAtBase).toBe(true);
      expect(checkedOutFiles).toContain("relink.config.json");
      expect(fs.existsSync(request.repoDir)).toBe(false);

      const artifactDir = path.join(workDir, "artifacts", accepted.jobId);
      expect(fs.existsSync(path.join(artifactDir, "relink-report.md"))).toBe(true);
      expect(fs.existsSync(path.join(artifactDir, "relink-summary.json"))).toBe(true);
      expect(fs.existsSync(path.join(artifactDir, "relink-artifacts", "tool.log"))).toBe(true);
      expect(readJson<{ policy: { decision: string } }>(path.join(artifactDir, "relink-summary.json")).policy.decision).toBe(
        "REGRESSION"
      );

      const checkCreate = mock.calls.find(
        (call) => call.method === "POST" && call.path === "/repos/octo/app/check-runs"
      );
      expect(checkCreate).toBeDefined();
      const createBody = JSON.parse(checkCreate!.body ?? "{}") as Record<string, unknown>;
      expect(createBody.status).toBe("in_progress");
      expect(createBody.head_sha).toBe(fixture.headSha);
      expect(checkCreate!.headers.authorization).toBe("Bearer test-token");

      const checkUpdate = mock.calls.find(
        (call) => call.method === "PATCH" && call.path.startsWith("/repos/octo/app/check-runs/")
      );
      expect(checkUpdate).toBeDefined();
      const updateBody = JSON.parse(checkUpdate!.body ?? "{}") as Record<string, unknown>;
      expect(updateBody.status).toBe("completed");
      expect(updateBody.conclusion).toBe("failure");
      expect(String((updateBody.output as Record<string, unknown>).summary)).toContain("REGRESSION");

      const comment = mock.calls.find(
        (call) => call.method === "POST" && call.path === "/repos/octo/app/issues/7/comments"
      );
      expect(comment).toBeDefined();
      const commentBody = JSON.parse(comment!.body ?? "{}") as Record<string, unknown>;
      expect(String(commentBody.body)).toContain("<!-- relink-report -->");
      expect(String(commentBody.body)).toContain("POST /api/x: 200 -> 500");
      expect(started.service.stats().completed).toBe(1);
    },
    60_000
  );

  test("maps policy decisions to check conclusions", async () => {
    const fixture = createTinyRepo();
    const mock = createGitHubMock();
    const decisions = ["VERIFIED", "UNVERIFIED"];
    let index = 0;
    const runner: WebhookVerificationRunner = async () => {
      const decision = decisions[index++] ?? "UNVERIFIED";
      return {
        decision,
        reportMarkdown: `# ReLink report\n\n**Policy decision:** ${decision}\n`,
        summary: { policy: { decision }, ecosystem: "node", regressions: [] },
      };
    };
    const { started } = await startTestServer({ fetchImpl: mock.fetchImpl, runner, maxConcurrency: 1 });
    for (const [i, decision] of decisions.entries()) {
      const payload = buildPrPayload({
        cloneUrl: fixture.cloneUrl,
        baseSha: fixture.baseSha,
        headSha: fixture.headSha,
        number: 10 + i,
      });
      const response = await postWebhook(`${started.url}/webhook`, "pull_request", payload, {
        delivery: `delivery-map-${i}`,
      });
      expect(response.status).toBe(202);
      await started.service.waitForIdle();
      expect(decision.length).toBeGreaterThan(0);
    }
    const updates = mock.calls
      .filter((call) => call.method === "PATCH")
      .map((call) => JSON.parse(call.body ?? "{}") as Record<string, unknown>);
    expect(updates).toHaveLength(2);
    expect(updates[0]!.conclusion).toBe("success");
    expect(updates[1]!.conclusion).toBe("neutral");
  });

  test("records a failed check run when verification throws or the clone URL is disallowed", async () => {
    const fixture = createTinyRepo();
    const mock = createGitHubMock();
    let invoked = 0;
    const failingRunner: WebhookVerificationRunner = async () => {
      invoked++;
      throw new Error("verification exploded");
    };
    const { started } = await startTestServer({
      fetchImpl: mock.fetchImpl,
      runner: failingRunner,
      maxConcurrency: 1,
    });
    const payload = buildPrPayload({
      cloneUrl: fixture.cloneUrl,
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      number: 21,
    });
    const first = await postWebhook(`${started.url}/webhook`, "pull_request", payload, {
      delivery: "delivery-fail-1",
    });
    expect(first.status).toBe(202);
    await started.service.waitForIdle();
    expect(invoked).toBe(1);

    const malicious = buildPrPayload({
      cloneUrl: "https://evil.example/octo/app.git",
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      number: 22,
    });
    const second = await postWebhook(`${started.url}/webhook`, "pull_request", malicious, {
      delivery: "delivery-fail-2",
    });
    expect(second.status).toBe(202);
    await started.service.waitForIdle();
    expect(invoked).toBe(1);

    const updates = mock.calls
      .filter((call) => call.method === "PATCH")
      .map((call) => JSON.parse(call.body ?? "{}") as Record<string, unknown>);
    expect(updates).toHaveLength(2);
    expect(updates.every((body) => body.conclusion === "failure")).toBe(true);
    expect(String((updates[0]!.output as Record<string, unknown>).summary)).toContain("verification exploded");
    expect(String((updates[1]!.output as Record<string, unknown>).summary)).toContain("not allowed");
    expect(started.service.stats().failed).toBe(2);
  });

  test("deduplicates concurrent deliveries for the same commit", async () => {
    const fixture = createTinyRepo();
    const mock = createGitHubMock();
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const runner: WebhookVerificationRunner = async () => {
      calls++;
      await gate;
      return verifiedOutcome();
    };
    const { started } = await startTestServer({ fetchImpl: mock.fetchImpl, runner, maxConcurrency: 1 });
    const payload = buildPrPayload({
      cloneUrl: fixture.cloneUrl,
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
    });
    const first = await postWebhook(`${started.url}/webhook`, "pull_request", payload, {
      delivery: "delivery-dup-1",
    });
    expect(first.status).toBe(202);
    const second = await postWebhook(`${started.url}/webhook`, "pull_request", payload, {
      delivery: "delivery-dup-2",
    });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as Record<string, unknown>;
    expect(secondBody.duplicate).toBe(true);
    expect(calls).toBeLessThanOrEqual(1);
    release();
    await started.service.waitForIdle();
    expect(calls).toBe(1);
  });

  test("skips draft pull requests unless draft verification is enabled", async () => {
    const fixture = createTinyRepo();
    const mock = createGitHubMock();
    let calls = 0;
    const runner: WebhookVerificationRunner = async () => {
      calls++;
      return verifiedOutcome();
    };
    const { started } = await startTestServer({ fetchImpl: mock.fetchImpl, runner });
    const draftPayload = buildPrPayload({
      cloneUrl: fixture.cloneUrl,
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      draft: true,
    });
    const response = await postWebhook(`${started.url}/webhook`, "pull_request", draftPayload);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.ignored).toBe(true);
    expect(String(body.reason)).toContain("draft");
    expect(calls).toBe(0);

    const { started: draftsStarted } = await startTestServer({
      fetchImpl: mock.fetchImpl,
      runner,
      verifyDrafts: true,
    });
    const accepted = await postWebhook(`${draftsStarted.url}/webhook`, "pull_request", draftPayload);
    expect(accepted.status).toBe(202);
    await draftsStarted.service.waitForIdle();
    expect(calls).toBe(1);
  });

  test("exchanges App credentials for installation tokens and caches them", async () => {
    const { privateKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const fixture = createTinyRepo();
    const mock = createGitHubMock({ installationToken: "installation-token" });
    let calls = 0;
    const runner: WebhookVerificationRunner = async () => {
      calls++;
      return verifiedOutcome();
    };
    const { started } = await startTestServer({
      fetchImpl: mock.fetchImpl,
      runner,
      token: undefined,
      appCredentials: { appId: "42", privateKeyPem: privateKey },
      maxConcurrency: 1,
    });
    const payload = buildPrPayload({
      cloneUrl: fixture.cloneUrl,
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      installationId: 12345,
    });
    const first = await postWebhook(`${started.url}/webhook`, "pull_request", payload, {
      delivery: "delivery-app-1",
    });
    expect(first.status).toBe(202);
    await started.service.waitForIdle();
    const second = await postWebhook(`${started.url}/webhook`, "pull_request", payload, {
      delivery: "delivery-app-2",
    });
    expect(second.status).toBe(202);
    await started.service.waitForIdle();
    expect(calls).toBe(2);

    const tokenRequests = mock.calls.filter(
      (call) => call.method === "POST" && call.path === "/app/installations/12345/access_tokens"
    );
    expect(tokenRequests).toHaveLength(1);
    const checkCreate = mock.calls.find(
      (call) => call.method === "POST" && call.path === "/repos/octo/app/check-runs"
    );
    expect(checkCreate).toBeDefined();
    expect(checkCreate!.headers.authorization).toBe("Bearer installation-token");
  });

  test("loads and validates service configuration from environment variables", () => {
    const config = loadWebhookServiceConfigFromEnv({
      RELINK_WEBHOOK_SECRET: "secret-value",
      GITHUB_TOKEN: "token-value",
      RELINK_PORT: "8080",
      RELINK_HOST: "0.0.0.0",
      RELINK_VERIFY_ALL_PRS: "true",
      RELINK_CHILD_ENV_ALLOWLIST: "API_KEY, DB_URL",
      RELINK_MAX_CONCURRENCY: "2",
    });
    expect(config.port).toBe(8080);
    expect(config.host).toBe("0.0.0.0");
    expect(config.verifyAllPullRequests).toBe(true);
    expect(config.passthroughEnv).toEqual(["API_KEY", "DB_URL"]);
    expect(config.maxConcurrency).toBe(2);
    expect(config.executor).toBe("docker");
    expect(config.network).toBe("registry");

    expect(() => loadWebhookServiceConfigFromEnv({ GITHUB_TOKEN: "token-value" })).toThrow(
      /WEBHOOK_SECRET|webhook secret/i
    );
    expect(() => loadWebhookServiceConfigFromEnv({ RELINK_WEBHOOK_SECRET: "secret-value" })).toThrow(
      /GitHub App credentials|GITHUB_TOKEN/i
    );
    expect(() =>
      loadWebhookServiceConfigFromEnv({
        RELINK_WEBHOOK_SECRET: "secret-value",
        GITHUB_TOKEN: "token-value",
        RELINK_EXECUTOR: "shell",
      })
    ).toThrow(/RELINK_EXECUTOR/);
  });

  test(
    "runs the default CLI runner on a cloned Node pull request and reports a runtime regression",
    async () => {
      const root = tempDir("relink-webhook-node-");
      const repo = path.join(root, "node-service");
      const config = {
        version: 1,
        repo: ".",
        project: ".",
        ecosystem: "node",
        execution: { mode: "local" },
        base: "main",
        candidate: "upgrade",
        commands: {
          install: [],
          build: ["node", "--check", "server.js"],
          test: ["node", "--test", "test/service.test.mjs"],
        },
        runtime: {
          command: ["node", "server.js"],
          readyPath: "/health",
          startupTimeoutMs: 5000,
          probeTimeoutMs: 2000,
        },
        probes: [
          { name: "health", method: "GET", path: "/health" },
          { name: "format", method: "GET", path: "/api/format" },
        ],
        verification: { requireRuntimeProbes: true },
      };
      const serverSource = (broken: boolean): string => `import http from "node:http";
const port = Number(process.env.PORT ?? "0");
const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
    return;
  }
  if (req.url === "/api/format") {
    res.writeHead(${broken ? "500" : "200"}, { "content-type": "application/json" });
    res.end(${broken ? '\'{"error":"broken formatter"}\'' : '\'{"formatted":"invoice"}\''});
    return;
  }
  res.writeHead(404);
  res.end("not found");
});
server.listen(port, "127.0.0.1");
`;
      const packageJson = (version: string): string =>
        JSON.stringify(
          {
            name: "node-service",
            version: "1.0.0",
            type: "module",
            dependencies: { "invoice-format": version },
          },
          null,
          2
        );
      initGitRepo(
        repo,
        {
          "relink.config.json": `${JSON.stringify(config, null, 2)}\n`,
          "package.json": packageJson("1.0.0"),
          "server.js": serverSource(false),
          "test/service.test.mjs": `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("arithmetic smoke", () => { assert.equal(1 + 1, 2); });\n`,
        },
        "baseline node service"
      );
      const baseSha = runGit(repo, ["rev-parse", "HEAD"]).trim();
      createBranch(repo, "upgrade");
      commitFiles(
        repo,
        {
          "package.json": packageJson("2.0.0"),
          "server.js": serverSource(true),
        },
        "upgrade invoice-format to 2.0.0"
      );
      const headSha = runGit(repo, ["rev-parse", "HEAD"]).trim();
      checkout(repo, "main");

      const mock = createGitHubMock();
      const { started, workDir } = await startTestServer({
        fetchImpl: mock.fetchImpl,
        executor: "local",
        network: "none",
        jobTimeoutMs: 90_000,
        maxConcurrency: 1,
      });
      const payload = buildPrPayload({
        cloneUrl: pathToFileURL(repo).href,
        baseSha,
        headSha,
        number: 31,
      });
      const response = await postWebhook(`${started.url}/webhook`, "pull_request", payload, {
        delivery: "delivery-integration-1",
      });
      expect(response.status).toBe(202);
      const accepted = (await response.json()) as { jobId: string };
      await started.service.waitForIdle();

      const comment = mock.calls.find(
        (call) => call.method === "POST" && call.path === "/repos/octo/app/issues/31/comments"
      );
      expect(comment).toBeDefined();
      const commentBody = String(
        (JSON.parse(comment!.body ?? "{}") as Record<string, unknown>).body
      );
      expect(commentBody).toContain("REGRESSION");
      expect(commentBody).toContain("/api/format");

      const checkUpdate = mock.calls.find(
        (call) => call.method === "PATCH" && call.path.startsWith("/repos/octo/app/check-runs/")
      );
      expect(checkUpdate).toBeDefined();
      const updateBody = JSON.parse(checkUpdate!.body ?? "{}") as Record<string, unknown>;
      expect(updateBody.conclusion).toBe("failure");
      expect(String((updateBody.output as Record<string, unknown>).summary)).toContain("REGRESSION");

      const summaryPath = path.join(workDir, "artifacts", accepted.jobId, "relink-summary.json");
      expect(fs.existsSync(summaryPath)).toBe(true);
      const summary = readJson<{ policy: { decision: string } }>(summaryPath);
      expect(summary.policy.decision).toBe("REGRESSION");
      expect(
        fs.existsSync(path.join(workDir, "artifacts", accepted.jobId, "relink-evidence.json"))
      ).toBe(true);
      expect(started.service.stats().completed).toBe(1);
    },
    120_000
  );
});
