import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, loadConfigs } from "../src/core/config.js";
import { runVerification } from "../src/core/engine.js";
import {
  checkout,
  commitFiles,
  createBranch,
  initGitRepo,
  makeTempDir,
  readJson,
  removeDir,
  worktreeCount,
  writeConfig,
} from "./helpers.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) removeDir(tempDirs.pop()!);
});

function tempDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

describe("monorepo / per-service configuration", () => {
  test("loads services and runs per-service setup, commands, runtime ports, probes and outputs", async () => {
    const root = tempDir("relink-monorepo-");
    const repo = path.join(root, "monorepo");
    initGitRepo(
      repo,
      {
        "services/web/package.json": JSON.stringify({
          name: "web",
          version: "1.0.0",
          type: "module",
          dependencies: { "invoice-format": "1.0.0" },
        }),
        "services/web/server.js": `import http from "node:http";
const port = Number(process.env.PORT ?? "0");
const server = http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200); res.end('{"ok":true}'); return; }
  if (req.url === "/api/format") { res.writeHead(200); res.end('{"ok":"node"}'); return; }
  res.writeHead(404); res.end("not found");
});
server.listen(port, "127.0.0.1");
`,
        "services/web/test/smoke.test.mjs": `import test from "node:test"; import assert from "node:assert/strict"; test("smoke", () => assert.ok(true));`,
        "services/web/.gitkeep": "",
        "services/api/requirements.txt": "invoice-format==1.0.0\n",
        "services/api/app.py": `import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/health":
            self.send_response(200); self.end_headers(); self.wfile.write(b'{"ok":true}'); return
        if self.path == "/api/format":
            self.send_response(200); self.end_headers(); self.wfile.write(b'{"ok":"python"}'); return
        self.send_response(404); self.end_headers(); self.wfile.write(b"not found")
    def log_message(self, *args):
        pass
if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", int(os.environ.get("PORT", "8000"))), Handler).serve_forever()
`,
        "services/api/tests/test_smoke.py": `import unittest\nclass Smoke(unittest.TestCase):\n    def test_smoke(self):\n        self.assertTrue(True)\n`,
      },
      "monorepo baseline"
    );
    createBranch(repo, "upgrade");
    commitFiles(
      repo,
      {
        "services/web/package.json": JSON.stringify({
          name: "web",
          version: "1.0.0",
          type: "module",
          dependencies: { "invoice-format": "2.0.0" },
        }),
        "services/api/requirements.txt": "invoice-format==2.0.0\n",
        "CHANGELOG.txt": "upgrade\n",
      },
      "upgrade dependencies"
    );
    checkout(repo, "main");

    const configPath = writeConfig(path.join(root, "relink.config.json"), {
      version: 1,
      repo: "monorepo",
      base: "main",
      candidate: "upgrade",
      execution: { mode: "local" },
      outputs: {
        report: "out/report.md",
        summary: "out/summary.json",
        evidence: "out/evidence.json",
        artifactsDir: "out/artifacts",
      },
      services: [
        {
          name: "web",
          project: "services/web",
          ecosystem: "node",
          commands: {
            install: [],
            setup: ["node", "-e", "require('node:fs').writeFileSync('service-setup.txt','web')"],
            build: ["node", "--check", "server.js"],
            test: ["node", "--test", "test/smoke.test.mjs"],
          },
          runtime: {
            command: ["node", "server.js"],
            readyPath: "/health",
            port: 4300,
            startupTimeoutMs: 5000,
            probeTimeoutMs: 2000,
          },
          probes: [
            { name: "health", method: "GET", path: "/health" },
            { name: "format", method: "GET", path: "/api/format" },
          ],
          verification: { requireRuntimeProbes: true },
        },
        {
          name: "api",
          project: "services/api",
          ecosystem: "python",
          commands: {
            install: [],
            setup: ["python3", "-c", "open('service-setup.txt','w').write('python')"],
            build: ["python3", "-m", "compileall", "-q", "."],
            test: ["python3", "-m", "unittest", "discover", "-s", "tests", "-v"],
          },
          runtime: {
            command: ["python3", "app.py"],
            readyPath: "/health",
            port: 4301,
            startupTimeoutMs: 5000,
            probeTimeoutMs: 2000,
          },
          probes: [
            { name: "health", method: "GET", path: "/health" },
            { name: "format", method: "GET", path: "/api/format" },
          ],
          verification: { requireRuntimeProbes: true },
        },
      ],
    });
    const configs = loadConfigs({ cli: { configPath }, cwd: root });
    expect(configs.map((config) => config.serviceName)).toEqual(["web", "api"]);

    const web = await runVerification({ config: configs[0], mode: "real" });
    const api = await runVerification({ config: configs[1], mode: "real" });
    expect(web.evidence.serviceName).toBe("web");
    expect(api.evidence.serviceName).toBe("api");
    expect(web.evidence.policy.decision).toBe("VERIFIED");
    expect(api.evidence.policy.decision).toBe("VERIFIED");
    expect(web.evidence.commands.some((command) => command.label === "node-setup")).toBe(true);
    expect(api.evidence.commands.some((command) => command.label === "python-setup")).toBe(true);
    expect(web.evidence.commands.find((command) => command.label === "node-setup")?.ref).toBe("baseline");
    expect(fs.existsSync(path.join(root, "out/report.web.md"))).toBe(true);
    expect(fs.existsSync(path.join(root, "out/report.api.md"))).toBe(true);
    const webEvidence = readJson<{ serviceName: string; policy: { decision: string } }>(path.join(root, "out/evidence.web.json"));
    expect(webEvidence.serviceName).toBe("web");
    expect(fs.existsSync(path.join(root, "out/artifacts/web"))).toBe(true);
    expect(fs.existsSync(path.join(root, "out/artifacts/api"))).toBe(true);
    expect(worktreeCount(repo)).toBe(1);
  }, 60_000);
});

describe("secret handling", () => {
  test("fails before creating worktrees when a referenced secret is missing", async () => {
    const root = tempDir("relink-secret-missing-");
    const repo = path.join(root, "repo");
    initGitRepo(repo, { "package.json": JSON.stringify({ name: "secret-app", version: "1.0.0" }) }, "baseline");
    createBranch(repo, "upgrade");
    commitFiles(repo, { "CHANGELOG.txt": "upgrade\n" }, "upgrade");
    checkout(repo, "main");
    const configPath = writeConfig(path.join(root, "config.json"), {
      version: 1,
      repo: "repo",
      project: ".",
      ecosystem: "node",
      base: "main",
      candidate: "upgrade",
      execution: { mode: "local" },
      secrets: { API_TOKEN: { fromEnv: "RELINK_NOT_SET_SECRET_FOR_TEST" } },
      runtime: {
        command: ["node", "server.js"],
        readyPath: "/health",
        env: { API_TOKEN: "${secret:API_TOKEN}" },
      },
      outputs: { report: "out/report.md", summary: "out/summary.json", evidence: "out/evidence.json", artifactsDir: "out/artifacts" },
    });
    const config = loadConfig({ cli: { configPath }, cwd: root });
    await expect(
      runVerification({ config, mode: "real", hostEnv: {} })
    ).rejects.toThrow(/required secret API_TOKEN is not set/);
    expect(worktreeCount(repo)).toBe(1);
  }, 60_000);

  test("redacts resolved secrets from local logs, evidence and reports", async () => {
    const root = tempDir("relink-secret-redact-");
    const repo = path.join(root, "repo");
    initGitRepo(
      repo,
      {
        "package.json": JSON.stringify({ name: "secret-app", version: "1.0.0", type: "module" }),
        "server.js": `import http from "node:http";
const token = process.env.API_TOKEN ?? "";
console.log("token=" + token);
const server = http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }
  res.writeHead(404); res.end(token ? "token-present" : "missing-token");
});
server.listen(Number(process.env.PORT ?? "0"), "127.0.0.1");
`,
        "test/smoke.test.mjs": `import test from "node:test"; import assert from "node:assert/strict"; test("smoke", () => assert.ok(true));`,
      },
      "baseline"
    );
    createBranch(repo, "upgrade");
    commitFiles(repo, { "CHANGELOG.txt": "upgrade\n" }, "upgrade");
    checkout(repo, "main");
    const token = "local-secret-token-1234567890";
    const configPath = writeConfig(path.join(root, "config.json"), {
      version: 1,
      repo: "repo",
      project: ".",
      ecosystem: "node",
      base: "main",
      candidate: "upgrade",
      execution: { mode: "local" },
      secrets: { API_TOKEN: { fromEnv: "RELINK_LOCAL_TEST_TOKEN" } },
      commands: { install: [], build: ["node", "--check", "server.js"], test: ["node", "--test", "test/smoke.test.mjs"] },
      runtime: {
        command: ["node", "server.js"],
        readyPath: "/health",
        startupTimeoutMs: 5000,
        probeTimeoutMs: 2000,
        env: { API_TOKEN: "${secret:API_TOKEN}" },
      },
      probes: [{ name: "health", method: "GET", path: "/health" }],
      verification: { requireRuntimeProbes: true },
      outputs: { report: "out/report.md", summary: "out/summary.json", evidence: "out/evidence.json", artifactsDir: "out/artifacts" },
    });
    const config = loadConfig({ cli: { configPath }, cwd: root });
    const result = await runVerification({
      config,
      mode: "real",
      hostEnv: { ...process.env, RELINK_LOCAL_TEST_TOKEN: token },
    });
    expect(result.evidence.policy.decision).toBe("VERIFIED");
    expect(result.evidence.config.runtime.env.API_TOKEN).toBe("${secret:API_TOKEN}");
    expect(JSON.stringify(result.evidence)).not.toContain(token);
    expect(result.reportMarkdown).not.toContain(token);
    for (const command of result.evidence.commands) {
      if (!command.logArtifact) continue;
      const log = fs.readFileSync(command.logArtifact, "utf8");
      expect(log).not.toContain(token);
      if (command.label.includes("runtime-start")) expect(log).toContain("[REDACTED]");
    }
  }, 60_000);
});

describe("pre-existing failures", () => {
  test("labels baseline failures separately and never attributes them to the candidate", async () => {
    const root = tempDir("relink-preexisting-");
    const repo = path.join(root, "repo");
    initGitRepo(
      repo,
      {
        "package.json": JSON.stringify({ name: "preexisting-app", version: "1.0.0", type: "module" }),
        "server.js": `import http from "node:http";
const server = http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }
  res.writeHead(404); res.end("not found");
});
server.listen(Number(process.env.PORT ?? "0"), "127.0.0.1");
`,
        "test/broken.test.mjs": `import test from "node:test"; import assert from "node:assert/strict"; test("pre-existing failing test", () => assert.equal(1, 2));`,
      },
      "baseline"
    );
    createBranch(repo, "upgrade");
    commitFiles(repo, { "package.json": JSON.stringify({ name: "preexisting-app", version: "2.0.0", type: "module" }) }, "upgrade");
    checkout(repo, "main");
    const configPath = writeConfig(path.join(root, "config.json"), {
      version: 1,
      repo: "repo",
      project: ".",
      ecosystem: "node",
      base: "main",
      candidate: "upgrade",
      execution: { mode: "local" },
      commands: {
        install: [],
        build: ["node", "--check", "server.js"],
        test: ["node", "--test", "test/broken.test.mjs"],
      },
      runtime: { command: ["node", "server.js"], readyPath: "/health", startupTimeoutMs: 5000, probeTimeoutMs: 2000 },
      probes: [{ name: "health", method: "GET", path: "/health" }],
      verification: { requireRuntimeProbes: true },
      outputs: { report: "out/report.md", summary: "out/summary.json", evidence: "out/evidence.json", artifactsDir: "out/artifacts" },
    });
    const config = loadConfig({ cli: { configPath }, cwd: root });
    const result = await runVerification({ config, mode: "real" });
    expect(result.evidence.regressions).toHaveLength(0);
    expect(result.evidence.policy.decision).not.toBe("REGRESSION");
    expect(result.evidence.policy.decision).not.toBe("VERIFIED");
    expect(result.evidence.preExistingFailures.length).toBeGreaterThan(0);
    expect(result.evidence.tests.find((entry) => entry.ref === "baseline")?.status).toBe("FAIL");
    expect(result.evidence.tests.find((entry) => entry.ref === "candidate")?.status).toBe("FAIL");
  }, 60_000);
});

describe("runtime preStart commands", () => {
  test("runs migration/seed commands before app startup and reports failures", async () => {
    const root = tempDir("relink-prestart-");
    const repo = path.join(root, "repo");
    initGitRepo(
      repo,
      {
        "package.json": JSON.stringify({ name: "prestart-app", version: "1.0.0", type: "module" }),
        "server.js": `import fs from "node:fs";
import http from "node:http";
const server = http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }
  if (req.url === "/seeded") {
    try { res.writeHead(200); res.end(fs.readFileSync("seeded.txt", "utf8").trim()); }
    catch { res.writeHead(500); res.end("not seeded"); }
    return;
  }
  res.writeHead(404); res.end("not found");
});
server.listen(Number(process.env.PORT ?? "0"), "127.0.0.1");
`,
        "test/smoke.test.mjs": `import test from "node:test"; import assert from "node:assert/strict"; test("smoke", () => assert.ok(true));`,
      },
      "baseline"
    );
    createBranch(repo, "upgrade");
    commitFiles(repo, { "CHANGELOG.txt": "upgrade\n" }, "upgrade");
    checkout(repo, "main");

    const base = {
      version: 1,
      repo: "repo",
      project: ".",
      ecosystem: "node",
      base: "main",
      candidate: "upgrade",
      execution: { mode: "local" as const },
      commands: {
        install: [],
        build: ["node", "--check", "server.js"],
        test: ["node", "--test", "test/smoke.test.mjs"],
      },
      probes: [
        { name: "health", method: "GET", path: "/health" },
        { name: "seeded", method: "GET", path: "/seeded" },
      ],
      verification: { requireRuntimeProbes: true },
      outputs: {
        report: "out/report.md",
        summary: "out/summary.json",
        evidence: "out/evidence.json",
        artifactsDir: "out/artifacts",
      },
    };

    const successConfig = loadConfig({
      cli: {
        configPath: writeConfig(path.join(root, "success.json"), {
          ...base,
          runtime: {
            command: ["node", "server.js"],
            readyPath: "/health",
            startupTimeoutMs: 5000,
            probeTimeoutMs: 2000,
            preStart: [["node", "-e", "require('node:fs').writeFileSync('seeded.txt','seeded')"]],
          },
        }),
      },
      cwd: root,
    });
    const success = await runVerification({ config: successConfig, mode: "real" });
    expect(success.evidence.policy.decision).toBe("VERIFIED");
    expect(success.evidence.commands.filter((command) => command.label === "runtime-pre-start-1")).toHaveLength(2);
    expect(success.evidence.probes.some((probe) => probe.probe.name === "seeded" && probe.status === "PASS")).toBe(true);
    expect(success.evidence.plan?.services.startupRequirements.join(" ")).toContain("preStart commands");

    const failingConfig = loadConfig({
      cli: {
        configPath: writeConfig(path.join(root, "failing.json"), {
          ...base,
          runtime: {
            command: ["node", "server.js"],
            readyPath: "/health",
            startupTimeoutMs: 5000,
            probeTimeoutMs: 2000,
            preStart: [["node", "-e", "process.exit(2)"]],
          },
        }),
      },
      cwd: root,
    });
    const failed = await runVerification({ config: failingConfig, mode: "real" });
    expect(failed.evidence.policy.decision).not.toBe("VERIFIED");
    expect(failed.evidence.policy.failureReasons?.some((reason) => reason.code === "APPLICATION_FAILED_TO_START")).toBe(true);
  }, 60_000);
});

describe("runtime data lifecycle", () => {
  test("runs migration and seed commands per ref and detects candidate-only migration failure", async () => {
    const root = tempDir("relink-data-lifecycle-");
    const repo = path.join(root, "repo");
    initGitRepo(
      repo,
      {
        "package.json": JSON.stringify({ name: "data-app", version: "1.0.0", type: "module" }),
        "server.js": `import fs from "node:fs";
import http from "node:http";
const server = http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }
  if (req.url === "/seeded") {
    try { res.writeHead(200); res.end(fs.readFileSync("seeded.txt", "utf8").trim()); }
    catch { res.writeHead(500); res.end("not seeded"); }
    return;
  }
  res.writeHead(404); res.end("not found");
});
server.listen(Number(process.env.PORT ?? "0"), "127.0.0.1");
`,
        "migrate.js": `import fs from "node:fs";
if (fs.existsSync("candidate-only.txt")) { console.error("migration failed"); process.exit(2); }
fs.writeFileSync("migrated.txt", "migrated");
`,
        "seed.js": `import fs from "node:fs";
if (!fs.existsSync("migrated.txt")) process.exit(3);
fs.writeFileSync("seeded.txt", "seeded");
`,
        "test/smoke.test.mjs": `import test from "node:test"; import assert from "node:assert/strict"; test("smoke", () => assert.ok(true));`,
      },
      "baseline"
    );
    createBranch(repo, "upgrade-ok");
    commitFiles(repo, { "package.json": JSON.stringify({ name: "data-app", version: "1.0.1", type: "module" }) }, "upgrade ok");
    createBranch(repo, "upgrade-broken");
    commitFiles(repo, { "candidate-only.txt": "break migration\n", "package.json": JSON.stringify({ name: "data-app", version: "1.0.2", type: "module" }) }, "upgrade broken");
    checkout(repo, "main");

    const base = {
      version: 1,
      repo: "repo",
      project: ".",
      ecosystem: "node",
      base: "main",
      execution: { mode: "local" as const },
      commands: {
        install: [],
        build: ["node", "--check", "server.js"],
        test: ["node", "--test", "test/smoke.test.mjs"],
      },
      probes: [
        { name: "health", method: "GET", path: "/health" },
        { name: "seeded", method: "GET", path: "/seeded" },
      ],
      verification: { requireRuntimeProbes: true },
      outputs: {
        report: "out/report.md",
        summary: "out/summary.json",
        evidence: "out/evidence.json",
        artifactsDir: "out/artifacts",
      },
    };

    const okConfig = loadConfig({
      cli: {
        configPath: writeConfig(path.join(root, "ok.json"), {
          ...base,
          candidate: "upgrade-ok",
          runtime: {
            command: ["node", "server.js"],
            readyPath: "/health",
            startupTimeoutMs: 5000,
            probeTimeoutMs: 2000,
            data: {
              reset: "per-ref",
              migrate: [["node", "migrate.js"]],
              seed: [["node", "seed.js"]],
            },
          },
        }),
      },
      cwd: root,
    });
    const okResult = await runVerification({ config: okConfig, mode: "real" });
    expect(okResult.evidence.policy.decision).toBe("VERIFIED");
    expect(okResult.evidence.commands.filter((command) => command.label === "runtime-migrate-1")).toHaveLength(2);
    expect(okResult.evidence.commands.filter((command) => command.label === "runtime-seed-1")).toHaveLength(2);
    expect(okResult.evidence.probes.some((probe) => probe.probe.name === "seeded" && probe.status === "PASS")).toBe(true);
    expect(okResult.evidence.plan?.services.data?.reset).toBe("per-ref");
    expect(okResult.evidence.plan?.services.startupRequirements.join(" ")).toContain("data lifecycle: reset=per-ref");

    const brokenConfig = loadConfig({
      cli: {
        configPath: writeConfig(path.join(root, "broken.json"), {
          ...base,
          candidate: "upgrade-broken",
          runtime: {
            command: ["node", "server.js"],
            readyPath: "/health",
            startupTimeoutMs: 5000,
            probeTimeoutMs: 2000,
            data: {
              reset: "per-ref",
              migrate: [["node", "migrate.js"]],
              seed: [["node", "seed.js"]],
            },
          },
        }),
      },
      cwd: root,
    });
    const brokenResult = await runVerification({ config: brokenConfig, mode: "real" });
    expect(brokenResult.evidence.policy.decision).toBe("REGRESSION");
    expect(brokenResult.evidence.policy.failureReasons?.some((reason) => reason.code === "MIGRATION_COMMAND_FAILED")).toBe(true);
    expect(brokenResult.evidence.probes.filter((probe) => probe.ref === "candidate").every((probe) => probe.status === "UNVERIFIED")).toBe(true);

    const alwaysFailConfig = loadConfig({
      cli: {
        configPath: writeConfig(path.join(root, "always-fail.json"), {
          ...base,
          candidate: "upgrade-ok",
          runtime: {
            command: ["node", "server.js"],
            readyPath: "/health",
            startupTimeoutMs: 5000,
            probeTimeoutMs: 2000,
            data: {
              reset: "per-ref",
              migrate: [["node", "-e", "process.exit(2)"]],
            },
          },
        }),
      },
      cwd: root,
    });
    const alwaysFailResult = await runVerification({ config: alwaysFailConfig, mode: "real" });
    expect(alwaysFailResult.evidence.policy.decision).not.toBe("REGRESSION");
    expect(alwaysFailResult.evidence.policy.decision).not.toBe("VERIFIED");
    expect(alwaysFailResult.evidence.policy.failureReasons?.some((reason) => reason.code === "MIGRATION_COMMAND_FAILED")).toBe(true);

    const seedFailConfig = loadConfig({
      cli: {
        configPath: writeConfig(path.join(root, "seed-fail.json"), {
          ...base,
          candidate: "upgrade-ok",
          runtime: {
            command: ["node", "server.js"],
            readyPath: "/health",
            startupTimeoutMs: 5000,
            probeTimeoutMs: 2000,
            data: {
              reset: "per-ref",
              migrate: [["node", "migrate.js"]],
              seed: [["node", "-e", "process.exit(2)"]],
            },
          },
        }),
      },
      cwd: root,
    });
    const seedFailResult = await runVerification({ config: seedFailConfig, mode: "real" });
    expect(seedFailResult.evidence.policy.decision).not.toBe("REGRESSION");
    expect(seedFailResult.evidence.policy.decision).not.toBe("VERIFIED");
    expect(seedFailResult.evidence.policy.failureReasons?.some((reason) => reason.code === "SEED_COMMAND_FAILED")).toBe(true);
  }, 90_000);

  test("gives baseline and candidate isolated database data directories and cleans them up", async () => {
    const root = tempDir("relink-data-isolation-");
    const repo = path.join(root, "repo");
    initGitRepo(
      repo,
      {
        "package.json": JSON.stringify({ name: "isolation-app", version: "1.0.0", type: "module" }),
        "dep.js": `import fs from "node:fs";
import net from "node:net";
const dataDir = process.env.RELINK_PGDATA;
if (dataDir) fs.mkdirSync(dataDir, { recursive: true });
console.log("DATA_DIR=" + dataDir);
net.createServer((socket) => socket.end()).listen(Number(process.env.DEP_PORT), "127.0.0.1");
`,
        "server.js": `import http from "node:http";
const server = http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }
  res.writeHead(404); res.end();
});
server.listen(Number(process.env.PORT ?? "0"), "127.0.0.1");
`,
        "test/smoke.test.mjs": `import test from "node:test"; import assert from "node:assert/strict"; test("smoke", () => assert.ok(true));`,
      },
      "baseline"
    );
    createBranch(repo, "upgrade");
    commitFiles(repo, { "package.json": JSON.stringify({ name: "isolation-app", version: "1.0.1", type: "module" }) }, "upgrade");
    checkout(repo, "main");

    const configPath = writeConfig(path.join(root, "config.json"), {
      version: 1,
      repo: "repo",
      project: ".",
      ecosystem: "node",
      base: "main",
      candidate: "upgrade",
      execution: { mode: "local" },
      commands: { install: [], build: ["node", "--check", "server.js"], test: ["node", "--test", "test/smoke.test.mjs"] },
      runtime: {
        command: ["node", "server.js"],
        readyPath: "/health",
        startupTimeoutMs: 5000,
        probeTimeoutMs: 2000,
        dependencies: [
          { name: "postgres", command: ["node", "dep.js"], portEnv: "DEP_PORT", readiness: { type: "tcp" }, startupTimeoutMs: 5000 },
        ],
      },
      probes: [{ name: "health", method: "GET", path: "/health" }],
      verification: { requireRuntimeProbes: true },
      outputs: { report: "out/report.md", summary: "out/summary.json", evidence: "out/evidence.json", artifactsDir: "out/artifacts" },
    });
    const config = loadConfig({ cli: { configPath }, cwd: root });
    const result = await runVerification({ config, mode: "real" });
    expect(result.evidence.policy.decision).toBe("VERIFIED");

    const depCommands = result.evidence.commands.filter((command) => command.label === "runtime-dependency-postgres");
    expect(depCommands).toHaveLength(2);
    const dataDirs = depCommands.map((command) => {
      expect(command.logArtifact).toBeDefined();
      const log = fs.readFileSync(command.logArtifact!, "utf8");
      const pathMatch = /DATA_DIR=(\S+)/.exec(log);
      expect(pathMatch).not.toBeNull();
      return pathMatch![1];
    });
    expect(new Set(dataDirs).size).toBe(2);
    for (const dir of dataDirs) expect(fs.existsSync(dir)).toBe(false);
  }, 60_000);

  test("shared data mode keeps baseline seed state for candidate and cleans up after the run", async () => {
    const root = tempDir("relink-data-shared-");
    const repo = path.join(root, "repo");
    const seedFile = path.join(root, "seed-state.txt");
    initGitRepo(
      repo,
      {
        "package.json": JSON.stringify({ name: "shared-data-app", version: "1.0.0", type: "module" }),
        "dep.js": `import fs from "node:fs";
import path from "node:path";
import net from "node:net";
const dir = process.env.RELINK_PGDATA;
fs.mkdirSync(dir, { recursive: true });
const marker = path.join(dir, "dep-state.txt");
const existed = fs.existsSync(marker);
if (!existed) fs.writeFileSync(marker, "baseline\\n");
console.log("DATA_DIR=" + dir);
console.log("DEP_STATE=" + (existed ? "REUSED" : "FRESH"));
net.createServer((socket) => socket.end()).listen(Number(process.env.DEP_PORT), "127.0.0.1");
`,
        "migrate.js": `console.log("MIGRATE");\n`,
        "seed.js": `import fs from "node:fs";\nfs.writeFileSync(process.env.SHARED_SEED_FILE, "seeded-by-baseline");\n`,
        "server.js": `import fs from "node:fs";
import http from "node:http";
const server = http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }
  if (req.url === "/seeded") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(fs.existsSync(process.env.SHARED_SEED_FILE) ? fs.readFileSync(process.env.SHARED_SEED_FILE, "utf8") : "missing");
    return;
  }
  res.writeHead(404); res.end();
});
server.listen(Number(process.env.PORT ?? "0"), "127.0.0.1");
`,
        "test/smoke.test.mjs": `import test from "node:test"; import assert from "node:assert/strict"; test("smoke", () => assert.ok(true));`,
      },
      "baseline"
    );
    createBranch(repo, "upgrade");
    commitFiles(repo, { "package.json": JSON.stringify({ name: "shared-data-app", version: "1.0.1", type: "module" }) }, "upgrade");
    checkout(repo, "main");

    const configPath = writeConfig(path.join(root, "config.json"), {
      version: 1,
      repo: "repo",
      project: ".",
      ecosystem: "node",
      base: "main",
      candidate: "upgrade",
      execution: { mode: "local" },
      commands: { install: [], build: ["node", "--check", "server.js"], test: ["node", "--test", "test/smoke.test.mjs"] },
      runtime: {
        command: ["node", "server.js"],
        readyPath: "/health",
        startupTimeoutMs: 5000,
        probeTimeoutMs: 2000,
        env: { SHARED_SEED_FILE: seedFile },
        dependencies: [
          { name: "postgres", command: ["node", "dep.js"], portEnv: "DEP_PORT", readiness: { type: "tcp" }, startupTimeoutMs: 5000 },
        ],
        data: {
          reset: "shared",
          migrate: [["node", "migrate.js"]],
          seed: [["node", "seed.js"]],
        },
      },
      probes: [
        { name: "health", method: "GET", path: "/health" },
        { name: "seeded", method: "GET", path: "/seeded", assertions: [{ type: "status", equals: 200 }] },
      ],
      verification: { requireRuntimeProbes: true },
      outputs: { report: "out/report.md", summary: "out/summary.json", evidence: "out/evidence.json", artifactsDir: "out/artifacts" },
    });
    const config = loadConfig({ cli: { configPath }, cwd: root });
    const result = await runVerification({ config, mode: "real" });
    expect(result.evidence.policy.decision).toBe("VERIFIED");
    expect(result.evidence.commands.filter((command) => command.label === "runtime-migrate-1")).toHaveLength(2);
    expect(result.evidence.commands.filter((command) => command.label === "runtime-seed-1")).toHaveLength(1);
    const depCommands = result.evidence.commands.filter((command) => command.label === "runtime-dependency-postgres");
    expect(depCommands).toHaveLength(2);
    const logs = depCommands.map((command) => fs.readFileSync(command.logArtifact!, "utf8"));
    const dataDirs = logs.map((log) => /DATA_DIR=(\S+)/.exec(log)![1]);
    expect(new Set(dataDirs).size).toBe(1);
    expect(logs[0]).toContain("DEP_STATE=FRESH");
    expect(logs[1]).toContain("DEP_STATE=REUSED");
    expect(fs.existsSync(dataDirs[0])).toBe(false);
    expect(fs.existsSync(seedFile)).toBe(true);
  }, 60_000);
});

describe("auth fixtures and external services", () => {
  test("authenticates protected probes and redacts tokens and credentials from evidence", async () => {
    const root = tempDir("relink-auth-");
    const repo = path.join(root, "repo");
    const server = `import http from "node:http";
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }
    if (req.url === "/api/login" && req.method === "POST") {
      const parsed = JSON.parse(body || "{}");
      if (parsed.email === process.env.TEST_USER_EMAIL && parsed.password === process.env.TEST_USER_PASSWORD) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ token: "issued-token-123" }));
        return;
      }
      res.writeHead(401); res.end("unauthorized"); return;
    }
    if (req.url === "/api/me") {
      if (req.headers.authorization === "Bearer issued-token-123") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ user: "test@example.com" }));
        return;
      }
      res.writeHead(401); res.end("unauthorized"); return;
    }
    res.writeHead(404); res.end("not found");
  });
});
server.listen(Number(process.env.PORT ?? "0"), "127.0.0.1");
`;
    initGitRepo(
      repo,
      {
        "package.json": JSON.stringify({ name: "auth-app", version: "1.0.0", type: "module" }),
        "server.js": server,
        "test/smoke.test.mjs": `import test from "node:test"; import assert from "node:assert/strict"; test("smoke", () => assert.ok(true));`,
      },
      "baseline"
    );
    createBranch(repo, "upgrade-auth-ok");
    commitFiles(repo, { "package.json": JSON.stringify({ name: "auth-app", version: "1.0.1", type: "module" }) }, "upgrade ok");
    createBranch(repo, "upgrade-auth-broken");
    commitFiles(
      repo,
      {
        "server.js": server.replace(
          "if (parsed.email === process.env.TEST_USER_EMAIL && parsed.password === process.env.TEST_USER_PASSWORD) {",
          "if (false) {"
        ),
        "package.json": JSON.stringify({ name: "auth-app", version: "1.0.2", type: "module" }),
      },
      "break login"
    );
    checkout(repo, "main");

    const base = {
      version: 1,
      repo: "repo",
      project: ".",
      ecosystem: "node",
      base: "main",
      execution: { mode: "local" as const },
      commands: { install: [], build: ["node", "--check", "server.js"], test: ["node", "--test", "test/smoke.test.mjs"] },
      secrets: {
        TEST_USER_EMAIL: { fromEnv: "RELINK_TEST_EMAIL" },
        TEST_USER_PASSWORD: { fromEnv: "RELINK_TEST_PASSWORD" },
      },
      auth: {
        default: {
          login: {
            method: "POST",
            path: "/api/login",
            headers: { "content-type": "application/json" },
            body: '{"email":"${secret:TEST_USER_EMAIL}","password":"${secret:TEST_USER_PASSWORD}"}',
            tokenPath: "$.token",
          },
        },
      },
      runtime: {
        command: ["node", "server.js"],
        readyPath: "/health",
        startupTimeoutMs: 5000,
        probeTimeoutMs: 2000,
        env: {
          TEST_USER_EMAIL: "${secret:TEST_USER_EMAIL}",
          TEST_USER_PASSWORD: "${secret:TEST_USER_PASSWORD}",
        },
      },
      probes: [
        { name: "health", method: "GET", path: "/health" },
        { name: "me", method: "GET", path: "/api/me", auth: "default" },
      ],
      verification: { requireRuntimeProbes: true },
      outputs: { report: "out/report.md", summary: "out/summary.json", evidence: "out/evidence.json", artifactsDir: "out/artifacts" },
    };
    const hostEnv = {
      RELINK_TEST_EMAIL: "test@example.com",
      RELINK_TEST_PASSWORD: "test-password",
    };

    const okConfig = loadConfig({
      cli: {
        configPath: writeConfig(path.join(root, "ok.json"), { ...base, candidate: "upgrade-auth-ok" }),
      },
      cwd: root,
    });
    const okResult = await runVerification({ config: okConfig, mode: "real", hostEnv });
    expect(okResult.evidence.policy.decision).toBe("VERIFIED");
    expect(okResult.evidence.authFixtures?.map((fixture) => `${fixture.ref}:${fixture.name}:${fixture.status}`)).toEqual([
      "baseline:default:PASS",
      "candidate:default:PASS",
    ]);
    expect(okResult.evidence.probes.some((probe) => probe.probe.name === "me" && probe.status === "PASS")).toBe(true);
    const persisted = `${JSON.stringify(okResult.evidence)}\n${okResult.reportMarkdown}`;
    expect(persisted).not.toContain("issued-token-123");
    expect(persisted).not.toContain("test-password");

    const brokenConfig = loadConfig({
      cli: {
        configPath: writeConfig(path.join(root, "broken.json"), { ...base, candidate: "upgrade-auth-broken" }),
      },
      cwd: root,
    });
    const brokenResult = await runVerification({ config: brokenConfig, mode: "real", hostEnv });
    expect(brokenResult.evidence.policy.decision).toBe("REGRESSION");
    expect(brokenResult.evidence.authFixtures?.some((fixture) => fixture.ref === "candidate" && fixture.status === "FAIL")).toBe(true);
    expect(brokenResult.evidence.policy.failureReasons?.some((reason) => reason.code === "AUTH_FIXTURE_FAILED")).toBe(true);
    expect(
      brokenResult.evidence.probes
        .filter((probe) => probe.ref === "candidate" && probe.probe.name === "me")
        .every((probe) => probe.status === "UNVERIFIED")
    ).toBe(true);
  }, 90_000);

  test("blocks user-required external services before creating worktrees", async () => {
    const root = tempDir("relink-external-preflight-");
    const repo = path.join(root, "repo");
    initGitRepo(
      repo,
      {
        "package.json": JSON.stringify({ name: "external-app", version: "1.0.0", type: "module" }),
        "server.js": `import http from "node:http";\nhttp.createServer((req, res) => { res.writeHead(200); res.end("ok"); }).listen(Number(process.env.PORT ?? "0"), "127.0.0.1");\n`,
      },
      "baseline"
    );
    createBranch(repo, "upgrade");
    commitFiles(repo, { "package.json": JSON.stringify({ name: "external-app", version: "1.0.1", type: "module" }) }, "upgrade");
    checkout(repo, "main");
    const configPath = writeConfig(path.join(root, "config.json"), {
      version: 1,
      repo: "repo",
      project: ".",
      ecosystem: "node",
      base: "main",
      candidate: "upgrade",
      execution: { mode: "local" },
      externalServices: [{ name: "stripe", requiredEnv: ["STRIPE_API_KEY"], mode: "user-required" }],
      commands: { install: [], build: ["node", "--check", "server.js"] },
      runtime: { command: ["node", "server.js"], readyPath: "/", port: 4317 },
      probes: [{ name: "health", method: "GET", path: "/" }],
      verification: { requireRuntimeProbes: true },
      outputs: { report: "out/report.md", summary: "out/summary.json", evidence: "out/evidence.json", artifactsDir: "out/artifacts" },
    });
    const config = loadConfig({ cli: { configPath }, cwd: root });
    await expect(runVerification({ config, mode: "real" })).rejects.toThrow(
      /external service stripe requires environment variables: STRIPE_API_KEY/
    );
    expect(worktreeCount(repo)).toBe(1);
  }, 60_000);
});
