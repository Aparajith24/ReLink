import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandRecord, DockerNetworkMode, RefName, RuntimeSetupCommand, SetupDiagnostic } from "./types.js";
import { ArtifactStore, sha256 } from "./artifacts.js";
import { Redactor } from "./redaction.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const ALLOWED_HOST_ENV = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "JAVA_HOME",
  "MAVEN_HOME",
  "M2_HOME",
  "GRADLE_USER_HOME",
  "SystemRoot",
  "ComSpec",
  "PATHEXT",
] as const;

const DOCKER_CLIENT_ENV = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "DOCKER_HOST",
  "DOCKER_CONFIG",
  "DOCKER_CONTEXT",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
] as const;

const FORBIDDEN_ENV_KEY =
  /^(LD_PRELOAD|LD_LIBRARY_PATH|DYLD_.*|NODE_OPTIONS|PYTHONSTARTUP|PYTHONHOME|PYTHONPATH)$/i;

export function validateCommandArgv(command: string, args: readonly string[]): void {
  if (typeof command !== "string" || command.trim() === "") {
    throw new Error("command must be a non-empty string");
  }
  if (/[\0\r\n]/.test(command)) {
    throw new Error(`unsafe command: ${JSON.stringify(command)}`);
  }
  if (command.startsWith("-")) {
    throw new Error(`command must not start with '-': ${command}`);
  }
  for (const arg of args) {
    if (typeof arg !== "string") {
      throw new Error("command arguments must be strings");
    }
    if (/[\0\r\n]/.test(arg)) {
      throw new Error(`unsafe command argument: ${JSON.stringify(arg)}`);
    }
  }
}

export function isForbiddenEnvKey(key: string): boolean {
  return FORBIDDEN_ENV_KEY.test(key);
}

export function buildSafeEnv(
  extraEnv: Record<string, string> = {},
  keys: readonly string[] = ALLOWED_HOST_ENV
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of keys) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(extraEnv)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`invalid environment variable name: ${key}`);
    }
    if (isForbiddenEnvKey(key)) {
      throw new Error(`refused unsafe environment variable: ${key}`);
    }
    env[key] = value;
  }
  env.CI = "1";
  env.FORCE_COLOR = "0";
  env.NO_COLOR = "1";
  return env;
}

function buildDockerClientEnv(): NodeJS.ProcessEnv {
  return buildSafeEnv({}, DOCKER_CLIENT_ENV);
}

export function formatCommand(command: string, args: readonly string[]): string {
  const quote = (part: string) =>
    /^[A-Za-z0-9_./:@%+=,-]+$/.test(part) ? part : `"${part.replace(/(["\\$`])/g, "\\$1")}"`;
  return [command, ...args].map(quote).join(" ");
}

export interface RunOptions {
  cwd: string;
  label: string;
  ref?: RefName;
  commitSha?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  maxBufferBytes?: number;
}

export interface ExecResult {
  ok: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  stdoutSha256: string;
  stderrSha256: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  error?: string;
}

export interface CommandRun {
  record: CommandRecord;
  result: ExecResult;
}

export interface RunningService {
  pid: number | undefined;
  containerName?: string;
  hasExited: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: () => string;
  stderr: () => string;
  stop: () => Promise<CommandRecord>;
  recordId: string;
}

export interface HttpProbeOptions {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
  service?: RunningService;
}

export interface HttpProbeResponse {
  status: number | null;
  body: string;
  durationMs: number;
  error?: string;
}

export interface ServiceStackDependency {
  name: string;
  command: string[];
  env?: Record<string, string>;
  port: number;
  portEnv: string;
  readiness: { type: "http" | "tcp"; path?: string; expectedStatus?: number };
  startupTimeoutMs: number;
}

export interface ServiceStackOptions extends RunOptions {
  dependencies: ServiceStackDependency[];
}

export interface ExecutionEnvironment {
  readonly mode: "local" | "docker";
  readonly image?: string;
  readonly network?: DockerNetworkMode;
  readonly sandbox: "none" | "docker";
  readonly sandboxNote: string;
  readonly cacheRoot?: string;
  preflight?(): Promise<SetupDiagnostic[]>;
  registerWorkspace(dir: string): void;
  run(command: string, args: string[], options: RunOptions): Promise<CommandRun>;
  /** Synchronous low-level execution used by legacy analysis bridges (Docker mode). */
  runSync?(command: string, args: string[], options: RunOptions): ExecResult;
  startService(command: string, args: string[], options: RunOptions): RunningService;
  startServiceStack?(
    command: string,
    args: string[],
    options: RunOptions,
    dependencies: ServiceStackDependency[],
    setupCommands?: RuntimeSetupCommand[]
  ): RunningService;
  checkTcp?(port: number, service: RunningService, timeoutMs: number): Promise<{ reachable: boolean; error?: string }>;
  httpRequest(options: HttpProbeOptions): Promise<HttpProbeResponse>;
  collectToolVersions(tools: readonly string[]): Promise<Record<string, string>>;
  getCommands(): CommandRecord[];
  cleanup?(): Promise<void>;
}

function emptyResult(startedAt: string, startedMs: number, error: string): ExecResult {
  const ended = new Date();
  return {
    ok: false,
    exitCode: null,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    stdoutSha256: sha256(""),
    stderrSha256: sha256(""),
    startedAt,
    endedAt: ended.toISOString(),
    durationMs: ended.getTime() - startedMs,
    error,
  };
}

function makeRecord(params: {
  id: string;
  label: string;
  ref?: RefName;
  commitSha?: string;
  command: string;
  args: string[];
  cwd: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  error?: string;
  logArtifact?: string;
  logSha256?: string;
}): CommandRecord {
  return {
    id: params.id,
    label: params.label,
    ref: params.ref,
    commitSha: params.commitSha,
    command: params.command,
    args: [...params.args],
    display: formatCommand(params.command, params.args),
    cwd: params.cwd,
    startedAt: params.startedAt,
    endedAt: params.endedAt,
    durationMs: params.durationMs,
    exitCode: params.exitCode,
    signal: params.signal,
    timedOut: params.timedOut,
    stdoutSha256: sha256(params.stdout),
    stderrSha256: sha256(params.stderr),
    logArtifact: params.logArtifact,
    logSha256: params.logSha256,
    error: params.error,
  };
}

function writeCommandLog(
  artifactStore: ArtifactStore,
  id: string,
  label: string,
  metadata: string[],
  stdout: string,
  stderr: string
): { path: string; sha256: string } {
  const log = artifactStore.writeLog(
    id,
    label,
    [...metadata, "", "--- stdout ---", stdout, "", "--- stderr ---", stderr, ""].join("\n")
  );
  return { path: log.path, sha256: log.sha256 };
}

async function fetchHttp(options: HttpProbeOptions): Promise<HttpProbeResponse> {
  const started = Date.now();
  try {
    const response = await fetch(options.url, {
      method: options.method,
      headers: options.headers,
      body: options.body,
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    const body = await response.text();
    return { status: response.status, body, durationMs: Date.now() - started };
  } catch (err) {
    return {
      status: null,
      body: "",
      durationMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Local child-process executor. Hardened with argv-only spawning, env allowlist,
 * timeouts and log artifacts, but it is NOT a security sandbox. Docker mode is
 * implemented in docker-executor.ts.
 */
export class LocalExecutionEnvironment implements ExecutionEnvironment {
  readonly mode = "local" as const;
  readonly sandbox = "none" as const;
  readonly sandboxNote =
    "Local child-process executor: minimal allowlisted environment, argv-only spawning, timeouts, and temp Git worktrees. Untrusted build/test scripts still run with the current OS user's permissions; no container, filesystem, or network isolation is implemented.";

  private readonly artifactStore: ArtifactStore;
  private readonly defaultTimeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly redactor: Redactor;
  private readonly commands: CommandRecord[] = [];
  private seq = 0;

  constructor(options: {
    artifactStore: ArtifactStore;
    defaultTimeoutMs?: number;
    maxBufferBytes?: number;
    secretValues?: Iterable<string>;
  }) {
    this.artifactStore = options.artifactStore;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    this.redactor = new Redactor(options.secretValues ?? []);
  }

  async preflight(): Promise<SetupDiagnostic[]> {
    return [{
      code: "ENVIRONMENT_LOCAL_EXECUTION",
      stage: "environment",
      severity: "info",
      message: "local executor selected explicitly; commands run on the host without container isolation",
    }];
  }

  registerWorkspace(_dir: string): void {
    // Local execution has no mount boundary.
  }

  private nextId(label: string): string {
    this.seq += 1;
    return `cmd-${String(this.seq).padStart(4, "0")}-${
      label
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32) || "run"
    }`;
  }

  getCommands(): CommandRecord[] {
    return this.commands.map((record) => ({ ...record, args: [...record.args] }));
  }

  async run(command: string, args: string[], options: RunOptions): Promise<CommandRun> {
    validateCommandArgv(command, args);
    const env = buildSafeEnv(options.env);
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const maxBufferBytes = options.maxBufferBytes ?? this.maxBufferBytes;
    const cwd = path.resolve(options.cwd);
    const startedAt = new Date().toISOString();
    const startedMs = Date.now();
    const id = this.nextId(options.label);

    const rawResult = await new Promise<ExecResult>((resolve) => {
      let stdout = "";
      let stderr = "";
      let truncated = false;
      let timedOut = false;
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let child: ChildProcess;

      try {
        child = spawn(command, args, {
          cwd,
          env,
          shell: false,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        resolve(emptyResult(startedAt, startedMs, err instanceof Error ? err.message : String(err)));
        return;
      }

      const append = (current: string, chunk: Buffer): string => {
        const remaining = maxBufferBytes - Buffer.byteLength(current);
        if (remaining <= 0) {
          truncated = true;
          return current;
        }
        const text =
          chunk.length > remaining ? chunk.subarray(0, remaining).toString("utf8") : chunk.toString("utf8");
        if (chunk.length > remaining) truncated = true;
        return current + text;
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        stdout = append(stdout, chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = append(stderr, chunk);
      });

      const finish = (exitCode: number | null, signal: NodeJS.Signals | null, error?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const ended = new Date();
        const suffix = truncated ? "\n[relink: output truncated at max buffer]\n" : "";
        const errText = error ?? (timedOut ? `command timed out after ${timeoutMs}ms` : undefined);
        resolve({
          ok: exitCode === 0 && !timedOut && !error,
          exitCode,
          signal,
          timedOut,
          stdout: stdout + suffix,
          stderr: stderr + suffix,
          stdoutSha256: sha256(stdout),
          stderrSha256: sha256(stderr),
          startedAt,
          endedAt: ended.toISOString(),
          durationMs: ended.getTime() - startedMs,
          error: errText,
        });
      };

      child.on("error", (err) => finish(null, null, err.message));
      child.on("close", (code, signal) => finish(code, signal));

      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // Process may already have exited.
        }
      }, timeoutMs);
    });

    const stdout = this.redactor.redact(rawResult.stdout);
    const stderr = this.redactor.redact(rawResult.stderr);
    const error = rawResult.error ? this.redactor.redact(rawResult.error) : undefined;
    const log = writeCommandLog(
      this.artifactStore,
      id,
      options.label,
      [
        `executor: local`,
        `command: ${formatCommand(command, args)}`,
        `cwd: ${cwd}`,
        `startedAt: ${startedAt}`,
        `endedAt: ${rawResult.endedAt}`,
        `exitCode: ${rawResult.exitCode}`,
        `signal: ${rawResult.signal}`,
        `timedOut: ${rawResult.timedOut}`,
        `envKeys: ${Object.keys(env).sort().join(",")}`,
        error ? `error: ${error}` : "",
      ],
      stdout,
      stderr
    );
    const record = makeRecord({
      id,
      label: options.label,
      ref: options.ref,
      commitSha: options.commitSha,
      command,
      args,
      cwd,
      startedAt,
      endedAt: rawResult.endedAt,
      durationMs: rawResult.durationMs,
      exitCode: rawResult.exitCode,
      signal: rawResult.signal,
      timedOut: rawResult.timedOut,
      stdout,
      stderr,
      error,
      logArtifact: log.path,
      logSha256: log.sha256,
    });
    this.commands.push(record);
    return {
      record,
      result: {
        ...rawResult,
        stdout,
        stderr,
        error,
        stdoutSha256: sha256(stdout),
        stderrSha256: sha256(stderr),
      },
    };
  }

  startService(command: string, args: string[], options: RunOptions): RunningService {
    validateCommandArgv(command, args);
    const env = buildSafeEnv(options.env);
    const cwd = path.resolve(options.cwd);
    const startedAt = new Date().toISOString();
    const startedMs = Date.now();
    const id = this.nextId(options.label);
    let stdout = "";
    let stderr = "";
    let exited = false;
    let exitCode: number | null = null;
    let signal: NodeJS.Signals | null = null;
    let spawnError: string | undefined;
    let child: ChildProcess;

    try {
      child = spawn(command, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const log = writeCommandLog(
        this.artifactStore,
        id,
        options.label,
        [
          `executor: local`,
          `command: ${formatCommand(command, args)}`,
          `cwd: ${cwd}`,
          `startedAt: ${startedAt}`,
          `error: ${this.redactor.redact(message)}`,
        ],
        "",
        ""
      );
      const record = makeRecord({
        id,
        label: options.label,
        ref: options.ref,
        commitSha: options.commitSha,
        command,
        args,
        cwd,
        startedAt,
        endedAt: new Date().toISOString(),
        durationMs: Date.now() - startedMs,
        exitCode: null,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        error: this.redactor.redact(message),
        logArtifact: log.path,
        logSha256: log.sha256,
      });
      this.commands.push(record);
      return {
        pid: undefined,
        hasExited: true,
        exitCode: null,
        signal: null,
        stdout: () => "",
        stderr: () => "",
        stop: async () => record,
        recordId: id,
      };
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      spawnError = err.message;
      exited = true;
    });
    child.on("close", (code, sig) => {
      exitCode = code;
      signal = sig;
      exited = true;
    });

    return {
      pid: child.pid,
      get hasExited() {
        return exited;
      },
      get exitCode() {
        return exitCode;
      },
      get signal() {
        return signal;
      },
      stdout: () => this.redactor.redact(stdout),
      stderr: () => this.redactor.redact(stderr),
      recordId: id,
      stop: async () => {
        if (!exited) {
          try {
            if (process.platform !== "win32" && child.pid) {
              process.kill(-child.pid, "SIGKILL");
            } else {
              child.kill("SIGKILL");
            }
          } catch {
            try {
              child.kill("SIGKILL");
            } catch {
              // Already gone.
            }
          }
          await new Promise<void>((resolve) => {
            if (exited) return resolve();
            const timer = setTimeout(() => {
              exited = true;
              resolve();
            }, 2000);
            child.once("close", () => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
        const redactedStdout = this.redactor.redact(stdout);
        const redactedStderr = this.redactor.redact(stderr);
        const redactedError =
          spawnError ?? (exited ? undefined : "service did not exit");
        const log = writeCommandLog(
          this.artifactStore,
          id,
          options.label,
          [
            `executor: local`,
            `command: ${formatCommand(command, args)}`,
            `cwd: ${cwd}`,
            `startedAt: ${startedAt}`,
            `endedAt: ${new Date().toISOString()}`,
            `exitCode: ${exitCode}`,
            `signal: ${signal}`,
            `envKeys: ${Object.keys(env).sort().join(",")}`,
            redactedError ? `error: ${this.redactor.redact(redactedError)}` : "",
          ],
          redactedStdout,
          redactedStderr
        );
        const record = makeRecord({
          id,
          label: options.label,
          ref: options.ref,
          commitSha: options.commitSha,
          command,
          args,
          cwd,
          startedAt,
          endedAt: new Date().toISOString(),
          durationMs: Date.now() - startedMs,
          exitCode,
          signal,
          timedOut: false,
          stdout: redactedStdout,
          stderr: redactedStderr,
          error: redactedError ? this.redactor.redact(redactedError) : undefined,
          logArtifact: log.path,
          logSha256: log.sha256,
        });
        this.commands.push(record);
        return record;
      },
    };
  }

  async httpRequest(options: HttpProbeOptions): Promise<HttpProbeResponse> {
    const response = await fetchHttp(options);
    return {
      ...response,
      body: response.body,
      error: response.error ? this.redactor.redact(response.error) : undefined,
    };
  }

  async checkTcp(port: number, _service: RunningService, timeoutMs: number): Promise<{ reachable: boolean; error?: string }> {
    const net = await import("node:net");
    return new Promise((resolve) => {
      const socket = net.createConnection({ host: "127.0.0.1", port });
      const timer = setTimeout(() => {
        socket.destroy();
        resolve({ reachable: false, error: `TCP 127.0.0.1:${port} not reachable within ${timeoutMs}ms` });
      }, Math.max(50, timeoutMs));
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.end();
        resolve({ reachable: true });
      });
      socket.once("error", (err) => {
        clearTimeout(timer);
        socket.destroy();
        resolve({ reachable: false, error: err.message });
      });
    });
  }

  async collectToolVersions(tools: readonly string[]): Promise<Record<string, string>> {
    const versions: Record<string, string> = {};
    const specs: Record<string, { command: string; args: string[] }> = {
      git: { command: "git", args: ["--version"] },
      node: { command: "node", args: ["--version"] },
      npm: { command: "npm", args: ["--version"] },
      pnpm: { command: "pnpm", args: ["--version"] },
      yarn: { command: "yarn", args: ["--version"] },
      bun: { command: "bun", args: ["--version"] },
      python3: { command: "python3", args: ["--version"] },
      pytest: { command: "python3", args: ["-m", "pytest", "--version"] },
      java: { command: "java", args: ["-version"] },
      mvn: { command: "mvn", args: ["-v"] },
      gradle: { command: "gradle", args: ["--version"] },
    };
    for (const tool of tools) {
      const spec = specs[tool];
      if (!spec) continue;
      const result = spawnSync(spec.command, spec.args, {
        encoding: "utf8",
        env: buildSafeEnv(),
        timeout: 10_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
      if (result.status === 0 || text.length > 0) {
        versions[tool] =
          text
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .join(" | ")
            .slice(0, 300) || "unknown";
      } else {
        versions[tool] = "unavailable";
      }
    }
    return versions;
  }
}

// ---------------------------------------------------------------------------
// Docker execution
// ---------------------------------------------------------------------------

export interface DockerExecutorOptions {
  artifactStore: ArtifactStore;
  image: string;
  network: DockerNetworkMode;
  cpus: number;
  memoryMb: number;
  pidsLimit: number;
  tmpfsSizeMb: number;
  readOnlyRootfs: boolean;
  secretValues?: Iterable<string>;
  defaultTimeoutMs?: number;
  maxBufferBytes?: number;
  dockerPath?: string;
  /** Optional pre-warmed cache/home directory; defaults to a fresh temp directory. */
  cacheDir?: string;
}

function safeDockerMountPath(target: string): string {
  if (/[,\0\r\n]/.test(target)) {
    throw new Error(`Docker mount path contains unsupported characters: ${JSON.stringify(target)}`);
  }
  return target;
}

function parseCurlResponse(raw: string): { body: string; status: number | null } {
  const index = raw.lastIndexOf("\n");
  if (index === -1) {
    const trimmed = raw.trim();
    if (/^\d{3}$/.test(trimmed)) return { body: "", status: Number(trimmed) };
    return { body: raw, status: null };
  }
  const statusText = raw.slice(index + 1).trim();
  const status = /^\d{3}$/.test(statusText) ? Number(statusText) : null;
  return { body: raw.slice(0, index), status };
}

function dockerSandboxIdentity(): { uid: number; gid: number } {
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  const gid = typeof process.getgid === "function" ? process.getgid() : 1000;
  if (uid === 0 || gid === 0) {
    throw new Error(
      "Docker execution refused: ReLink must run as a non-root host user so sandbox containers do not run as root (host uid=0 or gid=0)"
    );
  }
  return { uid, gid };
}

function appendLimited(
  current: string,
  chunk: Buffer,
  maxBytes: number
): { value: string; truncated: boolean } {
  const remaining = maxBytes - Buffer.byteLength(current);
  if (remaining <= 0) return { value: current, truncated: true };
  const text = chunk.length > remaining
    ? chunk.subarray(0, remaining).toString("utf8")
    : chunk.toString("utf8");
  return { value: current + text, truncated: chunk.length > remaining };
}

/**
 * Docker-backed execution. Commands run in disposable containers with:
 * - only the registered worktree mounted at the same absolute path;
 * - optional network none (default) or opt-in registry/bridge;
 * - non-root user, cap-drop, no-new-privileges, read-only rootfs (optional),
 *   tmpfs /tmp, limits;
 * - explicit env only (no inherited host env/secrets).
 *
 * HTTP probes for services run inside the service container via `docker exec
 * ... curl` when the service network is `none`; this keeps loopback-only probes
 * reachable without exposing the host or container network.
 */
export class DockerExecutionEnvironment implements ExecutionEnvironment {
  readonly mode = "docker" as const;
  readonly sandbox = "docker" as const;
  readonly sandboxNote: string;
  readonly image: string;
  readonly network: DockerNetworkMode;
  private readonly artifactStore: ArtifactStore;
  private readonly cpus: number;
  private readonly memoryMb: number;
  private readonly pidsLimit: number;
  private readonly tmpfsSizeMb: number;
  private readonly readOnlyRootfs: boolean;
  private readonly defaultTimeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly dockerPath: string;
  private readonly redactor: Redactor;
  private readonly commands: CommandRecord[] = [];
  private readonly workspaces: string[] = [];
  private readonly activeContainers = new Set<string>();
  private readonly containerPrefix: string;
  readonly cacheRoot: string;
  private readonly ownsCacheRoot: boolean;
  private seq = 0;
  private containerSeq = 0;

  constructor(options: DockerExecutorOptions) {
    this.artifactStore = options.artifactStore;
    this.image = options.image;
    this.network = options.network;
    this.cpus = options.cpus;
    this.memoryMb = options.memoryMb;
    this.pidsLimit = options.pidsLimit;
    this.tmpfsSizeMb = options.tmpfsSizeMb;
    this.readOnlyRootfs = options.readOnlyRootfs;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    this.dockerPath = options.dockerPath ?? "docker";
    this.redactor = new Redactor(options.secretValues ?? []);
    this.containerPrefix = `relink-${process.pid}-${randomBytes(4).toString("hex")}`;
    if (options.cacheDir) {
      this.cacheRoot = path.resolve(options.cacheDir);
      fs.mkdirSync(this.cacheRoot, { recursive: true });
      this.ownsCacheRoot = false;
    } else {
      this.cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), "relink-cache-"));
      try {
        fs.chmodSync(this.cacheRoot, 0o777);
      } catch {
        // Best effort; container user may still be able to write on Docker Desktop.
      }
      this.ownsCacheRoot = true;
    }
    for (const dir of [".m2", ".gradle", ".npm", ".cache", ".config"]) {
      try {
        fs.mkdirSync(path.join(this.cacheRoot, dir), { recursive: true, mode: 0o777 });
      } catch {
        // Best effort; container writes may still succeed with mount permissions.
      }
    }
    this.sandboxNote = `Docker executor: disposable containers (${this.image}), image pulled locally, workspace-only bind mount, host UID/GID mapped non-root, --cap-drop ALL, no-new-privileges, network=${this.network}, cpu=${this.cpus}, memory=${this.memoryMb}MB, pids=${this.pidsLimit}, read-only-rootfs=${this.readOnlyRootfs}, tmpfs=${this.tmpfsSizeMb}MB /tmp. Docker daemon isolation is still a host-managed boundary; no privileged containers or host mounts other than the registered worktree/cache.`;
  }

  async preflight(): Promise<SetupDiagnostic[]> {
    const diagnostics: SetupDiagnostic[] = [];
    try {
      dockerSandboxIdentity();
    } catch (err) {
      diagnostics.push({
        code: "DOCKER_ROOT_USER_UNSAFE",
        stage: "environment",
        severity: "error",
        message: err instanceof Error ? err.message : String(err),
      });
      return diagnostics;
    }
    const info = spawnSync(this.dockerPath, ["info"], {
      env: buildDockerClientEnv(),
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (info.status !== 0) {
      diagnostics.push({
        code: "DOCKER_DAEMON_UNAVAILABLE",
        stage: "environment",
        severity: "error",
        message: `Docker daemon is not reachable: ${(info.stderr || info.error?.message || "docker info failed").trim().slice(0, 300)}`,
      });
      return diagnostics;
    }
    const image = spawnSync(this.dockerPath, ["image", "ls", "--quiet", this.image], {
      env: buildDockerClientEnv(),
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (image.status !== 0 || !image.stdout.trim()) {
      diagnostics.push({
        code: "DOCKER_IMAGE_MISSING",
        stage: "environment",
        severity: "error",
        message: `Docker sandbox image ${this.image} is not available locally; build it with bun run docker:build`,
      });
    } else {
      diagnostics.push({
        code: "DOCKER_PREFLIGHT_OK",
        stage: "environment",
        severity: "info",
        message: `Docker daemon reachable and sandbox image ${this.image} available`,
      });
    }
    return diagnostics;
  }

  registerWorkspace(dir: string): void {
    const resolved = path.resolve(dir);
    if (!this.workspaces.includes(resolved)) this.workspaces.push(resolved);
  }

  private resolveWorkspace(cwd: string): string {
    const resolved = path.resolve(cwd);
    const matches = this.workspaces
      .filter(
        (workspace) =>
          resolved === workspace || resolved.startsWith(`${workspace}${path.sep}`)
      )
      .sort((a, b) => b.length - a.length);
    if (matches.length === 0) {
      throw new Error(
        `Docker execution refused: cwd '${cwd}' is outside registered verification worktrees`
      );
    }
    return matches[0];
  }

  private baseDockerRunArgs(name: string, workspace: string, cwd: string, env?: Record<string, string>): string[] {
    const { uid, gid } = dockerSandboxIdentity();
    const args = [
      "run",
      "--rm",
      "--init",
      "--name",
      name,
      "--label",
      "relink.managed=true",
      "--label",
      `relink.executor=${this.containerPrefix}`,
      "--network",
      this.network === "none" ? "none" : "bridge",
      "--user",
      `${uid}:${gid}`,
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--pids-limit",
      String(this.pidsLimit),
      "--cpus",
      String(this.cpus),
      "--memory",
      `${this.memoryMb}m`,
      "--mount",
      `type=bind,source=${safeDockerMountPath(workspace)},target=${safeDockerMountPath(workspace)}`,
      "--mount",
      `type=bind,source=${safeDockerMountPath(this.cacheRoot)},target=${safeDockerMountPath(this.cacheRoot)}`,
      "--workdir",
      cwd,
    ];
    if (this.readOnlyRootfs) args.push("--read-only");
    args.push(
      "--tmpfs",
      `/tmp:rw,nosuid,nodev,exec,size=${this.tmpfsSizeMb}m`,
      "--env",
      `HOME=${this.cacheRoot}`,
      "--env",
      `PATH=/opt/java/openjdk/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${this.cacheRoot}/.local/bin`,
      "--env",
      "TMPDIR=/tmp",
      "--env",
      "CI=1",
      "--env",
      "FORCE_COLOR=0",
      "--env",
      "NO_COLOR=1",
      "--env",
      `MAVEN_OPTS=-Duser.home=${this.cacheRoot} -Dmaven.repo.local=${this.cacheRoot}/.m2/repository -Djansi.tmpdir=/tmp -Djava.io.tmpdir=/tmp`,
      "--env",
      `MAVEN_USER_HOME=${this.cacheRoot}`,
      "--env",
      `MAVEN_CONFIG=${this.cacheRoot}/.m2`,
      "--env",
      `GRADLE_USER_HOME=${this.cacheRoot}/.gradle`,
      "--env",
      `NPM_CONFIG_CACHE=${this.cacheRoot}/.npm`,
      "--env",
      `PIP_CACHE_DIR=${this.cacheRoot}/.cache/pip`,
      "--env",
      `XDG_CACHE_HOME=${this.cacheRoot}/.cache`,
      "--env",
      `XDG_CONFIG_HOME=${this.cacheRoot}/.config`
    );
    for (const [key, value] of Object.entries(env ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`invalid environment variable: ${key}`);
      if (isForbiddenEnvKey(key)) throw new Error(`refused unsafe environment variable: ${key}`);
      args.push("--env", `${key}=${value}`);
    }
    return args;
  }

  private nextId(label: string): string {
    this.seq += 1;
    return `cmd-${String(this.seq).padStart(4, "0")}-${
      label
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32) || "run"
    }`;
  }

  private nextContainerName(label: string): string {
    this.containerSeq += 1;
    return `${this.containerPrefix}-${this.containerSeq}-${label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24)}`;
  }

  private removeContainer(name: string): string | undefined {
    let result;
    try {
      result = spawnSync(this.dockerPath, ["rm", "-f", name], {
        env: buildDockerClientEnv(),
        encoding: "utf8",
        timeout: 10_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.activeContainers.add(name);
      return message;
    }
    const stderr = typeof result.stderr === "string" ? result.stderr.trim() : "";
    if (result.error) {
      this.activeContainers.add(name);
      return result.error.message;
    }
    if (result.status !== 0 && !/No such container|not found/i.test(stderr)) {
      this.activeContainers.add(name);
      return stderr || `docker rm -f exited ${result.status}`;
    }
    this.activeContainers.delete(name);
    return undefined;
  }

  getCommands(): CommandRecord[] {
    return this.commands.map((record) => ({ ...record, args: [...record.args] }));
  }

  private dockerArgsFor(
    command: string,
    args: string[],
    options: RunOptions
  ): { dockerArgs: string[]; cwd: string; workspace: string; name: string; env: Record<string, string> } {
    validateCommandArgv(command, args);
    const cwd = path.resolve(options.cwd);
    const workspace = this.resolveWorkspace(cwd);
    const name = this.nextContainerName(options.label);
    const env = options.env ?? {};
    const dockerArgs = this.baseDockerRunArgs(name, workspace, cwd, env);
    const isMaven = command === "mvn" || command.endsWith("/mvn") || command === "./mvnw" || command.endsWith("/mvnw");
    const finalArgs = isMaven
      ? [
        `-Duser.home=${this.cacheRoot}`,
        `-Dmaven.repo.local=${this.cacheRoot}/.m2/repository`,
        "-Dmaven.gitcommitid.skip=true",
        "-Djansi.tmpdir=/tmp",
        "-Djava.io.tmpdir=/tmp",
          ...args,
        ]
      : args;
    dockerArgs.push(this.image, command, ...finalArgs);
    return { dockerArgs, cwd, workspace, name, env };
  }

  async run(command: string, args: string[], options: RunOptions): Promise<CommandRun> {
    const prepared = this.dockerArgsFor(command, args, options);
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const maxBufferBytes = options.maxBufferBytes ?? this.maxBufferBytes;
    const startedAt = new Date().toISOString();
    const startedMs = Date.now();
    const id = this.nextId(options.label);

    const rawResult = await new Promise<ExecResult>((resolve) => {
      let stdout = "";
      let stderr = "";
      let truncated = false;
      let timedOut = false;
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let child: ChildProcess;
      try {
        child = spawn(this.dockerPath, prepared.dockerArgs, {
          env: buildDockerClientEnv(),
          shell: false,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        resolve(emptyResult(startedAt, startedMs, err instanceof Error ? err.message : String(err)));
        return;
      }
      const append = (current: string, chunk: Buffer): string => {
        const remaining = maxBufferBytes - Buffer.byteLength(current);
        if (remaining <= 0) {
          truncated = true;
          return current;
        }
        const text =
          chunk.length > remaining ? chunk.subarray(0, remaining).toString("utf8") : chunk.toString("utf8");
        if (chunk.length > remaining) truncated = true;
        return current + text;
      };
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout = append(stdout, chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = append(stderr, chunk);
      });
      const finish = (exitCode: number | null, signal: NodeJS.Signals | null, error?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const ended = new Date();
        const suffix = truncated ? "\n[relink: output truncated at max buffer]\n" : "";
        const errText = error ?? (timedOut ? `command timed out after ${timeoutMs}ms` : undefined);
        resolve({
          ok: exitCode === 0 && !timedOut && !error,
          exitCode,
          signal,
          timedOut,
          stdout: stdout + suffix,
          stderr: stderr + suffix,
          stdoutSha256: sha256(stdout),
          stderrSha256: sha256(stderr),
          startedAt,
          endedAt: ended.toISOString(),
          durationMs: ended.getTime() - startedMs,
          error: errText,
        });
      };
      child.on("error", (err) => finish(null, null, err.message));
      child.on("close", (code, signal) => finish(code, signal));
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        // Ensure the container does not survive a killed Docker client.
        this.removeContainer(prepared.name);
      }, timeoutMs);
    });

    const stdout = this.redactor.redact(rawResult.stdout);
    const stderr = this.redactor.redact(rawResult.stderr);
    const error = rawResult.error ? this.redactor.redact(rawResult.error) : undefined;
    const log = writeCommandLog(
      this.artifactStore,
      id,
      options.label,
      [
        `executor: docker`,
        `image: ${this.image}`,
        `network: ${this.network}`,
        `command: ${formatCommand(command, args)}`,
        `cwd: ${prepared.cwd}`,
        `workspace: ${prepared.workspace}`,
        `startedAt: ${startedAt}`,
        `endedAt: ${rawResult.endedAt}`,
        `exitCode: ${rawResult.exitCode}`,
        `signal: ${rawResult.signal}`,
        `timedOut: ${rawResult.timedOut}`,
        `envKeys: ${Object.keys(prepared.env).sort().join(",")}`,
        error ? `error: ${error}` : "",
      ],
      stdout,
      stderr
    );
    const record = makeRecord({
      id,
      label: options.label,
      ref: options.ref,
      commitSha: options.commitSha,
      command,
      args,
      cwd: prepared.cwd,
      startedAt,
      endedAt: rawResult.endedAt,
      durationMs: rawResult.durationMs,
      exitCode: rawResult.exitCode,
      signal: rawResult.signal,
      timedOut: rawResult.timedOut,
      stdout,
      stderr,
      error,
      logArtifact: log.path,
      logSha256: log.sha256,
    });
    this.commands.push(record);
    return {
      record,
      result: {
        ...rawResult,
        stdout,
        stderr,
        error,
        stdoutSha256: sha256(stdout),
        stderrSha256: sha256(stderr),
      },
    };
  }

  runSync(command: string, args: string[], options: RunOptions): ExecResult {
    const prepared = this.dockerArgsFor(command, args, options);
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const startedAt = new Date().toISOString();
    const startedMs = Date.now();
    const result = spawnSync(this.dockerPath, prepared.dockerArgs, {
      env: buildDockerClientEnv(),
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: options.maxBufferBytes ?? this.maxBufferBytes,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (result.error && (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
      this.removeContainer(prepared.name);
    }
    const endedAt = new Date().toISOString();
    const durationMs = Date.now() - startedMs;
    const errorCode = result.error ? (result.error as NodeJS.ErrnoException).code : undefined;
    const timedOut = errorCode === "ETIMEDOUT" || result.error?.message.includes("ETIMEDOUT") === true;
    const error = result.error?.message;
    const stdout = this.redactor.redact(typeof result.stdout === "string" ? result.stdout : "");
    const stderr = this.redactor.redact(typeof result.stderr === "string" ? result.stderr : "");
    const exitCode = typeof result.status === "number" ? result.status : null;
    return {
      ok: exitCode === 0 && !timedOut && !error,
      exitCode,
      signal: result.signal ?? null,
      timedOut,
      stdout,
      stderr,
      stdoutSha256: sha256(stdout),
      stderrSha256: sha256(stderr),
      startedAt,
      endedAt,
      durationMs,
      error: error ? this.redactor.redact(error) : timedOut ? `command timed out after ${timeoutMs}ms` : undefined,
    };
  }

  startService(command: string, args: string[], options: RunOptions): RunningService {
    const prepared = this.dockerArgsFor(command, args, options);
    const startedAt = new Date().toISOString();
    const startedMs = Date.now();
    const id = this.nextId(options.label);
    const containerName = prepared.name;
    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let exited = false;
    let exitCode: number | null = null;
    let signal: NodeJS.Signals | null = null;
    let spawnError: string | undefined;
    let child: ChildProcess;

    try {
      child = spawn(this.dockerPath, prepared.dockerArgs, {
        env: buildDockerClientEnv(),
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const log = writeCommandLog(
        this.artifactStore,
        id,
        options.label,
        [
          `executor: docker`,
          `image: ${this.image}`,
          `network: ${this.network}`,
          `container: ${containerName}`,
          `command: ${formatCommand(command, args)}`,
          `cwd: ${prepared.cwd}`,
          `startedAt: ${startedAt}`,
          `error: ${this.redactor.redact(message)}`,
        ],
        "",
        ""
      );
      const record = makeRecord({
        id,
        label: options.label,
        ref: options.ref,
        commitSha: options.commitSha,
        command,
        args,
        cwd: prepared.cwd,
        startedAt,
        endedAt: new Date().toISOString(),
        durationMs: Date.now() - startedMs,
        exitCode: null,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        error: this.redactor.redact(message),
        logArtifact: log.path,
        logSha256: log.sha256,
      });
      this.commands.push(record);
      return {
        pid: undefined,
        containerName,
        hasExited: true,
        exitCode: null,
        signal: null,
        stdout: () => "",
        stderr: () => "",
        stop: async () => record,
        recordId: id,
      };
    }

    this.activeContainers.add(containerName);
    child.stdout?.on("data", (chunk: Buffer) => {
      const appended = appendLimited(stdout, chunk, this.maxBufferBytes);
      stdout = appended.value;
      stdoutTruncated ||= appended.truncated;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const appended = appendLimited(stderr, chunk, this.maxBufferBytes);
      stderr = appended.value;
      stderrTruncated ||= appended.truncated;
    });
    child.on("error", (err) => {
      spawnError = err.message;
      exited = true;
    });
    child.on("close", (code, sig) => {
      exitCode = code;
      signal = sig;
      exited = true;
    });

    const stopContainer = () => this.removeContainer(containerName);
    const withTruncation = (text: string, truncated: boolean) =>
      `${text}${truncated ? "\n[relink: output truncated at max buffer]\n" : ""}`;

    return {
      pid: child.pid,
      containerName,
      get hasExited() {
        return exited;
      },
      get exitCode() {
        return exitCode;
      },
      get signal() {
        return signal;
      },
      stdout: () => this.redactor.redact(withTruncation(stdout, stdoutTruncated)),
      stderr: () => this.redactor.redact(withTruncation(stderr, stderrTruncated)),
      recordId: id,
      stop: async () => {
        let cleanupError: string | undefined;
        if (!exited) {
          cleanupError = stopContainer();
          await new Promise<void>((resolve) => {
            if (exited) return resolve();
            const timer = setTimeout(() => {
              exited = true;
              resolve();
            }, 3000);
            child.once("close", () => {
              clearTimeout(timer);
              resolve();
            });
          });
        } else {
          cleanupError = stopContainer();
        }
        const redactedStdout = this.redactor.redact(withTruncation(stdout, stdoutTruncated));
        const redactedStderr = this.redactor.redact(withTruncation(stderr, stderrTruncated));
        const redactedError = cleanupError
          ? `container cleanup failed: ${cleanupError}`
          : spawnError ?? (exited ? undefined : "service did not exit");
        const log = writeCommandLog(
          this.artifactStore,
          id,
          options.label,
          [
            `executor: docker`,
            `image: ${this.image}`,
            `network: ${this.network}`,
            `container: ${containerName}`,
            `command: ${formatCommand(command, args)}`,
            `cwd: ${prepared.cwd}`,
            `startedAt: ${startedAt}`,
            `endedAt: ${new Date().toISOString()}`,
            `exitCode: ${exitCode}`,
            `signal: ${signal}`,
            `envKeys: ${Object.keys(prepared.env).sort().join(",")}`,
            redactedError ? `error: ${this.redactor.redact(redactedError)}` : "",
          ],
          redactedStdout,
          redactedStderr
        );
        const record = makeRecord({
          id,
          label: options.label,
          ref: options.ref,
          commitSha: options.commitSha,
          command,
          args,
          cwd: prepared.cwd,
          startedAt,
          endedAt: new Date().toISOString(),
          durationMs: Date.now() - startedMs,
          exitCode,
          signal,
          timedOut: false,
          stdout: redactedStdout,
          stderr: redactedStderr,
          error: redactedError ? this.redactor.redact(redactedError) : undefined,
          logArtifact: log.path,
          logSha256: log.sha256,
        });
        this.commands.push(record);
        if (cleanupError) {
          throw new Error(`container cleanup failed for ${containerName}: ${cleanupError}`);
        }
        return record;
      },
    };
  }

  private shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
  }

  private dockerStackScript(
    command: string,
    args: string[],
    dependencies: ServiceStackDependency[],
    setupCommands: RuntimeSetupCommand[] = []
  ): string {
    const lines: string[] = ["set -u"];
    for (const dep of dependencies) {
      if (dep.command.length === 0) throw new Error(`empty dependency command for ${dep.name}`);
      const envParts = Object.entries(dep.env ?? {}).map(
        ([key, value]) => `${key}=${this.shellQuote(value)}`
      );
      const cmd = [dep.command[0], ...dep.command.slice(1)].map((part) => this.shellQuote(part)).join(" ");
      lines.push(`( ${envParts.length > 0 ? envParts.join(" ") + " " : ""}${cmd} ) &`);
      const maxTries = Math.max(1, Math.ceil(dep.startupTimeoutMs / 200));
      if (dep.readiness.type === "http") {
        const url = `http://127.0.0.1:${dep.port}${dep.readiness.path ?? "/"}`;
        const expected = dep.readiness.expectedStatus;
        lines.push(
          `i=0; while :; do code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 1 ${this.shellQuote(url)} 2>/dev/null || true); ` +
            (expected !== undefined
              ? `if [ "$code" = ${this.shellQuote(String(expected))} ]; then break; fi; `
              : `if [ "$code" != "000" ] && [ -n "$code" ]; then break; fi; `) +
            `i=$((i+1)); if [ "$i" -ge ${maxTries} ]; then echo ${this.shellQuote(`dependency ${dep.name} did not become ready`)} >&2; exit 1; fi; sleep 0.2; done`
        );
      } else {
        lines.push(
          `i=0; while ! nc -z -w 1 127.0.0.1 ${dep.port} >/dev/null 2>&1; do i=$((i+1)); if [ "$i" -ge ${maxTries} ]; then echo ${this.shellQuote(`dependency ${dep.name} did not open TCP port ${dep.port}`)} >&2; exit 1; fi; sleep 0.2; done`
        );
      }
    }
    for (const setup of setupCommands) {
      if (setup.argv.length === 0) continue;
      const marker = `RELINK_SETUP_FAILED kind=${setup.kind} label=${setup.label}`;
      lines.push(`( ${setup.argv.map((part) => this.shellQuote(part)).join(" ")} ) || { echo ${this.shellQuote(marker)} >&2; exit 1; }`);
    }
    lines.push(
      `exec ${[command, ...args].map((part) => this.shellQuote(part)).join(" ")}`
    );
    return lines.join("\n");
  }

  startServiceStack(
    command: string,
    args: string[],
    options: RunOptions,
    dependencies: ServiceStackDependency[],
    setupCommands: RuntimeSetupCommand[] = []
  ): RunningService {
    validateCommandArgv(command, args);
    const cwd = path.resolve(options.cwd);
    const workspace = this.resolveWorkspace(cwd);
    const name = this.nextContainerName(options.label);
    const env = options.env ?? {};
    const script = this.dockerStackScript(command, args, dependencies, setupCommands);
    const dockerArgs = this.baseDockerRunArgs(name, workspace, cwd, env);
    dockerArgs.push(this.image, "sh", "-c", script);
    const startedAt = new Date().toISOString();
    const startedMs = Date.now();
    const id = this.nextId(options.label);
    const containerName = name;
    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let exited = false;
    let exitCode: number | null = null;
    let signal: NodeJS.Signals | null = null;
    let spawnError: string | undefined;
    let child: ChildProcess;
    try {
      child = spawn(this.dockerPath, dockerArgs, {
        env: buildDockerClientEnv(),
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const log = writeCommandLog(
        this.artifactStore,
        id,
        options.label,
        [`executor: docker`, `image: ${this.image}`, `command: ${formatCommand(command, args)}`, `error: ${this.redactor.redact(message)}`],
        "",
        ""
      );
      const record = makeRecord({
        id,
        label: options.label,
        ref: options.ref,
        commitSha: options.commitSha,
        command,
        args,
        cwd,
        startedAt,
        endedAt: new Date().toISOString(),
        durationMs: Date.now() - startedMs,
        exitCode: null,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        error: this.redactor.redact(message),
        logArtifact: log.path,
        logSha256: log.sha256,
      });
      this.commands.push(record);
      return {
        pid: undefined,
        containerName,
        hasExited: true,
        exitCode: null,
        signal: null,
        stdout: () => "",
        stderr: () => "",
        stop: async () => record,
        recordId: id,
      };
    }
    this.activeContainers.add(containerName);
    child.stdout?.on("data", (chunk: Buffer) => {
      const appended = appendLimited(stdout, chunk, this.maxBufferBytes);
      stdout = appended.value;
      stdoutTruncated ||= appended.truncated;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const appended = appendLimited(stderr, chunk, this.maxBufferBytes);
      stderr = appended.value;
      stderrTruncated ||= appended.truncated;
    });
    child.on("error", (err) => {
      spawnError = err.message;
      exited = true;
    });
    child.on("close", (code, sig) => {
      exitCode = code;
      signal = sig;
      exited = true;
    });
    const stopContainer = () => this.removeContainer(containerName);
    const withTruncation = (text: string, truncated: boolean) =>
      `${text}${truncated ? "\n[relink: output truncated at max buffer]\n" : ""}`;
    return {
      pid: child.pid,
      containerName,
      get hasExited() {
        return exited;
      },
      get exitCode() {
        return exitCode;
      },
      get signal() {
        return signal;
      },
      stdout: () => this.redactor.redact(withTruncation(stdout, stdoutTruncated)),
      stderr: () => this.redactor.redact(withTruncation(stderr, stderrTruncated)),
      recordId: id,
      stop: async () => {
        let cleanupError: string | undefined;
        if (!exited) {
          cleanupError = stopContainer();
          await new Promise<void>((resolve) => {
            if (exited) return resolve();
            const timer = setTimeout(() => {
              exited = true;
              resolve();
            }, 3000);
            child.once("close", () => {
              clearTimeout(timer);
              resolve();
            });
          });
        } else {
          cleanupError = stopContainer();
        }
        const redactedStdout = this.redactor.redact(withTruncation(stdout, stdoutTruncated));
        const redactedStderr = this.redactor.redact(withTruncation(stderr, stderrTruncated));
        const redactedError = cleanupError
          ? `container cleanup failed: ${cleanupError}`
          : spawnError ?? (exited ? undefined : "service did not exit");
        const log = writeCommandLog(
          this.artifactStore,
          id,
          options.label,
          [
            `executor: docker`,
            `image: ${this.image}`,
            `network: ${this.network}`,
            `container: ${containerName}`,
            `command-stack: ${formatCommand(command, args)}`,
            `cwd: ${cwd}`,
            `startedAt: ${startedAt}`,
            `endedAt: ${new Date().toISOString()}`,
            `exitCode: ${exitCode}`,
            `signal: ${signal}`,
            `envKeys: ${Object.keys(env).sort().join(",")}`,
            redactedError ? `error: ${this.redactor.redact(redactedError)}` : "",
          ],
          redactedStdout,
          redactedStderr
        );
        const record = makeRecord({
          id,
          label: options.label,
          ref: options.ref,
          commitSha: options.commitSha,
          command,
          args,
          cwd,
          startedAt,
          endedAt: new Date().toISOString(),
          durationMs: Date.now() - startedMs,
          exitCode,
          signal,
          timedOut: false,
          stdout: redactedStdout,
          stderr: redactedStderr,
          error: redactedError ? this.redactor.redact(redactedError) : undefined,
          logArtifact: log.path,
          logSha256: log.sha256,
        });
        this.commands.push(record);
        if (cleanupError) {
          throw new Error(`container cleanup failed for ${containerName}: ${cleanupError}`);
        }
        return record;
      },
    };
  }

  async checkTcp(
    port: number,
    service: RunningService,
    timeoutMs: number
  ): Promise<{ reachable: boolean; error?: string }> {
    if (!service.containerName) return { reachable: false, error: "missing service container" };
    const args = [
      "exec",
      service.containerName,
      "nc",
      "-z",
      "-w",
      String(Math.max(1, Math.ceil(timeoutMs / 1000))),
      "127.0.0.1",
      String(port),
    ];
    const result = spawnSync(this.dockerPath, args, {
      env: buildDockerClientEnv(),
      encoding: "utf8",
      timeout: Math.max(2000, timeoutMs + 2000),
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (result.error || result.status !== 0) {
      return {
        reachable: false,
        error: (result.error?.message ?? result.stderr?.trim()) || `TCP 127.0.0.1:${port} not reachable`,
      };
    }
    return { reachable: true };
  }

  async httpRequest(options: HttpProbeOptions): Promise<HttpProbeResponse> {
    const service = options.service;
    if (!service?.containerName) {
      // No service container (should not happen for Docker probes); refuse host fetch.
      return { status: null, body: "", durationMs: 0, error: "Docker probe requires a running service container" };
    }
    const started = Date.now();
    const curlArgs = [
      "exec",
      service.containerName,
      "curl",
      "-sS",
      "--max-time",
      String(Math.max(1, Math.ceil(options.timeoutMs / 1000))),
      "-o",
      "-",
      "-w",
      "\n%{http_code}",
      "-X",
      options.method.toUpperCase(),
    ];
    for (const [key, value] of Object.entries(options.headers ?? {})) {
      curlArgs.push("-H", `${key}: ${value}`);
    }
    if (options.body !== undefined) curlArgs.push("--data-binary", options.body);
    curlArgs.push(options.url);
    const result = spawnSync(this.dockerPath, curlArgs, {
      env: buildDockerClientEnv(),
      encoding: "utf8",
      timeout: options.timeoutMs + 2000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (result.error || result.status !== 0) {
      const error = result.error?.message ?? result.stderr?.trim() ?? `curl exited ${result.status}`;
      return {
        status: null,
        body: "",
        durationMs: Date.now() - started,
        error: this.redactor.redact(error).slice(0, 500),
      };
    }
    const stdout = result.stdout ?? "";
    const parsed = parseCurlResponse(stdout);
    return {
      status: parsed.status,
      body: this.redactor.redact(parsed.body),
      durationMs: Date.now() - started,
      error: parsed.status === null ? "could not parse curl HTTP status" : undefined,
    };
  }

  async collectToolVersions(tools: readonly string[]): Promise<Record<string, string>> {
    const versions: Record<string, string> = {};
    const specs: Record<string, { command: string; args: string[] }> = {
      git: { command: "git", args: ["--version"] },
      node: { command: "node", args: ["--version"] },
      npm: { command: "npm", args: ["--version"] },
      pnpm: { command: "pnpm", args: ["--version"] },
      yarn: { command: "yarn", args: ["--version"] },
      bun: { command: "bun", args: ["--version"] },
      python3: { command: "python3", args: ["--version"] },
      pytest: { command: "python3", args: ["-m", "pytest", "--version"] },
      java: { command: "java", args: ["-version"] },
      mvn: { command: "mvn", args: ["-v"] },
      gradle: { command: "gradle", args: ["--version"] },
    };
    for (const tool of tools) {
      const spec = specs[tool];
      if (!spec) continue;
      const args = [
        "run",
        "--rm",
        "--network",
        "none",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--entrypoint",
        spec.command,
        this.image,
        ...spec.args,
      ];
      const result = spawnSync(this.dockerPath, args, {
        env: buildDockerClientEnv(),
        encoding: "utf8",
        timeout: 15_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
      if (result.status === 0 || text.length > 0) {
        versions[tool] =
          text
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .join(" | ")
            .slice(0, 300) || "unknown";
      } else {
        versions[tool] = "unavailable";
      }
    }
    return versions;
  }

  async cleanup(): Promise<void> {
    for (const container of Array.from(this.activeContainers)) {
      this.removeContainer(container);
    }
    if (this.ownsCacheRoot) {
      try {
        fs.rmSync(this.cacheRoot, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }
}
