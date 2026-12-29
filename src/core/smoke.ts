import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ArtifactStore } from "./artifacts.js";
import { createExecutionEnvironment, resolveSecretValues } from "./engine.js";
import {
  classifyBlockerMessage,
  classifyDiagnostics,
  classifyProbeExecutions,
  classifyStartFailureText,
} from "./failure-reasons.js";
import { LocalExecutionEnvironment, type ExecutionEnvironment } from "./executor.js";
import { createWorktree, resolveCommit, validateGitRepository, type WorktreeHandle } from "./git.js";
import { listSecretReferences, resolveSecretTemplates } from "./redaction.js";
import { runRuntimeProbes } from "./runtime.js";
import type {
  AIConfigPlanAudit,
  AdapterContext,
  CommandRecord,
  EcosystemId,
  FailureReason,
  LifecycleStage,
  NormalizedConfig,
  ProbeExecution,
  ProbeSpec,
  SetupDiagnostic,
} from "./types.js";

export type SmokeStatus = "PASS" | "FAIL" | "BLOCKED";

export interface SmokePhase {
  name: "environment" | "worktree" | "install" | "setup" | "build" | "runtime" | "probe" | "cleanup";
  status: "PASS" | "FAIL" | "SKIPPED" | "UNKNOWN";
  startedAt: string;
  endedAt: string;
  durationMs: number;
  message?: string;
  commandId?: string | null;
}

export interface SmokeResult {
  schemaVersion: "relink.smoke.v1";
  runId: string;
  status: SmokeStatus;
  repo: string;
  project: string;
  ecosystem: EcosystemId;
  candidateRef: string;
  candidateCommit: string | null;
  execution: {
    mode: NormalizedConfig["execution"]["mode"];
    network: NormalizedConfig["execution"]["network"];
    sandbox: "none" | "docker";
    image?: string;
    note?: string;
  };
  phases: SmokePhase[];
  commands: CommandRecord[];
  diagnostics: SetupDiagnostic[];
  failureReasons: FailureReason[];
  probes: ProbeExecution[];
  probeSpecs: ProbeSpec[];
  runtimeStages: LifecycleStage[];
  limitations: string[];
  aiPlan?: AIConfigPlanAudit;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  artifactsDir: string;
}

export interface SmokeOptions {
  config: NormalizedConfig;
  hostEnv?: NodeJS.ProcessEnv;
  mode?: "real";
  aiPlan?: AIConfigPlanAudit;
}

const MAX_SMOKE_PROBES = 1;

function makeRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  return `smoke-${stamp}-${crypto.randomBytes(3).toString("hex")}`;
}

function healthProbe(probes: ProbeSpec[]): ProbeSpec | undefined {
  return probes.find((probe) =>
    /(?:^|\/)(?:health|healthz|healthcheck|ready|readyz|live|livez|ping)(?:\/|$)/i.test(probe.path)
  );
}

function selectSmokeProbes(probes: ProbeSpec[]): ProbeSpec[] {
  if (probes.length === 0) return [];
  const health = healthProbe(probes);
  if (health) return [health];
  return probes.filter((probe) => probe.method === "GET" || probe.method === "HEAD").slice(0, MAX_SMOKE_PROBES);
}

function collectReferencedSecrets(config: NormalizedConfig): string[] {
  const names = new Set<string>();
  const add = (value: string) => {
    for (const name of listSecretReferences(value)) names.add(name);
  };
  for (const value of Object.values(config.commands.env ?? {})) add(value);
  for (const value of Object.values(config.runtime.env)) add(value);
  for (const dep of config.runtime.dependencies ?? []) {
    for (const value of Object.values(dep.env ?? {})) add(value);
  }
  for (const probe of config.probes) {
    for (const value of Object.values(probe.headers ?? {})) add(value);
    if (probe.body) add(probe.body);
    add(probe.path);
  }
  return Array.from(names);
}

function resolveCommandEnv(
  config: NormalizedConfig,
  secretValues: Record<string, string>
): Record<string, string> | undefined {
  if (!config.commands.env) return undefined;
  return Object.fromEntries(
    Object.entries(config.commands.env).map(([key, value]) => [
      key,
      resolveSecretTemplates(value, secretValues, `commands.env.${key}`),
    ])
  );
}

function readPackageJson(dir: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function nodeHasDependencies(manifest: Record<string, unknown> | null): boolean {
  if (!manifest) return false;
  return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].some(
    (section) => {
      const value = manifest[section];
      return Boolean(value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0);
    }
  );
}

function nodeWorkspaceRoot(projectDir: string): string {
  let current = projectDir;
  for (let depth = 0; depth < 4; depth++) {
    const pkg = readPackageJson(current);
    if (
      fs.existsSync(path.join(current, "pnpm-workspace.yaml")) ||
      (pkg && pkg.workspaces && typeof pkg.workspaces === "object")
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    if (!fs.existsSync(path.join(parent, "package.json")) && !fs.existsSync(path.join(parent, "pnpm-workspace.yaml"))) {
      break;
    }
    current = parent;
  }
  return projectDir;
}

function detectNodeManager(root: string, configured?: string): "npm" | "pnpm" | "yarn" | "bun" {
  if (configured === "npm" || configured === "pnpm" || configured === "yarn" || configured === "bun") {
    return configured;
  }
  if (fs.existsSync(path.join(root, "pnpm-lock.yaml"))) return "pnpm";
  if (fs.existsSync(path.join(root, "yarn.lock"))) return "yarn";
  if (fs.existsSync(path.join(root, "bun.lock")) || fs.existsSync(path.join(root, "bun.lockb"))) return "bun";
  return "npm";
}

function nodeInstallCommand(root: string, projectDir: string, config: NormalizedConfig): string[] | undefined {
  const manifest = readPackageJson(root);
  const projectManifest = readPackageJson(projectDir);
  const hasDeps =
    nodeHasDependencies(manifest) ||
    nodeHasDependencies(projectManifest) ||
    [
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "bun.lock",
      "bun.lockb",
    ].some((file) => fs.existsSync(path.join(root, file)));
  if (!hasDeps) return undefined;
  const manager = detectNodeManager(root, config.node.packageManager);
  switch (manager) {
    case "pnpm":
      return fs.existsSync(path.join(root, "pnpm-lock.yaml")) ? ["pnpm", "install", "--frozen-lockfile"] : ["pnpm", "install"];
    case "yarn":
      return fs.existsSync(path.join(root, "yarn.lock")) ? ["yarn", "install", "--frozen-lockfile"] : ["yarn", "install"];
    case "bun":
      return fs.existsSync(path.join(root, "bun.lock")) || fs.existsSync(path.join(root, "bun.lockb"))
        ? ["bun", "install", "--frozen-lockfile"]
        : ["bun", "install"];
    default:
      return fs.existsSync(path.join(root, "package-lock.json"))
        ? ["npm", "ci"]
        : ["npm", "install", "--no-audit", "--no-fund"];
  }
}

function phase(
  name: SmokePhase["name"],
  startedAt: string,
  startedMs: number,
  status: SmokePhase["status"],
  message?: string,
  commandId?: string | null
): SmokePhase {
  const endedMs = Date.now();
  return {
    name,
    status,
    startedAt,
    endedAt: new Date(endedMs).toISOString(),
    durationMs: Math.max(0, endedMs - startedMs),
    ...(message ? { message } : {}),
    ...(commandId !== undefined ? { commandId } : {}),
  };
}

/**
 * Cheap one-ref smoke check: prepare the candidate worktree, install/build if
 * configured, start the service, wait for readiness and execute at most one
 * safe probe. It does not run the existing test suite and is not a substitute
 * for full baseline/candidate verification.
 */
export async function runSmokeVerification(options: SmokeOptions): Promise<SmokeResult> {
  const { config } = options;
  const hostEnv = options.hostEnv ?? process.env;
  const runId = makeRunId();
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const artifactStore = new ArtifactStore(config.outputs.artifactsDir, runId);
  const phases: SmokePhase[] = [];
  const diagnostics: SetupDiagnostic[] = [];
  const limitations: string[] = [
    config.execution.mode === "docker"
      ? "Smoke check runs project commands in Docker; Docker daemon isolation remains the host boundary."
      : "Local smoke check runs project commands on the host; no sandbox isolation is claimed.",
    "Smoke check executes only the configured runtime and one selected safe probe; it does not run the existing test suite or compare baseline/candidate behaviour.",
  ];
  let env: ExecutionEnvironment | undefined;
  let gitEnv: ExecutionEnvironment | undefined;
  let worktree: WorktreeHandle | undefined;
  let commands: CommandRecord[] = [];
  let probes: ProbeExecution[] = [];
  let runtimeStages: LifecycleStage[] = [];
  let sharedDataRoot: string | undefined;
  let candidateCommit: string | null = null;
  let finalStatus: SmokeStatus = "BLOCKED";
  let resultRef: SmokeResult | undefined;
  for (const limitation of options.aiPlan?.limitations ?? []) {
    if (!limitations.includes(limitation)) limitations.push(limitation);
  }

  const finish = (status: SmokeStatus): SmokeResult => {
    finalStatus = status;
    const endedMs = Date.now();
    const failureReasons: FailureReason[] = [
      ...classifyDiagnostics(diagnostics),
      ...classifyProbeExecutions(probes),
    ];
    for (const phase of phases) {
      if (phase.status !== "FAIL") continue;
      let reason: FailureReason | undefined;
      if (phase.name === "runtime") {
        reason = classifyStartFailureText(phase.message ?? "runtime failed", {
          ref: "candidate",
          stage: "runtime",
          commandId: phase.commandId,
        });
      } else if (phase.name === "probe") {
        reason = classifyBlockerMessage(`PROBE_EXECUTION_FAILED: ${phase.message ?? "smoke probe failed"}`, {
          ref: "candidate",
          stage: "probe",
          commandId: phase.commandId,
        });
      } else if (phase.name !== "worktree") {
        reason = classifyBlockerMessage(`${phase.name.toUpperCase()}_FAILED: ${phase.message ?? `${phase.name} failed`}`, {
          ref: "candidate",
          stage: phase.name,
          commandId: phase.commandId,
        });
      }
      if (reason && !failureReasons.some((item) => item.code === reason!.code && item.detail === reason!.detail)) {
        failureReasons.push(reason);
      }
    }
    const result: SmokeResult = {
      schemaVersion: "relink.smoke.v1",
      runId,
      status: finalStatus,
      repo: config.repo,
      project: config.project,
      ecosystem: config.ecosystem,
      candidateRef: config.candidate,
      candidateCommit,
      execution: {
        mode: config.execution.mode,
        network: config.execution.network,
        sandbox: env?.sandbox ?? (config.execution.mode === "docker" ? "docker" : "none"),
        ...(env?.image ? { image: env.image } : {}),
        ...(env?.sandboxNote ? { note: env.sandboxNote } : {}),
      },
      phases,
      commands: commands.length > 0 ? commands : env?.getCommands() ?? [],
      diagnostics,
      failureReasons,
      probes,
      probeSpecs: config.probes,
      runtimeStages,
      limitations,
      ...(options.aiPlan ? { aiPlan: options.aiPlan } : {}),
      startedAt,
      endedAt: new Date(endedMs).toISOString(),
      durationMs: Math.max(0, endedMs - startedMs),
      artifactsDir: artifactStore.rootDir,
    };
    resultRef = result;
    return result;
  };

  const missingSecrets = collectReferencedSecrets(config).filter((name) => {
    const ref = config.secrets[name];
    return !ref || hostEnv[ref.fromEnv] === undefined;
  });
  if (missingSecrets.length > 0) {
    diagnostics.push({
      code: "SMOKE_SECRET_MISSING",
      stage: "environment",
      severity: "error",
      message: `required secret environment variables are not set: ${missingSecrets.join(", ")}`,
    });
    return finish("BLOCKED");
  }
  if (!config.runtime.command || config.runtime.command.length === 0) {
    diagnostics.push({
      code: "SMOKE_RUNTIME_NOT_CONFIGURED",
      stage: "runtime",
      severity: "error",
      message: "runtime.command is required for a smoke check; configure it or use --discover/--auto-config",
    });
    return finish("BLOCKED");
  }
  const selectedProbes = selectSmokeProbes(config.probes);
  if (selectedProbes.length === 0) {
    diagnostics.push({
      code: "SMOKE_PROBES_NOT_CONFIGURED",
      stage: "runtime",
      severity: "error",
      message: "at least one safe configured probe is required for a smoke check",
    });
    return finish("BLOCKED");
  }
  const secretValues = resolveSecretValues(config, hostEnv);
  env = createExecutionEnvironment(config, artifactStore, secretValues);
  gitEnv =
    config.execution.mode === "docker"
      ? new LocalExecutionEnvironment({ artifactStore, defaultTimeoutMs: config.timeoutMs, secretValues: Object.values(secretValues) })
      : env;
  const commandEnv = resolveCommandEnv(config, secretValues);

  try {
    const envStartedMs = Date.now();
    const envStartedAt = new Date(envStartedMs).toISOString();
    const preflight = (await env.preflight?.()) ?? [];
    diagnostics.push(...preflight);
    const fatalPreflight = preflight.find((diagnostic) => diagnostic.severity === "error");
    if (fatalPreflight) {
      phases.push(phase("environment", envStartedAt, envStartedMs, "FAIL", fatalPreflight.message));
      return finish("BLOCKED");
    }
    phases.push(phase("environment", envStartedAt, envStartedMs, "PASS"));

    const wtStartedMs = Date.now();
    const wtStartedAt = new Date(wtStartedMs).toISOString();
    await validateGitRepository(gitEnv, config.repo);
    candidateCommit = await resolveCommit(gitEnv, config.repo, config.candidate, "candidate");
    worktree = await createWorktree(
      gitEnv,
      config.repo,
      "candidate",
      config.candidate,
      candidateCommit,
      config.project
    );
    diagnostics.push(...worktree.setupDiagnostics);
    env.registerWorkspace(worktree.worktreeDir);
    phases.push(phase("worktree", wtStartedAt, wtStartedMs, "PASS"));

    const projectDir = worktree.projectDir;
    const runPhase = async (
      name: Exclude<SmokePhase["name"], "environment" | "worktree" | "runtime" | "probe" | "cleanup">,
      command: string[] | undefined,
      cwd: string,
      skipMessage: string
    ): Promise<boolean> => {
      const startedAtMs = Date.now();
      const startedAtIso = new Date(startedAtMs).toISOString();
      if (!command || command.length === 0) {
        phases.push(phase(name, startedAtIso, startedAtMs, "SKIPPED", skipMessage));
        return true;
      }
      const result = await env!.run(command[0], command.slice(1), {
        cwd,
        label: `smoke-${name}`,
        ref: "candidate",
        commitSha: candidateCommit!,
        ...(commandEnv ? { env: commandEnv } : {}),
        timeoutMs: config.timeoutMs,
      });
      const ok = result.result.ok;
      phases.push(
        phase(
          name,
          startedAtIso,
          startedAtMs,
          ok ? "PASS" : "FAIL",
          ok ? undefined : result.result.error ?? `${name} command failed`,
          result.record.id
        )
      );
      if (!ok) {
        diagnostics.push({
          code: `SMOKE_${name.toUpperCase()}_FAILED`,
          stage: name === "install" ? "install" : name === "setup" ? "setup" : "build",
          severity: "error",
          message: result.result.error ?? `${name} command failed`,
          ref: "candidate",
          commandId: result.record.id,
        });
      }
      return ok;
    };

    let installCommand: string[] | undefined;
    let installCwd = projectDir;
    if (config.commands.install !== undefined) {
      installCommand = config.commands.install.length > 0 ? config.commands.install : undefined;
    } else if (config.ecosystem === "node") {
      const root = nodeWorkspaceRoot(projectDir);
      installCwd = root;
      installCommand = nodeInstallCommand(root, projectDir, config);
    }
    if (!(await runPhase(
      "install",
      installCommand,
      installCwd,
      config.commands.install !== undefined ? "install skipped by empty commands.install" : "no dependency install command was inferred"
    ))) {
      return finish("FAIL");
    }
    if (!(await runPhase("setup", config.commands.setup, projectDir, "no setup/fixture command configured"))) {
      return finish("FAIL");
    }
    if (!(await runPhase(
      "build",
      config.commands.build && config.commands.build.length > 0 ? config.commands.build : undefined,
      projectDir,
      "no build command configured; runtime startup will compile if its tooling requires it"
    ))) {
      return finish("FAIL");
    }

    if (config.runtime.data?.reset === "shared") {
      if (config.execution.mode === "docker" && env.cacheRoot) {
        sharedDataRoot = path.join(env.cacheRoot, ".relink-shared-data", runId);
        fs.mkdirSync(sharedDataRoot, { recursive: true, mode: 0o777 });
      } else {
        sharedDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), `relink-smoke-shared-${runId}-`));
      }
    }
    const context: AdapterContext = {
      repoRoot: config.repo,
      projectDir,
      config,
      runId,
      mode: "real",
      refName: "candidate",
      gitRef: config.candidate,
      commitSha: candidateCommit,
      env,
      secretValues,
      ...(sharedDataRoot ? { sharedDataRoot } : {}),
      dataPhase: "single",
    };
    const runtimeStartedAt = new Date().toISOString();
    const runtimeStartedMs = Date.now();
    const runtime = await runRuntimeProbes(context, {
      probes: selectedProbes,
      command: config.runtime.command,
      commandSource: "config",
    });
    runtimeStages = runtime.stages ?? [];
    probes = runtime.probes;
    const runtimeEndedAt = new Date().toISOString();
    if (!runtime.started) {
      phases.push(
        phase("runtime", runtimeStartedAt, runtimeStartedMs, "FAIL", runtime.error ?? runtime.limitation ?? "service did not start")
      );
      phases.push(phase("probe", runtimeEndedAt, Date.now(), "SKIPPED", "runtime did not become ready"));
      diagnostics.push({
        code: "SMOKE_RUNTIME_START_FAILED",
        stage: "runtime",
        severity: "error",
        message: runtime.error ?? runtime.limitation ?? "service did not start",
        ref: "candidate",
        commandId: runtime.serviceCommandId ?? null,
      });
      return finish("FAIL");
    }
    phases.push(phase("runtime", runtimeStartedAt, runtimeStartedMs, "PASS"));
    const probeStartedMs = Date.now();
    const probeStartedAt = new Date(probeStartedMs).toISOString();
    const failedProbe = probes.find((probe) => probe.status !== "PASS");
    if (failedProbe || probes.length === 0) {
      const message =
        failedProbe?.failureReason ??
        failedProbe?.error ??
        "smoke probe did not pass";
      phases.push(phase("probe", probeStartedAt, probeStartedMs, "FAIL", message, failedProbe?.commandId ?? null));
      diagnostics.push({
        code: "SMOKE_PROBE_FAILED",
        stage: "runtime",
        severity: "error",
        message,
        ref: "candidate",
      });
      return finish("FAIL");
    }
    phases.push(phase("probe", probeStartedAt, probeStartedMs, "PASS", undefined, probes[0]?.commandId ?? null));
    return finish("PASS");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    diagnostics.push({
      code: "SMOKE_EXECUTION_ERROR",
      stage: "runtime",
      severity: "error",
      message,
      ref: "candidate",
    });
    return finish("FAIL");
  } finally {
    const cleanupStartedMs = Date.now();
    const cleanupStartedAt = new Date(cleanupStartedMs).toISOString();
    let cleanupOk = true;
    let cleanupMessage: string | undefined;
    if (worktree) {
      try {
        await worktree.cleanup();
      } catch (err) {
        cleanupOk = false;
        cleanupMessage = err instanceof Error ? err.message : String(err);
      }
    }
    if (sharedDataRoot) {
      try {
        fs.rmSync(sharedDataRoot, { recursive: true, force: true });
      } catch (err) {
        cleanupOk = false;
        cleanupMessage = cleanupMessage ?? (err instanceof Error ? err.message : String(err));
      }
    }
    if (env) {
      try {
        await env.cleanup?.();
      } catch (err) {
        cleanupOk = false;
        cleanupMessage = cleanupMessage ?? (err instanceof Error ? err.message : String(err));
      }
    }
    commands = env?.getCommands() ?? [];
    if (resultRef) resultRef.commands = commands;
    phases.push(
      phase("cleanup", cleanupStartedAt, cleanupStartedMs, cleanupOk ? "PASS" : "FAIL", cleanupMessage)
    );
    if (!cleanupOk) {
      if (resultRef && resultRef.status === "PASS") resultRef.status = "FAIL";
      diagnostics.push({
        code: "SMOKE_CLEANUP_FAILED",
        stage: "cleanup",
        severity: "warning",
        message: cleanupMessage ?? "smoke cleanup failed",
      });
    }
  }
}

export function formatSmokeReport(result: SmokeResult): string {
  const lines: string[] = [];
  lines.push("# Relink smoke check");
  lines.push("");
  lines.push(`**Status:** ${result.status}`);
  lines.push(`**Repository:** ${result.repo}`);
  lines.push(`**Project:** ${result.project}`);
  lines.push(`**Ecosystem:** ${result.ecosystem}`);
  lines.push(`**Candidate:** ${result.candidateRef}${result.candidateCommit ? ` (${result.candidateCommit})` : ""}`);
  lines.push(`**Run:** ${result.runId} | ${result.durationMs}ms`);
  lines.push(`**Execution:** ${result.execution.mode} (${result.execution.sandbox}); network=${result.execution.network}`);
  lines.push("");
  lines.push("## Phases");
  lines.push("");
  lines.push("| Phase | Status | Duration | Note |");
  lines.push("| --- | --- | ---: | --- |");
  for (const item of result.phases) {
    lines.push(
      `| ${item.name} | ${item.status} | ${item.durationMs}ms | ${(item.message ?? "").replace(/\|/g, "\\|")} |`
    );
  }
  if (result.probes.length > 0) {
    lines.push("");
    lines.push("## Probes");
    lines.push("");
    lines.push("| Name | Method | Path | Status | HTTP | Failure |");
    lines.push("| --- | --- | --- | --- | ---: | --- |");
    for (const probe of result.probes) {
      lines.push(
        `| ${probe.probe.name} | ${probe.probe.method} | ${probe.probe.path} | ${probe.status} | ${probe.httpStatus ?? "—"} | ${(probe.failureReason ?? probe.error ?? "").replace(/\|/g, "\\|")} |`
      );
    }
  }
  if (result.diagnostics.length > 0) {
    lines.push("");
    lines.push("## Diagnostics");
    lines.push("");
    for (const diagnostic of result.diagnostics) {
      lines.push(`- **${diagnostic.code}** (${diagnostic.severity}): ${diagnostic.message}`);
    }
  }
  if (result.failureReasons.length > 0) {
    lines.push("");
    lines.push("## Failure reasons");
    lines.push("");
    for (const reason of result.failureReasons) {
      lines.push(`- **${reason.code}**: ${reason.summary} — ${reason.detail}`);
      for (const guidance of reason.guidance) lines.push(`  - Fix: ${guidance}`);
    }
  }
  if (result.aiPlan) {
    lines.push("");
    lines.push("## AI configuration plan (opt-in)");
    lines.push("");
    lines.push(`- **Status:** ${result.aiPlan.status}`);
    lines.push(`- **Model:** \`${result.aiPlan.model}\``);
    lines.push(`- **Endpoint host:** \`${result.aiPlan.endpointHost}\``);
    lines.push(`- **Attempts:** ${result.aiPlan.attempts.length}`);
    if (result.aiPlan.acceptedConfigSha256) {
      lines.push(`- **Accepted config SHA-256:** \`${result.aiPlan.acceptedConfigSha256}\``);
    }
    if (result.aiPlan.error) lines.push(`- **Error:** ${result.aiPlan.error}`);
    for (const rationale of result.aiPlan.rationale) lines.push(`- Rationale: ${rationale}`);
    for (const attempt of result.aiPlan.attempts) {
      lines.push(
        `- Attempt ${attempt.attempt} (${attempt.stage}): ${attempt.outcome}${attempt.error ? ` — ${attempt.error}` : ""}${attempt.validationErrors.length > 0 ? ` — ${attempt.validationErrors[0]}` : ""}`
      );
    }
  }
  if (result.limitations.length > 0) {
    lines.push("");
    lines.push("## Limitations");
    lines.push("");
    for (const limitation of result.limitations) {
      lines.push(`- ${limitation}`);
    }
  }
  return lines.join("\n");
}
