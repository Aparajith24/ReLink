import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { sha256 } from "./artifacts.js";
import { Redactor, resolveSecretTemplates } from "./redaction.js";
import type { AdapterContext, ProbeExecution, ProbeSpec, RuntimeRefResult } from "./types.js";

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
  }));
}

export interface RuntimeRunOptions {
  probes: ProbeSpec[];
  command?: string[];
  commandSource?: string;
}

function resolvedEnv(
  context: AdapterContext,
  port: number
): Record<string, string> {
  const secrets = context.secretValues ?? {};
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(context.config.runtime.env)) {
    env[key] = resolveSecretTemplates(value, secrets, `runtime.env.${key}`);
  }
  env[context.config.runtime.portEnv] = String(port);
  return env;
}

function resolveProbe(probe: ProbeSpec, secrets: Record<string, string>): ProbeSpec {
  return {
    ...probe,
    path: resolveSecretTemplates(probe.path, secrets, `probe ${probe.name}.path`),
    headers: probe.headers
      ? Object.fromEntries(
          Object.entries(probe.headers).map(([key, value]) => [
            key,
            resolveSecretTemplates(value, secrets, `probe ${probe.name}.headers.${key}`),
          ])
        )
      : undefined,
    body:
      probe.body === undefined
        ? undefined
        : resolveSecretTemplates(probe.body, secrets, `probe ${probe.name}.body`),
  };
}

/**
 * Boots the project's configured runtime command, executes HTTP probes, and
 * always stops the service. HTTP status and body hashes are recorded as
 * evidence; response bodies are not persisted.
 */
export async function runRuntimeProbes(
  context: AdapterContext,
  options: RuntimeRunOptions
): Promise<RuntimeRefResult> {
  const { config, env, projectDir, refName, commitSha } = context;
  const probes = options.probes;
  if (probes.length === 0) {
    return {
      available: false,
      started: false,
      probes: [],
      limitation: "no runtime probes were configured or derived",
    };
  }
  const command = options.command ?? config.runtime.command;
  if (!command || command.length === 0) {
    return {
      available: false,
      started: false,
      probes: failedProbeExecutions(context, probes, "UNVERIFIED", "no runtime start command configured"),
      limitation: "no runtime start command configured; runtime probes could not be executed",
    };
  }

  const secretValues = context.secretValues ?? {};
  const redactor = new Redactor(Object.values(secretValues));
  const port = config.runtime.port ?? (await findFreePort());
  const baseUrl = `http://127.0.0.1:${port}`;
  const serviceEnv = resolvedEnv(context, port);
  const resolvedProbes = probes.map((probe) => resolveProbe(probe, secretValues));
  const startedAt = new Date().toISOString();
  const startupStarted = Date.now();
  const service = env.startService(command[0], command.slice(1), {
    cwd: projectDir,
    label: `runtime-start-${options.commandSource ?? "configured"}`,
    ref: refName,
    commitSha,
    env: serviceEnv,
  });

  let started = false;
  let error: string | undefined;

  try {
    const deadline = Date.now() + config.runtime.startupTimeoutMs;
    while (Date.now() < deadline) {
      if (service.hasExited) {
        const tail = (service.stderr() || service.stdout()).trim().split(/\r?\n/).slice(-4).join(" | ");
        error = `service exited before becoming ready (exit ${service.exitCode ?? "unknown"})${tail ? `: ${tail}` : ""}`;
        break;
      }
      const response = await env.httpRequest({
        method: "GET",
        url: `${baseUrl}${config.runtime.readyPath}`,
        timeoutMs: Math.min(1500, config.runtime.probeTimeoutMs),
        service,
      });
      if (response.status !== null) {
        started = true;
        break;
      }
      await sleep(100);
    }
    if (!started && !error) {
      const tail = (service.stderr() || service.stdout()).trim().split(/\r?\n/).slice(-4).join(" | ");
      error = `service did not become ready within ${config.runtime.startupTimeoutMs}ms${tail ? `: ${tail}` : ""}`;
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
      };
    }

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
      if (observed.status === null) status = "UNKNOWN";
      else if (probe.expectedStatus !== undefined) {
        status = observed.status === probe.expectedStatus ? "PASS" : "FAIL";
      } else {
        status = observed.status < 400 ? "PASS" : "FAIL";
      }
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
        commandId: service.recordId,
      });
    }

    return {
      available: true,
      started: true,
      startedAt,
      startupDurationMs: Date.now() - startupStarted,
      probes: executions,
      serviceCommandId: service.recordId,
    };
  } finally {
    try {
      await service.stop();
    } catch {
      // Cleanup failure must not hide probe results; shutdown is best-effort.
    }
  }
}
