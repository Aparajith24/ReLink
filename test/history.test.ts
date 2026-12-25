import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  enrichHistoricalContext,
  loadHistoricalContext,
  prioritizeProbes,
} from "../src/core/history.js";
import type { ProbeSpec, Regression } from "../src/core/types.js";
import { makeTempDir, removeDir, writeFiles } from "./helpers.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) removeDir(tempDirs.pop()!);
});

function tempDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

function probeSpec(pathValue: string, name = pathValue.replace(/\W+/g, "-")): ProbeSpec {
  return {
    name,
    method: "GET",
    path: pathValue,
    compareBody: false,
    source: "config",
  };
}

function priorEvidence(repoRoot: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: "relink.evidence.v1",
    createdAt: "2026-01-01T00:00:00.000Z",
    repository: { root: repoRoot, projectSubpath: "." },
    policy: { decision: "REGRESSION" },
    probes: [
      {
        probe: probeSpec("/api/account", "account"),
        ref: "baseline",
        status: "PASS",
      },
      {
        probe: probeSpec("/api/account", "account"),
        ref: "candidate",
        status: "FAIL",
      },
      {
        probe: probeSpec("/health", "health"),
        ref: "baseline",
        status: "PASS",
      },
    ],
    dependencyChanges: [
      { ecosystem: "node", name: "account-sdk", from: "1.0.0", to: "2.0.0", kind: "direct" },
    ],
    regressions: [
      {
        id: "probe:account:status",
        kind: "runtime-probe",
        name: "account",
        probe: "account",
        message: "account status changed",
      },
    ],
    behaviorGraph: {
      schemaVersion: "relink.behavior-graph.v1",
      entities: [
        { id: `repository:${repoRoot}`, type: "repository", attributes: {} },
        { id: "probe:account", type: "probe", attributes: { path: "/api/account" } },
      ],
      relations: [
        { from: `repository:${repoRoot}`, to: "probe:account", type: "contains" },
      ],
    },
    ...overrides,
  };
}

describe("historical evidence context", () => {
  test("loads prior evidence for the matching repository/project, aggregates risks, and merges graphs", () => {
    const root = tempDir("relink-history-");
    const historyDir = path.join(root, "history");
    const repoRoot = path.join(root, "repo");
    writeFiles(historyDir, {
      "run-1.json": JSON.stringify(priorEvidence(repoRoot)),
      "other-repo.json": JSON.stringify(priorEvidence(path.join(root, "other"))),
      "invalid.json": "{ not json",
      "not-evidence.json": JSON.stringify({ schemaVersion: "other" }),
    });
    const context = loadHistoricalContext(historyDir, {
      repositoryRoot: repoRoot,
      projectSubpath: ".",
    });
    expect(context).toBeDefined();
    expect(context?.priorRuns).toBe(1);
    const account = context?.probes.find((probe) => probe.key === "GET /api/account");
    expect(account?.executions).toBe(2);
    expect(account?.failures).toBe(1);
    expect(account?.candidateFailures).toBe(1);
    expect(account?.regressions).toBe(1);
    expect(context?.dependencies[0]?.name).toBe("account-sdk");
    expect(context?.dependencies[0]?.lastDecision).toBe("REGRESSION");
    expect(context?.regressions[0]?.key).toBe("probe:account");
    expect(context?.regressions[0]?.count).toBe(1);
    expect(context?.graph?.entities).toHaveLength(2);
    expect(context?.graph?.relations).toHaveLength(1);

    expect(loadHistoricalContext(undefined, { repositoryRoot: repoRoot, projectSubpath: "." })).toBeUndefined();
    expect(
      loadHistoricalContext(path.join(root, "missing"), {
        repositoryRoot: repoRoot,
        projectSubpath: ".",
      })?.priorRuns
    ).toBe(0);
  });

  test("prioritizes historically risky probes and produces history-informed recommendations", () => {
    const root = tempDir("relink-history-priority-");
    const historyDir = path.join(root, "history");
    const repoRoot = path.join(root, "repo");
    writeFiles(historyDir, {
      "run-1.json": JSON.stringify(priorEvidence(repoRoot)),
    });
    const history = loadHistoricalContext(historyDir, {
      repositoryRoot: repoRoot,
      projectSubpath: ".",
    })!;
    const account = probeSpec("/api/account", "account");
    const health = probeSpec("/health", "health");
    const orders = probeSpec("/api/orders", "orders");
    expect(prioritizeProbes([health, orders, account], history).map((probe) => probe.path)).toEqual([
      "/api/account",
      "/health",
      "/api/orders",
    ]);

    const regression: Regression = {
      id: "probe:account:status",
      kind: "runtime-probe",
      name: "account",
      probe: "account",
      message: "account status changed again",
    };
    const enriched = enrichHistoricalContext(history, {
      currentProbes: [health, account],
      currentDependencies: [
        { ecosystem: "node", name: "account-sdk", from: "2.0.0", to: "3.0.0", kind: "direct" },
      ],
      currentRegressions: [regression],
    });
    expect(enriched.recommendations.join(" ")).toContain("prior regression");
    expect(enriched.recommendations.join(" ")).toContain("account-sdk");
    expect(enriched.recommendations.join(" ")).toContain("matches 1 prior occurrence");
  });
});
