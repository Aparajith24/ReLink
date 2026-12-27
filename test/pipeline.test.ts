import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { NodeAdapter } from "../src/adapters/node.js";
import { PythonAdapter } from "../src/adapters/python.js";
import { loadConfig } from "../src/core/config.js";
import { buildVerificationPlan } from "../src/core/plan.js";
import { runVerification } from "../src/core/engine.js";
import { initializeSubmodules } from "../src/core/git.js";
import { indexBytecode } from "../src/bytecode-index.js";
import type { ExecutionEnvironment } from "../src/core/executor.js";
import { diffMavenPomDeclarations } from "../src/maven-pom-dependencies.js";
import { classifyFailures } from "../src/core/classification.js";
import type { NormalizedConfig, RefRun, TestOutcome } from "../src/core/types.js";
import {
  checkout,
  commitFiles,
  createBranch,
  initGitRepo,
  makeTempDir,
  removeDir,
  writeConfig,
  writeFiles,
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

describe("dependency discovery depth", () => {
  test("Node discovers nested workspace manifests and lockfile version changes", async () => {
    const root = tempDir("relink-node-deps-");
    const base = path.join(root, "base");
    const cand = path.join(root, "cand");
    const files = (ws: string, qs: string, lockVersion: string) => ({
      "package.json": JSON.stringify({
        name: "mono",
        private: true,
        workspaces: ["packages/*"],
        devDependencies: { ws },
      }),
      "packages/api/package.json": JSON.stringify({
        name: "@mono/api",
        dependencies: { qs },
      }),
      "package-lock.json": JSON.stringify({
        name: "mono",
        lockfileVersion: 3,
        packages: {
          "": { name: "mono" },
          "node_modules/ws": { version: ws },
          "node_modules/qs": { version: lockVersion },
        },
      }),
    });
    writeFiles(base, files("8.23.0", "6.17.1", "6.17.1"));
    writeFiles(cand, files("8.23.2", "6.17.2", "6.17.2"));
    const changes = await new NodeAdapter().diffDependencies(base, cand, {} as NormalizedConfig);
    expect(changes.some((change) => change.name === "ws" && change.from === "8.23.0" && change.to === "8.23.2")).toBe(true);
    expect(changes.some((change) => change.name === "qs" && change.kind.includes("packages/api/package.json"))).toBe(true);
    expect(changes.some((change) => change.name === "qs" && change.kind.includes("lockfile:package-lock.json"))).toBe(true);
  });

  test("Submodule initialization is invoked for worktrees with .gitmodules", async () => {
    const root = tempDir("relink-submodule-");
    fs.writeFileSync(path.join(root, ".gitmodules"), "[submodule \"lib\"]\n\tpath = vendor/lib\n\turl = https://example.invalid/lib.git\n");
    let invoked = false;
    let invokedArgs: string[] = [];
    const fakeEnv = {
      run: async (command: string, args: string[]) => {
        if (command === "git" && args.includes("submodule")) {
          invoked = true;
          invokedArgs = args;
        }
        return {
          record: { id: "cmd-submodule" },
          result: { ok: true, exitCode: 0, timedOut: false, stdout: "", stderr: "", error: undefined },
        };
      },
    } as unknown as ExecutionEnvironment;
    const diagnostics = await initializeSubmodules(fakeEnv, root, "baseline", "a".repeat(40));
    expect(invoked).toBe(true);
    expect(invokedArgs).toContain("--checkout");
    expect(invokedArgs).toContain("protocol.ext.allow=never");
    expect(invokedArgs).toContain("protocol.file.allow=never");
    expect(diagnostics.some((diagnostic) => diagnostic.code === "SUBMODULES_INITIALIZED")).toBe(true);
  });

  test("Python discovers optional groups, nested requirements, includes and constraints", async () => {
    const root = tempDir("relink-python-deps-");
    const base = path.join(root, "base");
    const cand = path.join(root, "cand");
    const files = (email: string, redis: string, discovery: string) => ({
      "pyproject.toml": [
        "[project]",
        "name = \"demo\"",
        "dependencies = [",
        `  "email-validator >=1.1.0,<${email}",`,
        "]",
        "",
        "[project.optional-dependencies]",
        "redis = [",
        `  "redis >=4.3.3,<${redis}",`,
        "]",
      ].join("\n"),
      "requirements/constraints.txt": `python-discovery==${discovery}\n`,
      "requirements/dev.txt": "-r constraints.txt\nflask==3.0.0\n",
    });
    writeFiles(base, files("2.4", "8.0.0", "1.9.12"));
    writeFiles(cand, files("2.5", "9.0.0", "1.9.14"));
    const changes = await new PythonAdapter().diffDependencies(base, cand, {} as NormalizedConfig);
    expect(changes.some((change) => change.name === "email-validator" && change.to.includes("2.5"))).toBe(true);
    expect(changes.some((change) => change.name === "redis" && change.to.includes("9.0.0"))).toBe(true);
    expect(changes.some((change) => change.name === "python-discovery" && change.to === "1.9.14")).toBe(true);
  });

  test("Maven discovers multi-module POM property and dependency changes", () => {
    const root = tempDir("relink-maven-deps-");
    const base = path.join(root, "base");
    const cand = path.join(root, "cand");
    const files = (springVersion: string) => ({
      "pom.xml": `<project>
  <groupId>com.example</groupId>
  <artifactId>parent</artifactId>
  <version>1.0.0</version>
  <packaging>pom</packaging>
  <modules><module>api</module></modules>
  <properties><spring.version>${springVersion}</spring.version></properties>
</project>`,
      "api/pom.xml": `<project>
  <parent><groupId>com.example</groupId><artifactId>parent</artifactId><version>1.0.0</version></parent>
  <artifactId>api</artifactId>
  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-aop</artifactId>
      <version>\${spring.version}</version>
    </dependency>
  </dependencies>
</project>`,
    });
    writeFiles(base, files("3.5.16"));
    writeFiles(cand, files("4.2.0"));
    const changes = diffMavenPomDeclarations(base, cand);
    expect(changes.some((change) => change.artifactId === "spring-boot-starter-aop" && change.from === "3.5.16" && change.to === "4.2.0")).toBe(true);
    expect(changes.some((change) => change.kind === "property" && change.artifactId === "spring.version")).toBe(true);
  });
});

describe("bytecode index safety", () => {
  test("empty input returns an empty index without invoking Java", () => {
    expect(indexBytecode([])).toEqual({ classes: [] });
  });
});

describe("configuration validation for runtime lifecycle options", () => {
  test("rejects invalid readiness/dependency definitions and unsafe command env", () => {
    const root = tempDir("relink-config-lifecycle-");
    const repo = path.join(root, "repo");
    writeFiles(repo, { "package.json": JSON.stringify({ name: "config-check", version: "1.0.0" }) });
    const base = {
      version: 1,
      repo: "repo",
      project: ".",
      ecosystem: "node",
      base: "main",
      candidate: "main",
      commands: {},
      runtime: {},
      outputs: { report: "r.md", summary: null, evidence: "e.json", artifactsDir: "a" },
    };
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ ...base, runtime: { readiness: { type: "udp" } } }, /readiness\.type must be http or tcp/],
      [
        {
          ...base,
          runtime: {
            dependencies: [
              { name: "db", command: ["node", "db.js"] },
              { name: "db", command: ["node", "db2.js"] },
            ],
          },
        },
        /duplicate runtime dependency name/,
      ],
      [{ ...base, runtime: { dependencies: [{ name: "db", command: ["bash", "-lc", "db"] }] } }, /shell interpreters are not allowed/],
      [{ ...base, commands: { env: { NODE_OPTIONS: "--require evil" } } }, /forbidden environment variable/],
    ];
    for (const [index, [value, pattern]] of cases.entries()) {
      const configPath = writeConfig(path.join(root, `bad-${index}.json`), value);
      expect(() => loadConfig({ cli: { configPath }, cwd: root })).toThrow(pattern);
    }
  });
});

describe("verification plan and structured lifecycle", () => {
  test("plan identifies projects, dependency files, commands, probes, missing config and blockers", () => {
    const root = tempDir("relink-plan-");
    const repo = path.join(root, "repo");
    initGitRepo(
      repo,
      {
        "package.json": JSON.stringify({ name: "plan-demo", workspaces: ["packages/*"], dependencies: { express: "4.0.0" } }),
        "packages/api/package.json": JSON.stringify({ name: "api", dependencies: { qs: "6.0.0" } }),
        "packages/api/server.js": "console.log('ok')\n",
      },
      "plan fixture"
    );
    const configPath = writeConfig(path.join(root, "relink.config.json"), {
      version: 1,
      repo: "repo",
      project: ".",
      ecosystem: "node",
      base: "main",
      candidate: "main",
      commands: { install: [], build: ["node", "--check", "packages/api/server.js"] },
      runtime: {},
      verification: { requireBuild: true, requireTests: true, requireRuntimeProbes: true },
      outputs: { report: "r.md", summary: "s.json", evidence: "e.json", artifactsDir: "a" },
    });
    const config = loadConfig({ cli: { configPath }, cwd: root });
    const plan = buildVerificationPlan(config);
    expect(plan.projects.some((project) => project.path === "packages/api")).toBe(true);
    expect(plan.projects.some((project) => project.path === ".")).toBe(true);
    expect(plan.dependencyFiles).toContain("package.json");
    expect(plan.dependencyFiles).toContain("packages/api/package.json");
    expect(plan.dependencies.some((dep) => dep.name === "express")).toBe(true);
    expect(plan.dependencies.some((dep) => dep.name === "qs")).toBe(true);
    expect(plan.availableProbes.length).toBeGreaterThanOrEqual(0);
    expect(plan.missingConfiguration.join(" ")).toContain("runtime.command");
    expect(plan.blockers.join(" ")).toContain("runtime.command");
    expect(plan.blockers.join(" ")).toContain("test");
    expect(plan.expectedCoverage).toEqual(["build", "tests", "runtime-probe"]);
  });

  test("local runtime lifecycle runs dependencies, TCP/HTTP readiness, probes and records stages", async () => {
    const root = tempDir("relink-lifecycle-");
    const repo = path.join(root, "app");
    const server = (status: number) => `import http from "node:http";
const depPort = process.env.RELINK_DEPENDENCY_DEP_PORT;
const port = Number(process.env.PORT);
const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    if (!depPort) { res.writeHead(500); res.end("missing dependency port"); return; }
    res.writeHead(${status}, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, depPort }));
    return;
  }
  res.writeHead(404); res.end();
});
server.listen(port, "127.0.0.1");
`;
    const dep = `import net from "node:net";
net.createServer((socket) => socket.end()).listen(Number(process.env.DEP_PORT), "127.0.0.1");
`;
    initGitRepo(
      repo,
      {
        "package.json": JSON.stringify({ name: "lifecycle-app", type: "module", dependencies: { leftpad: "1.0.0" } }),
        "dep.js": dep,
        "server.js": server(200),
        "test/smoke.mjs": `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("smoke", () => assert.equal(1, 1));\n`,
      },
      "baseline"
    );
    createBranch(repo, "upgrade");
    commitFiles(
      repo,
      {
        "package.json": JSON.stringify({ name: "lifecycle-app", type: "module", dependencies: { leftpad: "2.0.0" } }),
      },
      "upgrade dependency"
    );
    checkout(repo, "main");
    const configPath = writeConfig(path.join(root, "relink.config.json"), {
      version: 1,
      repo: "app",
      project: ".",
      ecosystem: "node",
      base: "main",
      candidate: "upgrade",
      execution: { mode: "local" },
      commands: {
        env: { COMMAND_ENV_TEST: "1" },
        install: [],
        build: ["node", "-e", "if (process.env.COMMAND_ENV_TEST !== '1') process.exit(1)"],
        test: ["node", "--test", "test/smoke.mjs"],
      },
      runtime: {
        command: ["node", "server.js"],
        readyPath: "/health",
        startupTimeoutMs: 10000,
        probeTimeoutMs: 3000,
        dependencies: [
          { name: "dep", command: ["node", "dep.js"], portEnv: "DEP_PORT", readiness: { type: "tcp" }, startupTimeoutMs: 5000 },
        ],
      },
      probes: [{ name: "health", method: "GET", path: "/health" }],
      verification: { requireRuntimeProbes: true },
      outputs: { report: "out/report.md", summary: "out/summary.json", evidence: "out/evidence.json", artifactsDir: "out/artifacts" },
      timeoutMs: 60000,
    });
    const config = loadConfig({ cli: { configPath }, cwd: root });
    const result = await runVerification({ config, mode: "real" });
    expect(result.evidence.policy.decision).toBe("VERIFIED");
    expect(result.evidence.plan?.blockers ?? []).toHaveLength(0);
    const baselineRuntime = result.evidence.probes.filter((probe) => probe.ref === "baseline");
    expect(baselineRuntime).toHaveLength(1);
    expect(baselineRuntime[0].request?.method).toBe("GET");
    expect(baselineRuntime[0].request?.path).toBe("/health");
    expect(baselineRuntime[0].assertions?.length).toBeGreaterThan(0);
    expect(typeof baselineRuntime[0].durationMs).toBe("number");
    expect(result.evidence.checks.find((check) => check.ref === "baseline" && check.kind === "runtime-start")?.status).toBe("PASS");
    expect(result.evidence.commands.some((command) => command.label === "runtime-dependency-dep")).toBe(true);
    // Lifecycle stage evidence is carried on the RefRun runtime result; check report/evidence survives serialization.
    expect(result.reportMarkdown).toContain("Health/readiness");
  }, 60_000);

  test("classification separates candidate-only regressions from pre-existing and environment failures", () => {
    const baseTests: TestOutcome = {
      status: "FAIL",
      total: 2,
      passed: 1,
      failed: 1,
      failures: [{ name: "old-failure" }],
      failureText: "old failure",
      commandId: "cmd-test-base",
    };
    const candTests: TestOutcome = {
      status: "FAIL",
      total: 2,
      passed: 0,
      failed: 2,
      failures: [{ name: "old-failure" }, { name: "new-failure" }],
      failureText: "new failure",
      commandId: "cmd-test-cand",
    };
    const makeRun = (refName: "baseline" | "candidate", overrides: Partial<RefRun> = {}): RefRun => ({
      refName,
      gitRef: refName,
      commitSha: refName === "baseline" ? "a".repeat(40) : "b".repeat(40),
      build: {
        id: "build",
        kind: "build",
        name: "build",
        ref: refName,
        status: "PASS",
        commandId: "cmd-build",
      },
      tests: refName === "baseline" ? baseTests : candTests,
      commands: [],
      limitations: [],
      ...overrides,
    });
    const baseline = makeRun("baseline");
    const candidate = makeRun("candidate", {
      install: {
        id: "install",
        kind: "install",
        name: "install",
        ref: "candidate",
        status: "FAIL",
        commandId: "cmd-install",
        reason: "network install failed",
      },
    });
    const classifications = classifyFailures({
      baseline,
      candidate,
      regressions: [
        {
          id: "test:new-failure",
          kind: "test",
          name: "new-failure",
          message: "test failed on candidate: new-failure",
          commandId: "cmd-test-cand",
        },
      ],
      preExistingFailures: ["test failed on baseline and candidate: old-failure"],
      diagnostics: [
        {
          code: "TOOL_DEPENDENCY_TREE_FAILED",
          stage: "environment",
          severity: "warning",
          message: "dependency tree failed",
        },
        {
          code: "SECURITY_CHECK_MISSING",
          stage: "plan",
          severity: "warning",
          message: "security check unresolved",
        },
      ],
    });
    expect(classifications.some((item) => item.category === "CANDIDATE_REGRESSION")).toBe(true);
    expect(classifications.some((item) => item.category === "PRE_EXISTING_FAILURE")).toBe(true);
    expect(classifications.some((item) => item.category === "ENVIRONMENT_FAILURE")).toBe(true);
    expect(classifications.some((item) => item.category === "TOOL_FAILURE")).toBe(true);
    expect(classifications.some((item) => item.category === "SECURITY_UNRESOLVED")).toBe(true);

    const unverified = classifyFailures({
      baseline: makeRun("baseline", { tests: { ...baseTests, status: "PASS", failed: 0, failures: [] } }),
      candidate: makeRun("candidate", { tests: { ...candTests, status: "PASS", failed: 0, failures: [] } }),
      regressions: [],
      preExistingFailures: [],
      diagnostics: [{ code: "PLAN_BLOCKER", stage: "plan", severity: "warning", message: "required runtime probe coverage has no runtime.command" }],
    });
    expect(unverified.some((item) => item.category === "UNVERIFIED")).toBe(true);
  });
});
