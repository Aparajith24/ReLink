import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { sha256 } from "./artifacts.js";
import {
  assertionDescriptions,
  evaluateProbeAssertions,
  extractJsonPathValue,
  normalizeResponseBody,
  summarizeLatency,
} from "./assertions.js";
import { prioritizeProbes } from "./history.js";
import { Redactor, resolveSecretTemplates } from "./redaction.js";
import { runtimeSetupCommands } from "./data-lifecycle.js";
import type {
  AdapterContext,
  AuthFixtureExecution,
  AuthLoginConfig,
  LifecycleStage,
  ProbeAssertionResult,
  ProbeExecution,
  ProbeSample,
  ProbeSpec,
  ReadinessConfig,
  RuntimeDependencyConfig,
  RuntimeRefResult,
  RuntimeSetupCommand,
} from "./types.js";
import type { ServiceStackDependency } from "./executor.js";

async function findFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address === "object") {
        const { port } = address;
        server.close(() => resolve(port));
      } else {
        server.close(() => reject(new Error("could not allocate a local TCP port")));
      }
    });
  });
}

function readinessOf(config: AdapterContext["config"], dependency?: RuntimeDependencyConfig): ReadinessConfig {
  if (dependency) {
    return dependency.readiness ?? { type: "tcp" };
  }
  return (
    config.runtime.readiness ?? {
      type: "http",
      path: config.runtime.readyPath,
    }
  );
}

function makeStage(
  name: LifecycleStage["name"],
  startedMs: number,
  status: LifecycleStage["status"],
  message?: string,
  commandId?: string | null
): LifecycleStage {
  const endedMs = Date.now();
  return {
    name,
    status,
    startedAt: new Date(startedMs).toISOString(),
    endedAt: new Date(endedMs).toISOString(),
    durationMs: endedMs - startedMs,
    ...(message ? { message } : {}),
    ...(commandId !== undefined ? { commandId } : {}),
  };
}

function failedProbeExecution(
  context: AdapterContext,
  probe: ProbeSpec,
  status: "UNVERIFIED" | "UNKNOWN",
  message: string,
  commandId?: string | null
): ProbeExecution {
  return {
    probe,
    ref: context.refName,
    commitSha: context.commitSha,
    status,
    httpStatus: null,
    bodySha256: null,
    bodyBytes: 0,
    durationMs: 0,
    error: message,
    failureReason: message,
    ...(commandId !== undefined ? { commandId } : {}),
    request: {
      method: probe.method,
      path: probe.path,
      ...(probe.headers ? { headers: { ...probe.headers } } : {}),
      ...(probe.body !== undefined ? { bodyBytes: Buffer.byteLength(probe.body) } : {}),
    },
    expectedStatus: probe.expectedStatus,
    assertions: assertionDescriptions(probe, false),
  };
}

function failedProbeExecutions(
  context: AdapterContext,
  probes: ProbeSpec[],
  status: "UNVERIFIED" | "UNKNOWN",
  message: string
): ProbeExecution[] {
  return probes.map((probe) => failedProbeExecution(context, probe, status, message));
}

function redactValue(value: unknown, redactor: Redactor): unknown {
  if (typeof value === "string") return redactor.redact(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, redactor));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        redactor.redact(key),
        redactValue(item, redactor),
      ])
    );
  }
  return value;
}

function redactAssertionResults(
  results: ProbeAssertionResult[],
  redactor: Redactor
): ProbeAssertionResult[] {
  return results.map((result) => ({
    ...result,
    message: redactor.redact(result.message),
    ...(result.expected !== undefined ? { expected: redactValue(result.expected, redactor) } : {}),
    ...(result.actual !== undefined ? { actual: redactValue(result.actual, redactor) } : {}),
  }));
}

export interface RuntimeRunOptions {
  probes: ProbeSpec[];
  command?: string[];
  commandSource?: string;
}

function resolveDependencyTemplates(
  value: string,
  dependencyPorts: Map<string, number>
): string {
  return value
    .replace(/\$\{dependency:([A-Za-z0-9_-]+)\.port\}/g, (_match, name: string) => {
      const port = dependencyPorts.get(name);
      if (port === undefined) throw new Error(`undefined dependency template ${name}.port`);
      return String(port);
    })
    .replace(/\$\{dependency:([A-Za-z0-9_-]+)\.url\}/g, (_match, name: string) => {
      const port = dependencyPorts.get(name);
      if (port === undefined) throw new Error(`undefined dependency template ${name}.url`);
      return `http://127.0.0.1:${port}`;
    });
}

function resolvedEnv(
  context: AdapterContext,
  port: number,
  dependencyPorts: Map<string, number>
): Record<string, string> {
  const secrets = context.secretValues ?? {};
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(context.config.runtime.env)) {
    env[key] = resolveDependencyTemplates(
      resolveSecretTemplates(value, secrets, `runtime.env.${key}`),
      dependencyPorts
    );
  }
  for (const [name, depPort] of dependencyPorts) {
    env[`RELINK_DEPENDENCY_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_PORT`] = String(depPort);
  }
  env[context.config.runtime.portEnv] = String(port);
  return env;
}

function resolveAuthLogin(
  login: AuthLoginConfig,
  secrets: Record<string, string>,
  dependencyPorts: Map<string, number>
): AuthLoginConfig {
  const resolve = (value: string, field: string) =>
    resolveDependencyTemplates(
      resolveSecretTemplates(value, secrets, field),
      dependencyPorts
    );
  return {
    ...login,
    path: resolve(login.path, "auth.login.path"),
    headers: login.headers
      ? Object.fromEntries(
          Object.entries(login.headers).map(([key, value]) => [
            key,
            resolve(value, `auth.login.headers.${key}`),
          ])
        )
      : undefined,
    body: login.body === undefined ? undefined : resolve(login.body, "auth.login.body"),
  };
}

function resolveProbe(
  probe: ProbeSpec,
  secrets: Record<string, string>,
  dependencyPorts: Map<string, number>
): ProbeSpec {
  const resolve = (value: string, field: string) =>
    resolveDependencyTemplates(
      resolveSecretTemplates(value, secrets, field),
      dependencyPorts
    );
  return {
    ...probe,
    path: resolve(probe.path, `probe ${probe.name}.path`),
    headers: probe.headers
      ? Object.fromEntries(
          Object.entries(probe.headers).map(([key, value]) => [
            key,
            resolve(value, `probe ${probe.name}.headers.${key}`),
          ])
        )
      : undefined,
    body:
      probe.body === undefined
        ? undefined
        : resolve(probe.body, `probe ${probe.name}.body`),
  };
}

function setupFailureCode(kind: RuntimeSetupCommand["kind"]): string {
  if (kind === "migrate") return "MIGRATION_COMMAND_FAILED";
  if (kind === "seed") return "SEED_COMMAND_FAILED";
  return "APPLICATION_FAILED_TO_START";
}

function parseStackSetupFailure(text: string): { kind: RuntimeSetupCommand["kind"]; label: string } | undefined {
  const match = /RELINK_SETUP_FAILED kind=(migrate|seed|setup) label=([^\s]+)/.exec(text);
  if (!match) return undefined;
  return { kind: match[1] as RuntimeSetupCommand["kind"], label: match[2] };
}

/**
 * Per-ref isolation uses a fresh data directory for each ref. Shared mode uses
 * one per-run directory (inside the mounted cache for Docker) so baseline seed
 * data survives into the candidate run. An explicit dep.env value always wins.
 */
function dependencyDataDirEnv(
  name: string,
  context: AdapterContext,
  localDataDirs: string[],
  existingEnv: Record<string, string>
): Record<string, string> {
  let key: string | undefined;
  if (/postgres/i.test(name)) key = "RELINK_PGDATA";
  else if (/mysql|mariadb/i.test(name)) key = "RELINK_MYSQLDATA";
  else if (/mongo/i.test(name)) key = "RELINK_MONGODATA";
  if (!key || existingEnv[key] !== undefined) return {};
  const safeName = name.replace(/[^A-Za-z0-9._-]/g, "_");
  if (context.config.runtime.data?.reset === "shared" && context.sharedDataRoot) {
    const dir = path.join(context.sharedDataRoot, safeName);
    fs.mkdirSync(dir, { recursive: true });
    try {
      fs.chmodSync(dir, 0o777);
    } catch {
      // Best effort in local/Docker Desktop environments.
    }
    return { [key]: dir };
  }
  if (context.env.mode === "local") {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `relink-${context.refName}-${safeName}-`));
    localDataDirs.push(dir);
    return { [key]: dir };
  }
  return {
    [key]: `/tmp/relink-data/${context.runId}/${context.refName}/${safeName}`,
  };
}

async function waitForReadiness(
  context: AdapterContext,
  service: ReturnType<AdapterContext["env"]["startService"]>,
  port: number,
  readiness: ReadinessConfig,
  timeoutMs: number,
  redactor: Redactor
): Promise<{ ready: boolean; error?: string }> {
  const { env } = context;
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    if (service.hasExited) {
      const tail = (service.stderr() || service.stdout()).trim().split(/\r?\n/).slice(-4).join(" | ");
      return {
        ready: false,
        error: redactor.redact(
          `service exited before becoming ready (exit ${service.exitCode ?? "unknown"})${tail ? `: ${tail}` : ""}`
        ),
      };
    }
    if (readiness.type === "http") {
      const response = await env.httpRequest({
        method: "GET",
        url: `http://127.0.0.1:${port}${readiness.path ?? "/"}`,
        timeoutMs: Math.min(1500, context.config.runtime.probeTimeoutMs),
        service,
      });
      if (response.status !== null) {
        const ok =
          readiness.expectedStatus !== undefined
            ? response.status === readiness.expectedStatus
            : response.status < 500;
        if (ok) return { ready: true };
        lastError = `readiness HTTP ${response.status}`;
      } else if (response.error) {
        lastError = response.error;
      }
    } else if (env.checkTcp) {
      const tcp = await env.checkTcp(port, service, Math.min(1500, context.config.runtime.probeTimeoutMs));
      if (tcp.reachable) return { ready: true };
      if (tcp.error) lastError = tcp.error;
    } else {
      // Local fallback when an environment has no checkTcp implementation.
      const reachable = await new Promise<boolean>((resolve) => {
        const socket = net.createConnection({ host: "127.0.0.1", port });
        const timer = setTimeout(() => {
          socket.destroy();
          resolve(false);
        }, 1000);
        socket.once("connect", () => {
          clearTimeout(timer);
          socket.end();
          resolve(true);
        });
        socket.once("error", () => {
          clearTimeout(timer);
          socket.destroy();
          resolve(false);
        });
      });
      if (reachable) return { ready: true };
    }
    await sleep(100);
  }
  return {
    ready: false,
    error: redactor.redact(
      `service did not become ready within ${timeoutMs}ms${lastError ? `: ${lastError}` : ""}`
    ),
  };
}

/**
 * Boots the project's configured runtime command (and any explicitly configured
 * dependency services), executes HTTP probes, and always stops the service.
 * Stages are recorded individually so startup/readiness/probe failures are not
 * confused with application regressions.
 */
export async function runRuntimeProbes(
  context: AdapterContext,
  options: RuntimeRunOptions
): Promise<RuntimeRefResult> {
  const { config, env, projectDir, refName, commitSha } = context;
  const probes = context.history ? prioritizeProbes(options.probes, context.history) : options.probes;
  const stages: LifecycleStage[] = [];
  if (probes.length === 0) {
    return {
      available: false,
      started: false,
      probes: [],
      stages,
      limitation: "no runtime probes were configured or derived",
    };
  }
  const command = options.command ?? config.runtime.command;
  if (!command || command.length === 0) {
    return {
      available: false,
      started: false,
      probes: failedProbeExecutions(context, probes, "UNVERIFIED", "no runtime start command configured"),
      stages,
      limitation: "no runtime start command configured; runtime probes could not be executed",
    };
  }

  const prepareStarted = Date.now();
  const secretValues = context.secretValues ?? {};
  let redactor = new Redactor(Object.values(secretValues));
  const appPort = config.runtime.port ?? (await findFreePort());
  const dependencyPorts = new Map<string, number>();
  const dependencyConfigs = config.runtime.dependencies ?? [];
  for (const dep of dependencyConfigs) {
    dependencyPorts.set(dep.name, dep.port ?? (await findFreePort()));
  }
  const baseUrl = `http://127.0.0.1:${appPort}`;
  const serviceEnv = resolvedEnv(context, appPort, dependencyPorts);
  const resolvedProbes = probes.map((probe) => resolveProbe(probe, secretValues, dependencyPorts));
  const startedAt = new Date().toISOString();
  const startupStarted = Date.now();
  const localDependencies: Array<{ name: string; service: ReturnType<AdapterContext["env"]["startService"]>; port: number }> = [];
  const dependencyResults: NonNullable<RuntimeRefResult["dependencies"]> = [];
  const localDataDirs: string[] = [];
  const stopLocalDependencies = async () => {
    for (const dep of localDependencies.reverse()) {
      try {
        await dep.service.stop();
      } catch {
        // best effort
      }
    }
    localDependencies.length = 0;
    for (const dir of localDataDirs.reverse()) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
    localDataDirs.length = 0;
  };
  const sharedData = config.runtime.data?.reset === "shared";
  const dataPhase = context.dataPhase ?? (refName === "baseline" ? "baseline" : "candidate");
  const setupCommands = runtimeSetupCommands(config.runtime).filter(
    (command) => !(sharedData && dataPhase === "candidate" && command.kind === "seed")
  );
  let service: ReturnType<AdapterContext["env"]["startService"]>;
  try {
    if (dependencyConfigs.length > 0 && env.mode === "docker" && env.startServiceStack) {
      const stackDeps: ServiceStackDependency[] = dependencyConfigs.map((dep) => {
        const port = dependencyPorts.get(dep.name)!;
        const depEnv: Record<string, string> = {};
        for (const [key, value] of Object.entries(dep.env ?? {})) {
          depEnv[key] = resolveDependencyTemplates(resolveSecretTemplates(value, secretValues, `runtime.dependencies.${dep.name}.env.${key}`), dependencyPorts);
        }
        depEnv[dep.portEnv ?? "PORT"] = String(port);
        if (!("RELINK_DEPENDENCY_" + dep.name.toUpperCase().replace(/[^A-Z0-9]/g, "_") + "_PORT" in depEnv)) {
          depEnv[`RELINK_DEPENDENCY_${dep.name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_PORT`] = String(port);
        }
        for (const [key, value] of Object.entries(dependencyDataDirEnv(dep.name, context, localDataDirs, depEnv))) {
          if (depEnv[key] === undefined) depEnv[key] = value;
        }
        return {
          name: dep.name,
          command: dep.command,
          env: depEnv,
          port,
          portEnv: dep.portEnv ?? "PORT",
          readiness: readinessOf(config, dep),
          startupTimeoutMs: dep.startupTimeoutMs ?? config.runtime.startupTimeoutMs,
        };
      });
      service = env.startServiceStack(command[0], command.slice(1), {
        cwd: projectDir,
        label: `runtime-start-${options.commandSource ?? "configured"}`,
        ref: refName,
        commitSha,
        env: serviceEnv,
      }, stackDeps, setupCommands);
      for (const dep of dependencyConfigs) {
        dependencyResults.push({ name: dep.name, port: dependencyPorts.get(dep.name)!, started: true, commandId: service.recordId });
      }
    } else {
      for (const dep of dependencyConfigs) {
        const port = dependencyPorts.get(dep.name)!;
        const depEnv: Record<string, string> = {};
        for (const [key, value] of Object.entries(dep.env ?? {})) {
          depEnv[key] = resolveDependencyTemplates(resolveSecretTemplates(value, secretValues, `runtime.dependencies.${dep.name}.env.${key}`), dependencyPorts);
        }
        depEnv[dep.portEnv ?? "PORT"] = String(port);
        if (!("RELINK_DEPENDENCY_" + dep.name.toUpperCase().replace(/[^A-Z0-9]/g, "_") + "_PORT" in depEnv)) {
          depEnv[`RELINK_DEPENDENCY_${dep.name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_PORT`] = String(port);
        }
        for (const [key, value] of Object.entries(dependencyDataDirEnv(dep.name, context, localDataDirs, depEnv))) {
          if (depEnv[key] === undefined) depEnv[key] = value;
        }
        const depService = env.startService(dep.command[0], dep.command.slice(1), {
          cwd: projectDir,
          label: `runtime-dependency-${dep.name}`,
          ref: refName,
          commitSha,
          env: depEnv,
        });
        localDependencies.push({ name: dep.name, service: depService, port });
        const depReadiness = await waitForReadiness(
          context,
          depService,
          port,
          readinessOf(config, dep),
          dep.startupTimeoutMs ?? config.runtime.startupTimeoutMs,
          redactor
        );
        if (!depReadiness.ready) {
          stages.push(makeStage("prepare", prepareStarted, "FAIL", `dependency ${dep.name} not ready: ${depReadiness.error ?? "unknown"}`, depService.recordId));
          const message = `dependency ${dep.name} failed readiness: ${depReadiness.error ?? "unknown"}`;
          await stopLocalDependencies();
          return {
            available: true,
            started: false,
            startedAt,
            startupDurationMs: Date.now() - startupStarted,
            probes: failedProbeExecutions(context, probes, "UNVERIFIED", message),
            serviceCommandId: null,
            error: message,
            stages,
            dependencies: dependencyResults.map((entry) => ({ ...entry, started: false, error: message })),
          };
        }
        dependencyResults.push({ name: dep.name, port, started: true, commandId: depService.recordId });
      }
      for (const [index, setup] of setupCommands.entries()) {
        if (setup.argv.length === 0) continue;
        const preStart = await env.run(setup.argv[0], setup.argv.slice(1), {
          cwd: projectDir,
          label: setup.label,
          ref: refName,
          commitSha,
          env: serviceEnv,
          timeoutMs: config.timeoutMs,
        });
        if (!preStart.result.ok) {
          const detail = `exit ${preStart.result.exitCode ?? "unknown"}: ${preStart.result.error ?? "command failed"}`;
          const message = redactor.redact(
            setup.kind === "setup"
              ? `pre-start command ${index + 1} failed (${detail})`
              : `${setupFailureCode(setup.kind)}: ${setup.label} failed (${detail})`
          );
          stages.push(makeStage("prepare", prepareStarted, "FAIL", message, preStart.record.id));
          await stopLocalDependencies();
          return {
            available: true,
            started: false,
            startedAt,
            startupDurationMs: Date.now() - startupStarted,
            probes: failedProbeExecutions(context, probes, "UNVERIFIED", message),
            serviceCommandId: null,
            error: message,
            stages,
            dependencies: dependencyResults.map((entry) => ({ ...entry, started: false, error: message })),
          };
        }
      }
      service = env.startService(command[0], command.slice(1), {
        cwd: projectDir,
        label: `runtime-start-${options.commandSource ?? "configured"}`,
        ref: refName,
        commitSha,
        env: serviceEnv,
      });
    }
  } catch (err) {
    const message = redactor.redact(err instanceof Error ? err.message : String(err));
    await stopLocalDependencies();
    stages.push(makeStage("prepare", prepareStarted, "FAIL", message));
    return {
      available: true,
      started: false,
      startedAt,
      startupDurationMs: Date.now() - startupStarted,
      probes: failedProbeExecutions(context, probes, "UNVERIFIED", message),
      serviceCommandId: null,
      error: message,
      stages,
      dependencies: dependencyResults.map((entry) => ({ ...entry, started: false, error: message })),
    };
  }
  stages.push(makeStage("prepare", prepareStarted, "PASS", undefined, service.recordId));

  let started = false;
  let error: string | undefined;
  try {
    const startStage = Date.now();
    const readinessStage = Date.now();
    const readiness = await waitForReadiness(
      context,
      service,
      appPort,
      readinessOf(config),
      config.runtime.startupTimeoutMs,
      redactor
    );
    if (readiness.ready) {
      started = true;
      stages.push(makeStage("start", startStage, "PASS", undefined, service.recordId));
      stages.push(makeStage("readiness", readinessStage, "PASS", undefined, service.recordId));
    } else {
      error = readiness.error ?? "service did not become ready";
      const stackSetupFailure = parseStackSetupFailure(`${service.stderr()}\n${service.stdout()}`);
      if (stackSetupFailure) {
        error = redactor.redact(
          `${setupFailureCode(stackSetupFailure.kind)}: ${stackSetupFailure.label} failed before application startup (${error})`
        );
      }
      stages.push(makeStage("start", startStage, service.hasExited ? "FAIL" : "PASS", undefined, service.recordId));
      stages.push(makeStage("readiness", readinessStage, "FAIL", error, service.recordId));
    }

    const executions: ProbeExecution[] = [];
    if (!started) {
      const message = redactor.redact(error ?? "service did not start");
      executions.push(...failedProbeExecutions(context, probes, "UNVERIFIED", message));
      return {
        available: true,
        started: false,
        startedAt,
        startupDurationMs: Date.now() - startupStarted,
        probes: executions,
        serviceCommandId: service.recordId,
        error: message,
        stages,
        dependencies: dependencyResults,
      };
    }

    const authExecutions: AuthFixtureExecution[] = [];
    const authSessions = new Map<
      string,
      { token?: string; header: string; scheme?: string; error?: string }
    >();
    const authNames = Array.from(
      new Set(probes.map((probe) => probe.auth).filter((name): name is string => Boolean(name)))
    );
    const redactionValues = new Set(Object.values(secretValues));
    for (const name of authNames) {
      const fixture = config.auth?.[name];
      if (!fixture) {
        const message = `AUTH_FIXTURE_REQUIRED: auth fixture ${name} is not defined`;
        authSessions.set(name, { header: "Authorization", error: message });
        authExecutions.push({ name, status: "FAIL", error: message });
        continue;
      }
      const login = resolveAuthLogin(fixture.login, secretValues, dependencyPorts);
      const observed = await env.httpRequest({
        method: login.method,
        url: `${baseUrl}${login.path}`,
        headers: login.headers,
        body: login.body,
        timeoutMs: config.runtime.probeTimeoutMs,
        service,
      });
      const loginStatusOk =
        observed.status !== null &&
        (login.expectedStatus !== undefined
          ? observed.status === login.expectedStatus
          : observed.status >= 200 && observed.status < 300);
      if (observed.status === null || !loginStatusOk) {
        const detail = observed.error
          ? redactor.redact(observed.error)
          : `HTTP ${observed.status}`;
        const message = redactor.redact(`AUTH_FIXTURE_FAILED: login for ${name} failed (${detail})`);
        authSessions.set(name, { header: login.header, scheme: login.scheme, error: message });
        authExecutions.push({
          name,
          status: "FAIL",
          httpStatus: observed.status,
          durationMs: observed.durationMs,
          error: message,
        });
        continue;
      }
      const extracted = extractJsonPathValue(observed.body, login.tokenPath);
      if (!extracted.found || typeof extracted.value !== "string" || extracted.value.length === 0) {
        const message = `AUTH_TOKEN_MISSING: tokenPath ${login.tokenPath} did not return a non-empty string${
          extracted.error ? ` (${extracted.error})` : ""
        }`;
        authSessions.set(name, { header: login.header, scheme: login.scheme, error: message });
        authExecutions.push({
          name,
          status: "FAIL",
          httpStatus: observed.status,
          durationMs: observed.durationMs,
          error: message,
        });
        continue;
      }
      const token = extracted.value;
      redactionValues.add(token);
      authSessions.set(name, {
        token,
        header: login.header,
        scheme: login.scheme,
      });
      authExecutions.push({
        name,
        status: "PASS",
        httpStatus: observed.status,
        durationMs: observed.durationMs,
      });
    }
    if (authNames.length > 0) redactor = new Redactor(redactionValues);

    const probesStarted = Date.now();
    for (const [index, originalProbe] of probes.entries()) {
      let probe = resolvedProbes[index];
      if (probe.auth) {
        const session = authSessions.get(probe.auth);
        if (!session?.token) {
          const message =
            session?.error ?? `AUTH_FIXTURE_REQUIRED: auth fixture ${probe.auth} is not defined`;
          executions.push(
            failedProbeExecution(context, originalProbe, "UNVERIFIED", message, service.recordId)
          );
          continue;
        }
        const headers = { ...(probe.headers ?? {}) };
        headers[session.header] = session.scheme ? `${session.scheme} ${session.token}` : session.token;
        probe = { ...probe, headers };
      }
      const repeat = probe.repeat ?? 1;
      const samples: ProbeSample[] = [];
      const latencySamples: number[] = [];
      let selectedResults: ProbeAssertionResult[] = [];
      let firstError: string | undefined;
      let timedOut = false;

      for (let attempt = 1; attempt <= repeat; attempt++) {
        const observed = await env.httpRequest({
          method: probe.method,
          url: `${baseUrl}${probe.path}`,
          headers: probe.headers,
          body: probe.body,
          timeoutMs: config.runtime.probeTimeoutMs,
          service,
        });
        const error = observed.error ? redactor.redact(observed.error) : undefined;
        if (error && !firstError) firstError = error;
        if (observed.error && /timeout|aborted|timed out/i.test(observed.error)) timedOut = true;
        const normalizedBody =
          observed.status === null ? "" : normalizeResponseBody(observed.body, probe.normalize);
        const bodySha256 = observed.status === null ? null : sha256(observed.body);
        const normalizedBodySha256 =
          observed.status === null
            ? null
            : probe.normalize
              ? sha256(normalizedBody)
              : undefined;
        let sampleStatus: ProbeExecution["status"] = "UNKNOWN";
        let sampleFailure: string | undefined;
        let sampleResults: ProbeAssertionResult[] = [];
        if (observed.status === null) {
          sampleFailure = error ?? "no HTTP response";
        } else {
          const evaluated = evaluateProbeAssertions(probe, observed.status, observed.body);
          sampleResults = redactAssertionResults(evaluated.results, redactor);
          sampleStatus = evaluated.passed ? "PASS" : "FAIL";
          sampleFailure = evaluated.failureReason ? redactor.redact(evaluated.failureReason) : undefined;
          if (selectedResults.length === 0 || sampleStatus === "FAIL") {
            selectedResults = sampleResults;
          }
        }
        samples.push({
          attempt,
          httpStatus: observed.status,
          status: sampleStatus,
          durationMs: observed.durationMs,
          bodySha256,
          ...(normalizedBodySha256 !== undefined ? { normalizedBodySha256 } : {}),
          bodyBytes: Buffer.byteLength(observed.body),
          ...(sampleFailure ? { failureReason: sampleFailure } : {}),
          ...(error ? { error } : {}),
        });
        latencySamples.push(observed.durationMs);
      }

      const latency = summarizeLatency(latencySamples);
      const sampleStatuses = samples.map((sample) => sample.status);
      let status: ProbeExecution["status"];
      if (sampleStatuses.every((sampleStatus) => sampleStatus === "PASS")) {
        status = "PASS";
      } else if (sampleStatuses.some((sampleStatus) => sampleStatus === "FAIL")) {
        status = "FAIL";
      } else {
        status = "UNKNOWN";
      }
      let failureReason: string | undefined;
      if (status !== "PASS") {
        const failing =
          samples.find((sample) => sample.status === status) ??
          samples.find((sample) => sample.status !== "PASS");
        failureReason = failing
          ? `attempt ${failing.attempt}/${repeat}: ${failing.failureReason ?? failing.error ?? "probe failed"}`
          : "probe failed";
      }
      if (status === "PASS" && samples.length > 1) {
        const statuses = new Set(samples.map((sample) => sample.httpStatus));
        if (statuses.size > 1) {
          status = "FAIL";
          failureReason = `HTTP status varied across repeated attempts: ${Array.from(statuses)
            .map(String)
            .join(", ")}`;
        } else if (probe.compareBody) {
          const hashes = new Set(
            samples.map((sample) => sample.normalizedBodySha256 ?? sample.bodySha256)
          );
          if (hashes.size > 1) {
            status = "FAIL";
            failureReason = "response body varied across repeated attempts with compareBody enabled";
          }
        }
      }
      const firstSample = samples[0];
      const redactedHeaders = probe.headers
        ? Object.fromEntries(
            Object.entries(probe.headers).map(([key, value]) => [key, redactor.redact(value)])
          )
        : undefined;
      executions.push({
        probe: originalProbe,
        ref: refName,
        commitSha,
        status,
        httpStatus: firstSample?.httpStatus ?? null,
        bodySha256: firstSample?.bodySha256 ?? null,
        ...(firstSample?.normalizedBodySha256 !== undefined
          ? { normalizedBodySha256: firstSample.normalizedBodySha256 }
          : {}),
        bodyBytes: firstSample?.bodyBytes ?? 0,
        durationMs: latency.medianMs,
        latency,
        ...(samples.length > 1 ? { samples } : {}),
        ...(selectedResults.length > 0 ? { assertionResults: selectedResults } : {}),
        error: firstError,
        failureReason,
        commandId: service.recordId,
        request: {
          method: probe.method,
          path: probe.path,
          ...(redactedHeaders ? { headers: redactedHeaders } : {}),
          ...(probe.body !== undefined ? { bodyBytes: Buffer.byteLength(probe.body) } : {}),
        },
        expectedStatus: probe.expectedStatus,
        assertions: assertionDescriptions(probe, false),
        timedOut,
      });
    }
    stages.push(makeStage("probes", probesStarted, "PASS", undefined, service.recordId));
    return {
      available: true,
      started: true,
      startedAt,
      startupDurationMs: Date.now() - startupStarted,
      probes: executions,
      serviceCommandId: service.recordId,
      stages,
      dependencies: dependencyResults,
      ...(authExecutions.length > 0 ? { auth: authExecutions } : {}),
    };
  } finally {
    const stopStarted = Date.now();
    try {
      await service.stop();
      stages.push(makeStage("stop", stopStarted, "PASS", undefined, service.recordId));
    } catch (err) {
      stages.push(makeStage("stop", stopStarted, "FAIL", redactor.redact(err instanceof Error ? err.message : String(err))));
    }
    await stopLocalDependencies();
    stages.push(makeStage("cleanup", Date.now(), "PASS"));
  }
}
