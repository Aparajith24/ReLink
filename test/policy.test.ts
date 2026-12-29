import { describe, expect, test } from "bun:test";
import { classifyBlockerMessages, classifyStartFailureText } from "../src/core/failure-reasons.js";
import { InvalidStateTransitionError, RunStateMachine } from "../src/core/lifecycle.js";
import { classifyTests, evaluatePolicy } from "../src/core/policy.js";
import type {
  NormalizedConfig,
  ProbeExecution,
  ProbeSpec,
  RefRun,
  RuntimeRefResult,
  TestOutcome,
} from "../src/core/types.js";

function makeConfig(
  verificationOverrides: Partial<NormalizedConfig["verification"]> = {}
): NormalizedConfig {
  return {
    version: 1,
    repo: "/tmp/repo",
    project: ".",
    ecosystem: "node",
    base: "main",
    candidate: "upgrade",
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
    verification: {
      requireBuild: true,
      requireTests: true,
      requireRuntimeProbes: true,
      failOnRegression: false,
      failOnUnverified: false,
      noiseBaseline: false,
      ...verificationOverrides,
    },
    outputs: {
      report: "/tmp/report.md",
      summary: null,
      evidence: "/tmp/evidence.json",
      artifactsDir: "/tmp/artifacts",
    },
    execution: {
      mode: "local",
      image: "relink-sandbox-node:0.1.0",
      network: "none",
      cpus: 2,
      memoryMb: 2048,
      pidsLimit: 256,
      tmpfsSizeMb: 256,
      readOnlyRootfs: true,
    },
    secrets: {},
    timeoutMs: 60_000,
    configSha256: "a".repeat(64),
    configSources: ["test"],
  };
}

function makeTests(overrides: Partial<TestOutcome> = {}): TestOutcome {
  return {
    status: "PASS",
    total: 3,
    passed: 3,
    failed: 0,
    failures: [],
    failureText: null,
    commandId: "cmd-test",
    ...overrides,
  };
}

function makeProbeSpec(compareBody = false): ProbeSpec {
  return {
    name: "health",
    method: "GET",
    path: "/health",
    compareBody,
    source: "config",
  };
}

function makeExecution(params: {
  ref: "baseline" | "candidate";
  httpStatus: number | null;
  status: "PASS" | "FAIL" | "UNKNOWN" | "UNVERIFIED";
  probe?: ProbeSpec;
  bodySha256?: string | null;
}): ProbeExecution {
  return {
    probe: params.probe ?? makeProbeSpec(),
    ref: params.ref,
    commitSha: params.ref === "baseline" ? "1111" : "2222",
    status: params.status,
    httpStatus: params.httpStatus,
    bodySha256: params.bodySha256 === undefined ? "body" : params.bodySha256,
    bodyBytes: 4,
    durationMs: 5,
    commandId: "cmd-service",
  };
}

function makeRuntime(
  ref: "baseline" | "candidate",
  probes: ProbeExecution[],
  overrides: Partial<RuntimeRefResult> = {}
): RuntimeRefResult {
  return {
    available: true,
    started: true,
    probes,
    serviceCommandId: "cmd-service",
    ...overrides,
  };
}

function makeRun(
  refName: "baseline" | "candidate",
  overrides: Partial<RefRun> = {}
): RefRun {
  return {
    refName,
    gitRef: refName === "baseline" ? "main" : "upgrade",
    commitSha: refName === "baseline" ? "1111" : "2222",
    build: {
      id: "build",
      kind: "build",
      name: "build",
      ref: refName,
      status: "PASS",
      commandId: "cmd-build",
    },
    tests: makeTests(),
    runtime: undefined,
    commands: [],
    limitations: [],
    ...overrides,
  };
}

describe("run state machine", () => {
  test("accepts the explicit lifecycle and records transitions", () => {
    const machine = new RunStateMachine();
    machine.transition("validating");
    machine.transition("preparing");
    machine.transition("verifying");
    machine.transition("analyzing");
    machine.transition("completed");
    expect(machine.state).toBe("completed");
    expect(machine.transitions.map((entry) => `${entry.from}->${entry.to}`)).toEqual([
      "created->validating",
      "validating->preparing",
      "preparing->verifying",
      "verifying->analyzing",
      "analyzing->completed",
    ]);
  });

  test("rejects skipping or reopening terminal states", () => {
    const machine = new RunStateMachine();
    expect(() => machine.transition("verifying")).toThrow(InvalidStateTransitionError);
    machine.transition("validating");
    machine.transition("preparing");
    machine.transition("verifying");
    machine.transition("analyzing");
    machine.transition("completed");
    expect(() => machine.transition("failed")).toThrow(InvalidStateTransitionError);
    expect(() => machine.transition("analyzing")).toThrow(InvalidStateTransitionError);
  });

  test("fail moves a non-terminal run to failed once", () => {
    const machine = new RunStateMachine();
    machine.transition("validating");
    machine.fail(new Error("boom"));
    expect(machine.state).toBe("failed");
    const count = machine.transitions.length;
    machine.fail(new Error("again"));
    expect(machine.transitions.length).toBe(count);
  });
});

describe("test classification", () => {
  test("baseline passing and candidate failing produces a regression", () => {
    const result = classifyTests(
      makeTests(),
      makeTests({
        status: "FAIL",
        passed: 2,
        failed: 1,
        failures: [{ name: "suite>test-a" }],
      })
    );
    expect(result.regressions).toHaveLength(1);
    expect(result.regressions[0].kind).toBe("test");
    expect(result.preExistingFailures).toHaveLength(0);
  });

  test("identical failures on both refs are pre-existing, not candidate regressions", () => {
    const result = classifyTests(
      makeTests({
        status: "FAIL",
        passed: 2,
        failed: 1,
        failures: [{ name: "suite>test-a" }],
      }),
      makeTests({
        status: "FAIL",
        passed: 2,
        failed: 1,
        failures: [{ name: "suite>test-a" }],
      })
    );
    expect(result.regressions).toHaveLength(0);
    expect(result.preExistingFailures.join(" ")).toContain("test-a");
  });

  test("a new failure beyond pre-existing failures is a regression", () => {
    const result = classifyTests(
      makeTests({
        status: "FAIL",
        passed: 1,
        failed: 1,
        failures: [{ name: "suite>test-a" }],
      }),
      makeTests({
        status: "FAIL",
        passed: 0,
        failed: 2,
        failures: [{ name: "suite>test-a" }, { name: "suite>test-b" }],
      })
    );
    expect(result.regressions).toHaveLength(1);
    expect(result.regressions[0].name).toBe("suite>test-b");
    expect(result.preExistingFailures.join(" ")).toContain("test-a");
  });
});

describe("verification policy", () => {
  test("candidate build failure is a regression", () => {
    const baseline = makeRun("baseline");
    const candidate = makeRun("candidate", {
      build: {
        id: "build",
        kind: "build",
        name: "build",
        ref: "candidate",
        status: "FAIL",
        commandId: "cmd-build",
        reason: "compile failed",
      },
    });
    const result = evaluatePolicy({
      config: makeConfig({ requireRuntimeProbes: false }),
      baseline,
      candidate,
      limitations: [],
    });
    expect(result.policy.decision).toBe("REGRESSION");
    expect(result.regressions.map((r) => r.kind)).toContain("candidate-build");
  });

  test("identical baseline/candidate test failures are INCONCLUSIVE, not REGRESSION", () => {
    const failing = makeTests({
      status: "FAIL",
      passed: 2,
      failed: 1,
      failures: [{ name: "test:a" }],
    });
    const result = evaluatePolicy({
      config: makeConfig({ requireRuntimeProbes: false }),
      baseline: makeRun("baseline", { tests: failing }),
      candidate: makeRun("candidate", { tests: failing }),
      limitations: [],
    });
    expect(result.policy.decision).toBe("INCONCLUSIVE");
    expect(result.regressions).toHaveLength(0);
    expect(result.preExistingFailures.length).toBeGreaterThan(0);
  });

  test("missing probes yield UNVERIFIED when runtime probes are required", () => {
    const result = evaluatePolicy({
      config: makeConfig(),
      baseline: makeRun("baseline", {
        runtime: {
          available: false,
          started: false,
          probes: [],
          limitation: "no runtime command configured",
        },
      }),
      candidate: makeRun("candidate", {
        runtime: {
          available: false,
          started: false,
          probes: [],
          limitation: "no runtime command configured",
        },
      }),
      limitations: ["no runtime command configured"],
    });
    expect(result.policy.decision).toBe("UNVERIFIED");
    expect(result.policy.coverage.required).toContain("runtime-probe");
    expect(result.policy.coverage.unverified.join(" ")).toContain("runtime-probe");
  });

  test("explicitly not requiring runtime probes can produce VERIFIED on build+tests", () => {
    const result = evaluatePolicy({
      config: makeConfig({ requireRuntimeProbes: false }),
      baseline: makeRun("baseline"),
      candidate: makeRun("candidate"),
      limitations: [],
    });
    expect(result.policy.decision).toBe("VERIFIED");
  });

  test("an unchanged passing probe yields VERIFIED", () => {
    const spec = makeProbeSpec();
    const baselineProbe = makeExecution({
      ref: "baseline",
      httpStatus: 200,
      status: "PASS",
      probe: spec,
    });
    const candidateProbe = makeExecution({
      ref: "candidate",
      httpStatus: 200,
      status: "PASS",
      probe: spec,
    });
    const result = evaluatePolicy({
      config: makeConfig(),
      baseline: makeRun("baseline", {
        runtime: makeRuntime("baseline", [baselineProbe]),
      }),
      candidate: makeRun("candidate", {
        runtime: makeRuntime("candidate", [candidateProbe]),
      }),
      limitations: [],
    });
    expect(result.policy.decision).toBe("VERIFIED");
    expect(result.probeComparisons[0].classification).toBe("unchanged_pass");
    expect(result.regressions).toHaveLength(0);
  });

  test("a 200 baseline to 500 candidate probe is exactly one regression", () => {
    const spec = makeProbeSpec();
    const result = evaluatePolicy({
      config: makeConfig(),
      baseline: makeRun("baseline", {
        runtime: makeRuntime("baseline", [
          makeExecution({ ref: "baseline", httpStatus: 200, status: "PASS", probe: spec }),
        ]),
      }),
      candidate: makeRun("candidate", {
        runtime: makeRuntime("candidate", [
          makeExecution({ ref: "candidate", httpStatus: 500, status: "FAIL", probe: spec }),
        ]),
      }),
      limitations: [],
    });
    expect(result.policy.decision).toBe("REGRESSION");
    expect(result.regressions).toHaveLength(1);
    expect(result.regressions[0].kind).toBe("runtime-probe");
    expect(result.regressions[0].probe).toBe("health");
    expect(result.probeComparisons[0].classification).toBe("candidate_regression");
  });

  test("identical HTTP 500s are pre-existing and INCONCLUSIVE, not REGRESSION", () => {
    const spec = makeProbeSpec();
    const result = evaluatePolicy({
      config: makeConfig(),
      baseline: makeRun("baseline", {
        runtime: makeRuntime("baseline", [
          makeExecution({ ref: "baseline", httpStatus: 500, status: "FAIL", probe: spec }),
        ]),
      }),
      candidate: makeRun("candidate", {
        runtime: makeRuntime("candidate", [
          makeExecution({ ref: "candidate", httpStatus: 500, status: "FAIL", probe: spec }),
        ]),
      }),
      limitations: [],
    });
    expect(result.policy.decision).toBe("INCONCLUSIVE");
    expect(result.regressions).toHaveLength(0);
    expect(result.probeComparisons[0].classification).toBe("unchanged_failure");
    expect(result.policy.preExistingFailures.join(" ")).toContain("health");
  });

  test("an expected 404 probe that passes on both refs is unchanged_pass, not pre-existing failure", () => {
    const spec: ProbeSpec = {
      name: "missing",
      method: "GET",
      path: "/missing",
      expectedStatus: 404,
      compareBody: false,
      source: "config",
    };
    const result = evaluatePolicy({
      config: makeConfig(),
      baseline: makeRun("baseline", {
        runtime: makeRuntime("baseline", [
          makeExecution({ ref: "baseline", httpStatus: 404, status: "PASS", probe: spec }),
        ]),
      }),
      candidate: makeRun("candidate", {
        runtime: makeRuntime("candidate", [
          makeExecution({ ref: "candidate", httpStatus: 404, status: "PASS", probe: spec }),
        ]),
      }),
      limitations: [],
    });
    expect(result.policy.decision).toBe("VERIFIED");
    expect(result.probeComparisons[0].classification).toBe("unchanged_pass");
    expect(result.preExistingFailures).toHaveLength(0);
  });

  test("an expected 404 baseline passing and candidate returning 500 is a regression", () => {
    const spec: ProbeSpec = {
      name: "missing",
      method: "GET",
      path: "/missing",
      expectedStatus: 404,
      compareBody: false,
      source: "config",
    };
    const result = evaluatePolicy({
      config: makeConfig(),
      baseline: makeRun("baseline", {
        runtime: makeRuntime("baseline", [
          makeExecution({ ref: "baseline", httpStatus: 404, status: "PASS", probe: spec }),
        ]),
      }),
      candidate: makeRun("candidate", {
        runtime: makeRuntime("candidate", [
          makeExecution({ ref: "candidate", httpStatus: 500, status: "FAIL", probe: spec }),
        ]),
      }),
      limitations: [],
    });
    expect(result.policy.decision).toBe("REGRESSION");
    expect(result.probeComparisons[0].classification).toBe("candidate_regression");
    expect(result.regressions.some((regression) => regression.probe === "missing")).toBe(true);
  });

  test("a candidate service startup failure when baseline started is a regression", () => {
    const spec = makeProbeSpec();
    const baseProbe = makeExecution({
      ref: "baseline",
      httpStatus: 200,
      status: "PASS",
      probe: spec,
    });
    const result = evaluatePolicy({
      config: makeConfig(),
      baseline: makeRun("baseline", {
        runtime: makeRuntime("baseline", [baseProbe]),
      }),
      candidate: makeRun("candidate", {
        runtime: {
          available: true,
          started: false,
          probes: [],
          serviceCommandId: "cmd-service",
          error: "port never opened",
        },
      }),
      limitations: [],
    });
    expect(result.policy.decision).toBe("REGRESSION");
    expect(result.regressions.some((r) => r.kind === "runtime-startup")).toBe(true);
  });

  test("body hash changes only count when compareBody is enabled", () => {
    const statusOnlySpec = makeProbeSpec(false);
    const strictSpec = makeProbeSpec(true);
    const statusOnly = evaluatePolicy({
      config: makeConfig(),
      baseline: makeRun("baseline", {
        runtime: makeRuntime("baseline", [
          makeExecution({
            ref: "baseline",
            httpStatus: 200,
            status: "PASS",
            probe: statusOnlySpec,
            bodySha256: "aaa",
          }),
        ]),
      }),
      candidate: makeRun("candidate", {
        runtime: makeRuntime("candidate", [
          makeExecution({
            ref: "candidate",
            httpStatus: 200,
            status: "PASS",
            probe: statusOnlySpec,
            bodySha256: "bbb",
          }),
        ]),
      }),
      limitations: [],
    });
    expect(statusOnly.policy.decision).toBe("VERIFIED");

    const strict = evaluatePolicy({
      config: makeConfig(),
      baseline: makeRun("baseline", {
        runtime: makeRuntime("baseline", [
          makeExecution({
            ref: "baseline",
            httpStatus: 200,
            status: "PASS",
            probe: strictSpec,
            bodySha256: "aaa",
          }),
        ]),
      }),
      candidate: makeRun("candidate", {
        runtime: makeRuntime("candidate", [
          makeExecution({
            ref: "candidate",
            httpStatus: 200,
            status: "PASS",
            probe: strictSpec,
            bodySha256: "bbb",
          }),
        ]),
      }),
      limitations: [],
    });
    expect(strict.policy.decision).toBe("REGRESSION");
  });

  test("candidate assertion failure with the same HTTP status is a regression", () => {
    const spec: ProbeSpec = {
      ...makeProbeSpec(),
      assertions: [
        { type: "status", equals: 200 },
        { type: "json-path", path: "$.status", equals: "ACTIVE" },
      ],
    };
    const baselineProbe = makeExecution({
      ref: "baseline",
      httpStatus: 200,
      status: "PASS",
      probe: spec,
    });
    const candidateProbe: ProbeExecution = {
      ...makeExecution({
        ref: "candidate",
        httpStatus: 200,
        status: "FAIL",
        probe: spec,
      }),
      failureReason: "$.status equals ACTIVE (actual: FROZEN)",
    };
    const result = evaluatePolicy({
      config: makeConfig(),
      baseline: makeRun("baseline", {
        runtime: makeRuntime("baseline", [baselineProbe]),
      }),
      candidate: makeRun("candidate", {
        runtime: makeRuntime("candidate", [candidateProbe]),
      }),
      limitations: [],
    });
    expect(result.policy.decision).toBe("REGRESSION");
    expect(result.regressions[0].message).toContain("FROZEN");
    expect(result.probeComparisons[0].reasons.join(" ")).toContain("FROZEN");
  });

  test("normalized body hashes drive compareBody comparisons", () => {
    const spec = makeProbeSpec(true);
    const normalizedSame = evaluatePolicy({
      config: makeConfig(),
      baseline: makeRun("baseline", {
        runtime: makeRuntime("baseline", [
          {
            ...makeExecution({ ref: "baseline", httpStatus: 200, status: "PASS", probe: spec, bodySha256: "raw-a" }),
            normalizedBodySha256: "normalized-same",
          },
        ]),
      }),
      candidate: makeRun("candidate", {
        runtime: makeRuntime("candidate", [
          {
            ...makeExecution({ ref: "candidate", httpStatus: 200, status: "PASS", probe: spec, bodySha256: "raw-b" }),
            normalizedBodySha256: "normalized-same",
          },
        ]),
      }),
      limitations: [],
    });
    expect(normalizedSame.policy.decision).toBe("VERIFIED");

    const normalizedDifferent = evaluatePolicy({
      config: makeConfig(),
      baseline: makeRun("baseline", {
        runtime: makeRuntime("baseline", [
          {
            ...makeExecution({ ref: "baseline", httpStatus: 200, status: "PASS", probe: spec, bodySha256: "raw-a" }),
            normalizedBodySha256: "normalized-a",
          },
        ]),
      }),
      candidate: makeRun("candidate", {
        runtime: makeRuntime("candidate", [
          {
            ...makeExecution({ ref: "candidate", httpStatus: 200, status: "PASS", probe: spec, bodySha256: "raw-b" }),
            normalizedBodySha256: "normalized-b",
          },
        ]),
      }),
      limitations: [],
    });
    expect(normalizedDifferent.policy.decision).toBe("REGRESSION");
    expect(normalizedDifferent.regressions[0].id).toBe("probe:health:body");
  });

  test("latency increase above the configured limit is a regression", () => {
    const spec: ProbeSpec = { ...makeProbeSpec(), maxLatencyDeltaMs: 100 };
    const latency = (medianMs: number) => ({
      samples: 3,
      minMs: medianMs,
      maxMs: medianMs,
      meanMs: medianMs,
      medianMs,
      p95Ms: medianMs,
    });
    const result = evaluatePolicy({
      config: makeConfig(),
      baseline: makeRun("baseline", {
        runtime: makeRuntime("baseline", [
          {
            ...makeExecution({ ref: "baseline", httpStatus: 200, status: "PASS", probe: spec }),
            latency: latency(100),
          },
        ]),
      }),
      candidate: makeRun("candidate", {
        runtime: makeRuntime("candidate", [
          {
            ...makeExecution({ ref: "candidate", httpStatus: 200, status: "PASS", probe: spec }),
            latency: latency(260),
          },
        ]),
      }),
      limitations: [],
    });
    expect(result.policy.decision).toBe("REGRESSION");
    expect(result.regressions[0].id).toBe("probe:health:latency");
    expect(result.regressions[0].message).toContain("160ms");
  });

  test("candidate tests UNVERIFIED is reported UNVERIFIED, not a false pass", () => {
    const result = evaluatePolicy({
      config: makeConfig({ requireRuntimeProbes: false }),
      baseline: makeRun("baseline"),
      candidate: makeRun("candidate", {
        tests: makeTests({
          status: "UNVERIFIED",
          total: 0,
          passed: 0,
          failed: 0,
          skippedReason: "no test script",
        }),
      }),
      limitations: [],
    });
    expect(result.policy.decision).toBe("UNVERIFIED");
    expect(result.policy.coverage.unverified.join(" ")).toContain("tests");
  });

  test("structured failure reasons identify missing env, database, framework, startup, route and probe causes", () => {
    const blockers = classifyBlockerMessages([
      "ENV_CONFIGURATION_REQUIRED: API_KEY is required but no safe local value or supported service was configured",
      "EXTERNAL_SERVICE_REQUIRED: mysql detected; automatic startup is not supported for these services",
      "PIPFILE_INSTALL_UNSUPPORTED: Pipfile is present but pipenv install is not automatically configured",
      "NO_RUNTIME_COMMAND: no start script, main entry or common Node server entry was found",
      "NO_PROBES: no safe GET/HEAD probes were derived from source, tests or OpenAPI files",
    ]);
    expect(blockers.map((reason) => reason.code)).toEqual([
      "MISSING_ENVIRONMENT_VARIABLE",
      "DATABASE_UNAVAILABLE",
      "UNSUPPORTED_FRAMEWORK",
      "APPLICATION_FAILED_TO_START",
      "ROUTE_DISCOVERY_FAILED",
    ]);
    expect(blockers[0].summary).toContain("API_KEY");
    expect(blockers[0].guidance.join(" ")).toContain("runtime.env");
    expect(blockers[1].summary).toContain("mysql");
    expect(blockers[1].guidance.join(" ")).toContain("runtime.dependencies");

    const env = classifyStartFailureText("service exited before becoming ready: KeyError: 'FLASK_APP'");
    expect(env.code).toBe("MISSING_ENVIRONMENT_VARIABLE");
    expect(env.summary).toContain("FLASK_APP");

    const database = classifyStartFailureText(
      "service exited before becoming ready: OperationalError: connection refused postgres://127.0.0.1:5432"
    );
    expect(database.code).toBe("DATABASE_UNAVAILABLE");

    const startup = classifyStartFailureText("service exited before becoming ready: ImportError: cannot import name x");
    expect(startup.code).toBe("APPLICATION_FAILED_TO_START");
    expect(startup.guidance.join(" ")).toContain("startup");
  });

  test("evaluatePolicy exposes failure reasons for an application that failed to start and a failed probe", () => {
    const runtime = makeRuntime("candidate", [
      {
        ...makeExecution({ ref: "candidate", httpStatus: null, status: "UNVERIFIED" }),
        error: "no runtime start command configured",
        failureReason: undefined,
      },
    ], { started: false, error: "service exited before becoming ready: ImportError: cannot import name _app_ctx_stack" });
    const result = evaluatePolicy({
      config: makeConfig({ requireRuntimeProbes: true }),
      baseline: makeRun("baseline", {
        runtime: makeRuntime("baseline", [], { started: false, error: "service exited before becoming ready: ImportError: cannot import name _app_ctx_stack" }),
      }),
      candidate: makeRun("candidate", { runtime }),
      limitations: [],
    });
    expect(result.policy.failureReasons?.some((reason) => reason.code === "APPLICATION_FAILED_TO_START")).toBe(true);
    expect(result.policy.failureReasons?.some((reason) => reason.code === "PROBE_EXECUTION_FAILED")).toBe(true);
  });

  test("marks probe noise between identical baseline runs as inconclusive", () => {
    const baseline = makeRun("baseline", {
      runtime: makeRuntime("baseline", [
        makeExecution({ ref: "baseline", httpStatus: 200, status: "PASS" }),
      ]),
    });
    const baselineRepeat = makeRun("baseline", {
      runtime: makeRuntime("baseline", [
        makeExecution({ ref: "baseline", httpStatus: 500, status: "FAIL" }),
      ]),
    });
    const candidate = makeRun("candidate", {
      runtime: makeRuntime("candidate", [
        makeExecution({ ref: "candidate", httpStatus: 500, status: "FAIL" }),
      ]),
    });
    const result = evaluatePolicy({
      config: makeConfig({ requireRuntimeProbes: true }),
      baseline,
      candidate,
      baselineRepeat,
      limitations: [],
    });
    expect(result.policy.decision).toBe("INCONCLUSIVE");
    expect(result.regressions).toHaveLength(0);
    expect(result.probeComparisons[0]?.classification).toBe("baseline_instability");
    expect(result.stability.noisyProbes).toEqual(["health"]);
  });
});
