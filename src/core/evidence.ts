import fs from "node:fs";
import path from "node:path";
import { sha256 } from "./artifacts.js";
import type {
  BehaviourGraph,
  GraphEntity,
  GraphRelation,
  ProbeComparison,
  RefRun,
  Regression,
  RouteEvidence,
  RunEvidence,
} from "./types.js";

function addEntity(
  entities: Map<string, GraphEntity>,
  id: string,
  type: GraphEntity["type"],
  attributes: Record<string, unknown>
): void {
  if (!entities.has(id)) entities.set(id, { id, type, attributes });
}

function addRelation(
  relations: GraphRelation[],
  seen: Set<string>,
  from: string,
  to: string,
  type: GraphRelation["type"],
  attributes?: Record<string, unknown>
): void {
  const key = `${from}->${type}->${to}`;
  if (seen.has(key)) return;
  seen.add(key);
  relations.push({ from, to, type, ...(attributes ? { attributes } : {}) });
}

/**
 * Produces a deterministic, typed projection of one verification run into the
 * Software Behaviour Evidence Graph. It is intentionally a relational-shaped
 * JSON graph now; no graph database is introduced.
 */
export function buildBehaviourGraph(
  evidence: Omit<RunEvidence, "behaviorGraph">,
  refRuns: { baseline: RefRun; candidate: RefRun; remediated?: RefRun },
  probeComparisons: ProbeComparison[],
  regressions: Regression[],
  routeEvidence: RouteEvidence[]
): BehaviourGraph {
  const entities = new Map<string, GraphEntity>();
  const relations: GraphRelation[] = [];
  const seenRelations = new Set<string>();

  const repoId = `repository:${evidence.repository.root}`;
  addEntity(entities, repoId, "repository", {
    root: evidence.repository.root,
    project: evidence.repository.projectSubpath,
  });

  const runId = `verification_run:${evidence.runId}`;
  addEntity(entities, runId, "verification_run", {
    mode: evidence.mode,
    ecosystem: evidence.ecosystem,
    decision: evidence.policy.decision,
    configSha256: evidence.config.configSha256,
  });

  const commitIds = new Map<string, string>();
  for (const [refName, commitSha] of [
    ["baseline", evidence.repository.baseCommit],
    ["candidate", evidence.repository.candidateCommit],
    ...(evidence.repository.remediatedCommit
      ? [["remediated", evidence.repository.remediatedCommit] as [string, string]]
      : []),
  ] as Array<[string, string]>) {
    const id = `commit:${commitSha}`;
    commitIds.set(refName, id);
    addEntity(entities, id, "commit", { sha: commitSha, ref: refName });
    addRelation(relations, seenRelations, repoId, id, "contains");
  }
  if (commitIds.has("baseline")) {
    addRelation(relations, seenRelations, runId, commitIds.get("baseline")!, "compares");
  }
  if (commitIds.has("candidate")) {
    addRelation(relations, seenRelations, runId, commitIds.get("candidate")!, "compares");
  }
  if (commitIds.has("remediated")) {
    addRelation(relations, seenRelations, runId, commitIds.get("remediated")!, "compares");
  }

  for (const change of evidence.dependencyChanges) {
    const depId = `dependency:${change.ecosystem}:${change.name}:${change.from}->${change.to}`;
    addEntity(entities, depId, "dependency", {
      ecosystem: change.ecosystem,
      name: change.name,
      from: change.from,
      to: change.to,
      kind: change.kind,
    });
    addRelation(relations, seenRelations, runId, depId, "changed_dependency");
  }

  const routeIds = new Map<string, string>();
  for (const route of routeEvidence) {
    const id = `route:${route.method}:${route.path}`;
    routeIds.set(`${route.method} ${route.path}`, id);
    addEntity(entities, id, "route", {
      method: route.method,
      path: route.path,
      handler: route.handler ?? null,
      status: route.status ?? "unknown",
    });
    addRelation(relations, seenRelations, repoId, id, "contains");
  }

  const addRunEntities = (
    run: RefRun | undefined,
    refName: "baseline" | "candidate" | "remediated"
  ) => {
    if (!run) return;
    const commitId = `commit:${run.commitSha}`;
    const testId = `test:${refName}:${run.commitSha}`;
    addEntity(entities, testId, "test", {
      ref: refName,
      commitSha: run.commitSha,
      status: run.tests.status,
      total: run.tests.total,
      failed: run.tests.failed,
      commandId: run.tests.commandId,
    });
    addRelation(relations, seenRelations, runId, testId, "executes");
    addRelation(relations, seenRelations, testId, commitId, "observed_during");
    for (const probe of run.runtime?.probes ?? []) {
      const probeId = `probe:${refName}:${run.commitSha}:${probe.probe.name}`;
      addEntity(entities, probeId, "probe", {
        ref: refName,
        commitSha: run.commitSha,
        method: probe.probe.method,
        path: probe.probe.path,
        status: probe.status,
        httpStatus: probe.httpStatus,
        commandId: probe.commandId ?? null,
      });
      addRelation(relations, seenRelations, runId, probeId, "executes");
      addRelation(relations, seenRelations, probeId, commitId, "observed_during");
      const routeKey = `${probe.probe.method} ${probe.probe.path}`;
      const routeId = routeIds.get(routeKey);
      if (routeId) {
        addRelation(relations, seenRelations, probeId, routeId, "exercises");
      }
    }
  };
  addRunEntities(refRuns.baseline, "baseline");
  addRunEntities(refRuns.candidate, "candidate");
  addRunEntities(refRuns.remediated, "remediated");

  for (const comparison of probeComparisons) {
    if (comparison.classification === "unchanged_pass") continue;
    const id = `probe_comparison:${comparison.probe.name}`;
    addEntity(entities, id, "probe", {
      name: comparison.probe.name,
      classification: comparison.classification,
      status: comparison.status,
      reasons: comparison.reasons,
    });
    addRelation(relations, seenRelations, runId, id, "executes");
  }

  for (const regression of regressions) {
    const id = `regression:${regression.id}`;
    addEntity(entities, id, "regression", {
      kind: regression.kind,
      name: regression.name,
      message: regression.message,
    });
    addRelation(relations, seenRelations, id, runId, "observed_during");
  }

  const policyId = `policy_decision:${evidence.runId}`;
  addEntity(entities, policyId, "policy_decision", {
    decision: evidence.policy.decision,
    reasons: evidence.policy.reasons,
    requiredCoverage: evidence.policy.coverage.required,
    achievedCoverage: evidence.policy.coverage.achieved,
  });
  addRelation(relations, seenRelations, runId, policyId, "produced");

  for (const [artifactId, artifactPath] of [
    ["evidence", evidence.artifacts.evidencePath],
    ["report", evidence.artifacts.reportPath],
    ["summary", evidence.artifacts.summaryPath],
    ["artifacts", evidence.artifacts.artifactDir],
  ] as Array<[string, string | undefined]>) {
    if (!artifactPath) continue;
    const id = `evidence_artifact:${artifactId}:${artifactPath}`;
    addEntity(entities, id, "evidence_artifact", { kind: artifactId, path: artifactPath });
    addRelation(relations, seenRelations, runId, id, "produced");
  }

  return {
    schemaVersion: "relink.behavior-graph.v1",
    entities: Array.from(entities.values()),
    relations,
  };
}

export function writeEvidenceFile(filePath: string, evidence: RunEvidence): { path: string; sha256: string } {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  const payload = `${JSON.stringify(evidence, null, 2)}\n`;
  const tempPath = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tempPath, payload, "utf8");
  fs.renameSync(tempPath, filePath);
  return { path: filePath, sha256: sha256(payload) };
}
