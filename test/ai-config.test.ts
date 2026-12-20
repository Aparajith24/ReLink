import { afterEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { planConfigWithAI, serializeAIConfigAudit } from "../src/core/ai-config.js";
import { loadConfig, parseCliArgs } from "../src/core/config.js";
import { discoverRepository } from "../src/core/repo-discovery.js";
import { formatSmokeReport, runSmokeVerification } from "../src/core/smoke.js";
import type { NormalizedConfig } from "../src/core/types.js";
import {
  initGitRepo,
  makeTempDir,
  removeDir,
  writeConfig,
} from "./helpers.js";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (tempDirs.length > 0) removeDir(tempDirs.pop()!);
});

function tempDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

interface MockResponse {
  status?: number;
  body: unknown;
}

interface MockServer {
  url: string;
  requests: Array<{ body: string; headers: http.IncomingHttpHeaders }>;
}

async function startMockServer(responses: MockResponse[]): Promise<MockServer> {
  const requests: MockServer["requests"] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ body, headers: request.headers });
      const next = responses[Math.min(requests.length - 1, responses.length - 1)];
      const status = next?.status ?? 200;
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(next?.body ?? {}));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock server did not bind a port");
  return { url: `http://127.0.0.1:${address.port}/v1/chat/completions`, requests };
}

function modelResponse(config: unknown, rationale = ["Proposed runtime and probes from the repository profile"]): MockResponse {
  return {
    status: 200,
    body: {
      id: "resp_test",
      choices: [
        {
          message: {
            content: JSON.stringify({ config, rationale, confidence: "medium" }),
          },
        },
      ],
      usage: { prompt_tokens: 120, completion_tokens: 40 },
    },
  };
}

function nodeFixture(): { repo: string; baseConfig: NormalizedConfig } {
  const repo = tempDir("relink-ai-config-");
  initGitRepo(
    repo,
    {
      "package.json": JSON.stringify({
        name: "ai-config-fixture",
        type: "module",
        scripts: { test: "node --test" },
      }),
      "server.js": `import http from "node:http";
const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(Number(process.env.PORT ?? "0"), "127.0.0.1");
`,
      "test/smoke.test.mjs": `import test from "node:test";
import assert from "node:assert/strict";
test("fixture arithmetic", () => assert.equal(1 + 1, 2));
`,
    },
    "initial fixture"
  );
  const baseConfig = loadConfig({
    cli: {},
    cwd: repo,
    configObject: {
      version: 1,
      repo: ".",
      project: ".",
      ecosystem: "node",
      base: "main",
      candidate: "main",
      commands: { install: [], test: ["node", "--test"] },
      runtime: { command: ["node", "server.js"], readiness: { type: "http", path: "/health" } },
      probes: [],
      verification: { requireBuild: false, requireTests: false, requireRuntimeProbes: true },
      execution: { mode: "local", network: "none" },
    },
    configDir: repo,
  });
  return { repo, baseConfig };
}

const VALID_PROPOSAL = {
  version: 1,
  project: ".",
  ecosystem: "node",
  commands: { install: [], test: ["node", "--test"] },
  runtime: {
    command: ["node", "server.js"],
    portEnv: "PORT",
    readyPath: "/health",
    readiness: { type: "http", path: "/health" },
    startupTimeoutMs: 5000,
    probeTimeoutMs: 2000,
  },
  probes: [
    {
      name: "health",
      method: "GET",
      path: "/health",
      compareBody: false,
      source: "ai-config-plan",
    },
  ],
};

describe("opt-in AI configuration planning", () => {
  test("accepts a schema-valid proposal and records a safe audit trail", async () => {
    const { repo, baseConfig } = nodeFixture();
    const server = await startMockServer([modelResponse(VALID_PROPOSAL)]);
    const profile = discoverRepository({ repo, project: ".", ecosystem: "node" });
    const result = await planConfigWithAI({
      profile,
      baseConfig,
      blockers: ["NO_PROBES: no safe probes were discovered"],
      stage: "initial",
      endpoint: server.url,
      model: "local-test-model",
      apiKey: "test-secret-key-value",
    });

    expect(result.plan.status).toBe("ACCEPTED");
    expect(result.plan.attempts.length).toBe(1);
    expect(result.plan.attempts[0]?.outcome).toBe("accepted");
    expect(result.plan.attempts[0]?.acceptedFields).toEqual(
      expect.arrayContaining(["commands", "runtime", "probes"])
    );
    expect(result.plan.attempts[0]?.requestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.plan.attempts[0]?.responseSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.plan.attempts[0]?.usage).toEqual({ inputTokens: 120, outputTokens: 40 });
    expect(result.plan.endpointHost).toBe(`127.0.0.1:${new URL(server.url).port}`);
    expect(result.plan.acceptedConfigSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.config?.runtime.command).toEqual(["node", "server.js"]);
    expect(result.config?.configSources).toContain("ai:config-plan");
    expect(result.config?.secrets).toEqual({});
    expect(server.requests.length).toBe(1);
    expect(server.requests[0]?.headers.authorization).toBe("Bearer test-secret-key-value");
    expect(server.requests[0]?.body).not.toContain("test-secret-key-value");
    expect(server.requests[0]?.body).not.toContain(repo);
    const audit = serializeAIConfigAudit(result.plan);
    expect(audit).toContain("relink.ai-audit.v1");
    expect(audit).not.toContain("test-secret-key-value");
  });

  test("rejects assertions/expected-status/normalization proposals and retries", async () => {
    const { repo, baseConfig } = nodeFixture();
    const invalid = {
      ...VALID_PROPOSAL,
      probes: [
        {
          name: "unsafe-oracle",
          method: "GET",
          path: "/health",
          expectedStatus: 200,
          assertions: [{ type: "status", equals: 200 }],
          normalize: { jsonPaths: ["$.timestamp"] },
        },
      ],
    };
    const server = await startMockServer([
      modelResponse(invalid, ["Trying to define status expectation"]),
      modelResponse(VALID_PROPOSAL, ["Removed forbidden oracle fields and proposed read-only GET probe"]),
    ]);
    const profile = discoverRepository({ repo, project: ".", ecosystem: "node" });
    const result = await planConfigWithAI({
      profile,
      baseConfig,
      endpoint: server.url,
      model: "local-test-model",
      maxAttempts: 3,
    });

    expect(result.plan.status).toBe("ACCEPTED");
    expect(result.plan.attempts.length).toBe(2);
    expect(result.plan.attempts[0]?.outcome).toBe("rejected");
    expect(result.plan.attempts[0]?.validationErrors.join(" ")).toContain("not allowed");
    expect(result.plan.attempts[1]?.outcome).toBe("accepted");
    const retryPayload = JSON.parse(
      JSON.parse(server.requests[1]!.body).messages[1].content
    ) as { previousValidationErrors?: string[] };
    expect(retryPayload.previousValidationErrors?.length).toBeGreaterThan(0);
  });

  test("rejects secret references and never sends secret values to the model", async () => {
    const { repo, baseConfig } = nodeFixture();
    const secretProposal = {
      ...VALID_PROPOSAL,
      runtime: {
        ...VALID_PROPOSAL.runtime,
        env: { API_TOKEN: "${secret:API_TOKEN}" },
      },
    };
    const server = await startMockServer([modelResponse(secretProposal)]);
    const profile = discoverRepository({ repo, project: ".", ecosystem: "node" });
    const result = await planConfigWithAI({
      profile,
      baseConfig,
      endpoint: server.url,
      model: "local-test-model",
      maxAttempts: 1,
      apiKey: "host-secret-should-not-leak",
    });

    expect(result.plan.status).toBe("REJECTED");
    expect(result.config).toBeUndefined();
    expect(result.plan.attempts[0]?.outcome).toBe("rejected");
    expect(result.plan.error).toContain("secret");
    expect(server.requests[0]?.body).not.toContain("host-secret-should-not-leak");
    expect(server.requests[0]?.body).not.toContain(repo);
  });

  test("reports an error without a request when the default endpoint has no API key", async () => {
    const { repo, baseConfig } = nodeFixture();
    const profile = discoverRepository({ repo, project: ".", ecosystem: "node" });
    const result = await planConfigWithAI({
      profile,
      baseConfig,
      hostEnv: {},
      maxAttempts: 1,
    });

    expect(result.plan.status).toBe("ERROR");
    expect(result.plan.attempts.length).toBe(0);
    expect(result.plan.error).toContain("RELINK_AI_API_KEY");
    expect(result.config).toBeUndefined();
  });

  test("accepted configuration can run a real local smoke preflight with live probe", async () => {
    const { repo, baseConfig } = nodeFixture();
    const server = await startMockServer([modelResponse(VALID_PROPOSAL)]);
    const profile = discoverRepository({ repo, project: ".", ecosystem: "node" });
    const planned = await planConfigWithAI({
      profile,
      baseConfig,
      endpoint: server.url,
      model: "local-test-model",
    });
    expect(planned.config).toBeDefined();
    const smoke = await runSmokeVerification({
      config: planned.config!,
      aiPlan: planned.plan,
    });
    expect(smoke.status).toBe("PASS");
    expect(smoke.probes.length).toBeGreaterThan(0);
    expect(smoke.probes[0]?.httpStatus).toBe(200);
    expect(smoke.aiPlan?.status).toBe("ACCEPTED");
    const report = formatSmokeReport(smoke);
    expect(report).toContain("AI configuration plan (opt-in)");
    expect(report).toContain("local-test-model");
  });

 	test("CLI --smoke --ai-config runs discovery planning and writes audit artifacts", async () => {
    const { repo } = nodeFixture();
    const server = await startMockServer([modelResponse(VALID_PROPOSAL)]);
    const outDir = tempDir("relink-ai-cli-out-");
    const cli = path.resolve("src/cli.ts");
    const execFileAsync = promisify(execFile);
    const result = await execFileAsync(
      process.execPath,
      [
        "run",
        cli,
        "--smoke",
        "--ai-config",
        "--repo",
        repo,
        "--base",
        "main",
        "--candidate",
        "main",
        "--executor",
        "local",
        "--ai-endpoint",
        server.url,
        "--ai-model",
        "local-test-model",
        "--ai-log",
        path.join(outDir, "ai-audit.json"),
        "--json",
        path.join(outDir, "smoke.json"),
        "--out",
        path.join(outDir, "smoke.md"),
      ],
      { cwd: repo, env: { ...process.env, RELINK_AI_API_KEY: "test-cli-key" } }
    );
    expect(result.stdout).toContain("Smoke status: PASS");
    const smoke = JSON.parse(fs.readFileSync(path.join(outDir, "smoke.json"), "utf8")) as {
      status: string;
      aiPlan?: { status: string };
    };
    expect(smoke.status).toBe("PASS");
    expect(smoke.aiPlan?.status).toBe("ACCEPTED");
    const audit = JSON.parse(fs.readFileSync(path.join(outDir, "ai-audit.json"), "utf8")) as {
      schemaVersion: string;
      plan: { status: string };
    };
    expect(audit.schemaVersion).toBe("relink.ai-audit.v1");
    expect(audit.plan.status).toBe("ACCEPTED");
    expect(JSON.stringify(audit)).not.toContain("test-cli-key");
  });

 	test("CLI --smoke --ai-config repairs a failed smoke check from diagnostics", async () => {
    const { repo } = nodeFixture();
    const configPath = writeConfig(path.join(repo, "relink.config.json"), {
      version: 1,
      repo: ".",
      project: ".",
      ecosystem: "node",
      base: "main",
      candidate: "main",
      commands: { install: [], test: ["node", "--test"] },
      runtime: {
        command: ["node", "missing-server.js"],
        portEnv: "PORT",
        readyPath: "/health",
        readiness: { type: "http", path: "/health" },
        startupTimeoutMs: 1000,
        probeTimeoutMs: 1000,
      },
      probes: [{ name: "health", method: "GET", path: "/health" }],
      verification: { requireBuild: false, requireTests: false, requireRuntimeProbes: true },
      execution: { mode: "local", network: "none" },
    });
    const server = await startMockServer([modelResponse(VALID_PROPOSAL)]);
    const outDir = tempDir("relink-ai-repair-out-");
    const cli = path.resolve("src/cli.ts");
    const execFileAsync = promisify(execFile);
    const result = await execFileAsync(
      process.execPath,
      [
        "run",
        cli,
        "--smoke",
        "--ai-config",
        "--config",
        configPath,
        "--ai-endpoint",
        server.url,
        "--ai-model",
        "local-test-model",
        "--ai-log",
        path.join(outDir, "ai-audit.json"),
        "--json",
        path.join(outDir, "smoke.json"),
        "--out",
        path.join(outDir, "smoke.md"),
      ],
      { cwd: repo, env: { ...process.env, RELINK_AI_API_KEY: "test-cli-key" } }
    );
    expect(result.stdout).toContain("Smoke status: PASS");
    const smoke = JSON.parse(fs.readFileSync(path.join(outDir, "smoke.json"), "utf8")) as {
      status: string;
      aiPlan?: { status: string; attempts: Array<{ stage: string }> };
    };
    expect(smoke.status).toBe("PASS");
    expect(smoke.aiPlan?.status).toBe("ACCEPTED");
    expect(smoke.aiPlan?.attempts.some((attempt) => attempt.stage === "smoke-repair")).toBe(true);
    const audit = JSON.parse(fs.readFileSync(path.join(outDir, "ai-audit.json"), "utf8")) as {
      plan: { attempts: Array<{ stage: string; outcome: string }> };
    };
    expect(audit.plan.attempts.some((attempt) => attempt.stage === "smoke-repair" && attempt.outcome === "accepted")).toBe(true);
  });

  test("parses CLI AI planning flags and requires valid combinations", () => {
    const opts = parseCliArgs([
      "--ai-config",
      "--ai-endpoint",
      "http://127.0.0.1:9999/v1/chat/completions",
      "--ai-model",
      "test-model",
      "--ai-log",
      "ai-log.json",
      "--smoke",
    ]);
    expect(opts.aiConfig).toBe(true);
    expect(opts.aiEndpoint).toBe("http://127.0.0.1:9999/v1/chat/completions");
    expect(opts.aiModel).toBe("test-model");
    expect(opts.aiLog).toBe("ai-log.json");
    expect(opts.smoke).toBe(true);
    expect(fs.existsSync(path.join(process.cwd(), "ai-log.json"))).toBe(false);
  });
});
