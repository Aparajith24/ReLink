import fs from "node:fs";
import path from "node:path";
import type {
  BehaviourGraph,
  DependencyChange,
  GraphEntity,
  GraphRelation,
  HistoricalContext,
  HistoricalDependencyStats,
  HistoricalProbeStats,
  HistoricalRegressionRecord,
  PolicyDecisionValue,
  ProbeSpec,
  Regression,
  RunEvidence,
} from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectJsonFiles(dir: string, depth = 0): string[] {
  if (depth > 4 || !fs.existsSync(dir)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectJsonFiles(full, depth + 1));
    else if (entry.isFile() && entry.name.endsWith(".json")) files.push(full);
  }
  return files.sort();
}

function asEvidence(value: unknown): RunEvidence | null {
  if (!isRecord(value) || value.schemaVersion !== "relink.evidence.v1") return null;
  if (!isRecord(value.repository)) return null;
  if (typeof value.repository.root !== "string" || typeof value.repository.projectSubpath !== "string") {
    return null;
  }
  if (!Array.isArray(value.probes)) return null;
  if (value.dependencyChanges !== undefined && !Array.isArray(value.dependencyChanges)) return null;
  return value as unknown as RunEvidence;
}

function decisionOf(evidence: RunEvidence): PolicyDecisionValue | undefined {
  const decision = evidence.policy?.decision;
  return decision;
}

function probeKey(probe: { method?: unknown; path?: unknown } | undefined): string | null {
  if (!probe || typeof probe.method !== "string" || typeof probe.path !== "string") return null;
  return `${probe.method} ${probe.path}`;
}

function regressionKey(regression: Regression): string {
  if (regression.probe) return `probe:${regression.probe}`;
  return `regression:${regression.kind}:${regression.name}`;
}

function mergeGraph(
  entities: Map<string, GraphEntity>,
  relations: Map<string, GraphRelation>,
  graph: unknown
): void {
  if (!isRecord(graph) || !Array.isArray(graph.entities) || !Array.isArray(graph.relations)) return;
  for (const entity of graph.entities) {
    if (!isRecord(entity) || typeof entity.id !== "string" || typeof entity.type !== "string") continue;
    if (!entities.has(entity.id)) {
      entities.set(entity.id, entity as unknown as GraphEntity);
    }
  }
  for (const relation of graph.relations) {
    if (
      !isRecord(relation) ||
      typeof relation.from !== "string" ||
      typeof relation.to !== "string" ||
      typeof relation.type !== "string"
    ) {
      continue;
    }
    const key = `${relation.from}->${relation.type}->${relation.to}`;
    if (!relations.has(key)) relations.set(key, relation as unknown as GraphRelation);
  }
}

/**
 * Loads prior `relink.evidence.v1` files from a directory, filters them to the
 * current repository/project, aggregates probe/dependency/regression history,
 * and merges their behavior graph projections for historical context.
 */
export function loadHistoricalContext(
  historyDir: string | undefined,
  scope: { repositoryRoot: string; projectSubpath: string }
): HistoricalContext | undefined {
  if (!historyDir) return undefined;
  const root = path.resolve(scope.repositoryRoot);
  const probes = new Map<string, HistoricalProbeStats>();
  const dependencies = new Map<string, HistoricalDependencyStats>();
  const regressions = new Map<string, HistoricalRegressionRecord>();
  const graphEntities = new Map<string, GraphEntity>();
  const graphRelations = new Map<string, GraphRelation>();
  let priorRuns = 0;

  for (const file of collectJsonFiles(historyDir)) {
    let parsed: unknown;
    try {
      if (fs.statSync(file).size > 32 * 1024 * 1024) continue;
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    const evidence = asEvidence(parsed);
    if (!evidence) continue;
    if (path.resolve(evidence.repository.root) !== root) continue;
    if (evidence.repository.projectSubpath !== scope.projectSubpath) continue;
    priorRuns += 1;
    const lastDecision = decisionOf(evidence);
    const seenRegressionKeys = new Set<string>();
    const regressedProbeKeys = new Set<string>();

    for (const execution of evidence.probes) {
      const key = probeKey(execution.probe);
      if (!key) continue;
      const existing =
        probes.get(key) ??
        ({
          key,
          name: execution.probe.name,
          method: execution.probe.method,
          path: execution.probe.path,
          executions: 0,
          passes: 0,
          failures: 0,
          baselineFailures: 0,
          candidateFailures: 0,
          regressions: 0,
        } satisfies HistoricalProbeStats);
      existing.name = execution.probe.name;
      existing.executions += 1;
      if (execution.status === "PASS") existing.passes += 1;
      if (execution.status === "FAIL") existing.failures += 1;
      if (execution.ref === "baseline" && execution.status === "FAIL") existing.baselineFailures += 1;
      if (execution.ref === "candidate" && execution.status === "FAIL") existing.candidateFailures += 1;
      existing.lastStatus = execution.status;
      if (lastDecision) existing.lastDecision = lastDecision;
      if (evidence.createdAt) existing.lastSeenAt = evidence.createdAt;
      probes.set(key, existing);
    }

    for (const regression of evidence.regressions ?? []) {
      const key = regressionKey(regression);
      if (!seenRegressionKeys.has(key)) {
        const existing =
          regressions.get(key) ??
          ({
            key,
            kind: regression.kind,
            name: regression.name,
            count: 0,
            lastMessage: regression.message,
          } satisfies HistoricalRegressionRecord);
        existing.kind = regression.kind;
        existing.name = regression.name;
        existing.count += 1;
        existing.lastMessage = regression.message;
        if (evidence.createdAt) existing.lastSeenAt = evidence.createdAt;
        if (regression.probe) {
          existing.probe = regression.probe;
          const matching = evidence.probes.filter((probe) => probe.probe.name === regression.probe);
          for (const probe of matching) {
            const routeKey = probeKey(probe.probe);
            if (routeKey) {
              existing.routeKey = routeKey;
              regressedProbeKeys.add(routeKey);
            }
          }
        }
        regressions.set(key, existing);
        seenRegressionKeys.add(key);
      }
    }
    for (const key of regressedProbeKeys) {
      const stats = probes.get(key);
      if (stats) stats.regressions += 1;
    }

    for (const change of evidence.dependencyChanges ?? []) {
      const key = `${change.ecosystem}:${change.name}`;
      const existing =
        dependencies.get(key) ??
        ({
          key,
          ecosystem: change.ecosystem,
          name: change.name,
          changes: 0,
          lastFrom: change.from,
          lastTo: change.to,
        } satisfies HistoricalDependencyStats);
      existing.changes += 1;
      existing.lastFrom = change.from;
      existing.lastTo = change.to;
      if (lastDecision) existing.lastDecision = lastDecision;
      if (evidence.createdAt) existing.lastSeenAt = evidence.createdAt;
      dependencies.set(key, existing);
    }

    mergeGraph(graphEntities, graphRelations, evidence.behaviorGraph);
  }

  const graph: BehaviourGraph | undefined =
    graphEntities.size > 0
      ? {
          schemaVersion: "relink.behavior-graph.v1",
          entities: Array.from(graphEntities.values()),
          relations: Array.from(graphRelations.values()),
        }
      : undefined;

  return {
    schemaVersion: "relink.history.v1",
    ...(historyDir ? { sourceDir: historyDir } : {}),
    repositoryRoot: root,
    projectSubpath: scope.projectSubpath,
    priorRuns,
    probes: Array.from(probes.values()).sort((a, b) => b.regressions - a.regressions || a.key.localeCompare(b.key)),
    dependencies: Array.from(dependencies.values()).sort((a, b) => b.changes - a.changes || a.key.localeCompare(b.key)),
    regressions: Array.from(regressions.values()).sort((a, b) => b.count - a.count || a.key.localeCompare(b.key)),
    recommendations: [],
    ...(graph ? { graph } : {}),
  };
}

/** Stable risk ordering for probes; historical regressions/failures run first. */
export function prioritizeProbes(probes: ProbeSpec[], history: HistoricalContext): ProbeSpec[] {
  if (history.probes.length === 0) return probes;
  const scores = new Map(
    history.probes.map((probe) => [probe.key, probe.regressions * 100 + probe.failures * 10 + probe.candidateFailures * 5])
  );
  return probes
    .map((probe, index) => ({
      probe,
      index,
      score: scores.get(`${probe.method} ${probe.path}`) ?? 0,
    }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map((entry) => entry.probe);
}

export function enrichHistoricalContext(
  base: HistoricalContext,
  current: {
    currentProbes: ProbeSpec[];
    currentDependencies: DependencyChange[];
    currentRegressions: Regression[];
  }
): HistoricalContext {
  const recommendations = new Set<string>();
  const currentProbeKeys = new Set(current.currentProbes.map((probe) => `${probe.method} ${probe.path}`));
  const historiesByKey = new Map(base.probes.map((probe) => [probe.key, probe]));
  for (const probe of current.currentProbes) {
    const key = `${probe.method} ${probe.path}`;
    const stats = historiesByKey.get(key);
    if (stats && stats.regressions > 0) {
      recommendations.add(
        `Probe ${probe.name} (${key}) had ${stats.regressions} prior regression(s); prioritize it and inspect assertion results.`
      );
    } else if (!stats && base.priorRuns > 0) {
      recommendations.add(`No prior evidence for probe ${probe.name} (${key}); treat its first result as new coverage.`);
    }
  }
  for (const stats of base.probes) {
    if (stats.regressions > 0 && !currentProbeKeys.has(stats.key)) {
      recommendations.add(
        `Previously regressed probe ${stats.name} (${stats.key}) is not in the current probe set; consider restoring it.`
      );
    }
  }
  const dependencyHistory = new Map(base.dependencies.map((dep) => [dep.key, dep]));
  for (const change of current.currentDependencies) {
    const stats = dependencyHistory.get(`${change.ecosystem}:${change.name}`);
    if (stats && stats.changes > 0) {
      recommendations.add(
        `Dependency ${change.name} has ${stats.changes} prior recorded change(s) (last ${stats.lastFrom} -> ${stats.lastTo}).`
      );
    }
  }
  for (const regression of current.currentRegressions) {
    const historical = base.regressions.find((entry) => entry.key === regressionKey(regression));
    if (historical) {
      recommendations.add(
        `Regression ${historical.key} matches ${historical.count} prior occurrence(s); investigate recurrence and previous evidence.`
      );
    }
  }
  return {
    ...base,
    recommendations: Array.from(recommendations).sort(),
  };
}
