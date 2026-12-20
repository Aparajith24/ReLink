import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/core/config.js";
import { createEphemeralDemoGitRepo } from "../src/core/demo.js";
import { runVerification } from "../src/core/engine.js";
import {
  checkout,
  commitFiles,
  createBranch,
  initGitRepo,
  makeTempDir,
  readJson,
  removeDir,
  runGit,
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

describe("Node/TypeScript Maven-free adapter", () => {
  test(
    "detects a candidate-only runtime regression while unit tests stay green",
    async () => {
      const root = tempDir("relink-node-");
      const repo = path.join(root, "node-service");
      initGitRepo(
        repo,
        {
          "package.json": JSON.stringify(
            {
              name: "node-service",
              version: "1.0.0",
              type: "module",
              dependencies: { "invoice-format": "1.0.0" },
            },
            null,
            2
          ),
          "server.js": `import http from "node:http";
const port = Number(process.env.PORT ?? "0");
const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
    return;
  }
  if (req.url === "/api/format") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"formatted":"invoice"}');
    return;
  }
  res.writeHead(404);
  res.end("not found");
});
server.listen(port, "127.0.0.1");
`,
          "test/service.test.mjs": `import test from "node:test";
import assert from "node:assert/strict";
test("arithmetic smoke", () => { assert.equal(1 + 1, 2); });
`,
        },
        "baseline node service"
      );

      createBranch(repo, "upgrade");
      commitFiles(
        repo,
        {
          "package.json": JSON.stringify(
            {
              name: "node-service",
              version: "1.0.0",
              type: "module",
              dependencies: { "invoice-format": "2.0.0" },
            },
            null,
            2
          ),
          "server.js": `import http from "node:http";
const port = Number(process.env.PORT ?? "0");
const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
    return;
  }
  if (req.url === "/api/format") {
    res.writeHead(500, { "content-type": "application/json" });
    res.end('{"error":"broken formatter"}');
    return;
  }
  res.writeHead(404);
  res.end("not found");
});
server.listen(port, "127.0.0.1");
`,
        },
        "upgrade invoice-format to 2.0.0 (simulated API break)"
      );
      checkout(repo, "main");

      const configPath = writeConfig(path.join(root, "relink.config.json"), {
        version: 1,
        repo: "node-service",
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
        outputs: {
          report: "report.md",
          summary: "summary.json",
          evidence: "evidence.json",
          artifactsDir: "artifacts",
        },
      });
      const config = loadConfig({ cli: { configPath }, cwd: root });
      const result = await runVerification({ config, mode: "real" });

      expect(result.evidence.policy.decision).toBe("REGRESSION");
      expect(result.evidence.regressions).toHaveLength(1);
      expect(result.evidence.regressions[0].kind).toBe("runtime-probe");
      expect(result.evidence.regressions[0].probe).toBe("format");
      expect(
        result.evidence.dependencyChanges.some(
          (change) =>
            change.name === "invoice-format" &&
            change.from === "1.0.0" &&
            change.to === "2.0.0"
        )
      ).toBe(true);
      const baseline = result.evidence.tests.find((entry) => entry.ref === "baseline");
      const candidate = result.evidence.tests.find((entry) => entry.ref === "candidate");
      expect(baseline?.status).toBe("PASS");
      expect(baseline?.total).toBe(1);
      expect(candidate?.status).toBe("PASS");
      expect(candidate?.total).toBe(1);
      expect(result.evidence.probes.filter((probe) => probe.ref === "baseline")).toHaveLength(2);
      expect(result.evidence.probes.filter((probe) => probe.ref === "candidate")).toHaveLength(2);
      expect(result.evidence.probes.some((probe) => probe.ref === "candidate" && probe.httpStatus === 500)).toBe(true);
      expect(result.evidence.policy.coverage.achieved).toEqual(
        expect.arrayContaining(["build", "tests", "runtime-probe"])
      );
      expect(result.reportMarkdown).toContain("REGRESSION");
      expect(result.reportMarkdown).toContain("/api/format");
      expect(fs.existsSync(result.evidencePath)).toBe(true);
      expect(fs.existsSync(result.reportPath)).toBe(true);
      expect(result.summaryPath && fs.existsSync(result.summaryPath)).toBe(true);
      const evidenceOnDisk = readJson<{ schemaVersion: string; behaviorGraph: { entities: unknown[] } }>(
        result.evidencePath
      );
      expect(evidenceOnDisk.schemaVersion).toBe("relink.evidence.v1");
      expect(evidenceOnDisk.behaviorGraph.entities.length).toBeGreaterThan(5);
      expect(result.evidence.commands.every((command) => fs.existsSync(command.logArtifact ?? ""))).toBe(true);
      expect(worktreeCount(repo)).toBe(1);
    },
    60_000
  );

  test(
    "evaluates JSON assertions across repeated probes and normalizes dynamic fields",
    async () => {
      const root = tempDir("relink-node-semantic-");
      const repo = path.join(root, "semantic-service");
      const serverSource = (status: string) => `import http from "node:http";
let count = 0;
const server = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/health") {
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.url === "/api/account") {
    count += 1;
    res.end(JSON.stringify({
      status: "${status}",
      balance: 42,
      requestId: "req-" + count + "-" + Date.now()
    }));
    return;
  }
  res.statusCode = 404;
  res.end("{}");
});
server.listen(Number(process.env.PORT ?? "0"), "127.0.0.1");
`;
      initGitRepo(
        repo,
        {
          "package.json": JSON.stringify({
            name: "semantic-service",
            version: "1.0.0",
            type: "module",
            scripts: { "start:prod": "node server.js" },
          }),
          "server.js": serverSource("ACTIVE"),
          "test/smoke.test.mjs": `import test from "node:test";
import assert from "node:assert/strict";
test("arithmetic smoke", () => { assert.equal(1 + 1, 2); });
`,
        },
        "baseline semantic service"
      );
      createBranch(repo, "upgrade");
      commitFiles(
        repo,
        {
          "package.json": JSON.stringify({
            name: "semantic-service",
            version: "2.0.0",
            type: "module",
            scripts: { "start:prod": "node server.js" },
          }),
          "server.js": serverSource("FROZEN"),
        },
        "candidate changes account status"
      );
      checkout(repo, "main");
      const historyDir = path.join(root, "history");
      fs.mkdirSync(historyDir, { recursive: true });
      fs.writeFileSync(
        path.join(historyDir, "prior.json"),
        JSON.stringify({
          schemaVersion: "relink.evidence.v1",
          createdAt: "2026-01-01T00:00:00.000Z",
          repository: { root: repo, projectSubpath: "." },
          policy: { decision: "REGRESSION" },
          probes: [
            {
              probe: {
                name: "account",
                method: "GET",
                path: "/api/account",
                compareBody: false,
                source: "config",
              },
              ref: "candidate",
              status: "FAIL",
            },
          ],
          dependencyChanges: [],
          regressions: [
            {
              id: "probe:account:status",
              kind: "runtime-probe",
              name: "account",
              probe: "account",
              message: "prior account status regression",
            },
          ],
          behaviorGraph: {
            schemaVersion: "relink.behavior-graph.v1",
            entities: [{ id: "prior-entity", type: "repository", attributes: {} }],
            relations: [],
          },
        }),
        "utf8"
      );

      const configPath = writeConfig(path.join(root, "relink.config.json"), {
        version: 1,
        historyDir: "history",
        repo: "semantic-service",
        project: ".",
        ecosystem: "node",
        execution: { mode: "local" },
        base: "main",
        candidate: "upgrade",
        commands: {
          install: [],
          build: ["node", "--check", "server.js"],
          test: ["node", "--test", "test/smoke.test.mjs"],
        },
        runtime: {
          readyPath: "/health",
          startupTimeoutMs: 5000,
          probeTimeoutMs: 2000,
        },
        probes: [
          {
            name: "account",
            method: "GET",
            path: "/api/account",
            repeat: 3,
            compareBody: true,
            normalize: { jsonPaths: ["$.requestId"] },
            assertions: [
              { type: "status", equals: 200 },
              { type: "json-path", path: "$.status", equals: "ACTIVE" },
              { type: "json-path", path: "$.balance", valueType: "number" },
            ],
          },
        ],
        verification: { requireRuntimeProbes: true },
        outputs: {
          report: "report.md",
          summary: "summary.json",
          evidence: "evidence.json",
          artifactsDir: "artifacts",
        },
        timeoutMs: 60000,
      });
      const config = loadConfig({ cli: { configPath }, cwd: root });
      const result = await runVerification({ config, mode: "real" });
      expect(result.evidence.policy.decision).toBe("REGRESSION");
      expect(result.evidence.regressions[0]?.kind).toBe("runtime-probe");
      const baselineProbe = result.evidence.probes.find(
        (probe) => probe.ref === "baseline" && probe.probe.name === "account"
      );
      const candidateProbe = result.evidence.probes.find(
        (probe) => probe.ref === "candidate" && probe.probe.name === "account"
      );
      expect(baselineProbe?.status).toBe("PASS");
      expect(baselineProbe?.samples).toHaveLength(3);
      expect(baselineProbe?.latency?.samples).toBe(3);
      expect(candidateProbe?.status).toBe("FAIL");
      expect(candidateProbe?.failureReason).toContain("FROZEN");
      expect(candidateProbe?.samples).toHaveLength(3);
      expect(
        candidateProbe?.assertionResults?.some(
          (assertion) => assertion.path === "$.status" && !assertion.passed
        )
      ).toBe(true);
      expect(result.reportMarkdown).toContain("Probe assertion details");
      expect(result.reportMarkdown).toContain("$.status");
      expect(result.evidence.history?.priorRuns).toBe(1);
      expect(result.evidence.history?.recommendations.join(" ")).toContain("prior occurrence");
      expect(result.reportMarkdown).toContain("Historical verification context");
    },
    60_000
  );
});

describe("run lifecycle cleanup and failure artifacts", () => {
  test(
    "cleans up baseline worktrees and writes failure evidence when a candidate worktree is invalid",
    async () => {
      const root = tempDir("relink-cleanup-");
      const repo = path.join(root, "repo");
      initGitRepo(
        repo,
        { "app/package.json": JSON.stringify({ name: "cleanup-fixture" }) },
        "baseline app"
      );
      createBranch(repo, "upgrade");
      runGit(repo, ["rm", "-r", "app"]);
      runGit(repo, ["commit", "-m", "remove app directory"]);
      checkout(repo, "main");

      const configPath = writeConfig(path.join(root, "relink.config.json"), {
        version: 1,
        repo: "repo",
        project: "app",
        ecosystem: "node",
        execution: { mode: "local" },
        base: "main",
        candidate: "upgrade",
        outputs: {
          report: "report.md",
          summary: "summary.json",
          evidence: "evidence.json",
          artifactsDir: "artifacts",
        },
      });
      const config = loadConfig({ cli: { configPath }, cwd: root });
      await expect(runVerification({ config, mode: "real" })).rejects.toThrow(
        /does not contain project directory 'app'/
      );
      expect(worktreeCount(repo)).toBe(1);
      const failureEvidence = readJson<{
        schemaVersion: string;
        error: string;
        stateHistory: Array<{ from: string; to: string }>;
        commands: unknown[];
      }>(path.join(root, "evidence.json"));
      expect(failureEvidence.schemaVersion).toBe("relink.failure.v1");
      expect(failureEvidence.error).toContain("does not contain project directory");
      expect(failureEvidence.stateHistory.some((entry) => entry.to === "failed")).toBe(true);
      expect(failureEvidence.commands.length).toBeGreaterThan(0);
    },
    60_000
  );
});

describe("Python adapter", () => {
  test(
    "detects a candidate-only runtime regression while unittest stays green",
    async () => {
      const root = tempDir("relink-python-");
      const repo = path.join(root, "python-service");
      const server = (formatStatus: number, formatBody: string) => `import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/health":
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"ok":true}')
            return
        if self.path == "/api/format":
            self.send_response(${formatStatus})
            self.end_headers()
            self.wfile.write(b'${formatBody}')
            return
        self.send_response(404)
        self.end_headers()
        self.wfile.write(b"not found")

    def log_message(self, *args):
        pass

if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8000"))
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
`;
      initGitRepo(
        repo,
        {
          "requirements.txt": "invoice-format==1.0.0\n",
          "app.py": server(200, '{"formatted":"invoice"}'),
          "tests/test_smoke.py": `import unittest

class SmokeTest(unittest.TestCase):
    def test_arithmetic(self):
        self.assertEqual(2 + 2, 4)

if __name__ == "__main__":
    unittest.main()
`,
        },
        "baseline python service"
      );

      createBranch(repo, "upgrade");
      commitFiles(
        repo,
        {
          "requirements.txt": "invoice-format==2.0.0\n",
          "app.py": server(500, '{"error":"broken formatter"}'),
        },
        "upgrade invoice-format to 2.0.0 (simulated API break)"
      );
      checkout(repo, "main");

      const configPath = writeConfig(path.join(root, "relink.config.json"), {
        version: 1,
        repo: "python-service",
        project: ".",
        ecosystem: "python",
        execution: { mode: "local" },
        base: "main",
        candidate: "upgrade",
        commands: {
          install: [],
          test: ["python3", "-m", "unittest", "discover", "-s", "tests", "-v"],
        },
        runtime: {
          command: ["python3", "app.py"],
          readyPath: "/health",
          startupTimeoutMs: 5000,
          probeTimeoutMs: 2000,
        },
        probes: [
          { name: "health", method: "GET", path: "/health" },
          { name: "format", method: "GET", path: "/api/format" },
        ],
        verification: { requireRuntimeProbes: true },
        outputs: {
          report: "report.md",
          summary: "summary.json",
          evidence: "evidence.json",
          artifactsDir: "artifacts",
        },
      });
      const config = loadConfig({ cli: { configPath }, cwd: root });
      const result = await runVerification({ config, mode: "real" });

      expect(result.evidence.ecosystem).toBe("python");
      expect(result.evidence.policy.decision).toBe("REGRESSION");
      expect(result.evidence.regressions).toHaveLength(1);
      expect(result.evidence.regressions[0].kind).toBe("runtime-probe");
      expect(result.evidence.regressions[0].probe).toBe("format");
      expect(
        result.evidence.dependencyChanges.some(
          (change) =>
            change.name === "invoice-format" &&
            change.from === "1.0.0" &&
            change.to === "2.0.0"
        )
      ).toBe(true);
      const baseline = result.evidence.tests.find((entry) => entry.ref === "baseline");
      const candidate = result.evidence.tests.find((entry) => entry.ref === "candidate");
      expect(baseline?.status).toBe("PASS");
      expect(baseline?.total).toBe(1);
      expect(candidate?.status).toBe("PASS");
      expect(result.evidence.probes.some((probe) => probe.ref === "candidate" && probe.httpStatus === 500)).toBe(true);
      expect(result.evidence.policy.coverage.achieved).toEqual(
        expect.arrayContaining(["build", "tests", "runtime-probe"])
      );
      expect(result.reportMarkdown).toContain("REGRESSION");
      expect(result.reportMarkdown).toContain("/api/format");
      expect(fs.existsSync(result.evidencePath)).toBe(true);
      expect(result.summaryPath && fs.existsSync(result.summaryPath)).toBe(true);
      expect(worktreeCount(repo)).toBe(1);
    },
    60_000
  );
});

describe("Java/Spring Maven fixture", () => {
  test(
    "preserves the SnakeYAML runtime regression evidence and remediated branch",
    async () => {
      const root = tempDir("relink-java-");
      const sourceFixture = fileURLToPath(new URL("../java-service", import.meta.url));
      const demoRepo = createEphemeralDemoGitRepo(sourceFixture);
      tempDirs.push(demoRepo);
      const configPath = writeConfig(path.join(root, "relink.config.json"), {
        version: 1,
        repo: demoRepo,
        project: "java-service",
        ecosystem: "java-spring",
        execution: { mode: "local" },
        base: "main",
        candidate: "snyk/upgrade-snakeyaml-2.2",
        remediated: "fix/upgrade-jackson-yaml-2.15.4",
        java: { skipLinkage: false },
        outputs: {
          report: "report.md",
          summary: "summary.json",
          evidence: "evidence.json",
          artifactsDir: "artifacts",
        },
      });
      const config = loadConfig({ cli: { configPath }, cwd: root });
      const result = await runVerification({ config, mode: "demo" });

      expect(result.evidence.policy.decision).toBe("REGRESSION");
      expect(result.evidence.regressions).toHaveLength(1);
      expect(result.evidence.regressions[0].kind).toBe("runtime-probe");
      expect(
        result.evidence.dependencyChanges.some(
          (change) =>
            change.name === "org.yaml:snakeyaml" &&
            change.from === "1.31" &&
            change.to === "2.2"
        )
      ).toBe(true);
      expect(result.evidence.routeEvidence.length).toBeGreaterThan(0);
      const formatProbe = result.evidence.probeComparisons.find(
        (comparison) => comparison.probe.path === "/api/invoices/export-yaml"
      );
      expect(formatProbe).toBeDefined();
      expect(formatProbe?.baseline?.httpStatus).toBe(200);
      expect(formatProbe?.candidate?.httpStatus).toBe(500);
      expect(formatProbe?.remediated?.httpStatus).toBe(200);
      const baselineTests = result.evidence.tests.find((entry) => entry.ref === "baseline");
      const candidateTests = result.evidence.tests.find((entry) => entry.ref === "candidate");
      expect(baselineTests?.status).toBe("PASS");
      expect(candidateTests?.status).toBe("PASS");
      expect(result.reportMarkdown).toContain("DEMO MODE");
      expect(result.reportMarkdown).toContain("REGRESSION");
      expect(result.evidence.commands.some((command) => command.command === "mvn" && command.exitCode === 0)).toBe(true);
      expect(result.evidence.commands.every((command) => fs.existsSync(command.logArtifact ?? ""))).toBe(true);
      expect(worktreeCount(demoRepo)).toBe(1);
    },
    180_000
  );

  test(
    "runs the Java Maven application through the configured staged runtime lifecycle",
    async () => {
      const root = tempDir("relink-java-runtime-");
      const sourceFixture = fileURLToPath(new URL("../java-service", import.meta.url));
      const demoRepo = createEphemeralDemoGitRepo(sourceFixture);
      tempDirs.push(demoRepo);
      const configPath = writeConfig(path.join(root, "relink.config.json"), {
        version: 1,
        repo: demoRepo,
        project: "java-service",
        ecosystem: "java-spring",
        execution: { mode: "local" },
        base: "main",
        candidate: "snyk/upgrade-snakeyaml-2.2",
        commands: { setup: [] },
        java: { skipLinkage: true },
        runtime: {
          command: [
            "mvn",
            "-q",
            "org.codehaus.mojo:exec-maven-plugin:3.5.0:java",
            "-Dexec.mainClass=com.example.invoicing.InvoiceServer",
          ],
          readyPath: "/health",
          startupTimeoutMs: 60000,
          probeTimeoutMs: 5000,
        },
        probes: [
          { name: "health", method: "GET", path: "/health" },
          {
            name: "export-yaml",
            method: "POST",
            path: "/api/invoices/export-yaml",
            headers: { "Content-Type": "application/json" },
            body: '{"customer":"Acme","amountCents":250000}',
            compareBody: false,
          },
        ],
        verification: { requireRuntimeProbes: true },
        outputs: {
          report: "report.md",
          summary: "summary.json",
          evidence: "evidence.json",
          artifactsDir: "artifacts",
        },
        timeoutMs: 180000,
      });
      const config = loadConfig({ cli: { configPath }, cwd: root });
      const result = await runVerification({ config, mode: "real" });
      expect(result.evidence.policy.decision).toBe("REGRESSION");
      expect(result.evidence.probeComparisons.some((comparison) => comparison.probe.name === "export-yaml" && comparison.baseline?.httpStatus === 200 && comparison.candidate?.httpStatus === 500)).toBe(true);
      expect(result.evidence.runtimeStages?.some((entry) => entry.ref === "baseline" && entry.stages.some((stage) => stage.name === "readiness" && stage.status === "PASS"))).toBe(true);
      expect(result.evidence.runtimeStages?.some((entry) => entry.ref === "candidate" && entry.stages.some((stage) => stage.name === "stop" && stage.status === "PASS"))).toBe(true);
      expect(result.evidence.commands.some((command) => command.label === "runtime-start-config" && command.command === "mvn")).toBe(true);
      expect(result.reportMarkdown).toContain("Runtime lifecycle stages");
    },
    240_000
  );

  test(
    "honors configured Maven build/test commands and command environment",
    async () => {
      const root = tempDir("relink-java-commands-");
      const sourceFixture = fileURLToPath(new URL("../java-service", import.meta.url));
      const demoRepo = createEphemeralDemoGitRepo(sourceFixture);
      tempDirs.push(demoRepo);
      const configPath = writeConfig(path.join(root, "relink.config.json"), {
        version: 1,
        repo: demoRepo,
        project: "java-service",
        ecosystem: "java-spring",
        execution: { mode: "local" },
        base: "main",
        candidate: "fix/upgrade-jackson-yaml-2.15.4",
        commands: {
          install: [],
          build: [
            "node",
            "-e",
            "if (process.env.RELINK_MAVEN_ENV_TEST !== '1') process.exit(1)",
          ],
          test: ["mvn", "-q", "test"],
          env: { RELINK_MAVEN_ENV_TEST: "1" },
        },
        java: { skipLinkage: true },
        verification: { requireRuntimeProbes: false },
        outputs: {
          report: "report.md",
          summary: "summary.json",
          evidence: "evidence.json",
          artifactsDir: "artifacts",
        },
        timeoutMs: 180000,
      });
      const config = loadConfig({ cli: { configPath }, cwd: root });
      const result = await runVerification({ config, mode: "real" });
      expect(result.evidence.policy.decision).toBe("VERIFIED");
      expect(
        result.evidence.commands.some(
          (command) => command.label === "mvn-configured-build" && command.exitCode === 0
        )
      ).toBe(true);
      expect(
        result.evidence.commands.some(
          (command) => command.label === "mvn-configured-test" && command.exitCode === 0
        )
      ).toBe(true);
      expect(result.evidence.tests.find((entry) => entry.ref === "candidate")?.status).toBe("PASS");
    },
    240_000
  );
});
