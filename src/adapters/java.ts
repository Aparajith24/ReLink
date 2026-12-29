import path from "node:path";
import type {
  AdapterContext,
  Capability,
  CheckOutcome,
  CommandRecord,
  DependencyChange,
  HistoricalContext,
  HttpMethod,
  NormalizedConfig,
  ProbeExecution,
  ProbeSpec,
  RefRun,
  RefName,
  RemediationEvidence,
  RouteEvidence,
  RunMode,
  RuntimeRefResult,
  SetupDiagnostic,
  TestFailure,
  TestOutcome,
} from "../core/types.js";
import { sha256, type ArtifactStore } from "../core/artifacts.js";
import { evaluatePolicy } from "../core/policy.js";
import { resolveSecretTemplates } from "../core/redaction.js";
import { runRuntimeProbes } from "../core/runtime.js";
import {
  JavaUpgradeVerificationEngine,
  type DiscoveredRoute,
  type EngineCommandEvent,
  type HttpCheckResult,
  type JavaEngineTelemetry,
  type JavaRuntimeRunner,
  type RefVerifyResult,
} from "../verification-engine.js";
import { attemptRemediation, type RemediationAttempt } from "../remediation.js";
import type { ExecutionEnvironment } from "../core/executor.js";

export interface JavaAdapterRunOptions {
  config: NormalizedConfig;
  artifactStore: ArtifactStore;
  env: ExecutionEnvironment;
  secretValues?: Record<string, string>;
  runId: string;
  mode: RunMode;
  sharedDataRoot?: string;
  history?: HistoricalContext;
}

export interface JavaAdapterOutput {
  baseline: RefRun;
  candidate: RefRun;
  remediated?: RefRun;
  dependencyChanges: DependencyChange[];
  commands: CommandRecord[];
  limitations: string[];
  routeEvidence: RouteEvidence[];
  remediation: RemediationEvidence[];
  probeSpecs: ProbeSpec[];
  diagnostics: SetupDiagnostic[];
}

function commandSummary(event: EngineCommandEvent): string {
  const parts = [event.label, event.command, ...event.args, `cwd=${event.cwd}`, `exit=${event.exitCode}`];
  if (event.error) parts.push(`error=${event.error}`);
  return parts.join("\n");
}

function toCommandRecord(
  event: EngineCommandEvent,
  index: number,
  artifactStore: ArtifactStore
): CommandRecord {
  const id = `java-cmd-${String(index + 1).padStart(4, "0")}`;
  const log = artifactStore.writeLog(
    id,
    event.label,
    [
      commandSummary(event),
      `startedAt: ${event.startedAt}`,
      `endedAt: ${event.endedAt}`,
      `durationMs: ${event.durationMs}`,
      `signal: ${event.signal}`,
      `timedOut: ${event.timedOut}`,
      "",
      "--- stdout ---",
      event.stdout,
      "",
      "--- stderr ---",
      event.stderr,
      "",
    ].join("\n")
  );
  return {
    id,
    label: event.label,
    ref: event.ref,
    commitSha: event.commitSha,
    command: event.command,
    args: [...event.args],
    display: [event.command, ...event.args].join(" "),
    cwd: event.cwd,
    startedAt: event.startedAt,
    endedAt: event.endedAt,
    durationMs: event.durationMs,
    exitCode: event.exitCode,
    signal: event.signal,
    timedOut: event.timedOut,
    stdoutSha256: sha256(event.stdout),
    stderrSha256: sha256(event.stderr),
    logArtifact: log.path,
    logSha256: log.sha256,
    error: event.error,
  };
}

function lastMatchingCommand(
  commands: CommandRecord[],
  refName: RefName,
  predicate: (command: CommandRecord) => boolean
): CommandRecord | undefined {
  for (let i = commands.length - 1; i >= 0; i--) {
    const command = commands[i];
    if (command.ref === refName && predicate(command)) return command;
  }
  return undefined;
}

function isMavenCommandName(command: string): boolean {
  return (
    command === "mvn" ||
    command === "./mvnw" ||
    command === "mvnw" ||
    command === "mvnw.cmd" ||
    command.endsWith("/mvn") ||
    command.endsWith("/mvnw")
  );
}

function lastMavenBuildCommand(
  commands: CommandRecord[],
  refName: RefName
): CommandRecord | undefined {
  return lastMatchingCommand(
    commands,
    refName,
    (command) => isMavenCommandName(command.command) && command.args.includes("test")
  );
}

function lastConfiguredCommand(
  commands: CommandRecord[],
  refName: RefName,
  label: string
): CommandRecord | undefined {
  return lastMatchingCommand(commands, refName, (command) => command.label === label);
}

function lastMavenServiceCommand(
  commands: CommandRecord[],
  refName: RefName
): CommandRecord | undefined {
  return lastMatchingCommand(commands, refName, (command) => command.command === "java");
}

function makeDerivedProbeSpecs(routes: DiscoveredRoute[]): ProbeSpec[] {
  const specs: ProbeSpec[] = [];
  const names = new Set<string>();
  for (const route of routes) {
    const method = route.httpMethod as HttpMethod;
    const baseName = `${method} ${route.path}`;
    let name = baseName;
    let suffix = 2;
    while (names.has(name)) name = `${baseName} #${suffix++}`;
    names.add(name);
    specs.push({
      name,
      method,
      path: route.path,
      ...(route.inputJson ? { body: route.inputJson } : {}),
      compareBody: false,
      source: "java-engine:derived",
    });
  }
  return specs;
}

function mergeProbeSpecs(configured: ProbeSpec[], derived: ProbeSpec[]): ProbeSpec[] {
  const merged = [...configured];
  const names = new Set(merged.map((probe) => probe.name));
  const routes = new Set(merged.map((probe) => `${probe.method} ${probe.path}`));
  for (const probe of derived) {
    const routeKey = `${probe.method} ${probe.path}`;
    if (routes.has(routeKey)) continue;
    let name = probe.name;
    let suffix = 2;
    while (names.has(name)) name = `${probe.name} #${suffix++}`;
    names.add(name);
    routes.add(routeKey);
    merged.push({ ...probe, name });
  }
  return merged;
}

function probeExecutionFromLegacy(
  spec: ProbeSpec,
  refName: RefName,
  commitSha: string,
  row: HttpCheckResult | undefined,
  serviceCommandId: string | null
): ProbeExecution {
  if (!row) {
    return {
      probe: spec,
      ref: refName,
      commitSha,
      status: "UNVERIFIED",
      httpStatus: null,
      bodySha256: null,
      bodyBytes: 0,
      durationMs: 0,
      commandId: serviceCommandId,
      error: "Java engine did not produce a result for this probe",
    };
  }
  const status: ProbeExecution["status"] =
    row.status <= 0 || !row.status
      ? "UNKNOWN"
      : !row.passed || row.status >= 400
        ? "FAIL"
        : "PASS";
  return {
    probe: spec,
    ref: refName,
    commitSha,
    status,
    httpStatus: row.status > 0 ? row.status : null,
    bodySha256: row.bodySha256 ?? null,
    bodyBytes: 0,
    durationMs: row.durationMs ?? 0,
    commandId: serviceCommandId,
    error: row.errorMessage,
    request: {
      method: spec.method,
      path: spec.path,
      ...(spec.body !== undefined ? { bodyBytes: Buffer.byteLength(spec.body) } : {}),
    },
    expectedStatus: row.expectedStatus,
    assertions: [
      `HTTP status equals ${row.expectedStatus}`,
      ...(spec.compareBody ? ["response body SHA-256 matches baseline"] : []),
    ],
    failureReason: row.passed ? undefined : row.errorMessage ?? `expected HTTP ${row.expectedStatus}, received ${row.status > 0 ? `HTTP ${row.status}` : "no response"}`,
  };
}

function makeRuntime(
  refResult: RefVerifyResult,
  specs: ProbeSpec[],
  refName: RefName,
  commitSha: string,
  serviceCommand: CommandRecord | undefined
): RuntimeRefResult {
  const serviceCommandId = serviceCommand?.id ?? null;
  if (specs.length === 0) {
    return {
      available: false,
      started: false,
      probes: [],
      limitation:
        "no runtime probes were derived by the Java engine (no matching routes/test requests or no main class)",
    };
  }
  if (!refResult.buildOk && refResult.http.length === 0) {
    return {
      available: false,
      started: false,
      probes: [],
      serviceCommandId,
      limitation: "runtime probes skipped because the build failed",
    };
  }
  const startup = refResult.http.find((result) => result.name === "Service startup");
  if (startup) {
    const error = startup.errorMessage ?? "java service failed to start";
    return {
      available: true,
      started: false,
      probes: specs.map((spec) => ({
        probe: spec,
        ref: refName,
        commitSha,
        status: "UNVERIFIED" as const,
        httpStatus: null,
        bodySha256: null,
        bodyBytes: 0,
        durationMs: 0,
        commandId: serviceCommandId,
        error,
        failureReason: error,
        request: { method: spec.method, path: spec.path },
        assertions: [`HTTP status equals ${spec.expectedStatus ?? "expected"}`],
      })),
      serviceCommandId,
      error,
    };
  }
  if (refResult.http.length === 0) {
    return {
      available: false,
      started: false,
      probes: [],
      serviceCommandId,
      limitation: "Java engine produced no runtime probe results",
    };
  }
  const rows = new Map<string, HttpCheckResult>();
  for (const row of refResult.http) {
    rows.set(row.endpoint, row);
  }
  return {
    available: true,
    started: true,
    probes: specs.map((spec) =>
      probeExecutionFromLegacy(
        spec,
        refName,
        commitSha,
        rows.get(`${spec.method} ${spec.path}`),
        serviceCommandId
      )
    ),
    serviceCommandId,
  };
}

function makeTestOutcome(
  refResult: RefVerifyResult,
  testCommandId: string | null
): TestOutcome {
  if (!refResult.buildOk) {
    return {
      status: "UNVERIFIED",
      total: 0,
      passed: 0,
      failed: 0,
      failures: [],
      failureText: null,
      commandId: testCommandId,
      skippedReason: "Maven build/test-compilation failed before tests could complete",
    };
  }
  const summary = refResult.existing;
  if (summary.total === 0 && summary.failed === 0) {
    return {
      status: "UNVERIFIED",
      total: 0,
      passed: 0,
      failed: 0,
      failures: [],
      failureText: null,
      commandId: testCommandId,
      skippedReason: "Maven Surefire reported zero executed tests",
    };
  }
  const failures: TestFailure[] = (summary.failures ?? []).map((name) => ({ name }));
  return {
    status: summary.failed > 0 ? "FAIL" : "PASS",
    total: summary.total,
    passed: Math.max(0, summary.total - summary.failed),
    failed: summary.failed,
    failures,
    failureText: summary.failureText,
    commandId: testCommandId,
  };
}

function makeCheckOutcomes(
  refName: RefName,
  refResult: RefVerifyResult,
  buildCommandId: string | null,
  testCommandId: string | null
): { build: CheckOutcome; testsCheck: CheckOutcome } {
  const build: CheckOutcome = {
    id: "build",
    kind: "build",
    name: "Maven build/test-compile",
    ref: refName,
    status: refResult.buildOk ? "PASS" : "FAIL",
    commandId: buildCommandId,
    reason: refResult.buildOk ? undefined : "Maven build/test-compilation failed",
  };
  const testOutcome = makeTestOutcome(refResult, testCommandId);
  const testsCheck: CheckOutcome = {
    id: "tests",
    kind: "test",
    name: "Maven existing tests",
    ref: refName,
    status: testOutcome.status,
    commandId: testOutcome.commandId,
    reason: testOutcome.skippedReason,
    details: { total: testOutcome.total, failed: testOutcome.failed },
  };
  return { build, testsCheck };
}

export class JavaSpringAdapter {
  readonly id = "java-spring" as const;

  capabilities(): Capability[] {
    return [
      "dependency-diff",
      "bytecode-linkage",
      "route-graph",
      "build",
      "test",
      "runtime-probe",
    ];
  }

  async runAll(options: JavaAdapterRunOptions): Promise<JavaAdapterOutput> {
    const { config, artifactStore, env } = options;
    const commands: CommandRecord[] = [];
    let sequence = 0;
    const telemetry: JavaEngineTelemetry = {
      onCommand: (event) => {
        sequence += 1;
        commands.push(toCommandRecord(event, sequence - 1, artifactStore));
      },
    };

    const runtimeRunner: JavaRuntimeRunner | undefined =
      config.runtime.command && config.runtime.command.length > 0
        ? async (input) => {
            const runtimeContext: AdapterContext = {
              repoRoot: config.repo,
              projectDir: input.projectDir,
              config,
              runId: options.runId,
              mode: options.mode,
              refName: input.refName,
              gitRef: input.gitRef,
              commitSha: input.commitSha,
              env,
              secretValues: options.secretValues,
              ...(options.sharedDataRoot ? { sharedDataRoot: options.sharedDataRoot } : {}),
              dataPhase: input.refName === "baseline" ? "baseline" : "candidate",
              ...(options.history ? { history: options.history } : {}),
            };
            return runRuntimeProbes(runtimeContext, {
              probes: mergeProbeSpecs(
                config.probes,
                makeDerivedProbeSpecs(input.probeRoutes)
              ),
              command: config.runtime.command,
              commandSource: "config",
            });
          }
        : undefined;

    const commandEnv = config.commands.env
      ? Object.fromEntries(
          Object.entries(config.commands.env).map(([key, value]) => [
            key,
            resolveSecretTemplates(
              value,
              options.secretValues ?? {},
              `commands.env.${key}`
            ),
          ])
        )
      : undefined;
    const engine = new JavaUpgradeVerificationEngine(
      config.repo,
      config.project,
      config.java.modules.length > 0 ? config.java.modules : undefined,
      config.java.testFilter,
      config.java.skipLinkage,
      telemetry,
      env,
      env.cacheRoot ? path.join(env.cacheRoot, ".m2", "repository") : undefined,
      config.commands.setup,
      runtimeRunner,
      commandEnv,
      config.commands.build,
      config.commands.test
    );

    const summary = await engine.run(
      config.base,
      config.candidate,
      config.remediated
    );

    const specs = mergeProbeSpecs(
      config.probes,
      makeDerivedProbeSpecs(summary.probeRoutes)
    );
    const buildCommand = (ref: RefName) =>
      lastConfiguredCommand(commands, ref, "mvn-configured-build") ??
      lastMavenBuildCommand(commands, ref);
    const testCommand = (ref: RefName) =>
      lastConfiguredCommand(commands, ref, "mvn-configured-test") ??
      lastMavenBuildCommand(commands, ref);
    const serviceCommand = (ref: RefName) =>
      lastMavenServiceCommand([...commands, ...env.getCommands()], ref);

    const mapRef = (refName: RefName, refResult: RefVerifyResult): RefRun => {
      const buildCmd = buildCommand(refName);
      const testCmd = testCommand(refName);
      const { build, testsCheck } = makeCheckOutcomes(
        refName,
        refResult,
        buildCmd?.id ?? null,
        testCmd?.id ?? null
      );
      const tests = makeTestOutcome(refResult, testCmd?.id ?? null);
      const runtime =
        refResult.runtime ??
        makeRuntime(
          refResult,
          specs,
          refName,
          refResult.commitSha,
          serviceCommand(refName)
        );
      return {
        refName,
        gitRef:
          refName === "baseline"
            ? config.base
            : refName === "candidate"
              ? config.candidate
              : config.remediated ?? "",
        commitSha: refResult.commitSha,
        build,
        tests,
        runtime,
        setupDiagnostics: refResult.diagnostics ?? [],
        commands: commands.filter((command) => command.ref === refName),
        limitations: [],
        details: {
          mavenModules: config.java.modules,
          testSummary: refResult.existing,
          generatedTests: refResult.generated,
          httpResults: refResult.http.length,
          checkIds: [build.id, testsCheck.id],
        },
      };
    };

    const baseline = mapRef("baseline", summary.baseline);
    const candidate = mapRef("candidate", summary.candidate);
    const remediated = summary.remediated
      ? mapRef("remediated", summary.remediated)
      : undefined;

    const limitations: string[] = [
      "Java/Spring Maven engine covers Maven + Spring MVC; Gradle uses the Gradle adapter, while Kotlin sources and WebFlux are not modeled",
      "Maven engine honors configured commands.build and commands.test when set; otherwise it uses mvn test / test-compile",
      runtimeRunner
        ? "Maven runtime verification uses the configured runtime.command through the staged readiness/probe/dependency lifecycle"
        : "Maven runtime verification uses legacy auto-detected JVM boot; configure runtime.command for staged readiness, probes and dependency services",
      env.mode === "docker"
        ? "Java Maven/JVM processes run in Docker containers; bytecode/JAR analysis tools still read artifacts on the host"
        : "The local executor runs Maven/JVM processes with the current user's permissions; no container sandbox is claimed",
    ];
    if (summary.coverage.note) limitations.push(`coverage: ${summary.coverage.note}`);
    if (summary.analysis.stats.httpRoutes > 0 && summary.probeRoutes.length === 0) {
      limitations.push("Spring routes were discovered but no requests could be derived; runtime behaviour is unverified");
    }
    if (summary.impact.bytecodeLinkageIssues.length > 0) {
      limitations.push(
        "bytecode linkage found broken references; see legacy analysis for JAR descriptor details"
      );
    }
    if (summary.coverage.ok && summary.changedCoverage.coveredReferencingMethods === 0) {
      limitations.push("no changed-dependency referencing methods were covered by existing tests");
    }

    const dependencyChanges: DependencyChange[] = summary.impact.changes.map((change) => ({
      ecosystem: "java-spring",
      name: `${change.groupId}:${change.artifactId}`,
      from: change.oldVersion,
      to: change.newVersion,
      kind: change.isTransitive
        ? `transitive via ${change.parentDirectArtifact ?? "unknown"}`
        : "direct",
    }));

    const routeMap = new Map<string, RouteEvidence>();
    for (const route of summary.reachability) {
      routeMap.set(`${route.route.httpMethod} ${route.route.path}`, {
        method: route.route.httpMethod,
        path: route.route.path,
        handler: route.route.methodName,
        status: route.status,
        verifiable: route.verifiable,
        unverifiedReason: route.unverifiedReason,
        reachableMethods: route.reachableMethodCount,
        coveredMethods: route.coveredMethodCount,
        changedReferences: route.changedReferences,
      });
    }
    for (const route of summary.analysis.routes) {
      const key = `${route.httpMethod} ${route.path}`;
      if (!routeMap.has(key)) {
        routeMap.set(key, {
          method: route.httpMethod,
          path: route.path,
          handler: route.handlerMethod,
          status: "discovered",
          verifiable: summary.probeRoutes.some(
            (probe) => probe.httpMethod === route.httpMethod && probe.path === route.path
          ),
          unverifiedReason: null,
          changedReferences: [],
        });
      }
    }
    for (const route of summary.probeRoutes) {
      const key = `${route.httpMethod} ${route.path}`;
      const existing = routeMap.get(key);
      if (existing) {
        existing.status = "probe-executed";
        existing.verifiable = true;
      } else {
        routeMap.set(key, {
          method: route.httpMethod,
          path: route.path,
          handler: route.handlerMethod,
          status: "probe-executed",
          verifiable: true,
          unverifiedReason: null,
          changedReferences: [],
        });
      }
    }
    const routeEvidence: RouteEvidence[] = Array.from(routeMap.values());

    let remediation: RemediationEvidence[] = [];
    if (config.java.remediate && env.mode === "docker") {
      limitations.push("deterministic remediation attempts are not yet supported in Docker mode (skipped)");
    }
    if (config.java.remediate && env.mode !== "docker") {
      const evaluation = evaluatePolicy({
        config,
        baseline,
        candidate,
        remediated,
        limitations,
      });
      if (evaluation.policy.decision === "REGRESSION") {
        const attempts: RemediationAttempt[] = await attemptRemediation({
          engine,
          repoRoot: config.repo,
          candidateRef: config.candidate,
          impact: summary.impact,
          analysis: summary.analysis,
          probe: summary.probe,
          probeRoutes: summary.probeRoutes,
          port: 18095,
        });
        remediation = attempts.map((attempt) => ({
          parent: attempt.parent,
          from: attempt.from,
          to: attempt.to,
          commit: attempt.commit,
          buildOk: attempt.buildOk,
          testsFailed: attempt.testsFailed,
          failedProbes: attempt.failedProbes,
          verified: attempt.verified,
        }));
      }
    }

    return {
      baseline,
      candidate,
      remediated,
      dependencyChanges,
      commands,
      limitations,
      routeEvidence,
      remediation,
      probeSpecs: specs,
      diagnostics: summary.diagnostics ?? [],
    };
  }
}

export type { AdapterContext };
