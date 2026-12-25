import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { loadConfig } from "../src/core/config.js";
import { buildAutoConfig, discoverRepository } from "../src/core/repo-discovery.js";
import { formatSmokeReport, runSmokeVerification } from "../src/core/smoke.js";
import {
  checkout,
  commitFiles,
  createBranch,
  initGitRepo,
  makeTempDir,
  removeDir,
  worktreeCount,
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

const packageJson = JSON.stringify(
  {
    name: "smoke-node",
    version: "1.0.0",
    main: "server.js",
    scripts: { start: "node server.js" },
  },
  null,
  2
);

function serverSource(status: number): string {
  return `const http = require("node:http");
const app = { get() {} };
app.get("/health", () => {});
app.get("/ready", () => {});
const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  if (req.url === "/ready") { res.writeHead(200); res.end("ready"); return; }
  if (req.url === "/health") { res.writeHead(${status}); res.end(${JSON.stringify(status === 200 ? "ok" : "broken")}); return; }
  res.writeHead(404); res.end("missing");
}).listen(port, "127.0.0.1");
`;
}

function makeConfig(repo: string, root: string, candidate: string) {
  const profile = discoverRepository({ repo });
  const discovered = buildAutoConfig(profile, {
    base: "main",
    candidate,
    repoValue: repo,
    executor: "local",
  });
  (discovered.config as Record<string, unknown>).execution = { mode: "local" };
  (discovered.config as Record<string, unknown>).outputs = {
    report: path.join(root, "report.md"),
    summary: path.join(root, "summary.json"),
    evidence: path.join(root, "evidence.json"),
    artifactsDir: path.join(root, "artifacts"),
  };
  return loadConfig({
    cli: {},
    configObject: discovered.config,
    configDir: repo,
    cwd: root,
  });
}

describe("cheap candidate smoke preflight", () => {
  test(
    "passes after install/build/start/readiness and one health probe, then cleans up",
    async () => {
      const root = tempDir("relink-smoke-pass-");
      const repo = path.join(root, "service");
      initGitRepo(
        repo,
        {
          "package.json": packageJson,
          "server.js": serverSource(200),
        },
        "baseline"
      );
      const config = makeConfig(repo, root, "main");
      const smoke = await runSmokeVerification({ config });
      expect(smoke.schemaVersion).toBe("relink.smoke.v1");
      expect(smoke.status).toBe("PASS");
      expect(smoke.candidateCommit).toMatch(/^[0-9a-f]{40}$/);
      expect(smoke.probes).toHaveLength(1);
      expect(smoke.probes[0].probe.path).toBe("/health");
      expect(smoke.probes[0].status).toBe("PASS");
      expect(smoke.phases.find((phase) => phase.name === "runtime")?.status).toBe("PASS");
      expect(smoke.phases.find((phase) => phase.name === "probe")?.status).toBe("PASS");
      expect(smoke.phases.find((phase) => phase.name === "cleanup")?.status).toBe("PASS");
      expect(smoke.diagnostics.some((diagnostic) => diagnostic.code === "SMOKE_PROBE_FAILED")).toBe(false);
      expect(worktreeCount(repo)).toBe(1);
      const report = formatSmokeReport(smoke);
      expect(report).toContain("# Relink smoke check");
      expect(report).toContain("**Status:** PASS");
    }
  );

  test(
    "fails on a candidate health probe and still cleans up the worktree",
    async () => {
      const root = tempDir("relink-smoke-fail-");
      const repo = path.join(root, "service");
      initGitRepo(
        repo,
        { "package.json": packageJson, "server.js": serverSource(200) },
        "baseline"
      );
      createBranch(repo, "broken");
      commitFiles(repo, { "server.js": serverSource(500) }, "candidate breaks health");
      checkout(repo, "main");
      const config = makeConfig(repo, root, "broken");
      config.runtime.startupTimeoutMs = 3000;
      config.runtime.readyPath = "/ready";
      config.runtime.readiness = { type: "http", path: "/ready" };
      const smoke = await runSmokeVerification({ config });
      expect(smoke.status).toBe("FAIL");
      expect(smoke.probes).toHaveLength(1);
      expect(smoke.probes[0].httpStatus).toBe(500);
      expect(smoke.probes[0].status).toBe("FAIL");
      expect(smoke.phases.find((phase) => phase.name === "runtime")?.status).toBe("PASS");
      expect(smoke.phases.find((phase) => phase.name === "probe")?.status).toBe("FAIL");
      expect(smoke.phases.find((phase) => phase.name === "cleanup")?.status).toBe("PASS");
      expect(smoke.diagnostics.some((diagnostic) => diagnostic.code === "SMOKE_PROBE_FAILED")).toBe(true);
      expect(worktreeCount(repo)).toBe(1);
    }
  );

  test("returns BLOCKED without creating a worktree when runtime or probes are missing", async () => {
    const root = tempDir("relink-smoke-blocked-");
    const repo = path.join(root, "service");
    initGitRepo(repo, { "package.json": packageJson }, "baseline");
    const config = loadConfig({
      cli: {},
      cwd: root,
      configDir: repo,
      configObject: {
        version: 1,
        repo: ".",
        project: ".",
        ecosystem: "node",
        base: "main",
        candidate: "main",
        commands: {},
        runtime: {},
        probes: [],
        outputs: {
          report: path.join(root, "report.md"),
          summary: path.join(root, "summary.json"),
          evidence: path.join(root, "evidence.json"),
          artifactsDir: path.join(root, "artifacts"),
        },
      },
    });
    const smoke = await runSmokeVerification({ config });
    expect(smoke.status).toBe("BLOCKED");
    expect(smoke.probes).toEqual([]);
    expect(smoke.diagnostics.map((diagnostic) => diagnostic.code)).toContain("SMOKE_RUNTIME_NOT_CONFIGURED");
    expect(worktreeCount(repo)).toBe(1);
  });
});
