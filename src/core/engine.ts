import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ArtifactStore, sha256 } from "./artifacts.js";
import { ConfigError, loadConfig, type CliOptions, type LoadConfigOptions } from "./config.js";
import {
  DockerExecutionEnvironment,
  LocalExecutionEnvironment,
  type ExecutionEnvironment,
} from "./executor.js";
import {
  buildBehaviourGraph,
  writeEvidenceFile,
} from "./evidence.js";
import {
  createWorktree,
  resolveCommit,
  validateGitRepository,
  type WorktreeHandle,
} from "./git.js";
import { RunStateMachine } from "./lifecycle.js";
import { evaluatePolicy } from "./policy.js";
import { loadHistoricalContext, enrichHistoricalContext } from "./history.js";
import { buildVerificationPlan } from "./plan.js";
import { buildSummaryJson, renderVerificationReport } from "./report.js";
import type { VulnerabilityFinding } from "./findings.js";
import type {
  AIConfigPlanAudit,
  CheckOutcome,
  CommandRecord,
  DependencyChange,
  EvidenceArtifacts,
  NormalizedConfig,
  RefRun,
  RouteEvidence,
  RunEvidence,
  RunMode,
  RunState,
  SetupDiagnostic,
  StateTransition,
  VerificationPlan,
  VerificationResult,
} from "./types.js";
import { NodeAdapter } from "../adapters/node.js";
import { PythonAdapter } from "../adapters/python.js";
import { JavaSpringAdapter } from "../adapters/java.js";
import { JavaGradleAdapter, isGradleProjectAt } from "../adapters/java-gradle.js";

const LOCAL_LIMITATION =
  "Executor is a local child-process runner with minimal environment, timeouts and temp Git worktrees; it is not a container/OS/network sandbox.";
const DOCKER_LIMITATION =
  "Docker executor isolates commands in disposable containers with workspace-only mounts and explicit environment, but the Docker daemon and host remain a trusted boundary; production multi-tenant hardening is not claimed.";

function makeRunId(): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:.TZ]/g, "")
    .slice(0, 14);
  return `relink-${stamp}-${crypto.randomBytes(3).toString("hex")}`;
}

function checkForRef(
  refName: "baseline" | "candidate" | "remediated",
  check: CheckOutcome
): CheckOutcome {
  return {
    ...check,
    id: `${refName}:${check.id}`,
    ref: refName,
  };
}

function collectEvidenceChecks(
  baseline: RefRun,
  candidate: RefRun,
  remediated?: RefRun
): CheckOutcome[] {
  const checks: CheckOutcome[] = [];
  const add = (run: RefRun | undefined, refName: "baseline" | "candidate" | "remediated") => {
    if (!run) return;
    if (run.setup) checks.push(checkForRef(refName, run.setup));
    if (run.install) checks.push(checkForRef(refName, run.install));
    checks.push(checkForRef(refName, run.build));
    checks.push({
      id: `${refName}:tests`,
      kind: "test",
      name: "existing tests",
      ref: refName,
      status: run.tests.status,
      commandId: run.tests.commandId,
      reason: run.tests.skippedReason,
      details: { total: run.tests.total, failed: run.tests.failed },
    });
    if (run.runtime) {
      const status = !run.runtime.available
        ? "UNVERIFIED"
        : run.runtime.started
          ? "PASS"
          : "FAIL";
      checks.push({
        id: `${refName}:runtime-start`,
        kind: "runtime-start",
        name: "service startup",
        ref: refName,
        status,
        commandId: run.runtime.serviceCommandId ?? null,
        reason: !run.runtime.available
          ? run.runtime.limitation ?? "runtime verification unavailable"
          : run.runtime.started
            ? undefined
            : run.runtime.error ?? "service failed to start",
        details: {
          available: run.runtime.available,
          started: run.runtime.started,
          probes: run.runtime.probes.length,
        },
      });
    }
  };
  add(baseline, "baseline");
  add(candidate, "candidate");
  add(remediated, "remediated");
  return checks;
}

function collectLimitations(
  base: Iterable<string>,
  refRuns: Array<RefRun | undefined>
): string[] {
  const set = new Set<string>([...base]);
  for (const run of refRuns) {
    if (!run) continue;
    for (const limitation of run.limitations) set.add(limitation);
  }
  return Array.from(set);
}

async function cleanupWorktrees(
  handles: WorktreeHandle[],
  limitations: Set<string>
): Promise<void> {
  for (const handle of [...handles].reverse()) {
    try {
      await handle.cleanup();
    } catch (err) {
      limitations.add(
        `worktree cleanup for ${handle.refName} failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  handles.length = 0;
}

function toolListFor(ecosystem: RunEvidence["ecosystem"]): string[] {
  if (ecosystem === "java-spring") return ["git", "java", "mvn", "gradle"];
  if (ecosystem === "node") return ["git", "node", "npm", "pnpm", "yarn", "bun"];
  return ["git", "python3", "pytest"];
}

function buildConfigSnapshot(
  config: NormalizedConfig,
  probes: RunEvidence["config"]["probes"]
): RunEvidence["config"] {
  return {
    ecosystem: config.ecosystem,
    configFile: config.configFile,
    configSha256: config.configSha256,
    configSources: config.configSources,
    verification: config.verification,
    commands: config.commands,
    runtime: config.runtime,
    probes,
    java: config.java,
    node: config.node,
    python: config.python,
    execution: config.execution,
    secrets: config.secrets,
    ...(config.auth ? { auth: config.auth } : {}),
    ...(config.externalServices ? { externalServices: config.externalServices } : {}),
    ...(config.historyDir ? { historyDir: config.historyDir } : {}),
  };
}

export function resolveSecretValues(
  config: NormalizedConfig,
  hostEnv: NodeJS.ProcessEnv
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [name, ref] of Object.entries(config.secrets)) {
    const value = hostEnv[ref.fromEnv];
    if (value !== undefined) values[name] = value;
  }
  return values;
}

export function createExecutionEnvironment(
  config: NormalizedConfig,
  artifactStore: ArtifactStore,
  secretValues: Record<string, string>
): ExecutionEnvironment {
  if (config.execution.mode === "docker") {
    return new DockerExecutionEnvironment({
      artifactStore,
      image: config.execution.image,
      network: config.execution.network,
      cpus: config.execution.cpus,
      memoryMb: config.execution.memoryMb,
      pidsLimit: config.execution.pidsLimit,
      tmpfsSizeMb: config.execution.tmpfsSizeMb,
      readOnlyRootfs: config.execution.readOnlyRootfs,
      secretValues: Object.values(secretValues),
      defaultTimeoutMs: config.timeoutMs,
    });
  }
  return new LocalExecutionEnvironment({
    artifactStore,
    defaultTimeoutMs: config.timeoutMs,
    secretValues: Object.values(secretValues),
  });
}

export interface RunVerificationOptions {
  config: NormalizedConfig;
  mode: RunMode;
  hostEnv?: NodeJS.ProcessEnv;
  aiPlan?: AIConfigPlanAudit;
  findings?: VulnerabilityFinding[];
}

export async function runVerification(
  options: RunVerificationOptions
): Promise<VerificationResult> {
  const { config, mode } = options;
  const historicalBase = config.historyDir
    ? loadHistoricalContext(config.historyDir, {
        repositoryRoot: config.repo,
        projectSubpath: config.project,
      })
    : undefined;
  const runId = makeRunId();
  const stateMachine = new RunStateMachine();
  const artifactStore = new ArtifactStore(config.outputs.artifactsDir, runId);
  const hostEnv = options.hostEnv ?? process.env;
  const referencedSecrets = Array.from(
    new Set([
      ...Object.values(config.commands.env ?? {}).flatMap((value) =>
        Array.from(value.matchAll(/\$\{secret:([A-Za-z_][A-Za-z0-9_]*)\}/g), (m) => m[1])
      ),
      ...Object.values(config.runtime.env).flatMap((value) =>
        Array.from(value.matchAll(/\$\{secret:([A-Za-z_][A-Za-z0-9_]*)\}/g), (m) => m[1])
      ),
      ...(config.runtime.dependencies ?? []).flatMap((dep) =>
        Object.values(dep.env ?? {}).flatMap((value) =>
          Array.from(value.matchAll(/\$\{secret:([A-Za-z_][A-Za-z0-9_]*)\}/g), (m) => m[1])
        )
      ),
      ...config.probes.flatMap((probe) => [
        ...Object.values(probe.headers ?? {}).flatMap((value) =>
          Array.from(value.matchAll(/\$\{secret:([A-Za-z_][A-Za-z0-9_]*)\}/g), (m) => m[1])
        ),
        ...Array.from((probe.body ?? "").matchAll(/\$\{secret:([A-Za-z_][A-Za-z0-9_]*)\}/g), (m) => m[1]),
        ...Array.from(probe.path.matchAll(/\$\{secret:([A-Za-z_][A-Za-z0-9_]*)\}/g), (m) => m[1]),
      ]),
      ...Object.values(config.auth ?? {}).flatMap((fixture) => [
        ...Object.values(fixture.login.headers ?? {}).flatMap((value) =>
          Array.from(value.matchAll(/\$\{secret:([A-Za-z_][A-Za-z0-9_]*)\}/g), (m) => m[1])
        ),
        ...Array.from((fixture.login.body ?? "").matchAll(/\$\{secret:([A-Za-z_][A-Za-z0-9_]*)\}/g), (m) => m[1]),
        ...Array.from(fixture.login.path.matchAll(/\$\{secret:([A-Za-z_][A-Za-z0-9_]*)\}/g), (m) => m[1]),
      ]),
    ])
  );
  for (const name of referencedSecrets) {
    const ref = config.secrets[name];
    if (!ref) throw new ConfigError(`configuration references undefined secret ${name}`);
    if (hostEnv[ref.fromEnv] === undefined) {
      throw new ConfigError(`required secret ${name} is not set in host environment variable ${ref.fromEnv}`);
    }
  }
  for (const service of config.externalServices ?? []) {
    if (service.mode !== "user-required") continue;
    const missing = (service.requiredEnv ?? []).filter((key) => config.runtime.env[key] === undefined);
    if (missing.length > 0) {
      throw new ConfigError(
        `external service ${service.name} requires environment variables: ${missing.join(", ")}; set them under runtime.env (use secret references for credentials) or change externalServices mode`
      );
    }
  }
  const secretValues = resolveSecretValues(config, hostEnv);
  const env = createExecutionEnvironment(config, artifactStore, secretValues);
  const gitEnv: ExecutionEnvironment =
    config.execution.mode === "docker"
      ? new LocalExecutionEnvironment({ artifactStore, defaultTimeoutMs: config.timeoutMs })
      : env;
  const baseLimitation =
    config.execution.mode === "docker"
      ? `${DOCKER_LIMITATION}${config.execution.network === "registry" ? " Network mode is registry/bridge (explicitly opted in), not a registry allowlist." : ""}`
      : LOCAL_LIMITATION;
  const limitations = new Set<string>([baseLimitation]);
  for (const limitation of options.aiPlan?.limitations ?? []) limitations.add(limitation);
  const worktrees: WorktreeHandle[] = [];
  const collectedDiagnostics: SetupDiagnostic[] = [];
  let verificationPlan: VerificationPlan | undefined;
  let baselineRun: RefRun | undefined;
  let candidateRun: RefRun | undefined;
  let remediatedRun: RefRun | undefined;
  let baselineRepeatRun: RefRun | undefined;
  let dependencyChanges: DependencyChange[] = [];
  let routeEvidence: RouteEvidence[] = [];
  let adapterCommands: CommandRecord[] = [];
  let remediationEvidence: RunEvidence["remediation"] = [];
  let probeSpecsForConfig: RunEvidence["config"]["probes"] = config.probes;
  let capabilities: RunEvidence["capabilities"] = [];
  let sharedDataRoot: string | undefined;
  const cleanupSharedData = () => {
    if (!sharedDataRoot) return;
    try {
      fs.rmSync(sharedDataRoot, { recursive: true, force: true });
    } catch (err) {
      limitations.add(
        `shared data cleanup failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    sharedDataRoot = undefined;
  };

  try {
    stateMachine.transition("validating");
    await validateGitRepository(gitEnv, config.repo);
    const baseCommit = await resolveCommit(gitEnv, config.repo, config.base, "baseline");
    const candidateCommit = await resolveCommit(
      gitEnv,
      config.repo,
      config.candidate,
      "candidate"
    );
    const remediatedCommit = config.remediated
      ? await resolveCommit(gitEnv, config.repo, config.remediated, "remediated")
      : undefined;

    stateMachine.transition("preparing");
    verificationPlan = buildVerificationPlan(config);
    const preflight = (await env.preflight?.()) ?? [];
    collectedDiagnostics.push(...preflight);
    const fatalPreflight = preflight.find((diagnostic) => diagnostic.severity === "error");
    if (fatalPreflight) {
      throw new Error(`environment preflight failed: ${fatalPreflight.message}`);
    }
    if (config.runtime.data?.reset === "shared") {
      if (config.execution.mode === "docker" && env.cacheRoot) {
        sharedDataRoot = path.join(env.cacheRoot, ".relink-shared-data", runId);
        fs.mkdirSync(sharedDataRoot, { recursive: true, mode: 0o777 });
        try {
          fs.chmodSync(sharedDataRoot, 0o777);
        } catch {
          // Best effort; the mounted cache is world-writable in Docker mode.
        }
      } else {
        sharedDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), `relink-shared-${runId}-`));
      }
    }

    const configuredProjectDir = path.join(config.repo, config.project);
    const useGradle =
      config.ecosystem === "java-spring" &&
      isGradleProjectAt(configuredProjectDir) &&
      !fs.existsSync(path.join(configuredProjectDir, "pom.xml"));
    if (config.ecosystem === "java-spring" && !useGradle) {
      const javaAdapter = new JavaSpringAdapter();
      capabilities = javaAdapter.capabilities();
      if (config.verification.noiseBaseline) {
        limitations.add(
          "baseline noise check is not implemented for the Maven deep engine; verify with a staged adapter or rerun without noiseBaseline"
        );
      }
      stateMachine.transition("verifying");
      const output = await javaAdapter.runAll({
        config,
        artifactStore,
        env,
        secretValues,
        runId,
        mode,
        ...(historicalBase ? { history: historicalBase } : {}),
        ...(sharedDataRoot ? { sharedDataRoot } : {}),
      });
      baselineRun = output.baseline;
      candidateRun = output.candidate;
      remediatedRun = output.remediated;
      dependencyChanges = output.dependencyChanges;
      routeEvidence = output.routeEvidence;
      adapterCommands = output.commands;
      remediationEvidence = output.remediation;
      collectedDiagnostics.push(...output.diagnostics);
      probeSpecsForConfig = output.probeSpecs.length > 0 ? output.probeSpecs : config.probes;
      for (const limitation of output.limitations) limitations.add(limitation);
      stateMachine.transition("analyzing");
    } else {
      const adapter =
        config.ecosystem === "node"
          ? new NodeAdapter()
          : config.ecosystem === "java-spring"
            ? new JavaGradleAdapter()
            : new PythonAdapter();
      capabilities = adapter.capabilities();
      const baselineWt = await createWorktree(
        gitEnv,
        config.repo,
        "baseline",
        config.base,
        baseCommit,
        config.project
      );
      worktrees.push(baselineWt);
      collectedDiagnostics.push(...baselineWt.setupDiagnostics);
      env.registerWorkspace(baselineWt.worktreeDir);
      const baselineRepeatWt = config.verification.noiseBaseline
        ? await createWorktree(
            gitEnv,
            config.repo,
            "baseline",
            config.base,
            baseCommit,
            config.project
          )
        : undefined;
      if (baselineRepeatWt) {
        worktrees.push(baselineRepeatWt);
        collectedDiagnostics.push(...baselineRepeatWt.setupDiagnostics);
        env.registerWorkspace(baselineRepeatWt.worktreeDir);
      }
      const candidateWt = await createWorktree(
        gitEnv,
        config.repo,
        "candidate",
        config.candidate,
        candidateCommit,
        config.project
      );
      worktrees.push(candidateWt);
      collectedDiagnostics.push(...candidateWt.setupDiagnostics);
      env.registerWorkspace(candidateWt.worktreeDir);
      const remediatedWt = config.remediated && remediatedCommit
        ? await createWorktree(
            gitEnv,
            config.repo,
            "remediated",
            config.remediated,
            remediatedCommit,
            config.project
          )
        : undefined;
      if (remediatedWt) {
        worktrees.push(remediatedWt);
        collectedDiagnostics.push(...remediatedWt.setupDiagnostics);
        env.registerWorkspace(remediatedWt.worktreeDir);
      }

      dependencyChanges = await adapter.diffDependencies(
        baselineWt.projectDir,
        candidateWt.projectDir,
        config
      );
      stateMachine.transition("verifying");

      const makeContext = (
        refName: "baseline" | "candidate" | "remediated",
        gitRef: string,
        commitSha: string,
        projectDir: string
      ) => ({
        repoRoot: config.repo,
        projectDir,
        config,
        runId,
        mode,
        refName,
        gitRef,
        commitSha,
        env,
        secretValues,
        ...(sharedDataRoot ? { sharedDataRoot } : {}),
        dataPhase: refName === "baseline" ? ("baseline" as const) : ("candidate" as const),
        ...(historicalBase ? { history: historicalBase } : {}),
      });

      baselineRun = await adapter.verifyRef(
        makeContext("baseline", config.base, baseCommit, baselineWt.projectDir)
      );
      baselineRepeatRun = baselineRepeatWt
        ? await adapter.verifyRef(
            makeContext("baseline", config.base, baseCommit, baselineRepeatWt.projectDir)
          )
        : undefined;
      candidateRun = await adapter.verifyRef(
        makeContext("candidate", config.candidate, candidateCommit, candidateWt.projectDir)
      );
      remediatedRun =
        remediatedWt && remediatedCommit && config.remediated
          ? await adapter.verifyRef(
              makeContext("remediated", config.remediated, remediatedCommit, remediatedWt.projectDir)
            )
          : undefined;

      stateMachine.transition("analyzing");
      await cleanupWorktrees(worktrees, limitations);
      probeSpecsForConfig = config.probes;
    }
    cleanupSharedData();

    if (!baselineRun || !candidateRun) {
      throw new Error("internal error: verification did not produce baseline and candidate runs");
    }

    const provisionalLimitations = collectLimitations(
      Array.from(limitations),
      [baselineRun, candidateRun, remediatedRun]
    );
    const allDiagnostics = [
      ...collectedDiagnostics,
      ...(baselineRun.setupDiagnostics ?? []),
      ...(candidateRun.setupDiagnostics ?? []),
      ...(remediatedRun?.setupDiagnostics ?? []),
    ].filter((diagnostic, index, list) => {
      const key = `${diagnostic.code}|${diagnostic.ref ?? ""}|${diagnostic.message}`;
      return list.findIndex((entry) => `${entry.code}|${entry.ref ?? ""}|${entry.message}` === key) === index;
    });

    if (verificationPlan) {
      for (const blocker of verificationPlan.blockers) {
        allDiagnostics.push({
          code: "PLAN_BLOCKER",
          stage: "plan",
          severity: "warning",
          message: blocker,
        });
      }
    }

    const evaluation = evaluatePolicy({
      config,
      baseline: baselineRun,
      candidate: candidateRun,
      remediated: remediatedRun,
      ...(baselineRepeatRun ? { baselineRepeat: baselineRepeatRun } : {}),
      limitations: provisionalLimitations,
      diagnostics: allDiagnostics,
    });

    const allCommands = [
      ...gitEnv.getCommands(),
      ...(gitEnv === env ? [] : env.getCommands()),
      ...adapterCommands,
    ];
    const allProbes = [
      ...(baselineRun.runtime?.probes ?? []),
      ...(candidateRun.runtime?.probes ?? []),
      ...(remediatedRun?.runtime?.probes ?? []),
    ];
    const runtimeStages = [baselineRun, candidateRun, remediatedRun]
      .filter((run): run is RefRun => Boolean(run))
      .map((run) => ({ ref: run.refName, stages: run.runtime?.stages ?? [] }))
      .filter((entry) => entry.stages.length > 0);
    const authFixtures = [baselineRun, candidateRun, remediatedRun]
      .filter((run): run is RefRun => Boolean(run))
      .flatMap((run) =>
        (run.runtime?.auth ?? []).map((fixture) => ({ ref: run.refName, ...fixture }))
      );
    const allTests = [baselineRun, candidateRun, remediatedRun]
      .filter((run): run is RefRun => Boolean(run))
      .map((run) => ({
        ...run.tests,
        ref: run.refName,
      }));
    const currentProbeSpecs = Array.from(
      new Map(
        allProbes.map((entry) => [
          `${entry.probe.method} ${entry.probe.path}`,
          entry.probe,
        ])
      ).values()
    );
    const historicalContext = historicalBase
      ? enrichHistoricalContext(historicalBase, {
          currentProbes: currentProbeSpecs,
          currentDependencies: dependencyChanges,
          currentRegressions: evaluation.regressions,
        })
      : undefined;
    const checks = collectEvidenceChecks(baselineRun, candidateRun, remediatedRun);
    const toolVersions = await env.collectToolVersions(toolListFor(config.ecosystem));

    const artifacts: EvidenceArtifacts = {
      evidencePath: config.outputs.evidence,
      reportPath: config.outputs.report,
      summaryPath: config.outputs.summary ?? undefined,
      artifactDir: artifactStore.rootDir,
    };

    const evidence: RunEvidence = {
      schemaVersion: "relink.evidence.v1",
      runId,
      createdAt: new Date().toISOString(),
      mode,
      ecosystem: config.ecosystem,
      ...(config.serviceName ? { serviceName: config.serviceName } : {}),
      stateHistory: stateMachine.transitions,
      ...(verificationPlan ? { plan: verificationPlan } : {}),
      diagnostics: allDiagnostics,
      repository: {
        root: config.repo,
        projectSubpath: config.project,
        baseRef: config.base,
        candidateRef: config.candidate,
        remediatedRef: config.remediated,
        baseCommit,
        candidateCommit,
        remediatedCommit,
      },
      config: buildConfigSnapshot(config, probeSpecsForConfig),
      environment: {
        platform: process.platform,
        arch: process.arch,
        executor: config.execution.mode,
        toolVersions,
        sandbox: config.execution.mode === "docker" ? "docker" : "none",
        sandboxNote: env.sandboxNote,
        ...(config.execution.mode === "docker"
          ? {
              image: config.execution.image,
              network: config.execution.network,
              limits: {
                cpus: config.execution.cpus,
                memoryMb: config.execution.memoryMb,
                pidsLimit: config.execution.pidsLimit,
                readOnlyRootfs: config.execution.readOnlyRootfs,
                tmpfsSizeMb: config.execution.tmpfsSizeMb,
              },
            }
          : {}),
      },
      capabilities,
      dependencyChanges,
      checks,
      tests: allTests,
      probes: allProbes,
      probeComparisons: evaluation.probeComparisons,
      stability: evaluation.stability,
      ...(runtimeStages.length > 0 ? { runtimeStages } : {}),
      ...(authFixtures.length > 0 ? { authFixtures } : {}),
      routeEvidence,
      remediation: remediationEvidence,
      regressions: evaluation.regressions,
      preExistingFailures: evaluation.preExistingFailures,
      policy: evaluation.policy,
      limitations: provisionalLimitations,
      commands: allCommands,
      artifacts,
      behaviorGraph: {
        schemaVersion: "relink.behavior-graph.v1",
        entities: [],
        relations: [],
      },
      ...(historicalContext ? { history: historicalContext } : {}),
      ...(options.aiPlan ? { aiPlan: options.aiPlan } : {}),
      ...(options.findings && options.findings.length > 0 ? { findings: options.findings } : {}),
    };
    evidence.behaviorGraph = buildBehaviourGraph(
      evidence,
      {
        baseline: baselineRun,
        candidate: candidateRun,
        remediated: remediatedRun,
      },
      evaluation.probeComparisons,
      evaluation.regressions,
      routeEvidence
    );

    const reportMarkdown = renderVerificationReport(evidence);
    const summaryJson = buildSummaryJson(evidence);

    fs.mkdirSync(path.dirname(path.resolve(config.outputs.report)), { recursive: true });
    fs.writeFileSync(config.outputs.report, reportMarkdown, "utf8");
    evidence.artifacts.reportSha256 = sha256(reportMarkdown);
    if (config.outputs.summary) {
      fs.mkdirSync(path.dirname(path.resolve(config.outputs.summary)), { recursive: true });
      const summaryText = `${JSON.stringify(summaryJson, null, 2)}\n`;
      fs.writeFileSync(config.outputs.summary, summaryText, "utf8");
      evidence.artifacts.summarySha256 = sha256(summaryText);
    }

    stateMachine.transition("completed");
    evidence.stateHistory = stateMachine.transitions;
    writeEvidenceFile(config.outputs.evidence, evidence);
    await env.cleanup?.();
    if (gitEnv !== env) await gitEnv.cleanup?.();

    return {
      runId,
      mode,
      ecosystem: config.ecosystem,
      config,
      evidence,
      evidencePath: config.outputs.evidence,
      reportPath: config.outputs.report,
      summaryPath: config.outputs.summary,
      reportMarkdown,
      summaryJson,
    };
  } catch (err) {
    stateMachine.fail(err);
    await cleanupWorktrees(worktrees, limitations);
    cleanupSharedData();
    try {
      const failurePayload = {
        schemaVersion: "relink.failure.v1",
        runId,
        createdAt: new Date().toISOString(),
        error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
        stateHistory: stateMachine.transitions,
        ...(verificationPlan ? { plan: verificationPlan } : {}),
        diagnostics: collectedDiagnostics,
        commands: [
          ...gitEnv.getCommands(),
          ...(gitEnv === env ? [] : env.getCommands()),
        ],
        artifacts: { artifactDir: artifactStore.rootDir },
      };
      fs.mkdirSync(path.dirname(path.resolve(config.outputs.evidence)), { recursive: true });
      fs.writeFileSync(
        config.outputs.evidence,
        `${JSON.stringify(failurePayload, null, 2)}\n`,
        "utf8"
      );
    } catch {
      // Preserve the original failure; logs already persisted under the artifact store.
    }
    try {
      await env.cleanup?.();
      if (gitEnv !== env) await gitEnv.cleanup?.();
    } catch {
      // cleanup is best effort
    }
    throw err;
  }
}

export function runVerificationFromCli(
  cli: CliOptions,
  options?: { cwd?: string; mode?: RunMode; demoDefaults?: LoadConfigOptions["demoDefaults"] }
): Promise<VerificationResult> {
  const config = loadConfig({
    cli,
    cwd: options?.cwd,
    demoDefaults: options?.demoDefaults,
  });
  return runVerification({ config, mode: options?.mode ?? "real" });
}

export type { RunState, StateTransition };
