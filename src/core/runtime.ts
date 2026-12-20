import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { sha256 } from "./artifacts.js";
import { Redactor, resolveSecretTemplates } from "./redaction.js";
import type {
  AdapterContext,
  LifecycleStage,
  ProbeExecution,
  ProbeSpec,
  ReadinessConfig,
  RuntimeDependencyConfig,
  RuntimeRefResult,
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

function failedProbeExecutions(
  context: AdapterContext,
  probes: ProbeSpec[],
  status: "UNVERIFIED" | "UNKNOWN",
  message: string
): ProbeExecution[] {
  return probes.map((probe) => ({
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
    request: {
      method: probe.method,
      path: probe.path,
      ...(probe.headers ? { headers: { ...probe.headers } } : {}),
      ...(probe.body !== undefined ? { bodyBytes: Buffer.byteLength(probe.body) } : {}),
    },
    expectedStatus: probe.expectedStatus,
    assertions: probeAssertions(probe, false),
  }));
}

function probeAssertions(probe: ProbeSpec, bodyCompared: boolean): string[] {
  const assertions: string[] = [];
  assertions.push(
    probe.expectedStatus !== undefined
      ? `HTTP status equals ${probe.expectedStatus}`
      : "HTTP status < 400"
  );
  if (probe.compareBody) {
    assertions.push(
      bodyCompared
        ? "response body SHA-256 matches baseline"
        : "response body SHA-256 comparison enabled"
    );
  }
  return assertions;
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
  const probes = options.probes;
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
  const redactor = new Redactor(Object.values(secretValues));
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
  const stopLocalDependencies = async () => {
    for (const dep of localDependencies.reverse()) {
      try {
        await dep.service.stop();
      } catch {
        // best effort
      }
    }
    localDependencies.length = 0;
  };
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
      }, stackDeps);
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

    const probesStarted = Date.now();
    for (const [index, originalProbe] of probes.entries()) {
      const probe = resolvedProbes[index];
      const observed = await env.httpRequest({
        method: probe.method,
        url: `${baseUrl}${probe.path}`,
        headers: probe.headers,
        body: probe.body,
        timeoutMs: config.runtime.probeTimeoutMs,
        service,
      });
      let status: ProbeExecution["status"];
      let failureReason: string | undefined;
      if (observed.status === null) {
        status = "UNKNOWN";
        failureReason = observed.error ?? "no HTTP response";
      } else if (probe.expectedStatus !== undefined) {
        status = observed.status === probe.expectedStatus ? "PASS" : "FAIL";
        if (status === "FAIL") failureReason = `expected HTTP ${probe.expectedStatus}, received HTTP ${observed.status}`;
      } else {
        status = observed.status < 400 ? "PASS" : "FAIL";
        if (status === "FAIL") failureReason = `HTTP ${observed.status} is an error status`;
      }
      const redactedHeaders = probe.headers
        ? Object.fromEntries(Object.entries(probe.headers).map(([key, value]) => [key, redactor.redact(value)]))
        : undefined;
      executions.push({
        probe: originalProbe,
        ref: refName,
        commitSha,
        status,
        httpStatus: observed.status,
        bodySha256: observed.status === null ? null : sha256(observed.body),
        bodyBytes: Buffer.byteLength(observed.body),
        durationMs: observed.durationMs,
        error: observed.error ? redactor.redact(observed.error) : undefined,
        failureReason,
        commandId: service.recordId,
        request: {
          method: probe.method,
          path: probe.path,
          ...(redactedHeaders ? { headers: redactedHeaders } : {}),
          ...(probe.body !== undefined ? { bodyBytes: Buffer.byteLength(probe.body) } : {}),
        },
        expectedStatus: probe.expectedStatus,
        assertions: probeAssertions(probe, false),
        timedOut: observed.error ? /timeout|aborted|timed out/i.test(observed.error) : false,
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
