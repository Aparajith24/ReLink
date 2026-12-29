import type {
  FailureCategory,
  FailureClassification,
  NormalizedConfig,
  RefRun,
  Regression,
  RuntimeRefResult,
  SetupDiagnostic,
} from "./types.js";

function add(
  list: FailureClassification[],
  category: FailureCategory,
  check: string,
  message: string,
  options: { ref?: "baseline" | "candidate" | "remediated"; commandId?: string | null } = {}
): void {
  const key = `${category}|${check}|${options.ref ?? ""}|${message}`;
  if (list.some((item) => `${item.category}|${item.check}|${item.ref ?? ""}|${item.message}` === key)) return;
  list.push({ category, check, ...(options.ref ? { ref: options.ref } : {}), message, commandId: options.commandId ?? null });
}

function classifyRuntime(
  list: FailureClassification[],
  ref: "baseline" | "candidate" | "remediated",
  runtime: RuntimeRefResult | undefined,
  required: boolean
): void {
  if (!runtime) {
    if (required) add(list, "UNVERIFIED", "runtime-probe", "runtime verification was required but no runtime result was produced", { ref });
    return;
  }
  if (!runtime.available) {
    if (required) add(list, "UNVERIFIED", "runtime-probe", runtime.limitation ?? "runtime verification was not available", { ref });
    return;
  }
  if (!runtime.started && required) {
    add(list, "ENVIRONMENT_FAILURE", "runtime-start", runtime.error ?? "service failed to start/readiness", {
      ref,
      commandId: runtime.serviceCommandId ?? null,
    });
  }
}

export function classifyFailures(input: {
  baseline: RefRun;
  candidate: RefRun;
  remediated?: RefRun;
  regressions: Regression[];
  preExistingFailures: string[];
  diagnostics?: SetupDiagnostic[];
  config?: NormalizedConfig;
}): FailureClassification[] {
  const { baseline, candidate, regressions, preExistingFailures, diagnostics = [] } = input;
  const runtimeRequired = input.config?.verification.requireRuntimeProbes ?? false;
  const list: FailureClassification[] = [];

  const refs: Array<["baseline" | "candidate" | "remediated", RefRun | undefined]> = [
    ["baseline", baseline],
    ["candidate", candidate],
    ["remediated", input.remediated],
  ];

  for (const [ref, run] of refs) {
    if (!run) continue;
    if (run.install?.status === "FAIL") {
      add(list, "ENVIRONMENT_FAILURE", "install", run.install.reason ?? "dependency installation failed", {
        ref,
        commandId: run.install.commandId,
      });
    }
    if (run.setup?.status === "FAIL") {
      add(list, "ENVIRONMENT_FAILURE", "setup", run.setup.reason ?? "setup/fixture command failed", {
        ref,
        commandId: run.setup.commandId,
      });
    }
    if (run.build.status === "UNKNOWN") {
      add(list, "ENVIRONMENT_FAILURE", "build", run.build.reason ?? "build outcome could not be determined", {
        ref,
        commandId: run.build.commandId,
      });
    }
    if (run.tests.status === "UNKNOWN") {
      add(list, "TEST_INSTABILITY", "test", run.tests.failureText ?? "test outcome could not be determined", {
        ref,
        commandId: run.tests.commandId,
      });
    }
    if (run.tests.status === "FAIL" && run.tests.failed === 0 && !run.tests.failureText) {
      add(list, "TEST_INSTABILITY", "test", "test command failed without a parseable test failure", {
        ref,
        commandId: run.tests.commandId,
      });
    }
    if (run.setupDiagnostics) {
      for (const diagnostic of run.setupDiagnostics) {
        if (diagnostic.severity !== "error") continue;
        if (diagnostic.code.startsWith("RUNTIME_") && !runtimeRequired) continue;
        add(list, "ENVIRONMENT_FAILURE", diagnostic.stage, diagnostic.message, {
          ref,
          commandId: diagnostic.commandId,
        });
      }
    }
    classifyRuntime(list, ref, run.runtime, runtimeRequired);
  }

  if (baseline.build.status === "FAIL" && candidate.build.status === "FAIL") {
    add(list, "PRE_EXISTING_FAILURE", "build", "build failed on baseline and candidate", { ref: "candidate" });
  } else if (baseline.build.status === "FAIL" && candidate.build.status === "PASS") {
    add(list, "PRE_EXISTING_FAILURE", "build", "baseline build failed while candidate build passed", { ref: "baseline" });
  } else if (baseline.build.status === "PASS" && candidate.build.status === "FAIL") {
    add(list, "CANDIDATE_REGRESSION", "build", "candidate build failed while baseline build passed", { ref: "candidate" });
  }

  if (
    baseline.tests.status === "FAIL" &&
    candidate.tests.status === "FAIL" &&
    baseline.tests.failed !== candidate.tests.failed &&
    regressions.every((regression) => regression.kind !== "test")
  ) {
    add(list, "TEST_INSTABILITY", "test", "test failure count changed between baseline and candidate without a candidate-only test identity", {
      ref: "candidate",
    });
  }

  for (const failure of preExistingFailures) {
    if (failure.startsWith("baseline repeat ")) {
      add(list, "TEST_INSTABILITY", "baseline-noise", failure);
    } else {
      add(list, "PRE_EXISTING_FAILURE", "existing-check", failure);
    }
  }
  for (const regression of regressions) {
    add(list, "CANDIDATE_REGRESSION", regression.kind, regression.message, {
      ref: "candidate",
      commandId: regression.commandId,
    });
  }

  for (const diagnostic of diagnostics) {
    if (diagnostic.severity !== "error" && diagnostic.severity !== "warning") continue;
    if (diagnostic.code.startsWith("RUNTIME_") && !runtimeRequired) continue;
    if (diagnostic.code === "PLAN_BLOCKER") {
      add(list, "UNVERIFIED", diagnostic.stage, diagnostic.message);
    } else if (diagnostic.code.startsWith("SECURITY_")) {
      add(list, "SECURITY_UNRESOLVED", diagnostic.stage, diagnostic.message, { commandId: diagnostic.commandId });
    } else if (diagnostic.code === "MAVEN_PROJECT_RESOLUTION_FAILED") {
      // A Maven project/POM resolution failure is normally reflected by the candidate build
      // outcome; avoid mislabeling it as a verification-tool failure.
      if (candidate.build.status !== "FAIL" && baseline.build.status !== "FAIL") {
        add(list, "TOOL_FAILURE", diagnostic.stage, diagnostic.message, { commandId: diagnostic.commandId });
      }
    } else if (diagnostic.code.startsWith("DEPENDENCY_TREE_FAILED")) {
      const ref = diagnostic.ref;
      const run = ref === "baseline" ? baseline : ref === "candidate" ? candidate : undefined;
      if (run?.build.status === "FAIL" || (baseline.build.status === "PASS" && candidate.build.status === "FAIL")) {
        // Maven cannot resolve the candidate reactor/POM; this is a candidate/build failure,
        // not a verification-tool failure. Build classification already records the cause.
      } else {
        add(list, "TOOL_FAILURE", diagnostic.stage, diagnostic.message, { ref, commandId: diagnostic.commandId });
      }
    } else if (diagnostic.code.startsWith("TOOL_")) {
      add(list, "TOOL_FAILURE", diagnostic.stage, diagnostic.message, { commandId: diagnostic.commandId });
    } else if (diagnostic.code.startsWith("ENVIRONMENT_") || diagnostic.code.startsWith("DOCKER_") || diagnostic.code.startsWith("SUBMODULE")) {
      add(list, "ENVIRONMENT_FAILURE", diagnostic.stage, diagnostic.message, { commandId: diagnostic.commandId });
    } else if (diagnostic.severity === "error") {
      add(list, "ENVIRONMENT_FAILURE", diagnostic.stage, diagnostic.message, { commandId: diagnostic.commandId });
    }
  }

  return list;
}
