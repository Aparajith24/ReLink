import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { ArtifactStore, sha256 } from "../src/core/artifacts.js";
import { buildBehaviourGraph, writeEvidenceFile } from "../src/core/evidence.js";
import type { RefRun, RunEvidence } from "../src/core/types.js";
import { makeTempDir, removeDir } from "./helpers.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) removeDir(tempDirs.pop()!);
});

function minimalRun(refName: "baseline" | "candidate"): RefRun {
  return {
    refName,
    gitRef: refName,
    commitSha: refName === "baseline" ? "a".repeat(40) : "b".repeat(40),
    build: {
      id: "build",
      kind: "build",
      name: "build",
      ref: refName,
      status: "PASS",
      commandId: "cmd-1",
    },
    tests: {
      status: "PASS",
      total: 1,
      passed: 1,
      failed: 0,
      failures: [],
      failureText: null,
      commandId: "cmd-1",
    },
    commands: [],
    limitations: [],
  };
}

function minimalEvidence(): RunEvidence {
  return {
    schemaVersion: "relink.evidence.v1",
    runId: "run-test",
    createdAt: "2026-12-18T00:00:00.000Z",
    mode: "real",
    ecosystem: "node",
    stateHistory: [{ from: "created", to: "validating", at: "2026-12-18T00:00:01.000Z" }],
    repository: {
      root: "/tmp/repo",
      projectSubpath: ".",
      baseRef: "main",
      candidateRef: "upgrade",
      baseCommit: "a".repeat(40),
      candidateCommit: "b".repeat(40),
    },
    config: {
      ecosystem: "node",
      configSha256: "c".repeat(64),
      configSources: ["test"],
      verification: {
        requireBuild: true,
        requireTests: true,
        requireRuntimeProbes: true,
        failOnRegression: true,
        failOnUnverified: false,
        noiseBaseline: false,
      },
      commands: {},
      runtime: {
        portEnv: "PORT",
        readyPath: "/",
        startupTimeoutMs: 5000,
        probeTimeoutMs: 2000,
        env: {},
      },
      probes: [],
      java: { modules: [], skipLinkage: true, remediate: false },
      node: {},
      python: { executable: "python3", testRunner: "auto" },
    },
    environment: {
      platform: "test",
      arch: "test",
      executor: "local",
      toolVersions: { git: "test" },
      sandbox: "none",
      sandboxNote: "not sandboxed",
    },
    capabilities: ["build", "test"],
    dependencyChanges: [
      { ecosystem: "node", name: "invoice-format", from: "1.0.0", to: "2.0.0", kind: "dependencies" },
    ],
    checks: [],
    tests: [],
    probes: [],
    probeComparisons: [],
    routeEvidence: [],
    remediation: [],
    regressions: [
      {
        id: "probe:health",
        kind: "runtime-probe",
        name: "health",
        message: "HTTP 200 -> 500",
        candidate: "500",
      },
    ],
    preExistingFailures: [],
    policy: {
      decision: "REGRESSION",
      reasons: ["1 candidate-only regression(s) detected"],
      coverage: { required: ["build"], achieved: ["build"], missing: [], unverified: [], incomplete: [] },
      regressions: [],
      preExistingFailures: [],
    },
    limitations: [],
    commands: [],
    artifacts: {
      evidencePath: "/tmp/evidence.json",
      reportPath: "/tmp/report.md",
    },
    behaviorGraph: { schemaVersion: "relink.behavior-graph.v1", entities: [], relations: [] },
  };
}

describe("artifact store and evidence serialization", () => {
  test("artifact store writes hashed logs and rejects path traversal", () => {
    const root = makeTempDir("relink-artifacts-");
    tempDirs.push(root);
    const store = new ArtifactStore(root, "run-1");
    const log = store.writeLog("cmd-1", "hello world", "content");
    expect(log.path.startsWith(store.rootDir)).toBe(true);
    expect(log.sha256).toBe(sha256("content"));
    expect(fs.readFileSync(log.path, "utf8")).toBe("content");
    expect(() => store.writeText("../escape.txt", "x")).toThrow(/artifact/);
    expect(() => store.writeText("/absolute.txt", "x")).toThrow(/artifact/);
  });

  test("objective graph projection contains traceable entities and relations", () => {
    const evidence = minimalEvidence();
    const graph = buildBehaviourGraph(
      evidence,
      { baseline: minimalRun("baseline"), candidate: minimalRun("candidate") },
      [],
      evidence.regressions,
      []
    );
    const types = new Set(graph.entities.map((entity) => entity.type));
    expect(types.has("verification_run")).toBe(true);
    expect(types.has("commit")).toBe(true);
    expect(types.has("dependency")).toBe(true);
    expect(types.has("test")).toBe(true);
    expect(types.has("regression")).toBe(true);
    expect(types.has("policy_decision")).toBe(true);
    expect(graph.relations.some((relation) => relation.type === "compares")).toBe(true);
    expect(graph.relations.some((relation) => relation.type === "observed_during")).toBe(true);
    expect(graph.relations.some((relation) => relation.type === "changed_dependency")).toBe(true);
    // Deterministic projection: same input produces same entity/relation IDs in order.
    const second = buildBehaviourGraph(
      evidence,
      { baseline: minimalRun("baseline"), candidate: minimalRun("candidate") },
      [],
      evidence.regressions,
      []
    );
    expect(second.entities.map((entity) => entity.id)).toEqual(graph.entities.map((entity) => entity.id));
    expect(second.relations.map((relation) => `${relation.from}->${relation.type}->${relation.to}`)).toEqual(
      graph.relations.map((relation) => `${relation.from}->${relation.type}->${relation.to}`)
    );
  });

  test("writeEvidenceFile writes parseable JSON with a matching content hash", () => {
    const root = makeTempDir("relink-evidence-");
    tempDirs.push(root);
    const file = path.join(root, "out", "evidence.json");
    const evidence = minimalEvidence();
    const written = writeEvidenceFile(file, evidence);
    const text = fs.readFileSync(file, "utf8");
    expect(written.sha256).toBe(sha256(text));
    expect(JSON.parse(text).runId).toBe("run-test");
    expect(fs.readdirSync(path.dirname(file))).toEqual(["evidence.json"]);
  });
});
