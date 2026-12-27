import type {
  FailureCategory,
  FailureReason,
  FailureReasonCode,
  NormalizedConfig,
  ProbeComparison,
  ProbeExecution,
  RefName,
  RefRun,
  SetupDiagnostic,
} from "./types.js";

const DB_SERVICE_RE =
  /\b(?:postgres(?:ql)?|mysql|mariadb|mongo(?:db)?|redis|sqlite|sqlserver|oracle|cassandra)\b/i;
const DB_CONNECTION_HINT_RE =
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|connection refused|could not connect|can't connect|unable to connect|connection to server|OperationalError|MongooseServerSelectionError|MongoNetworkError|SequelizeConnectionError|ServerSelectionError|database .* does not exist|dependency .* failed readiness)\b/i;

function clean(value: string, max = 1200): string {
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

function addReason(list: FailureReason[], reason: FailureReason): void {
  const key = `${reason.code}|${reason.ref ?? ""}|${reason.check}|${reason.detail}`;
  if (list.some((item) => `${item.code}|${item.ref ?? ""}|${item.check}|${item.detail}` === key)) return;
  list.push(reason);
}

function baseReason(
  code: FailureReasonCode,
  category: FailureCategory,
  check: string,
  summary: string,
  detail: string,
  guidance: string[],
  extra: Partial<FailureReason> = {}
): FailureReason {
  return {
    code,
    category,
    check,
    summary: clean(summary, 240),
    detail: clean(detail),
    guidance: guidance.map((item) => clean(item, 400)),
    ...extra,
  };
}

function splitCodedMessage(message: string): { rawCode: string; body: string } {
  const match = /^([A-Z][A-Z0-9_]{2,}):\s*(.+)$/s.exec(message.trim());
  if (!match) return { rawCode: "", body: message.trim() };
  return { rawCode: match[1], body: match[2].trim() };
}

function extractEnvironmentKey(text: string): string | undefined {
  const patterns = [
    /Missing (?:required )?environment variable[:\s]+[`'"]?([A-Za-z_][A-Za-z0-9_]*)/i,
    /environment variable [`'"]([A-Za-z_][A-Za-z0-9_]*)['"`]/i,
    /KeyError:\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/,
    /([A-Z][A-Z0-9_]{2,})\s+(?:is required|not set|is missing|must be set)/,
    /(?:required|missing)\s+(?:env(?:ironment)?\s+(?:var(?:iable)?\s+)?)?([A-Z][A-Z0-9_]{2,})/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

function missingEnvReason(key: string, detail: string, extra: Partial<FailureReason> = {}): FailureReason {
  return baseReason(
    "MISSING_ENVIRONMENT_VARIABLE",
    "UNVERIFIED",
    extra.check ?? "environment",
    `Missing environment variable: ${key}`,
    detail,
    [
      `Set ${key} under runtime.env, commands.env, or a configured secret reference before running verification.`,
      "Relink does not read .env files or invent credential values for required application variables.",
    ],
    { ...extra, stage: extra.stage ?? "environment" }
  );
}

function databaseUnavailableReason(service: string, detail: string, extra: Partial<FailureReason> = {}): FailureReason {
  return baseReason(
    "DATABASE_UNAVAILABLE",
    "ENVIRONMENT_FAILURE",
    extra.check ?? "runtime",
    `Database/service unavailable: ${service}`,
    detail,
    [
      `Start ${service} as a configured runtime.dependencies service with a command, port, and readiness check, or point runtime.env at an existing reachable service.`,
      "Automatic local provisioning currently supports PostgreSQL and Redis; MySQL/MongoDB must be configured explicitly.",
      "Do not put real credentials in the config; use a secret reference.",
    ],
    { ...extra, stage: extra.stage ?? "runtime" }
  );
}

function unsupportedFrameworkReason(detail: string, extra: Partial<FailureReason> = {}): FailureReason {
  return baseReason(
    "UNSUPPORTED_FRAMEWORK",
    "UNVERIFIED",
    extra.check ?? "plan",
    "Framework or dependency workflow is not supported by automatic discovery",
    detail,
    [
      "Configure commands, runtime.command, and probes manually in relink.config.json.",
      "Or add explicit support for this framework/dependency manager before expecting automatic verification.",
    ],
    { ...extra, stage: extra.stage ?? "plan" }
  );
}

function routeDiscoveryReason(detail: string, extra: Partial<FailureReason> = {}): FailureReason {
  return baseReason(
    "ROUTE_DISCOVERY_FAILED",
    "UNVERIFIED",
    extra.check ?? "probes",
    "No safe routes or probes were discovered",
    detail,
    [
      "Add explicit probes for a safe GET/HEAD route in relink.config.json.",
      "If the route is authenticated or requires a payload, configure headers/body or use a test/fixture route.",
      "Relink will not invent endpoints or claim runtime coverage when no probe ran.",
    ],
    { ...extra, stage: extra.stage ?? "plan" }
  );
}

function applicationStartReason(detail: string, extra: Partial<FailureReason> = {}): FailureReason {
  return baseReason(
    "APPLICATION_FAILED_TO_START",
    "ENVIRONMENT_FAILURE",
    extra.check ?? "runtime",
    "Application failed to start or become ready",
    detail,
    [
      "Inspect the captured startup/readiness log for the first application error.",
      "Verify runtime.command, entrypoint/start script, port, startupTimeoutMs, required environment variables, and runtime dependencies.",
      "Ensure the service binds the configured port and answers the configured readiness path.",
    ],
    { ...extra, stage: extra.stage ?? "runtime" }
  );
}

export function classifyStartFailureText(
  message: string,
  options: { ref?: RefName; commandId?: string | null; stage?: string } = {}
): FailureReason {
  const text = clean(message);
  const envKey = extractEnvironmentKey(text);
  if (envKey) {
    return missingEnvReason(
      envKey,
      text,
      { ref: options.ref, commandId: options.commandId ?? null, check: "runtime", stage: options.stage ?? "runtime" }
    );
  }
  if (DB_CONNECTION_HINT_RE.test(text) && (DB_SERVICE_RE.test(text) || /\bdatabase\b/i.test(text))) {
    const serviceMatch = text.match(DB_SERVICE_RE);
    return databaseUnavailableReason(
      serviceMatch?.[0] ?? "database",
      text,
      { ref: options.ref, commandId: options.commandId ?? null }
    );
  }
  return applicationStartReason(text, {
    ref: options.ref,
    commandId: options.commandId ?? null,
    stage: options.stage ?? "runtime",
  });
}

/** Convert a deterministic discovery or plan blocker string into a structured reason. */
export function classifyBlockerMessage(
  message: string,
  options: { stage?: string; ref?: RefName; commandId?: string | null } = {}
): FailureReason {
  const { rawCode, body } = splitCodedMessage(message);
  const extra = {
    ref: options.ref,
    commandId: options.commandId ?? null,
    stage: options.stage ?? "plan",
    ...(rawCode ? { rawCode } : {}),
  } as Partial<FailureReason>;

  if (rawCode === "ENV_CONFIGURATION_REQUIRED") {
    const key = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(body)?.[1] ?? "environment variable";
    return missingEnvReason(key, message.trim(), { ...extra, check: "plan" });
  }
  if (rawCode === "EXTERNAL_SERVICE_REQUIRED") {
    const services = body
      .replace(/\s+detected.*$/i, "")
      .split(/,\s*/)
      .map((entry) => entry.trim())
      .filter(Boolean);
    const service = services.join(", ") || "external service";
    if (DB_SERVICE_RE.test(service)) return databaseUnavailableReason(service, message.trim(), { ...extra, check: "plan" });
    return baseReason(
      "EXTERNAL_SERVICE_UNAVAILABLE",
      "ENVIRONMENT_FAILURE",
      "plan",
      `External service unavailable: ${service}`,
      message.trim(),
      [
        "Configure the service as a runtime.dependencies entry with command, port, and readiness check.",
        "Or point runtime.env at an existing reachable service.",
      ],
      { ...extra, stage: "plan" }
    );
  }
  if (rawCode === "NO_RUNTIME_COMMAND") {
    if (/not detected as Spring Boot|no recognized FastAPI\/Flask\/Django/i.test(body)) {
      return unsupportedFrameworkReason(message.trim(), { ...extra, check: "runtime" });
    }
    return applicationStartReason(`No application start command was discovered: ${body}`, { ...extra, check: "runtime" });
  }
  if (rawCode === "NO_PROBES") return routeDiscoveryReason(message.trim(), { ...extra, check: "probes" });
  if (rawCode === "PROBE_EXECUTION_FAILED") {
    return baseReason(
      "PROBE_EXECUTION_FAILED",
      "ENVIRONMENT_FAILURE",
      "runtime-probe",
      "Probe execution failed",
      message.trim(),
      ["Inspect probe request/response evidence and service logs."],
      extra
    );
  }
  if (rawCode === "PIPFILE_INSTALL_UNSUPPORTED") return unsupportedFrameworkReason(message.trim(), { ...extra, check: "install" });
  if (rawCode === "AUTO_RUNTIME_UNSUPPORTED") return unsupportedFrameworkReason(message.trim(), { ...extra, check: "runtime" });

  // Plan-level human-readable blockers produced by buildVerificationPlan.
  if (/required runtime probe coverage has no runtime\.command|runtime\.dependencies are configured but runtime\.command is missing/i.test(body)) {
    return applicationStartReason(message.trim(), { ...extra, check: "runtime" });
  }
  if (/required runtime probe coverage has no available probes|no probes configured or derived/i.test(body)) {
    return routeDiscoveryReason(message.trim(), { ...extra, check: "probes" });
  }
  if (/required test coverage|no test command configured/i.test(body)) {
    return baseReason(
      "UNVERIFIED",
      "UNVERIFIED",
      "tests",
      "Required test coverage is not configured",
      message.trim(),
      [
        "Configure commands.test, or explicitly set verification.requireTests=false if test execution is intentionally out of scope.",
      ],
      { ...extra, stage: "plan" }
    );
  }
  if (/commands\.install is not configured|Python required coverage is blocked/i.test(body)) {
    return baseReason(
      "DEPENDENCY_INSTALL_FAILED",
      "ENVIRONMENT_FAILURE",
      "install",
      "Dependency installation is not configured",
      message.trim(),
      ["Configure commands.install for this Python project so verification uses an explicit reproducible install step."],
      { ...extra, stage: "plan" }
    );
  }
  if (/Pipfile|pipenv/i.test(body)) return unsupportedFrameworkReason(message.trim(), extra);
  if (/missing.*env|environment variable|DATABASE_URL|API_KEY|SECRET|TOKEN|PASSWORD/i.test(body)) {
    const key = extractEnvironmentKey(body) ?? "required variable";
    return missingEnvReason(key, message.trim(), { ...extra, check: "plan" });
  }
  if (/database|mysql|postgres|mongo|redis/i.test(body)) {
    return databaseUnavailableReason("database", message.trim(), { ...extra, check: "plan" });
  }
  if (/no runtime|start command|entry point|runtime\.command/i.test(body)) {
    return applicationStartReason(message.trim(), { ...extra, check: "runtime" });
  }
  if (/no probes|route|endpoint/i.test(body)) return routeDiscoveryReason(message.trim(), { ...extra, check: "probes" });
  if (/unsupported|not supported/i.test(body)) return unsupportedFrameworkReason(message.trim(), extra);

  return baseReason(
    "UNVERIFIED",
    "UNVERIFIED",
    options.stage ?? "plan",
    "Verification could not proceed",
    message.trim(),
    ["Inspect the diagnostics and provide explicit configuration or fix the reported prerequisite."],
    extra
  );
}

export function classifyBlockerMessages(blockers: string[]): FailureReason[] {
  const reasons: FailureReason[] = [];
  for (const blocker of blockers) addReason(reasons, classifyBlockerMessage(blocker));
  return reasons;
}

function classifyDiagnostic(diagnostic: SetupDiagnostic): FailureReason | undefined {
  if (diagnostic.severity === "info") return undefined;
  const { rawCode, body } = splitCodedMessage(diagnostic.message);
  const code = diagnostic.code || rawCode;
  const message = body || diagnostic.message;
  const base = {
    ref: diagnostic.ref,
    commandId: diagnostic.commandId ?? null,
    stage: diagnostic.stage,
  };

  if (code === "PLAN_BLOCKER") return classifyBlockerMessage(diagnostic.message, base);
  if (code === "ENV_CONFIGURATION_REQUIRED") return classifyBlockerMessage(diagnostic.message, base);
  if (code === "EXTERNAL_SERVICE_REQUIRED") return classifyBlockerMessage(diagnostic.message, base);
  if (code === "RUNTIME_START_FAILED") return classifyStartFailureText(diagnostic.message, base);
  if (code === "SMOKE_SECRET_MISSING") {
    const names = diagnostic.message.replace(/^.*not set:\s*/i, "").trim();
    return missingEnvReason(names || "required secret", diagnostic.message, { ...base, check: "environment" });
  }
  if (code === "SMOKE_RUNTIME_NOT_CONFIGURED") return applicationStartReason(diagnostic.message, base);
  if (code === "SMOKE_PROBES_NOT_CONFIGURED") return routeDiscoveryReason(diagnostic.message, base);
  if (code === "SMOKE_RUNTIME_START_FAILED") return classifyStartFailureText(diagnostic.message, base);
  if (code === "SMOKE_PROBE_FAILED") return classifyBlockerMessage(`PROBE_EXECUTION_FAILED: ${diagnostic.message}`, base);
  if (code === "SMOKE_INSTALL_FAILED") {
    return baseReason(
      "DEPENDENCY_INSTALL_FAILED",
      "ENVIRONMENT_FAILURE",
      "install",
      "Dependency installation failed",
      diagnostic.message,
      ["Check the install command, lockfile, package registry access/network mode, and install logs."],
      base
    );
  }
  if (code === "SMOKE_BUILD_FAILED") {
    return baseReason(
      "BUILD_FAILED",
      "ENVIRONMENT_FAILURE",
      "build",
      "Build failed",
      diagnostic.message,
      ["Inspect the build log and dependency resolution/toolchain errors."],
      base
    );
  }
  if (code === "SMOKE_SETUP_FAILED" || code === "SMOKE_EXECUTION_ERROR" || code === "SMOKE_CLEANUP_FAILED") {
    return baseReason(
      "ENVIRONMENT_FAILURE",
      "ENVIRONMENT_FAILURE",
      diagnostic.stage,
      "Environment or execution step failed",
      diagnostic.message,
      ["Inspect the diagnostic and captured command logs."],
      base
    );
  }
  if (code === "RUNTIME_NOT_CONFIGURED" || code === "RUNTIME_PROBES_UNVERIFIED") {
    if (/no runtime start command|no start command|runtime\.command/i.test(diagnostic.message)) {
      return applicationStartReason(diagnostic.message, base);
    }
    if (/no (?:runtime )?probes|no probes/i.test(diagnostic.message)) {
      return routeDiscoveryReason(diagnostic.message, base);
    }
    return classifyStartFailureText(diagnostic.message, base);
  }
  if (code === "RUNTIME_NO_PROBES") return routeDiscoveryReason(diagnostic.message, base);
  if (code.startsWith("DOCKER_")) {
    return baseReason(
      "TOOL_FAILURE",
      "TOOL_FAILURE",
      diagnostic.stage,
      "Docker sandbox is unavailable or misconfigured",
      diagnostic.message,
      ["Start Docker, run `bun run docker:build`, and verify the configured sandbox image exists."],
      base
    );
  }
  if (code.startsWith("SECURITY_")) {
    return baseReason(
      "SECURITY_UNRESOLVED",
      "SECURITY_UNRESOLVED",
      diagnostic.stage,
      "Security check or isolation prerequisite is unresolved",
      diagnostic.message,
      ["Resolve the security preflight or policy diagnostic before trusting verification."],
      base
    );
  }
  if (code.startsWith("TOOL_") || code === "MAVEN_PROJECT_RESOLUTION_FAILED" || code.startsWith("DEPENDENCY_TREE_FAILED")) {
    return baseReason(
      "TOOL_FAILURE",
      "TOOL_FAILURE",
      diagnostic.stage,
      "Verification tool failed",
      diagnostic.message,
      ["Inspect the diagnostic/details and fix the tool/environment prerequisite."],
      base
    );
  }
  if (code.startsWith("ENVIRONMENT_") || code.startsWith("SUBMODULE") || code === "JAVA_SETUP_FAILED") {
    return baseReason(
      "ENVIRONMENT_FAILURE",
      "ENVIRONMENT_FAILURE",
      diagnostic.stage,
      "Environment preparation failed",
      diagnostic.message,
      ["Inspect setup logs and ensure the required tools, submodules, permissions, and services are available."],
      base
    );
  }
  if (extractEnvironmentKey(message)) {
    return classifyStartFailureText(message, base);
  }
  if (diagnostic.severity === "error") return classifyBlockerMessage(diagnostic.message, base);
  return undefined;
}

export function classifyDiagnostics(diagnostics: SetupDiagnostic[]): FailureReason[] {
  const reasons: FailureReason[] = [];
  for (const diagnostic of diagnostics) {
    const reason = classifyDiagnostic(diagnostic);
    if (reason) addReason(reasons, reason);
  }
  return reasons;
}

export function classifyProbeComparisons(comparisons: ProbeComparison[]): FailureReason[] {
  const reasons: FailureReason[] = [];
  for (const comparison of comparisons) {
    if (comparison.classification === "unchanged_pass") continue;
    if (comparison.classification === "candidate_regression") {
      addReason(
        reasons,
        baseReason(
          "CANDIDATE_REGRESSION",
          "CANDIDATE_REGRESSION",
          "runtime-probe",
          `Probe regressed on candidate: ${comparison.probe.name}`,
          `${comparison.probe.method} ${comparison.probe.path}: ${comparison.reasons.join("; ")}`,
          ["Inspect the probe request/response evidence and candidate logs; do not merge until the regression is explained."]
        )
      );
      continue;
    }
    const category: FailureCategory =
      comparison.classification === "unchanged_failure"
        ? "PRE_EXISTING_FAILURE"
        : comparison.classification === "unknown"
          ? "ENVIRONMENT_FAILURE"
          : "UNVERIFIED";
    addReason(
      reasons,
      baseReason(
        "PROBE_EXECUTION_FAILED",
        category,
        "runtime-probe",
        comparison.classification === "unchanged_failure"
          ? `Probe failed on baseline and candidate: ${comparison.probe.name}`
          : comparison.classification === "unverified"
            ? `Probe was not executed: ${comparison.probe.name}`
            : `Probe result was not usable: ${comparison.probe.name}`,
        `${comparison.probe.method} ${comparison.probe.path}: ${comparison.reasons.join("; ")}`,
        [
          "Inspect the probe request/response evidence and service logs.",
          "Verify the route exists, readiness passed, headers/body/expectedStatus/assertions are correct, and the service did not require a fixture or dependency.",
        ]
      )
    );
  }
  return reasons;
}

export function classifyProbeExecutions(probes: ProbeExecution[]): FailureReason[] {
  const reasons: FailureReason[] = [];
  for (const probe of probes) {
    if (probe.status === "PASS") continue;
    addReason(
      reasons,
      baseReason(
        "PROBE_EXECUTION_FAILED",
        probe.status === "FAIL" ? "PRE_EXISTING_FAILURE" : "UNVERIFIED",
        "runtime-probe",
        `Probe failed or did not execute: ${probe.probe.name}`,
        `${probe.probe.method} ${probe.probe.path}: ${probe.failureReason ?? probe.error ?? `status ${probe.status}`}`,
        ["Inspect the probe request/response evidence and service logs."],
        { ref: probe.ref, commandId: probe.commandId ?? null, stage: "probes" }
      )
    );
  }
  return reasons;
}

function classifyRunChecks(
  ref: RefName,
  run: RefRun,
  baseline: { buildFailed: boolean; testsFailed: boolean }
): FailureReason[] {
  const reasons: FailureReason[] = [];
  const base = { ref, stage: "verification" };
  if (run.install?.status === "FAIL") {
    addReason(
      reasons,
      baseReason(
        "DEPENDENCY_INSTALL_FAILED",
        "ENVIRONMENT_FAILURE",
        "install",
        `Dependency installation failed on ${ref}`,
        run.install.reason ?? "install command failed",
        ["Check the install command, lockfile, package registry access/network mode, and install logs."],
        { ...base, commandId: run.install.commandId }
      )
    );
  }
  if (run.setup?.status === "FAIL") {
    addReason(
      reasons,
      baseReason(
        "ENVIRONMENT_FAILURE",
        "ENVIRONMENT_FAILURE",
        "setup",
        `Project setup failed on ${ref}`,
        run.setup.reason ?? "setup/fixture command failed",
        ["Inspect setup command logs and required fixtures/services."],
        { ...base, commandId: run.setup.commandId }
      )
    );
  }
  if (run.build.status === "FAIL") {
    const candidateOnly = ref === "candidate" && !baseline.buildFailed;
    const category: FailureCategory = candidateOnly ? "CANDIDATE_REGRESSION" : "PRE_EXISTING_FAILURE";
    addReason(
      reasons,
      baseReason(
        "BUILD_FAILED",
        category,
        "build",
        candidateOnly ? "Candidate build failed" : `Build failed on ${ref}`,
        run.build.reason ?? "build command failed",
        ["Inspect the build log and dependency resolution/toolchain errors."],
        { ...base, commandId: run.build.commandId }
      )
    );
  }
  if (run.build.status === "UNKNOWN") {
    addReason(
      reasons,
      baseReason(
        "BUILD_FAILED",
        "ENVIRONMENT_FAILURE",
        "build",
        `Build result could not be determined on ${ref}`,
        run.build.reason ?? "build outcome unknown",
        ["Inspect the build log and timeout/environment diagnostics."],
        { ...base, commandId: run.build.commandId }
      )
    );
  }
  if (run.tests.status === "FAIL") {
    const candidateOnly = ref === "candidate" && !baseline.testsFailed;
    addReason(
      reasons,
      baseReason(
        "TEST_FAILED",
        candidateOnly ? "CANDIDATE_REGRESSION" : "PRE_EXISTING_FAILURE",
        "tests",
        run.tests.failed > 0 ? `Existing tests failed on ${ref}` : `Test command failed on ${ref}`,
        run.tests.failureText ?? `${run.tests.failed}/${run.tests.total} tests failed`,
        ["Inspect failing test names and test logs; pre-existing failures are not candidate regressions."],
        { ...base, commandId: run.tests.commandId }
      )
    );
  }
  if (run.tests.status === "UNKNOWN") {
    addReason(
      reasons,
      baseReason(
        "TEST_FAILED",
        "TEST_INSTABILITY",
        "tests",
        `Test result could not be determined on ${ref}`,
        run.tests.failureText ?? run.tests.skippedReason ?? "test outcome unknown",
        ["Inspect test logs/timeouts and ensure the test runner can parse the result."],
        { ...base, commandId: run.tests.commandId }
      )
    );
  }
  return reasons;
}

export interface DeriveFailureReasonsInput {
  baseline?: RefRun;
  candidate?: RefRun;
  remediated?: RefRun;
  diagnostics?: SetupDiagnostic[];
  probeComparisons?: ProbeComparison[];
  probeExecutions?: ProbeExecution[];
  config?: NormalizedConfig;
}

export function deriveFailureReasons(input: DeriveFailureReasonsInput): FailureReason[] {
  const reasons: FailureReason[] = [];
  for (const reason of classifyDiagnostics(input.diagnostics ?? [])) addReason(reasons, reason);
  for (const reason of classifyProbeComparisons(input.probeComparisons ?? [])) addReason(reasons, reason);
  for (const reason of classifyProbeExecutions(input.probeExecutions ?? [])) addReason(reasons, reason);

  const runs: Array<[RefName, RefRun | undefined]> = [
    ["baseline", input.baseline],
    ["candidate", input.candidate],
    ["remediated", input.remediated],
  ];
  const baselineState = {
    buildFailed: input.baseline?.build.status === "FAIL",
    testsFailed: input.baseline?.tests.status === "FAIL",
  };
  for (const [ref, run] of runs) {
    if (!run) continue;
    for (const reason of classifyRunChecks(ref, run, baselineState)) addReason(reasons, reason);
    if (run.runtime?.available && !run.runtime.started && run.runtime.error) {
      addReason(
        reasons,
        classifyStartFailureText(run.runtime.error, {
          ref,
          commandId: run.runtime.serviceCommandId ?? null,
          stage: "runtime",
        })
      );
    }
    for (const diagnostic of run.setupDiagnostics ?? []) {
      const reason = classifyDiagnostic(diagnostic);
      if (reason) addReason(reasons, reason);
    }
  }
  return reasons;
}
