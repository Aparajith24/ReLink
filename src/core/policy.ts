import { classifyFailures } from "./classification.js";
import { deriveFailureReasons } from "./failure-reasons.js";
import type {
  CheckCoverage,
  CheckStatus,
  NormalizedConfig,
  PolicyDecisionRecord,
  PolicyDecisionValue,
  ProbeComparison,
  ProbeExecution,
  ProbeSpec,
  RefRun,
  Regression,
  RuntimeRefResult,
  SetupDiagnostic,
  TestOutcome,
} from "./types.js";

export interface PolicyInput {
  config: NormalizedConfig;
  baseline: RefRun;
  candidate: RefRun;
  remediated?: RefRun;
  /** Optional second execution of the baseline ref used to detect pre-existing test/probe flakiness. */
  baselineRepeat?: RefRun;
  limitations: string[];
  diagnostics?: SetupDiagnostic[];
}

export interface PolicyEvaluation {
  policy: PolicyDecisionRecord;
  probeComparisons: ProbeComparison[];
  regressions: Regression[];
  preExistingFailures: string[];
  stability: {
    baselineRepeatPerformed: boolean;
    noisyTests: string[];
    noisyProbes: string[];
    reason?: string;
  };
}

export interface BaselineNoise {
  noisyTests: string[];
  noisyProbes: string[];
  messages: string[];
}

function probeExecutionKey(execution: ProbeExecution): string {
  const compareHash = execution.probe.compareBody
    ? (execution.normalizedBodySha256 ?? execution.bodySha256)
    : null;
  return `${execution.status}|${execution.httpStatus ?? "null"}|${compareHash ?? ""}|${execution.failureReason ?? ""}`;
}

/** Compare two executions of the same baseline ref to identify flaky tests and probes. */
export function detectBaselineNoise(baseline: RefRun, baselineRepeat: RefRun): BaselineNoise {
  const noisyTests = new Set<string>();
  const noisyProbes = new Set<string>();
  const messages = new Set<string>();

  const baselineTestNames = new Set(failureNames(baseline.tests));
  const repeatTestNames = new Set(failureNames(baselineRepeat.tests));
  const baselineTestsPass =
    baseline.tests.status === "PASS" && baseline.tests.failed === 0;
  const repeatTestsPass =
    baselineRepeat.tests.status === "PASS" && baselineRepeat.tests.failed === 0;
  if (baselineTestsPass !== repeatTestsPass) {
    for (const name of new Set([...baselineTestNames, ...repeatTestNames])) {
      if ((baselineTestNames.has(name)) !== (repeatTestNames.has(name))) {
        noisyTests.add(name);
      }
    }
    if (noisyTests.size === 0) noisyTests.add("existing tests");
  }
  for (const name of new Set([...baselineTestNames, ...repeatTestNames])) {
    if (baselineTestNames.has(name) !== repeatTestNames.has(name)) {
      noisyTests.add(name);
    }
  }
  if (
    baseline.tests.status !== baselineRepeat.tests.status ||
    baseline.tests.failed !== baselineRepeat.tests.failed
  ) {
    if (noisyTests.size === 0) noisyTests.add("existing tests");
  }
  for (const name of noisyTests) {
    messages.add(`baseline repeat test instability: ${name}`);
  }

  const baselineProbes = new Map(
    (baseline.runtime?.probes ?? []).map((execution) => [execution.probe.name, execution])
  );
  const repeatProbes = new Map(
    (baselineRepeat.runtime?.probes ?? []).map((execution) => [execution.probe.name, execution])
  );
  for (const name of new Set([...baselineProbes.keys(), ...repeatProbes.keys()])) {
    const first = baselineProbes.get(name);
    const second = repeatProbes.get(name);
    let noisy = false;
    if (!first || !second) {
      noisy = true;
    } else if (probeExecutionKey(first) !== probeExecutionKey(second)) {
      noisy = true;
    } else if (
      first.status === "PASS" &&
      second.status === "PASS" &&
      (first.probe.compareBody || second.probe.compareBody) &&
      (first.normalizedBodySha256 ?? first.bodySha256) !==
        (second.normalizedBodySha256 ?? second.bodySha256)
    ) {
      noisy = true;
    }
    if (noisy) {
      noisyProbes.add(name);
      messages.add(`baseline repeat probe instability: ${name}`);
    }
  }

  return {
    noisyTests: Array.from(noisyTests).sort(),
    noisyProbes: Array.from(noisyProbes).sort(),
    messages: Array.from(messages),
  };
}

function executionByProbe(
  runtime: RuntimeRefResult | undefined
): Map<string, ProbeExecution> {
  const map = new Map<string, ProbeExecution>();
  for (const execution of runtime?.probes ?? []) {
    map.set(execution.probe.name, execution);
  }
  return map;
}

function probeFailureLabel(status: number | null): string {
  return status === null ? "no HTTP response" : `HTTP ${status}`;
}

/** Compare the declared probe set across baseline/candidate/remediated refs. */
export function compareProbes(
  probeSpecs: ProbeSpec[],
  baseline: RuntimeRefResult | undefined,
  candidate: RuntimeRefResult | undefined,
  remediated?: RuntimeRefResult
): { comparisons: ProbeComparison[]; regressions: Regression[] } {
  const baselineMap = executionByProbe(baseline);
  const candidateMap = executionByProbe(candidate);
  const remediatedMap = executionByProbe(remediated);
  const specs = new Map<string, ProbeSpec>();
  for (const spec of probeSpecs) specs.set(spec.name, spec);
  for (const execution of [
    ...(baseline?.probes ?? []),
    ...(candidate?.probes ?? []),
    ...(remediated?.probes ?? []),
  ]) {
    if (!specs.has(execution.probe.name)) specs.set(execution.probe.name, execution.probe);
  }

  const comparisons: ProbeComparison[] = [];
  const regressions: Regression[] = [];

  for (const spec of specs.values()) {
    const base = baselineMap.get(spec.name) ?? null;
    const cand = candidateMap.get(spec.name) ?? null;
    const rem = remediatedMap.get(spec.name) ?? null;
    const baseStatus = base?.status ?? "UNVERIFIED";
    const candStatus = cand?.status ?? "UNVERIFIED";

    if (
      !base ||
      !cand ||
      (baseStatus === "UNVERIFIED" && candStatus === "UNVERIFIED")
    ) {
      comparisons.push({
        probe: spec,
        baseline: base,
        candidate: cand,
        remediated: rem,
        classification: "unverified",
        status: "UNVERIFIED",
        reasons: ["probe did not execute on both baseline and candidate"],
      });
      continue;
    }

    if (baseStatus === "UNVERIFIED" || !baseline?.started) {
      comparisons.push({
        probe: spec,
        baseline: base,
        candidate: cand,
        remediated: rem,
        classification: "unverified",
        status: "UNVERIFIED",
        reasons: ["baseline probe was not executed (baseline service/runtime unavailable)"],
      });
      continue;
    }

    if (candStatus === "UNVERIFIED") {
      comparisons.push({
        probe: spec,
        baseline: base,
        candidate: cand,
        remediated: rem,
        classification: "unverified",
        status: "UNVERIFIED",
        reasons: ["candidate probe was not executed (candidate service/runtime unavailable)"],
      });
      continue;
    }

    if (baseStatus === "UNKNOWN" || candStatus === "UNKNOWN") {
      comparisons.push({
        probe: spec,
        baseline: base,
        candidate: cand,
        remediated: rem,
        classification: "unknown",
        status: "UNKNOWN",
        reasons: [
          baseStatus === "UNKNOWN"
            ? `baseline probe status unknown: ${base?.error ?? "no response"}`
            : `candidate probe status unknown: ${cand?.error ?? "no response"}`,
        ],
      });
      continue;
    }

    const reasons: string[] = [];
    const bCode = base?.httpStatus ?? null;
    const cCode = cand?.httpStatus ?? null;
    const basePass = baseStatus === "PASS";
    const candPass = candStatus === "PASS";

    if (basePass && candPass) {
      if (bCode === null || cCode === null) {
        comparisons.push({
          probe: spec,
          baseline: base,
          candidate: cand,
          remediated: rem,
          classification: "unknown",
          status: "UNKNOWN",
          reasons: ["passing probe did not include an HTTP status"],
        });
        continue;
      }
      if (bCode !== cCode) {
        reasons.push(`response status changed from ${bCode} to ${cCode}`);
        comparisons.push({
          probe: spec,
          baseline: base,
          candidate: cand,
          remediated: rem,
          classification: "candidate_regression",
          status: "FAIL",
          reasons,
        });
        regressions.push({
          id: `probe:${spec.name}:status`,
          kind: "runtime-probe",
          name: spec.name,
          message: `probe ${spec.name} (${spec.method} ${spec.path}) status changed from HTTP ${bCode} to HTTP ${cCode}`,
          baseline: String(bCode),
          candidate: String(cCode),
          probe: spec.name,
          commandId: cand?.commandId ?? null,
        });
        continue;
      }
      const baseBodyHash = base?.normalizedBodySha256 ?? base?.bodySha256 ?? null;
      const candBodyHash = cand?.normalizedBodySha256 ?? cand?.bodySha256 ?? null;
      if (
        spec.compareBody &&
        baseBodyHash !== null &&
        candBodyHash !== null &&
        baseBodyHash !== candBodyHash
      ) {
        reasons.push("response body hash changed (compareBody=true)");
        comparisons.push({
          probe: spec,
          baseline: base,
          candidate: cand,
          remediated: rem,
          classification: "candidate_regression",
          status: "FAIL",
          reasons,
        });
        regressions.push({
          id: `probe:${spec.name}:body`,
          kind: "runtime-probe",
          name: spec.name,
          message: `probe ${spec.name} body changed on candidate (compareBody=true)`,
          baseline: baseBodyHash,
          candidate: candBodyHash,
          probe: spec.name,
          commandId: cand?.commandId ?? null,
        });
        continue;
      }
      const baseLatency = base?.latency?.medianMs ?? base?.durationMs ?? null;
      const candLatency = cand?.latency?.medianMs ?? cand?.durationMs ?? null;
      if (
        spec.maxLatencyDeltaMs !== undefined &&
        baseLatency !== null &&
        candLatency !== null &&
        candLatency - baseLatency > spec.maxLatencyDeltaMs
      ) {
        const delta = Math.round(candLatency - baseLatency);
        reasons.push(
          `median latency increased by ${delta}ms (limit ${spec.maxLatencyDeltaMs}ms; baseline ${baseLatency}ms, candidate ${candLatency}ms)`
        );
        comparisons.push({
          probe: spec,
          baseline: base,
          candidate: cand,
          remediated: rem,
          classification: "candidate_regression",
          status: "FAIL",
          reasons,
        });
        regressions.push({
          id: `probe:${spec.name}:latency`,
          kind: "runtime-probe",
          name: spec.name,
          message: `probe ${spec.name} median latency increased by ${delta}ms on candidate (limit ${spec.maxLatencyDeltaMs}ms)`,
          baseline: `${baseLatency}ms`,
          candidate: `${candLatency}ms`,
          probe: spec.name,
          commandId: cand?.commandId ?? null,
        });
        continue;
      }
      reasons.push(`same passing HTTP status on baseline and candidate (${bCode})`);
      if (spec.compareBody === false && baseBodyHash !== candBodyHash) {
        reasons.push("response body differs but compareBody is false; status-only gate");
      }
      comparisons.push({
        probe: spec,
        baseline: base,
        candidate: cand,
        remediated: rem,
        classification: "unchanged_pass",
        status: "PASS",
        reasons,
      });
      continue;
    }

    if (basePass && !candPass) {
      const candidateFailure = cand?.failureReason ?? cand?.error;
      reasons.push(
        `candidate probe failed while baseline passed (${probeFailureLabel(bCode)} -> ${probeFailureLabel(cCode)})${
          candidateFailure ? `: ${candidateFailure}` : ""
        }`
      );
      comparisons.push({
        probe: spec,
        baseline: base,
        candidate: cand,
        remediated: rem,
        classification: "candidate_regression",
        status: "FAIL",
        reasons,
      });
      regressions.push({
        id: `probe:${spec.name}:status`,
        kind: "runtime-probe",
        name: spec.name,
        message: `probe ${spec.name} (${spec.method} ${spec.path}) changed from passing ${probeFailureLabel(bCode)} to failing ${probeFailureLabel(cCode)}${
          candidateFailure ? `: ${candidateFailure}` : ""
        }`,
        baseline: probeFailureLabel(bCode),
        candidate: probeFailureLabel(cCode),
        probe: spec.name,
        commandId: cand?.commandId ?? null,
      });
      continue;
    }

    if (!basePass && candPass) {
      reasons.push(
        `behaviour changed from failing baseline ${probeFailureLabel(bCode)} to passing candidate ${probeFailureLabel(cCode)}`
      );
      comparisons.push({
        probe: spec,
        baseline: base,
        candidate: cand,
        remediated: rem,
        classification: "behavior_changed",
        status: "UNKNOWN",
        reasons,
      });
      continue;
    }

    if (bCode === cCode) {
      if (bCode === null) {
        comparisons.push({
          probe: spec,
          baseline: base,
          candidate: cand,
          remediated: rem,
          classification: "unknown",
          status: "UNKNOWN",
          reasons: ["probe did not return an HTTP status on either ref"],
        });
        continue;
      }
      reasons.push(
        `same failing behaviour on baseline and candidate (${probeFailureLabel(bCode)})`
      );
      comparisons.push({
        probe: spec,
        baseline: base,
        candidate: cand,
        remediated: rem,
        classification: "unchanged_failure",
        status: "FAIL",
        reasons,
      });
      continue;
    }

    if (bCode === null || cCode === null) {
      comparisons.push({
        probe: spec,
        baseline: base,
        candidate: cand,
        remediated: rem,
        classification: "unknown",
        status: "UNKNOWN",
        reasons: [`probe response missing: ${probeFailureLabel(bCode)} -> ${probeFailureLabel(cCode)}`],
      });
      continue;
    }

    reasons.push(`HTTP status changed from ${probeFailureLabel(bCode)} to ${probeFailureLabel(cCode)} between failing responses`);
    comparisons.push({
      probe: spec,
      baseline: base,
      candidate: cand,
      remediated: rem,
      classification: "behavior_changed",
      status: "UNKNOWN",
      reasons,
    });
  }

  return { comparisons, regressions };
}

function failureNames(outcome: TestOutcome): string[] {
  return outcome.failures.map((failure) => failure.name).filter(Boolean);
}

export interface TestClassification {
  regressions: Regression[];
  preExistingFailures: string[];
  baselinePassedCandidateFailed: boolean;
}

/** Compare test outcomes, distinguishing candidate-only failures from pre-existing ones. */
export function classifyTests(
  baseline: TestOutcome,
  candidate: TestOutcome
): TestClassification {
  const regressions: Regression[] = [];
  const preExistingFailures: string[] = [];
  let baselinePassedCandidateFailed = false;

  if (candidate.status === "FAIL" || candidate.failed > 0) {
    if (baseline.status === "PASS" && baseline.failed === 0) {
      baselinePassedCandidateFailed = true;
      const names = failureNames(candidate);
      if (names.length > 0) {
        for (const name of names) {
          regressions.push({
            id: `test:${name}`,
            kind: "test",
            name,
            message: `test failed on candidate: ${name}${candidate.failureText ? ` — ${candidate.failureText}` : ""}`,
            baseline: `passed (${baseline.total} tests)`,
            candidate: `failed: ${name}`,
            commandId: candidate.commandId,
          });
        }
      } else {
        regressions.push({
          id: "test:suite",
          kind: "test",
          name: "existing tests",
          message: `existing test command failed on candidate (${candidate.failed} failed/${candidate.total} total)${
            candidate.failureText ? ` — ${candidate.failureText}` : ""
          }`,
          baseline: `passed (${baseline.total} tests)`,
          candidate: `failed (${candidate.failed}/${candidate.total})`,
          commandId: candidate.commandId,
        });
      }
      return { regressions, preExistingFailures, baselinePassedCandidateFailed };
    }

    const baseNames = new Set(failureNames(baseline));
    const candNames = failureNames(candidate);
    const newNames = candNames.filter((name) => !baseNames.has(name));
    for (const name of newNames) {
      regressions.push({
        id: `test:${name}`,
        kind: "test",
        name,
        message: `test not failing on baseline failed on candidate: ${name}`,
        baseline: "passing",
        candidate: "failed",
        commandId: candidate.commandId,
      });
    }
    for (const name of candNames) {
      if (baseNames.has(name)) preExistingFailures.push(`test failed on baseline and candidate: ${name}`);
    }
    if (newNames.length === 0 && candidate.failed > baseline.failed) {
      regressions.push({
        id: "test:suite-count",
        kind: "test",
        name: "existing tests",
        message: `candidate has more failing tests than baseline (${candidate.failed} vs ${baseline.failed})`,
        baseline: `${baseline.failed}/${baseline.total} failed`,
        candidate: `${candidate.failed}/${candidate.total} failed`,
        commandId: candidate.commandId,
      });
    } else if (candidate.failed > 0 && candNames.length === 0) {
      if (candidate.failed <= baseline.failed) {
        preExistingFailures.push(
          `test suite has ${candidate.failed} failure(s) on both baseline (${baseline.failed}) and candidate (${candidate.failed})`
        );
      }
    }
  } else if (baseline.status === "FAIL" || baseline.failed > 0) {
    const names = failureNames(baseline);
    preExistingFailures.push(
      `baseline test suite failed (${baseline.failed}/${baseline.total}); candidate ${
        candidate.status === "PASS" ? "passed" : "did not show a failure"
      } — baseline comparison is not clean${names.length > 0 ? ` (${names.join(", ")})` : ""}`
    );
  }

  return { regressions, preExistingFailures, baselinePassedCandidateFailed };
}

function addCoverageIssue(
  coverage: CheckCoverage,
  kind: string,
  status: CheckStatus | "MISSING",
  detail: string
): void {
  if (status === "UNVERIFIED" || status === "MISSING") {
    coverage.unverified.push(`${kind}: ${detail}`);
    if (status === "MISSING") coverage.missing.push(kind);
  } else if (status === "UNKNOWN") {
    coverage.incomplete.push(`${kind}: ${detail}`);
  }
}

function collectCoverage(
  input: PolicyInput,
  probeComparisons: ProbeComparison[],
  noise: BaselineNoise = { noisyTests: [], noisyProbes: [], messages: [] }
): {
  coverage: CheckCoverage;
  preExisting: string[];
  extraRegressions: Regression[];
} {
  const { config, baseline, candidate } = input;
  const required: string[] = [];
  if (config.verification.requireBuild) required.push("build");
  if (config.verification.requireTests) required.push("tests");
  if (config.verification.requireRuntimeProbes) required.push("runtime-probe");

  const achieved: string[] = [];
  const preExisting: string[] = [];
  const extraRegressions: Regression[] = [];
  const coverage: CheckCoverage = {
    required,
    achieved,
    missing: [],
    unverified: [],
    incomplete: [],
  };
  if (config.verification.noiseBaseline && !input.baselineRepeat) {
    addCoverageIssue(
      coverage,
      "stability",
      "UNVERIFIED",
      "baseline noise check was requested but no second baseline run was performed"
    );
  }

  const baselineAuth = new Map(
    (baseline.runtime?.auth ?? []).map((fixture) => [fixture.name, fixture])
  );
  for (const candidateAuth of candidate.runtime?.auth ?? []) {
    const baseAuth = baselineAuth.get(candidateAuth.name);
    if (candidateAuth.status === "FAIL" && baseAuth?.status === "PASS") {
      extraRegressions.push({
        id: `runtime-auth:${candidateAuth.name}`,
        kind: "runtime-auth",
        name: candidateAuth.name,
        message: `candidate auth fixture failed while baseline passed: ${candidateAuth.error ?? "login failed"}`,
        baseline: "PASS",
        candidate: "FAIL",
        commandId: candidate.runtime?.serviceCommandId ?? null,
      });
    } else if (candidateAuth.status === "FAIL" && baseAuth?.status === "FAIL") {
      preExisting.push(
        `auth fixture failed on baseline and candidate: ${candidateAuth.name}${candidateAuth.error ? ` (${candidateAuth.error})` : ""}`
      );
    }
  }

  const baseBuild = baseline.build;
  const candBuild = candidate.build;
  if (
    baseBuild.status === "PASS" &&
    candBuild.status === "FAIL"
  ) {
    extraRegressions.push({
      id: "build:candidate",
      kind: "candidate-build",
      name: "build",
      message: `candidate build failed${candBuild.reason ? `: ${candBuild.reason}` : ""}`,
      baseline: baseBuild.status,
      candidate: candBuild.status,
      commandId: candBuild.commandId,
    });
  } else if (baseBuild.status === "FAIL" && candBuild.status === "FAIL") {
    preExisting.push("build failed on baseline and candidate");
  } else if (baseBuild.status === "FAIL" && candBuild.status === "PASS") {
    preExisting.push("baseline build failed while candidate build passed; comparison is not clean");
  }
  if (baseBuild.status === "FAIL" && candBuild.status === "PASS" && baseline.install?.status === "FAIL") {
    preExisting.push("baseline install failed while candidate install/build passed");
  }
  if (baseline.install?.status === "PASS" && candidate.install?.status === "FAIL") {
    extraRegressions.push({
      id: "install:candidate",
      kind: "candidate-build",
      name: "install",
      message: `candidate dependency installation failed${candidate.install.reason ? `: ${candidate.install.reason}` : ""}`,
      baseline: baseline.install.status,
      candidate: candidate.install.status,
      commandId: candidate.install.commandId,
    });
  }
  if (required.includes("build")) {
    if (baseBuild.status === "UNVERIFIED" || candBuild.status === "UNVERIFIED") {
      addCoverageIssue(
        coverage,
        "build",
        "UNVERIFIED",
        baseBuild.status === "UNVERIFIED"
          ? `baseline build not executed${baseBuild.reason ? ` (${baseBuild.reason})` : ""}`
          : `candidate build not executed${candBuild.reason ? ` (${candBuild.reason})` : ""}`
      );
    } else if (baseBuild.status === "UNKNOWN" || candBuild.status === "UNKNOWN") {
      addCoverageIssue(coverage, "build", "UNKNOWN", "build outcome could not be determined");
    } else {
      achieved.push("build");
    }
  }

  const testClassification = classifyTests(baseline.tests, candidate.tests);
  const noisyTestSet = new Set(noise.noisyTests);
  for (const regression of testClassification.regressions) {
    const isNoisy =
      noisyTestSet.has(regression.name) ||
      (regression.kind === "test" && noisyTestSet.has("existing tests"));
    if (!isNoisy) extraRegressions.push(regression);
  }
  preExisting.push(...testClassification.preExistingFailures);
  preExisting.push(...noise.messages);

  if (required.includes("tests")) {
    const baseTestStatus = baseline.tests.status;
    const candTestStatus = candidate.tests.status;
    if (baseTestStatus === "UNVERIFIED" || candTestStatus === "UNVERIFIED") {
      addCoverageIssue(
        coverage,
        "tests",
        "UNVERIFIED",
        baseline.tests.status === "UNVERIFIED"
          ? `baseline tests not executed${baseline.tests.skippedReason ? ` (${baseline.tests.skippedReason})` : ""}`
          : `candidate tests not executed${candidate.tests.skippedReason ? ` (${candidate.tests.skippedReason})` : ""}`
      );
    } else if (baseTestStatus === "UNKNOWN" || candTestStatus === "UNKNOWN") {
      addCoverageIssue(coverage, "tests", "UNKNOWN", "test result could not be determined");
    } else {
      achieved.push("tests");
    }
  }

  if (required.includes("runtime-probe")) {
    const baseRuntime = baseline.runtime;
    const candRuntime = candidate.runtime;
    const baseAvailable = Boolean(baseRuntime?.available);
    const candAvailable = Boolean(candRuntime?.available);
    if (!baseAvailable || !candAvailable) {
      addCoverageIssue(
        coverage,
        "runtime-probe",
        "UNVERIFIED",
        !baseAvailable
          ? baseRuntime?.limitation ?? "baseline runtime probes were not available"
          : candRuntime?.limitation ?? "candidate runtime probes were not available"
      );
    } else if (!baseRuntime?.started) {
      addCoverageIssue(
        coverage,
        "runtime-probe",
        "UNVERIFIED",
        `baseline service did not start${baseRuntime?.error ? `: ${baseRuntime.error}` : ""}`
      );
    } else if (!candRuntime?.started) {
      extraRegressions.push({
        id: "runtime-startup:candidate",
        kind: "runtime-startup",
        name: "service startup",
        message: `candidate service failed to start while baseline started: ${candRuntime?.error ?? "unknown error"}`,
        baseline: "started",
        candidate: "failed to start",
        commandId: candRuntime?.serviceCommandId,
      });
      addCoverageIssue(coverage, "runtime-probe", "UNVERIFIED", "candidate service did not start");
    } else if (probeComparisons.length === 0) {
      addCoverageIssue(
        coverage,
        "runtime-probe",
        "MISSING",
        "no probes were configured or derived"
      );
    } else {
      const unknown = probeComparisons.filter((comparison) => comparison.classification === "unknown");
      const unverified = probeComparisons.filter((comparison) => comparison.classification === "unverified");
      const failedComparisons = probeComparisons.filter(
        (comparison) =>
          comparison.classification === "unchanged_failure" ||
          comparison.classification === "behavior_changed" ||
          comparison.classification === "baseline_instability"
      );
      for (const comparison of failedComparisons) {
        const detail = `probe ${comparison.probe.name} (${comparison.probe.method} ${comparison.probe.path}): ${comparison.reasons.join("; ")}`;
        if (comparison.classification === "unchanged_failure") {
          preExisting.push(detail);
        } else if (comparison.classification === "baseline_instability") {
          preExisting.push(`${detail} — baseline was not stable across identical runs`);
        } else {
          preExisting.push(`${detail} — behaviour changed; improvement not verified`);
        }
      }
      if (unverified.length > 0) {
        addCoverageIssue(
          coverage,
          "runtime-probe",
          "UNVERIFIED",
          `${unverified.length} probe(s) not executed: ${unverified
            .map((comparison) => comparison.probe.name)
            .join(", ")}`
        );
      } else if (unknown.length > 0) {
        addCoverageIssue(
          coverage,
          "runtime-probe",
          "UNKNOWN",
          `${unknown.length} probe(s) unknown: ${unknown
            .map((comparison) => comparison.probe.name)
            .join(", ")}`
        );
      } else {
        achieved.push("runtime-probe");
      }
    }
  }

  return { coverage, preExisting, extraRegressions };
}

export function evaluatePolicy(input: PolicyInput): PolicyEvaluation {
  const { config, baseline, candidate, remediated } = input;
  // Build probe comparisons using the union of probe identities carried by runs.
  const declaredProbes: ProbeSpec[] = [];
  const seenProbeNames = new Set<string>();
  for (const run of [baseline, candidate, remediated]) {
    for (const execution of run?.runtime?.probes ?? []) {
      if (!seenProbeNames.has(execution.probe.name)) {
        seenProbeNames.add(execution.probe.name);
        declaredProbes.push(execution.probe);
      }
    }
  }
  const probeResult = compareProbes(
    declaredProbes,
    baseline.runtime,
    candidate.runtime,
    remediated?.runtime
  );
  const noise: BaselineNoise = input.baselineRepeat
    ? detectBaselineNoise(baseline, input.baselineRepeat)
    : { noisyTests: [], noisyProbes: [], messages: [] };
  if (noise.noisyProbes.length > 0) {
    const noisyProbeSet = new Set(noise.noisyProbes);
    for (const comparison of probeResult.comparisons) {
      if (!noisyProbeSet.has(comparison.probe.name)) continue;
      comparison.classification = "baseline_instability";
      comparison.status = "UNKNOWN";
      comparison.reasons = [
        ...comparison.reasons,
        "probe changed between two identical baseline runs; candidate comparison is inconclusive",
      ];
    }
    probeResult.regressions = probeResult.regressions.filter(
      (regression) => !regression.probe || !noisyProbeSet.has(regression.probe)
    );
  }
  const coverageResult = collectCoverage(input, probeResult.comparisons, noise);
  const regressions = [...coverageResult.extraRegressions, ...probeResult.regressions];
  // De-duplicate regression IDs while preserving order.
  const seenRegressionIds = new Set<string>();
  const uniqueRegressions = regressions.filter((regression) => {
    if (seenRegressionIds.has(regression.id)) return false;
    seenRegressionIds.add(regression.id);
    return true;
  });

  const reasons: string[] = [];
  let decision: PolicyDecisionValue;
  if (uniqueRegressions.length > 0) {
    decision = "REGRESSION";
    reasons.push(`${uniqueRegressions.length} candidate-only regression(s) detected`);
  } else if (
    coverageResult.preExisting.length > 0 ||
    coverageResult.coverage.incomplete.length > 0
  ) {
    decision = "INCONCLUSIVE";
    reasons.push("verification ran but the result is not clean or not fully determinable");
  } else if (
    coverageResult.coverage.missing.length > 0 ||
    coverageResult.coverage.unverified.length > 0
  ) {
    decision = "UNVERIFIED";
    reasons.push("required verification coverage was not achieved");
  } else {
    decision = "VERIFIED";
    reasons.push("all required checks executed and no candidate-only regression was detected");
  }

  if (coverageResult.preExisting.length > 0) {
    reasons.push(...coverageResult.preExisting.slice(0, 10));
  }
  if (coverageResult.coverage.missing.length > 0) {
    reasons.push(`missing coverage: ${coverageResult.coverage.missing.join(", ")}`);
  }
  if (coverageResult.coverage.unverified.length > 0) {
    reasons.push(...coverageResult.coverage.unverified);
  }
  if (coverageResult.coverage.incomplete.length > 0) {
    reasons.push(...coverageResult.coverage.incomplete);
  }
  if (input.limitations.length > 0) {
    reasons.push(...input.limitations.map((limitation) => `limitation: ${limitation}`));
  }
  if (!config.verification.requireRuntimeProbes) {
    reasons.push("runtime behavioral probes are not required by configuration");
  } else if (config.probes.length === 0) {
    reasons.push("runtime probes were configured/derived by the adapter; see probe list");
  }

  const classifications = classifyFailures({
    baseline,
    candidate,
    remediated,
    regressions: uniqueRegressions,
    preExistingFailures: Array.from(new Set(coverageResult.preExisting)),
    diagnostics: input.diagnostics,
    config,
  });
  const failureReasons = deriveFailureReasons({
    baseline,
    candidate,
    remediated,
    diagnostics: input.diagnostics,
    probeComparisons: probeResult.comparisons,
    config,
  });
  const policy: PolicyDecisionRecord = {
    decision,
    reasons: Array.from(new Set(reasons)),
    coverage: coverageResult.coverage,
    regressions: uniqueRegressions,
    preExistingFailures: Array.from(new Set(coverageResult.preExisting)),
    classifications,
    failureReasons,
  };

  return {
    policy,
    probeComparisons: probeResult.comparisons,
    regressions: uniqueRegressions,
    preExistingFailures: policy.preExistingFailures,
    stability: {
      baselineRepeatPerformed: Boolean(input.baselineRepeat),
      noisyTests: noise.noisyTests,
      noisyProbes: noise.noisyProbes,
      ...(noise.messages.length > 0 ? { reason: noise.messages.join("; ") } : {}),
    },
  };
}

export function outcomeStatusFromExit(exitCode: number | null, timedOut: boolean): CheckStatus {
  if (timedOut) return "UNKNOWN";
  if (exitCode === 0) return "PASS";
  if (exitCode === null) return "UNKNOWN";
  return "FAIL";
}
