import type { ExecutionEnvironment } from "./executor.js";
import type { VulnerabilityFinding } from "./findings.js";

export type EcosystemId = "java-spring" | "node" | "python";

export type FrameworkSupport = "runtime" | "probes-only" | "unsupported" | "unknown";

export interface FrameworkProfile {
  ecosystem: EcosystemId;
  frameworks: string[];
  primary: string | null;
  support: FrameworkSupport;
  evidence: string[];
  reason?: string;
}
export type ExecutorMode = "local" | "docker";
export type DockerNetworkMode = "none" | "registry";
export type ConfiguredEcosystem = "auto" | EcosystemId;
export type RunMode = "real" | "demo";
export type RefName = "baseline" | "candidate" | "remediated";

/** Report-level status for an individual check. */
export type CheckStatus = "PASS" | "FAIL" | "UNKNOWN" | "UNVERIFIED";

/** Overall verification decision. Never a synonym for "no failure found". */
export type PolicyDecisionValue =
  | "VERIFIED"
  | "REGRESSION"
  | "INCONCLUSIVE"
  | "UNVERIFIED";

export type Capability =
  | "dependency-diff"
  | "bytecode-linkage"
  | "route-graph"
  | "build"
  | "test"
  | "runtime-probe"
  | "ui-e2e"
  | "device-smoke";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

export type FailureCategory =
  | "PRE_EXISTING_FAILURE"
  | "CANDIDATE_REGRESSION"
  | "ENVIRONMENT_FAILURE"
  | "TOOL_FAILURE"
  | "TEST_INSTABILITY"
  | "SECURITY_UNRESOLVED"
  | "UNVERIFIED";

export interface FailureClassification {
  category: FailureCategory;
  check: string;
  ref?: RefName;
  message: string;
  commandId?: string | null;
}

/** Machine-readable reason explaining why a check/repository could not be verified. */
export type FailureReasonCode =
  | "MISSING_ENVIRONMENT_VARIABLE"
  | "DATABASE_UNAVAILABLE"
  | "DATABASE_NOT_READY"
  | "DATABASE_ISOLATION_UNSAFE"
  | "MIGRATION_REQUIRED_NOT_CONFIGURED"
  | "MIGRATION_COMMAND_FAILED"
  | "SEED_REQUIRED_NOT_CONFIGURED"
  | "SEED_COMMAND_FAILED"
  | "EXTERNAL_SERVICE_UNAVAILABLE"
  | "EXTERNAL_SERVICE_CREDENTIAL_REQUIRED"
  | "AUTH_FIXTURE_REQUIRED"
  | "AUTH_FIXTURE_FAILED"
  | "AUTH_TOKEN_MISSING"
  | "UNSUPPORTED_FRAMEWORK"
  | "APPLICATION_FAILED_TO_START"
  | "ROUTE_DISCOVERY_FAILED"
  | "PROBE_EXECUTION_FAILED"
  | "DEPENDENCY_INSTALL_FAILED"
  | "BUILD_FAILED"
  | "TEST_FAILED"
  | "CANDIDATE_REGRESSION"
  | "TOOL_FAILURE"
  | "ENVIRONMENT_FAILURE"
  | "SECURITY_UNRESOLVED"
  | "UNVERIFIED";

export interface FailureReason {
  code: FailureReasonCode;
  category: FailureCategory;
  check: string;
  summary: string;
  detail: string;
  guidance: string[];
  ref?: RefName;
  stage?: string;
  commandId?: string | null;
  rawCode?: string;
}

export interface SetupDiagnostic {
  code: string;
  stage: "plan" | "git" | "environment" | "install" | "setup" | "build" | "test" | "runtime" | "cleanup";
  severity: "info" | "warning" | "error";
  message: string;
  ref?: RefName;
  commandId?: string | null;
  details?: Record<string, unknown>;
}

export interface LifecycleStage {
  name: "prepare" | "start" | "readiness" | "probes" | "stop" | "cleanup";
  status: "PASS" | "FAIL" | "SKIPPED" | "UNKNOWN";
  startedAt: string;
  endedAt: string;
  durationMs: number;
  message?: string;
  commandId?: string | null;
}

export interface ReadinessConfig {
  type: "http" | "tcp";
  path?: string;
  expectedStatus?: number;
}

export interface RuntimeDependencyConfig {
  name: string;
  command: string[];
  env?: Record<string, string>;
  port?: number;
  portEnv?: string;
  readiness?: ReadinessConfig;
  startupTimeoutMs?: number;
}

export interface AuthLoginConfig {
  method: HttpMethod;
  path: string;
  headers?: Record<string, string>;
  body?: string;
  expectedStatus?: number;
  tokenPath: string;
  header: string;
  scheme?: string;
}

export interface AuthFixtureConfig {
  login: AuthLoginConfig;
}

export interface ExternalServiceConfig {
  name: string;
  requiredEnv?: string[];
  mode: "user-required" | "mock" | "disabled";
}

export interface AuthFixtureExecution {
  name: string;
  status: "PASS" | "FAIL";
  httpStatus?: number | null;
  durationMs?: number;
  error?: string;
}

/** Data setup. `per-ref` gives each ref an isolated database; `shared` migrates/seeds baseline once and runs candidate migrations against the same data. */
export interface RuntimeDataConfig {
  reset: "per-ref" | "shared";
  migrate?: string[][];
  seed?: string[][];
}

/** Internal runtime setup command with provenance used for execution and failure attribution. */
export interface RuntimeSetupCommand {
  argv: string[];
  kind: "migrate" | "seed" | "setup";
  label: string;
}

export type AssertionValueType =
  | "string"
  | "number"
  | "boolean"
  | "object"
  | "array"
  | "null";

export interface StatusAssertion {
  type: "status";
  equals: number;
}

export interface JsonPathAssertion {
  type: "json-path";
  path: string;
  equals?: unknown;
  notEquals?: unknown;
  valueType?: AssertionValueType;
  exists?: boolean;
}

export type ProbeAssertion = StatusAssertion | JsonPathAssertion;

export interface ProbeAssertionResult {
  type: "status" | "json-path";
  passed: boolean;
  message: string;
  path?: string;
  expected?: unknown;
  actual?: unknown;
  actualType?: AssertionValueType;
}

export interface ProbeNormalizeRegex {
  pattern: string;
  replacement?: string;
  flags?: string;
}

export interface ProbeNormalize {
  jsonPaths?: string[];
  regex?: ProbeNormalizeRegex[];
}

export interface LatencyStats {
  samples: number;
  minMs: number;
  maxMs: number;
  meanMs: number;
  medianMs: number;
  p95Ms: number;
}

export interface ProbeSample {
  attempt: number;
  httpStatus: number | null;
  status: CheckStatus;
  durationMs: number;
  bodySha256: string | null;
  normalizedBodySha256?: string | null;
  bodyBytes: number;
  failureReason?: string;
  error?: string;
}

export interface ProbeSpec {
  name: string;
  method: HttpMethod;
  path: string;
  headers?: Record<string, string>;
  body?: string;
  expectedStatus?: number;
  compareBody: boolean;
  assertions?: ProbeAssertion[];
  repeat?: number;
  normalize?: ProbeNormalize;
  maxLatencyDeltaMs?: number;
  /** Optional auth fixture name defined under top-level `auth`. */
  auth?: string;
  source: string;
}

export interface DependencyChange {
  ecosystem: EcosystemId;
  name: string;
  from: string;
  to: string;
  kind: string;
}

export interface CommandRecord {
  id: string;
  label: string;
  ref?: RefName;
  commitSha?: string;
  command: string;
  args: string[];
  display: string;
  cwd: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdoutSha256: string;
  stderrSha256: string;
  logArtifact?: string;
  logSha256?: string;
  error?: string;
}

export interface CheckOutcome {
  id: string;
  kind: "setup" | "install" | "build" | "test" | "runtime-start" | "runtime-probe" | "dependency-diff";
  name: string;
  ref: RefName;
  status: CheckStatus;
  commandId: string | null;
  durationMs?: number;
  reason?: string;
  details?: Record<string, unknown>;
}

export interface TestFailure {
  name: string;
  message?: string;
}

export interface TestOutcome {
  status: CheckStatus;
  ref?: RefName;
  total: number;
  passed: number;
  failed: number;
  failures: TestFailure[];
  failureText: string | null;
  commandId: string | null;
  skippedReason?: string;
}

export interface ProbeExecution {
  probe: ProbeSpec;
  ref: RefName;
  commitSha: string;
  status: CheckStatus;
  httpStatus: number | null;
  bodySha256: string | null;
  normalizedBodySha256?: string | null;
  bodyBytes: number;
  durationMs: number;
  latency?: LatencyStats;
  samples?: ProbeSample[];
  assertionResults?: ProbeAssertionResult[];
  error?: string;
  commandId?: string | null;
  request?: {
    method: HttpMethod;
    path: string;
    headers?: Record<string, string>;
    bodyBytes?: number;
  };
  expectedStatus?: number;
  assertions?: string[];
  failureReason?: string;
  timedOut?: boolean;
}

export interface RuntimeRefResult {
  available: boolean;
  started: boolean;
  startedAt?: string;
  startupDurationMs?: number;
  probes: ProbeExecution[];
  serviceCommandId?: string | null;
  error?: string;
  limitation?: string;
  stages?: LifecycleStage[];
  dependencies?: Array<{
    name: string;
    port: number;
    started: boolean;
    commandId?: string | null;
    error?: string;
  }>;
  auth?: AuthFixtureExecution[];
}

export interface RefRun {
  refName: RefName;
  gitRef: string;
  commitSha: string;
  setup?: CheckOutcome;
  install?: CheckOutcome;
  build: CheckOutcome;
  tests: TestOutcome;
  runtime?: RuntimeRefResult;
  setupDiagnostics?: SetupDiagnostic[];
  commands: CommandRecord[];
  limitations: string[];
  /** Adapter-specific structured details (e.g. Java reachability/coverage). */
  details?: Record<string, unknown>;
}

export interface ProbeComparison {
  probe: ProbeSpec;
  baseline: ProbeExecution | null;
  candidate: ProbeExecution | null;
  remediated: ProbeExecution | null;
  classification:
    | "unchanged_pass"
    | "unchanged_failure"
    | "candidate_regression"
    | "behavior_changed"
    | "fixed"
    | "unverified"
    | "unknown"
    | "baseline_instability";
  status: CheckStatus;
  reasons: string[];
}

export type RegressionKind =
  | "build"
  | "candidate-build"
  | "test"
  | "runtime-startup"
  | "runtime-auth"
  | "runtime-probe";

export interface Regression {
  id: string;
  kind: RegressionKind;
  name: string;
  message: string;
  baseline?: string;
  candidate?: string;
  commandId?: string | null;
  probe?: string;
}

export interface CheckCoverage {
  required: string[];
  achieved: string[];
  missing: string[];
  unverified: string[];
  incomplete: string[];
}

export interface PolicyDecisionRecord {
  decision: PolicyDecisionValue;
  reasons: string[];
  coverage: CheckCoverage;
  regressions: Regression[];
  preExistingFailures: string[];
  classifications?: FailureClassification[];
  failureReasons?: FailureReason[];
}

export interface StateTransition {
  from: RunState;
  to: RunState;
  at: string;
  note?: string;
}

export type RunState =
  | "created"
  | "validating"
  | "preparing"
  | "verifying"
  | "analyzing"
  | "completed"
  | "failed"
  | "cancelled";

export interface EnvironmentEvidence {
  platform: string;
  arch: string;
  executor: ExecutorMode;
  toolVersions: Record<string, string>;
  sandbox: "none" | "docker";
  sandboxNote: string;
  image?: string;
  network?: DockerNetworkMode;
  limits?: {
    cpus: number;
    memoryMb: number;
    pidsLimit: number;
    readOnlyRootfs: boolean;
    tmpfsSizeMb: number;
  };
}

export interface GraphEntity {
  id: string;
  type:
    | "repository"
    | "commit"
    | "dependency"
    | "verification_run"
    | "test"
    | "probe"
    | "route"
    | "regression"
    | "policy_decision"
    | "evidence_artifact"
    | "finding"
    | "vulnerability"
    | "code_symbol"
    | "service"
    | "remediation";
  attributes: Record<string, unknown>;
}

export interface GraphRelation {
  from: string;
  to: string;
  type:
    | "compares"
    | "changed_dependency"
    | "executes"
    | "exercises"
    | "observed_during"
    | "supports"
    | "contains"
    | "produced";
  attributes?: Record<string, unknown>;
}

export interface BehaviourGraph {
  schemaVersion: "relink.behavior-graph.v1";
  entities: GraphEntity[];
  relations: GraphRelation[];
}

export interface HistoricalProbeStats {
  key: string;
  name: string;
  method: HttpMethod;
  path: string;
  executions: number;
  passes: number;
  failures: number;
  baselineFailures: number;
  candidateFailures: number;
  regressions: number;
  lastStatus?: CheckStatus;
  lastDecision?: PolicyDecisionValue;
  lastSeenAt?: string;
}

export interface HistoricalDependencyStats {
  key: string;
  ecosystem: EcosystemId;
  name: string;
  changes: number;
  lastFrom: string;
  lastTo: string;
  lastDecision?: PolicyDecisionValue;
  lastSeenAt?: string;
}

export interface HistoricalRegressionRecord {
  key: string;
  kind: string;
  name: string;
  probe?: string;
  routeKey?: string;
  count: number;
  lastMessage: string;
  lastSeenAt?: string;
}

export interface HistoricalContext {
  schemaVersion: "relink.history.v1";
  sourceDir?: string;
  repositoryRoot: string;
  projectSubpath: string;
  priorRuns: number;
  probes: HistoricalProbeStats[];
  dependencies: HistoricalDependencyStats[];
  regressions: HistoricalRegressionRecord[];
  recommendations: string[];
  graph?: BehaviourGraph;
}

export interface EvidenceArtifacts {
  reportPath?: string;
  summaryPath?: string;
  evidencePath?: string;
  artifactDir?: string;
  reportSha256?: string;
  summarySha256?: string;
}

export interface RouteEvidence {
  method: string;
  path: string;
  handler?: string | null;
  status?: string;
  verifiable?: boolean;
  unverifiedReason?: string | null;
  reachableMethods?: number;
  coveredMethods?: number;
  changedReferences?: string[];
}

export interface RemediationEvidence {
  parent: string;
  from: string;
  to: string;
  commit: string;
  buildOk: boolean;
  testsFailed: number;
  failedProbes: number;
  verified: boolean;
}

export interface AIConfigDiagnostic {
  code: string;
  stage: string;
  severity: string;
  message: string;
}

export interface AIConfigAttemptAudit {
  attempt: number;
  stage: "initial" | "smoke-repair";
  startedAt: string;
  durationMs: number;
  requestSha256: string;
  responseSha256?: string;
  httpStatus?: number;
  model: string;
  endpointHost: string;
  outcome: "accepted" | "rejected" | "error";
  validationErrors: string[];
  rationale: string[];
  confidence?: string;
  acceptedFields?: string[];
  responseId?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
  error?: string;
}

export interface AIConfigPlanAudit {
  schemaVersion: "relink.ai-plan.v1";
  createdAt: string;
  status: "ACCEPTED" | "REJECTED" | "ERROR";
  model: string;
  endpointHost: string;
  maxAttempts: number;
  attempts: AIConfigAttemptAudit[];
  rationale: string[];
  confidence?: string;
  acceptedConfigSha256?: string;
  error?: string;
  limitations: string[];
}

export interface RunEvidence {
  schemaVersion: "relink.evidence.v1";
  runId: string;
  createdAt: string;
  mode: RunMode;
  ecosystem: EcosystemId;
  serviceName?: string;
  stateHistory: StateTransition[];
  plan?: VerificationPlan;
  diagnostics?: SetupDiagnostic[];
  repository: {
    root: string;
    projectSubpath: string;
    baseRef: string;
    candidateRef: string;
    remediatedRef?: string;
    baseCommit: string;
    candidateCommit: string;
    remediatedCommit?: string;
  };
  config: {
    ecosystem: EcosystemId;
    configFile?: string;
    configSha256: string;
    configSources: string[];
    verification: VerificationConfig;
    commands: CommandConfig;
    runtime: RuntimeConfigSnapshot;
    probes: ProbeSpec[];
    java: JavaConfigSnapshot;
    node: NodeConfigSnapshot;
    python: PythonConfigSnapshot;
    execution: ExecutionConfigSnapshot;
    secrets: Record<string, SecretReference>;
    auth?: Record<string, AuthFixtureConfig>;
    externalServices?: ExternalServiceConfig[];
    historyDir?: string;
  };
  environment: EnvironmentEvidence;
  capabilities: Capability[];
  dependencyChanges: DependencyChange[];
  checks: CheckOutcome[];
  tests: TestOutcome[];
  probes: ProbeExecution[];
  probeComparisons: ProbeComparison[];
  stability?: {
    baselineRepeatPerformed: boolean;
    noisyTests: string[];
    noisyProbes: string[];
    reason?: string;
  };
  runtimeStages?: Array<{ ref: RefName; stages: LifecycleStage[] }>;
  authFixtures?: Array<{ ref: RefName } & AuthFixtureExecution>;
  routeEvidence: RouteEvidence[];
  remediation: RemediationEvidence[];
  regressions: Regression[];
  preExistingFailures: string[];
  policy: PolicyDecisionRecord;
  limitations: string[];
  commands: CommandRecord[];
  artifacts: EvidenceArtifacts;
  behaviorGraph: BehaviourGraph;
  history?: HistoricalContext;
  aiPlan?: AIConfigPlanAudit;
  findings?: VulnerabilityFinding[];
}

// ---------------------------------------------------------------------------
// Configuration types
// ---------------------------------------------------------------------------

export interface CommandConfig {
  setup?: string[];
  install?: string[];
  build?: string[];
  test?: string[];
  env?: Record<string, string>;
}

export interface VerificationConfig {
  requireBuild: boolean;
  requireTests: boolean;
  requireRuntimeProbes: boolean;
  failOnRegression: boolean;
  failOnUnverified: boolean;
  /** Run the baseline ref twice to separate pre-existing test/probe noise from candidate regressions. */
  noiseBaseline: boolean;
}

export interface RuntimeConfigSnapshot {
  command?: string[];
  port?: number;
  portEnv: string;
  readyPath: string;
  readiness?: ReadinessConfig;
  startupTimeoutMs: number;
  probeTimeoutMs: number;
  env: Record<string, string>;
  dependencies?: RuntimeDependencyConfig[];
  /** Typed per-ref migration/seed setup. Compiled before preStart in runtime execution. */
  data?: RuntimeDataConfig;
  /** Escape hatch for additional pre-start commands run after dependencies are ready and before the app starts. */
  preStart?: string[][];
}

export interface VerificationPlan {
  schemaVersion: "relink.plan.v1";
  generatedAt: string;
  repo: string;
  project: string;
  ecosystem: EcosystemId;
  frameworkProfile?: FrameworkProfile;
  baseRef: string;
  candidateRef: string;
  projects: Array<{ path: string; manifest?: string; ecosystem?: EcosystemId; name?: string | null }>;
  dependencyFiles: string[];
  dependencies: Array<{ name: string; version: string; source: string }>;
  commands: {
    setup?: string[];
    install?: string[];
    build?: string[];
    test?: string[];
    resolvedBuild: string;
    resolvedTest: string;
  };
  services: {
    runtimeCommand?: string[];
    runtimeCommandSource: string;
    runtimeDependencies: RuntimeDependencyConfig[];
    data?: RuntimeDataConfig;
    port?: number;
    portEnv: string;
    readiness: ReadinessConfig;
    startupRequirements: string[];
  };
  healthChecks: ReadinessConfig[];
  availableProbes: Array<{ name: string; method: string; path: string; source: string }>;
  missingConfiguration: string[];
  expectedCoverage: string[];
  blockers: string[];
  failureReasons?: FailureReason[];
}

export interface JavaConfigSnapshot {
  modules: string[];
  testFilter?: string;
  skipLinkage: boolean;
  remediate: boolean;
}

export interface NodeConfigSnapshot {
  packageManager?: "npm" | "pnpm" | "yarn" | "bun";
}

export interface PythonConfigSnapshot {
  executable: string;
  testRunner: "auto" | "pytest" | "unittest";
}

export interface ExecutionConfigSnapshot {
  mode: ExecutorMode;
  image: string;
  network: DockerNetworkMode;
  cpus: number;
  memoryMb: number;
  pidsLimit: number;
  tmpfsSizeMb: number;
  readOnlyRootfs: boolean;
}

export interface SecretReference {
  fromEnv: string;
}

export interface OutputsConfigSnapshot {
  report: string;
  summary: string | null;
  evidence: string;
  artifactsDir: string;
}

export interface NormalizedConfig {
  version: 1;
  repo: string;
  project: string;
  ecosystem: EcosystemId;
  base: string;
  candidate: string;
  remediated?: string;
  commands: CommandConfig;
  runtime: RuntimeConfigSnapshot;
  probes: ProbeSpec[];
  java: JavaConfigSnapshot;
  node: NodeConfigSnapshot;
  python: PythonConfigSnapshot;
  auth?: Record<string, AuthFixtureConfig>;
  externalServices?: ExternalServiceConfig[];
  verification: VerificationConfig;
  outputs: OutputsConfigSnapshot;
  execution: ExecutionConfigSnapshot;
  secrets: Record<string, SecretReference>;
  timeoutMs: number;
  serviceName?: string;
  configFile?: string;
  configSha256: string;
  configSources: string[];
  historyDir?: string;
}

export interface AdapterContext {
  /** Shared per-run data directory used when runtime.data.reset is "shared". */
  sharedDataRoot?: string;
  /** Controls migration/seed behavior in shared-data mode. */
  dataPhase?: "baseline" | "candidate" | "single";
  repoRoot: string;
  projectDir: string;
  config: NormalizedConfig;
  runId: string;
  mode: RunMode;
  refName: RefName;
  gitRef: string;
  commitSha: string;
  env: ExecutionEnvironment;
  secretValues?: Record<string, string>;
  history?: HistoricalContext;
}

export interface VerificationAdapter {
  readonly id: EcosystemId;
  capabilities(runContext?: { projectDir: string; config: NormalizedConfig }): Capability[];
  verifyRef(context: AdapterContext): Promise<RefRun>;
  diffDependencies(
    baselineDir: string,
    candidateDir: string,
    config: NormalizedConfig
  ): Promise<DependencyChange[]>;
}

export interface VerificationResult {
  runId: string;
  mode: RunMode;
  ecosystem: EcosystemId;
  config: NormalizedConfig;
  evidence: RunEvidence;
  evidencePath: string;
  reportPath: string;
  summaryPath: string | null;
  reportMarkdown: string;
  summaryJson: Record<string, unknown>;
}
