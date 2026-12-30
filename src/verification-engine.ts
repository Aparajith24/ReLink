import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { sha256 } from "./core/artifacts.js";
import { buildSafeEnv, type ExecResult, type ExecutionEnvironment } from "./core/executor.js";
import { SAFE_SUBMODULE_UPDATE_ARGS } from "./core/git.js";
import type { RefName, RuntimeRefResult, SetupDiagnostic } from "./core/types.js";
import {
  MavenDependencyAdapter,
  MavenNode,
  UpgradeImpactReport,
} from "./maven-adapter.js";
import { extractNamespaces, NamespaceIndex } from "./jar-namespaces.js";
import {
  analyzeJavaSources,
  CallSite,
  SourceAnalysis,
  DiscoveredRoute,
} from "./java-source-analyzer.js";
import { generateProbeTest, generateRegressionTest } from "./test-generator.js";
import { indexBytecode } from "./bytecode-index.js";
import {
  analyzeChangedCoverage,
  analyzeReachability,
  buildSpringGraph,
  ChangedCodeCoverage,
  RouteReachability,
} from "./spring-graph.js";
import { CoverageReport, runJacoco } from "./jacoco.js";
import { deriveRequestsFromTests } from "./request-derivation.js";
import { detectLayout, findSurefireReports, moduleDirs } from "./project-layout.js";
import { diffMavenPomDeclarations } from "./maven-pom-dependencies.js";
import { diffNodeDependencies, installAndTest, isNodeProject } from "./node-adapter.js";

const PROBE_TIMEOUT_MS = 10_000;

export interface GoldenValue {
  methodName: string;
  value: string;
}

export interface HttpCheckResult {
  name: string;
  endpoint: string;
  status: number;
  expectedStatus: number;
  passed: boolean;
  errorMessage?: string;
  durationMs?: number;
  bodySha256?: string;
}

export interface EngineCommandEvent {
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
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  error?: string;
  longRunning?: boolean;
}

export interface JavaEngineTelemetry {
  onCommand(event: EngineCommandEvent): void;
}

export interface TestSummary {
  total: number;
  failed: number;
  failureText: string | null;
  failures?: string[];
}

export interface RefVerifyResult {
  gitRef: string;
  commitSha: string;
  buildOk: boolean;
  existing: TestSummary;
  generated: TestSummary | null;
  http: HttpCheckResult[];
  dependencyGraph: MavenNode[];
  runtime?: RuntimeRefResult;
  diagnostics?: SetupDiagnostic[];
}

export interface JavaRuntimeRunnerInput {
  refName: RefName;
  projectDir: string;
  commitSha: string;
  gitRef: string;
  probeRoutes: DiscoveredRoute[];
}

export type JavaRuntimeRunner = (input: JavaRuntimeRunnerInput) => Promise<RuntimeRefResult>;

export interface BaselineProbe {
  buildOk: boolean;
  existing: TestSummary;
  probePassed: boolean;
  probeFailureText: string | null;
  goldens: GoldenValue[];
  httpGoldens: Map<string, number>;
}

export interface RunSummary {
  ecosystem: "maven" | "node";
  probeRoutes: DiscoveredRoute[];
  impact: UpgradeImpactReport;
  analysis: SourceAnalysis;
  namespaces: NamespaceIndex;
  reachability: RouteReachability[];
  changedCoverage: ChangedCodeCoverage;
  coverage: CoverageReport;
  probe: BaselineProbe;
  baseline: RefVerifyResult;
  candidate: RefVerifyResult;
  remediated?: RefVerifyResult;
  diagnostics?: SetupDiagnostic[];
}

interface SurefireClassResult {
  className: string;
  total: number;
  failed: number;
  failureText: string | null;
  failures: string[];
}

function summarize(results: SurefireClassResult[]): TestSummary {
  return {
    total: results.reduce((acc, r) => acc + r.total, 0),
    failed: results.reduce((acc, r) => acc + r.failed, 0),
    failureText: results.find((r) => r.failureText)?.failureText ?? null,
    failures: Array.from(new Set(results.flatMap((r) => r.failures))),
  };
}

function parseSurefire(projectDir: string): SurefireClassResult[] {
  const reportFiles = findSurefireReports(projectDir);
  const results: SurefireClassResult[] = [];
  for (const reportPath of reportFiles) {
    const file = path.basename(reportPath);
    if (!file.startsWith("TEST-") || !file.endsWith(".xml")) continue;
    const className = file.slice("TEST-".length, -".xml".length);
    const xml = fs.readFileSync(reportPath, "utf8");

    const testsMatch = /\btests="(\d+)"/.exec(xml);
    const failuresMatch = /\bfailures="(\d+)"/.exec(xml);
    const errorsMatch = /\berrors="(\d+)"/.exec(xml);

    const failureBlock = /<(?:failure|error)\b[^>]*>([\s\S]*?)<\/(?:failure|error)>/.exec(xml);
    const failureText = failureBlock
      ? failureBlock[1]
          .replace(/<!\[CDATA\[/g, "")
          .replace(/\]\]>/g, "")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&amp;/g, "&")
          .trim()
          .split("\n")[0]
          .slice(0, 400)
      : null;

    const failures: string[] = [];
    const testcaseRegex = /<testcase\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/testcase>/g;
    let testcaseMatch: RegExpExecArray | null;
    while ((testcaseMatch = testcaseRegex.exec(xml)) !== null) {
      if (/<(failure|error)\b/.test(testcaseMatch[2])) {
        failures.push(`${className}#${testcaseMatch[1]}`);
      }
    }
    results.push({
      className,
      total: Number(testsMatch?.[1] ?? "0"),
      failed: Number(failuresMatch?.[1] ?? "0") + Number(errorsMatch?.[1] ?? "0"),
      failureText,
      failures,
    });
  }

  return results;
}

export class JavaUpgradeVerificationEngine {
  private adapter: MavenDependencyAdapter;
  private refLabels = new Map<string, RefName>();
  private telemetryContext?: { ref?: RefName; commitSha?: string };
  private diagnosticsByRef = new Map<RefName, SetupDiagnostic[]>();
  private globalDiagnostics: SetupDiagnostic[] = [];

  constructor(
    private repoRoot: string,
    private projectSubpath: string,
    private modules?: string[],
    private testFilter?: string,
    private skipLinkage?: boolean,
    private telemetry?: JavaEngineTelemetry,
    private executionEnv?: ExecutionEnvironment,
    private m2Repo?: string,
    private setupCommand?: string[],
    private runtimeRunner?: JavaRuntimeRunner,
    private commandEnv?: Record<string, string>,
    private configuredBuildCommand?: string[],
    private configuredTestCommand?: string[]
  ) {
    this.adapter = new MavenDependencyAdapter({
      m2Repo: this.m2Repo,
      runMaven: (args, cwd, timeoutMs) => {
        const result = this.runTool("mvn", args, {
          cwd,
          label: "mvn-dependency-tree",
          timeoutMs: timeoutMs ?? 300_000,
          ref: this.telemetryContext?.ref,
          commitSha: this.telemetryContext?.commitSha,
        });
        const errorLines = (result.stderr || result.stdout)
          .replace(/\x1b\[[0-9;]*m/g, "")
          .split(/\r?\n/)
          .filter((line) => /\[ERROR\]|Exception|error:/i.test(line));
        return {
          ok: result.ok,
          stdout: result.stdout,
          stderr: result.stderr,
          error:
            result.ok
              ? undefined
              : result.error ??
                (errorLines.slice(0, 4).join(" | ").slice(0, 800) ||
                  (result.stderr || result.stdout).trim().slice(-800)),
        };
      },
    });
  }

  private runTool(
    command: string,
    args: string[],
    options: {
      cwd?: string;
      label: string;
      timeoutMs?: number;
      ref?: RefName;
      commitSha?: string;
    }
  ): {
    ok: boolean;
    stdout: string;
    stderr: string;
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    durationMs: number;
    error?: string;
  } {
    const startedAt = new Date().toISOString();
    const startedMs = Date.now();
    const cwd = options.cwd ?? this.repoRoot;
    const docker = this.executionEnv?.mode === "docker" ? this.executionEnv : undefined;
    if (docker && docker.runSync && command !== "git" && command !== "jar" && command !== "javap") {
      const sandboxed: ExecResult = docker.runSync(command, args, {
        cwd,
        label: options.label,
        timeoutMs: options.timeoutMs ?? 600_000,
        ref: options.ref,
        commitSha: options.commitSha,
        env: this.commandEnv,
      });
      this.telemetry?.onCommand({
        label: options.label,
        ref: options.ref ?? this.telemetryContext?.ref,
        commitSha: options.commitSha ?? this.telemetryContext?.commitSha,
        command,
        args,
        cwd,
        startedAt: sandboxed.startedAt,
        endedAt: sandboxed.endedAt,
        durationMs: sandboxed.durationMs,
        exitCode: sandboxed.exitCode,
        signal: sandboxed.signal,
        timedOut: sandboxed.timedOut,
        stdout: sandboxed.stdout,
        stderr: sandboxed.stderr,
        ...(sandboxed.error ? { error: sandboxed.error } : {}),
      });
      return {
        ok: sandboxed.ok,
        stdout: sandboxed.stdout,
        stderr: sandboxed.stderr,
        exitCode: sandboxed.exitCode,
        signal: sandboxed.signal,
        timedOut: sandboxed.timedOut,
        durationMs: sandboxed.durationMs,
        error: sandboxed.error,
      };
    }
    const result = spawnSync(command, args, {
      cwd,
      env: buildSafeEnv(command === "git" || command === "jar" || command === "javap" ? {} : this.commandEnv),
      encoding: "utf8",
      timeout: options.timeoutMs ?? 600_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    const endedAt = new Date().toISOString();
    const durationMs = Date.now() - startedMs;
    const errorCode = result.error
      ? (result.error as NodeJS.ErrnoException).code
      : undefined;
    const timedOut = errorCode === "ETIMEDOUT" || result.error?.message.includes("ETIMEDOUT") === true;
    const error = result.error?.message;
    const stdout = typeof result.stdout === "string" ? result.stdout : "";
    const stderr = typeof result.stderr === "string" ? result.stderr : "";
    const exitCode = typeof result.status === "number" ? result.status : null;
    const signal = result.signal ?? null;
    this.telemetry?.onCommand({
      label: options.label,
      ref: options.ref ?? this.telemetryContext?.ref,
      commitSha: options.commitSha ?? this.telemetryContext?.commitSha,
      command,
      args,
      cwd,
      startedAt,
      endedAt,
      durationMs,
      exitCode,
      signal,
      timedOut,
      stdout,
      stderr,
      ...(error ? { error } : {}),
    });
    return {
      ok: exitCode === 0 && !timedOut && !error,
      stdout,
      stderr,
      exitCode,
      signal,
      timedOut,
      durationMs,
      error,
    };
  }

  private recordDiagnostic(ref: RefName | undefined, diagnostic: SetupDiagnostic): void {
    if (ref) {
      const list = this.diagnosticsByRef.get(ref) ?? [];
      list.push(diagnostic);
      this.diagnosticsByRef.set(ref, list);
    } else {
      this.globalDiagnostics.push(diagnostic);
    }
  }

  private tryResolveGraph(projectDir: string, ref?: RefName): MavenNode[] {
    try {
      return this.adapter.resolveDependencyGraph(projectDir);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const projectResolutionFailure =
        /Some problems were encountered|ProjectBuildingException|Non-resolvable|Could not resolve|dependencies\.dependency\.version/i.test(
          message
        );
      this.recordDiagnostic(ref, {
        code: projectResolutionFailure ? "MAVEN_PROJECT_RESOLUTION_FAILED" : "DEPENDENCY_TREE_FAILED",
        stage: projectResolutionFailure ? "build" : "environment",
        severity: "warning",
        message: `Maven dependency:tree failed (${projectResolutionFailure ? "project/POM resolution" : "tool/environment"}); continuing with manifest-level dependency discovery: ${message}`,
      });
      return [];
    }
  }

  private async withWorktree<T>(
    ref: string,
    fn: (ctx: { projectDir: string; commitSha: string }) => Promise<T> | T
  ): Promise<T> {
    const refName = this.refLabels.get(ref);
    const resolved = this.runTool(
      "git",
      ["rev-parse", "--verify", `${ref}^{commit}`],
      {
        cwd: this.repoRoot,
        label: "git-resolve-ref",
        ref: refName,
        timeoutMs: 15_000,
      }
    );
    const commitSha = resolved.stdout.trim();
    if (!resolved.ok || !/^[0-9a-f]{40,64}$/i.test(commitSha)) {
      throw new Error(
        `cannot resolve git ref '${ref}': ${
          resolved.stderr.trim() || resolved.error || "not a commit"
        }`
      );
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `maven-verify-${commitSha.slice(0, 12)}-`));
    const dir = path.join(tmp, "repo");
    const previousContext = this.telemetryContext;
    this.telemetryContext = { ref: refName, commitSha };
    let added = false;
    try {
      const add = this.runTool(
        "git",
        ["worktree", "add", "--detach", dir, commitSha],
        {
          cwd: this.repoRoot,
          label: "git-worktree-add",
          ref: refName,
          commitSha,
          timeoutMs: 30_000,
        }
      );
      if (!add.ok) {
        throw new Error(
          `git worktree add failed for ${commitSha}: ${add.stderr.trim() || add.error || "unknown error"}`
        );
      }
      added = true;
      this.executionEnv?.registerWorkspace(dir);
      if (fs.existsSync(path.join(dir, ".gitmodules"))) {
        const submodules = this.runTool("git", [...SAFE_SUBMODULE_UPDATE_ARGS], {
          cwd: dir,
          label: "git-submodules",
          ref: refName,
          commitSha,
          timeoutMs: 180_000,
        });
        this.recordDiagnostic(refName, {
          code: submodules.ok ? "SUBMODULES_INITIALIZED" : "SUBMODULES_INIT_FAILED",
          stage: "git",
          severity: submodules.ok ? "info" : "error",
          message: submodules.ok
            ? "Git submodules initialized in temporary worktree"
            : `Git submodule initialization failed: ${(submodules.error ?? submodules.stderr.trim()) || "unknown error"}`,
          ref: refName,
        });
      }
      const projectDir = path.resolve(dir, this.projectSubpath);
      if (this.setupCommand && this.setupCommand.length > 0) {
        const setup = this.runTool(this.setupCommand[0], this.setupCommand.slice(1), {
          cwd: projectDir,
          label: "setup",
          ref: refName,
          commitSha,
          timeoutMs: 120_000,
        });
        if (!setup.ok) {
          this.recordDiagnostic(refName, {
            code: "JAVA_SETUP_FAILED",
            stage: "setup",
            severity: "error",
            message: setup.error ?? setup.stderr.trim() ?? "configured Java setup command failed",
            ref: refName,
          });
        }
      }
      return await fn({ projectDir, commitSha });
    } finally {
      this.telemetryContext = previousContext;
      if (added) {
        this.runTool(
          "git",
          ["worktree", "remove", "--force", dir],
          {
            cwd: this.repoRoot,
            label: "git-worktree-remove",
            ref: refName,
            commitSha,
            timeoutMs: 30_000,
          }
        );
      }
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
      } catch {
        // Best-effort removal; git worktree prune below reconciles metadata.
      }
      this.runTool("git", ["worktree", "prune"], {
        cwd: this.repoRoot,
        label: "git-worktree-prune",
        ref: refName,
        commitSha,
        timeoutMs: 15_000,
      });
    }
  }

  private mavenCommand(projectDir: string): string {
    const wrapperName = process.platform === "win32" ? "mvnw.cmd" : "mvnw";
    let dir = path.resolve(projectDir);
    for (let depth = 0; depth < 8; depth++) {
      if (fs.existsSync(path.join(dir, wrapperName))) {
        const relative = path
          .relative(projectDir, path.join(dir, wrapperName))
          .split(path.sep)
          .join("/");
        if (process.platform === "win32") return relative;
        return relative.includes("/") ? relative : `./${relative}`;
      }
      if (fs.existsSync(path.join(dir, ".git"))) break;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return "mvn";
  }

  private runConfiguredCommand(
    projectDir: string,
    argv: string[],
    label: string
  ): boolean {
    if (argv.length === 0) return true;
    return this.runTool(argv[0], argv.slice(1), {
      cwd: projectDir,
      label,
      timeoutMs: 600_000,
    }).ok;
  }

  private mvn(projectDir: string, args: string[]): boolean {
    const result = this.runTool(
      this.mavenCommand(projectDir),
      ["-f", path.join(projectDir, "pom.xml"), ...args, "-q"],
      {
        cwd: projectDir,
        label: "mvn",
        timeoutMs: 600_000,
      }
    );
    return result.ok;
  }

  private runMvn(projectDir: string, extraArgs: string[]): boolean {
    const scope = this.modules?.length ? ["-pl", this.modules.join(","), "-am"] : [];
    const filter = this.testFilter
      ? [`-Dtest=${this.testFilter}`, "-Dsurefire.failIfNoSpecifiedTests=false"]
      : [];
    return this.mvn(projectDir, [...scope, ...filter, ...extraArgs]);
  }

  /**
   * Runs tests for a project. Reactors use two phases: install upstream modules
   * with -DskipTests, then test only the selected modules. Running `-am test` would
   * execute every dependency module's suite and make verification impractical.
   */
  private runTests(projectDir: string): {
    buildOk: boolean;
    mvnOk: boolean;
    reports: SurefireClassResult[];
  } {
    if (this.configuredBuildCommand !== undefined || this.configuredTestCommand !== undefined) {
      const buildOk =
        this.configuredBuildCommand === undefined
          ? true
          : this.runConfiguredCommand(
              projectDir,
              this.configuredBuildCommand,
              "mvn-configured-build"
            );
      if (!buildOk) return { buildOk: false, mvnOk: false, reports: [] };
      if (this.configuredTestCommand !== undefined) {
        const mvnOk = this.runConfiguredCommand(
          projectDir,
          this.configuredTestCommand,
          "mvn-configured-test"
        );
        const reports = parseSurefire(projectDir);
        return { buildOk: buildOk && (mvnOk || reports.length > 0), mvnOk, reports };
      }
    }

    const layout = detectLayout(projectDir);
    const scoped =
      layout.multiModule && this.modules && this.modules.length > 0
        ? this.modules.join(",")
        : null;

    if (!scoped) {
      const mvnOk = this.runMvn(projectDir, ["test"]);
      const reports = parseSurefire(projectDir);
      // A test failure leaves Surefire reports behind; a compile failure does not.
      return { buildOk: mvnOk || reports.length > 0, mvnOk, reports };
    }

    const filter = this.testFilter
      ? [`-Dtest=${this.testFilter}`, "-Dsurefire.failIfNoSpecifiedTests=false"]
      : [];

    const installOk = this.mvn(projectDir, [
      "-pl",
      scoped,
      "-am",
      "-DskipTests",
      "install",
    ]);
    if (!installOk) {
      return { buildOk: false, mvnOk: false, reports: [] };
    }

    const mvnOk = this.mvn(projectDir, ["-pl", scoped, ...filter, "test"]);
    return { buildOk: true, mvnOk, reports: parseSurefire(projectDir) };
  }

  private buildRuntimeClasspath(projectDir: string, mainClass?: string): string {
    const layout = detectLayout(projectDir);
    if (!layout.multiModule) {
      const cpFile = path.join(projectDir, "target", "classpath.txt");
      this.runMvn(projectDir, ["dependency:build-classpath", `-Dmdep.outputFile=${cpFile}`]);
      const deps = fs.readFileSync(cpFile, "utf8").trim();
      return `${path.join(projectDir, "target", "classes")}:${deps}`;
    }

    const classDirs = moduleDirs(layout, this.modules)
      .map((dir) => path.join(dir, "target", "classes"))
      .filter((dir) => fs.existsSync(dir));
    const classRel = mainClass ? `${mainClass.replace(/\./g, "/")}.class` : null;
    const bootDir =
      (classRel && classDirs.find((dir) => fs.existsSync(path.join(dir, classRel)))) ||
      classDirs[0];
    if (!bootDir) return classDirs.join(":");

    const moduleDir = path.dirname(path.dirname(bootDir));
    this.runMvn(projectDir, [
      "dependency:build-classpath",
      "-Dmdep.outputFile=target/classpath.txt",
    ]);
    const cpFile = path.join(moduleDir, "target", "classpath.txt");
    const deps = fs.existsSync(cpFile) ? fs.readFileSync(cpFile, "utf8").trim() : "";
    return `${classDirs.join(":")}${deps ? ":" + deps : ""}`;
  }

  private writeTestSource(projectDir: string, className: string, source: string): void {
    const packageMatch = /^package\s+([\w.]+);/m.exec(source);
    const packagePath = packageMatch ? packageMatch[1].split(".").join(path.sep) : "";
    const dir = path.join(projectDir, "src", "test", "java", packagePath);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${className}.java`), source, "utf8");
  }

  private async bootAndProbe(
    projectDir: string,
    mainClass: string,
    port: number,
    routes: DiscoveredRoute[],
    springBoot: boolean,
    goldenStatuses?: Map<string, number>
  ): Promise<{ booted: boolean; results: HttpCheckResult[]; statuses: Map<string, number> }> {
    const results: HttpCheckResult[] = [];
    const statuses = new Map<string, number>();
    if (routes.length === 0) return { booted: true, results, statuses };
    const serviceStartedAt = new Date().toISOString();
    const serviceStartedMs = Date.now();

    const classpath = this.buildRuntimeClasspath(projectDir, mainClass);
    const launchArgs = springBoot
      ? [
          "-cp",
          classpath,
          mainClass,
          `--server.port=${port}`,
          "--spring.main.banner-mode=off",
          "--spring.docker.compose.enabled=false",
        ]
      : ["-cp", classpath, mainClass, String(port)];
    const docker = this.executionEnv?.mode === "docker" ? this.executionEnv : undefined;
    const jvm = docker
      ? undefined
      : spawn("java", launchArgs, {
          env: buildSafeEnv(),
          stdio: ["ignore", "pipe", "pipe"],
        });

    let stderrTail = "";
    jvm?.stderr.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1500);
    });

    const baseUrl = `http://127.0.0.1:${port}`;
    const service = docker
      ? docker.startService("java", launchArgs, {
          cwd: projectDir,
          label: "java-service",
          ref: this.telemetryContext?.ref,
          commitSha: this.telemetryContext?.commitSha,
        })
      : undefined;
    try {
      const readyTimeoutMs = springBoot ? 45_000 : 10_000;
      const deadline = Date.now() + readyTimeoutMs;
      let ready = false;
      while (Date.now() < deadline) {
        if (service?.hasExited) break;
        try {
          if (service && docker) {
            const response = await docker.httpRequest({
              method: "GET",
              url: `${baseUrl}/`,
              timeoutMs: 1500,
              service,
            });
            if (response.status !== null) {
              ready = true;
              break;
            }
          } else {
            await fetch(`${baseUrl}/`);
            ready = true;
            break;
          }
        } catch {
          // retry until deadline
        }
        await sleep(service ? 150 : 150);
      }
      if (service && !ready && service.hasExited) {
        stderrTail = (service.stderr() || service.stdout() || stderrTail).slice(-1500);
      }

      if (!ready) {
        results.push({
          name: "Service startup",
          endpoint: `JVM ${mainClass}`,
          status: 0,
          expectedStatus: 200,
          passed: false,
          errorMessage: `Service did not accept connections within ${readyTimeoutMs / 1000}s${
            stderrTail.trim()
              ? ` — ${stderrTail.trim().split("\n").pop()}`
              : ""
          }`,
        });
        return { booted: false, results, statuses };
      }

      for (const route of routes) {
        const key = `${route.httpMethod} ${route.path}`;
        const expected =
          goldenStatuses?.get(key) ?? 200;
        let status = 0;
        let bodySnippet = "";
        let bodySha256Value: string | undefined;
        const probeStartedMs = Date.now();
        try {
          const headers: Record<string, string> = {};
          let body: string | undefined;
          if (route.formParams) {
            body = new URLSearchParams(route.formParams).toString();
            headers["Content-Type"] = route.contentType ?? "application/x-www-form-urlencoded";
          } else if (route.inputJson) {
            body = route.inputJson;
            headers["Content-Type"] = route.contentType ?? "application/json";
          }

          if (service && docker) {
            const observed = await docker.httpRequest({
              method: route.httpMethod,
              url: `${baseUrl}${route.path}`,
              headers: Object.keys(headers).length > 0 ? headers : undefined,
              body,
              timeoutMs: PROBE_TIMEOUT_MS,
              service,
            });
            if (observed.status === null) throw new Error(observed.error ?? "probe failed");
            status = observed.status;
            bodySha256Value = sha256(observed.body);
            bodySnippet = observed.body.slice(0, 300);
          } else {
            const res = await fetch(`${baseUrl}${route.path}`, {
              method: route.httpMethod,
              headers: Object.keys(headers).length > 0 ? headers : undefined,
              body,
            });
            status = res.status;
            const responseBody = await res.text();
            bodySha256Value = sha256(responseBody);
            bodySnippet = responseBody.slice(0, 300);
          }
        } catch (err) {
          bodySnippet = err instanceof Error ? err.message : String(err);
        }

        statuses.set(key, status);
        const unchanged = status === expected;
        results.push({
          name: route.handlerMethod ?? route.path,
          endpoint: key,
          status,
          expectedStatus: expected,
          passed: unchanged,
          errorMessage: unchanged
            ? undefined
            : bodySnippet.replace(/\s+/g, " ").slice(0, 300),
          durationMs: Date.now() - probeStartedMs,
          bodySha256: bodySha256Value,
        });
      }

      return { booted: true, results, statuses };
    } finally {
      if (service) {
        await service.stop();
      } else if (jvm) {
        jvm.kill("SIGKILL");
        this.telemetry?.onCommand({
          label: "java-service",
          ref: this.telemetryContext?.ref,
          commitSha: this.telemetryContext?.commitSha,
          command: "java",
          args: launchArgs,
          cwd: projectDir,
          startedAt: serviceStartedAt,
          endedAt: new Date().toISOString(),
          durationMs: Date.now() - serviceStartedMs,
          exitCode: jvm.exitCode,
          signal: "SIGKILL",
          timedOut: false,
          stdout: "",
          stderr: stderrTail,
          longRunning: true,
        });
      }
    }
  }

  async inspect(ref: string): Promise<{ graph: MavenNode[]; analysis: SourceAnalysis }> {
    return this.withWorktree(ref, ({ projectDir }) => ({
      graph: this.tryResolveGraph(projectDir, this.refLabels.get(ref)),
      analysis: this.analyzeProject(projectDir, { packages: [], simpleClassNames: [] }),
    }));
  }

  async runExistingTests(ref: string): Promise<TestSummary> {
    return this.withWorktree(ref, ({ projectDir }) => {
      const { reports } = this.runTests(projectDir);
      return summarize(reports.filter((r) => !r.className.includes("GeneratedUpgrade")));
    });
  }

  async getGraph(ref: string): Promise<MavenNode[]> {
    return this.withWorktree(ref, ({ projectDir }) =>
      this.tryResolveGraph(projectDir, this.refLabels.get(ref))
    );
  }

  async probeBaseline(
    ref: string,
    analysis: SourceAnalysis,
    probeRoutes: DiscoveredRoute[]
  ): Promise<BaselineProbe> {
    return this.withWorktree(ref, async ({ projectDir }) => {
      const { buildOk, reports: allReports } = this.runTests(projectDir);
      const existing = summarize(
        allReports.filter((r) => !r.className.includes("GeneratedUpgrade"))
      );

      const canGenerate = !detectLayout(projectDir).multiModule;
      const generatable =
        buildOk && canGenerate ? analysis.uncoveredCallSites.filter((s) => s.generatable) : [];
      const goldens: GoldenValue[] = [];
      let probePassed = true;
      let probeFailureText: string | null = null;

      if (generatable.length > 0) {
        for (const site of generatable) {
          const probe = generateProbeTest(site);
          this.writeTestSource(projectDir, probe.className, probe.source);
        }

        this.runMvn(projectDir, [
          "test",
          "-Dtest=GeneratedUpgradeProbe_*",
          "-Dsurefire.failIfNoSpecifiedTests=false",
        ]);

        const probeResults = parseSurefire(projectDir).filter((r) =>
          r.className.includes("GeneratedUpgradeProbe_")
        );
        const probeSummary = summarize(probeResults);
        probePassed = probeSummary.failed === 0;
        probeFailureText = probeSummary.failureText;

        const probeDir = path.join(projectDir, "target", "upgrade-probe");
        if (fs.existsSync(probeDir)) {
          for (const site of generatable) {
            const file = path.join(probeDir, `${site.methodName}.txt`);
            if (fs.existsSync(file)) {
              goldens.push({
                methodName: site.methodName,
                value: fs.readFileSync(file, "utf8"),
              });
            }
          }
        }
      }

      const httpProbe =
        !this.runtimeRunner && buildOk && analysis.mainClass && probeRoutes.length > 0
          ? await this.bootAndProbe(
              projectDir,
              analysis.mainClass,
              18081,
              probeRoutes,
              analysis.stats.springBoot
            )
          : { booted: true, results: [], statuses: new Map<string, number>() };

      return {
        buildOk,
        existing,
        probePassed,
        probeFailureText,
        goldens,
        httpGoldens: httpProbe.statuses,
      };
    });
  }

  async verifyRef(
    ref: string,
    analysis: SourceAnalysis,
    probe: BaselineProbe,
    port: number,
    probeRoutes: DiscoveredRoute[]
  ): Promise<RefVerifyResult> {
    return this.withWorktree(ref, async ({ projectDir, commitSha }) => {
      const graph = this.tryResolveGraph(projectDir, this.refLabels.get(ref));

      const canGenerate = !detectLayout(projectDir).multiModule;
      const goldenByMethod = new Map(probe.goldens.map((g) => [g.methodName, g.value]));
      for (const site of canGenerate ? analysis.uncoveredCallSites : []) {
        if (!site.generatable) continue;
        const golden = goldenByMethod.get(site.methodName);
        if (golden === undefined) continue;
        const test = generateRegressionTest(site, golden);
        this.writeTestSource(projectDir, test.className, test.source);
      }

      const { buildOk, reports: allResults } = this.runTests(projectDir);
      const existing = summarize(
        allResults.filter((r) => !r.className.includes("GeneratedUpgrade"))
      );
      const generatedResults = allResults.filter((r) =>
        r.className.includes("GeneratedUpgradeRegression_")
      );

      const http =
        !this.runtimeRunner && buildOk && analysis.mainClass && probeRoutes.length > 0
          ? (
              await this.bootAndProbe(
                projectDir,
                analysis.mainClass,
                port,
                probeRoutes,
                analysis.stats.springBoot,
                probe.httpGoldens
              )
            ).results
          : [];

      const refName = this.refLabels.get(ref) ?? "baseline";
      const runtime = this.runtimeRunner
        ? buildOk
          ? await this.runtimeRunner({
              refName,
              projectDir,
              commitSha,
              gitRef: ref,
              probeRoutes,
            })
          : {
              available: false,
              started: false,
              probes: [],
              limitation: "runtime probes skipped because the Maven build failed",
            }
        : undefined;

      return {
        gitRef: ref,
        commitSha,
        buildOk,
        existing,
        generated:
          generatedResults.length > 0 ? summarize(generatedResults) : null,
        http,
        dependencyGraph: graph,
        ...(runtime ? { runtime } : {}),
        diagnostics: this.diagnosticsByRef.get(refName) ?? [],
      };
    });
  }

  private analyzeProject(projectDir: string, namespaces: NamespaceIndex): SourceAnalysis {
    const layout = detectLayout(projectDir);
    if (!layout.multiModule) return analyzeJavaSources(projectDir, namespaces);
    const dirs = moduleDirs(layout, this.modules).filter((dir) =>
      fs.existsSync(path.join(dir, "src", "main", "java"))
    );
    if (dirs.length === 0) return analyzeJavaSources(projectDir, namespaces);
    const analyses = dirs.map((dir) => analyzeJavaSources(dir, namespaces));
    return {
      mainClass: analyses.find((a) => a.mainClass)?.mainClass ?? null,
      callSites: analyses.flatMap((a) => a.callSites),
      uncoveredCallSites: analyses.flatMap((a) => a.uncoveredCallSites),
      routes: analyses.flatMap((a) => a.routes),
      uncoveredRoutes: analyses.flatMap((a) => a.uncoveredRoutes),
      stats: analyses.reduce<SourceAnalysis["stats"]>(
        (acc, a) => ({
          mainJavaFiles: acc.mainJavaFiles + a.stats.mainJavaFiles,
          testJavaFiles: acc.testJavaFiles + a.stats.testJavaFiles,
          classes: acc.classes + a.stats.classes,
          methods: acc.methods + a.stats.methods,
          httpRoutes: acc.httpRoutes + a.stats.httpRoutes,
          existingTests: acc.existingTests + a.stats.existingTests,
          springBoot: acc.springBoot || a.stats.springBoot,
        }),
        {
          mainJavaFiles: 0,
          testJavaFiles: 0,
          classes: 0,
          methods: 0,
          httpRoutes: 0,
          existingTests: 0,
          springBoot: false,
        }
      ),
    };
  }

  private deriveProjectRequests(projectDir: string) {
    const layout = detectLayout(projectDir);
    const dirs = layout.multiModule ? moduleDirs(layout, this.modules) : [projectDir];
    return dirs.flatMap((dir) => deriveRequestsFromTests(dir));
  }

  private buildBytecodeGraph(projectDir: string) {
    const layout = detectLayout(projectDir);
    const dirs = layout.multiModule ? moduleDirs(layout, this.modules) : [projectDir];
    const classDirs = dirs
      .map((dir) => path.join(dir, "target", "classes"))
      .filter((dir) => fs.existsSync(dir));
    return buildSpringGraph(indexBytecode(classDirs));
  }

  private springProbeRoutes(reachability: RouteReachability[]): DiscoveredRoute[] {
    return reachability
      .filter((r) => r.probe !== null)
      .map((r) => ({
        path: r.probe!.path,
        httpMethod: r.probe!.httpMethod,
        handlerMethod: r.route.methodName,
        inputJson: r.probe!.jsonBody ?? null,
        formParams: r.probe!.formParams,
        contentType: r.probe!.contentType,
        filePath: r.route.controller,
      }));
  }

  private mergeProbeRoutes(
    analysis: SourceAnalysis,
    reachability: RouteReachability[]
  ): DiscoveredRoute[] {
    const merged = new Map<string, DiscoveredRoute>();
    for (const route of analysis.uncoveredRoutes) {
      // Never send a bodyless non-GET request: without a derived body the route is unverified.
      if (route.httpMethod !== "GET" && route.inputJson === null && !route.formParams) continue;
      merged.set(`${route.httpMethod} ${route.path}`, route);
    }
    for (const route of this.springProbeRoutes(reachability)) {
      const key = `${route.httpMethod} ${route.path}`;
      if (!merged.has(key)) merged.set(key, route);
    }
    // Probe safe parameterless GET routes even when the changed dependency has no
    // application-code references (for example a test-scoped dependency upgrade).
    // This still proves the application boots and basic routes respond.
    for (const route of analysis.routes) {
      if (route.httpMethod !== "GET") continue;
      if (!route.path.startsWith("/") || /[:*{<]/.test(route.path)) continue;
      const key = `${route.httpMethod} ${route.path}`;
      if (!merged.has(key)) merged.set(key, route);
    }
    return Array.from(merged.values());
  }

  private collectChangedJars(impact: UpgradeImpactReport): string[] {
    const coords = new Set<string>();
    for (const change of impact.changes) {
      coords.add(`${change.groupId}:${change.artifactId}:${change.newVersion}`);
      if (change.parentDirectArtifact) coords.add(change.parentDirectArtifact);
    }
    const jars: string[] = [];
    for (const coord of coords) {
      const jar = this.adapter.jarPathForCoord(coord);
      if (jar) jars.push(jar);
    }
    return jars;
  }

  private async runNode(
    base: string,
    candidate: string,
    remediated?: string
  ): Promise<RunSummary> {
    const runRef = (ref: string): Promise<RefVerifyResult> =>
      this.withWorktree(ref, ({ projectDir, commitSha }) => {
        const result = installAndTest(projectDir);
        return {
          gitRef: ref,
          commitSha,
          buildOk: result.buildOk,
          existing: result.tests,
          generated: null,
          http: [],
          dependencyGraph: [],
        };
      });

    const baseline = await runRef(base);
    const candidateResult = await runRef(candidate);
    const remediatedResult = remediated ? await runRef(remediated) : undefined;

    const packageJsonPath = this.projectSubpath === "." ? "package.json" : `${this.projectSubpath}/package.json`;
    const readAtRef = (ref: string) => {
      try {
        const shown = this.runTool(
          "git",
          ["show", `${ref}:${packageJsonPath}`],
          {
            cwd: this.repoRoot,
            label: "git-show-package-json",
            timeoutMs: 15_000,
          }
        );
        if (!shown.ok) return null;
        return JSON.parse(shown.stdout) as Record<string, unknown>;
      } catch {
        return null;
      }
    };

    const nodeChanges = diffNodeDependencies(readAtRef(base), readAtRef(candidate));
    const impact: UpgradeImpactReport = {
      changes: nodeChanges.map((change) => ({
        groupId: "npm",
        artifactId: change.name,
        oldVersion: change.from,
        newVersion: change.to,
        isTransitive: false,
        parentDirectArtifact: null,
      })),
      bytecodeLinkageIssues: [],
    };

    const emptyAnalysis: SourceAnalysis = {
      mainClass: null,
      callSites: [],
      uncoveredCallSites: [],
      routes: [],
      uncoveredRoutes: [],
      stats: {
        mainJavaFiles: 0,
        testJavaFiles: 0,
        classes: 0,
        methods: 0,
        httpRoutes: 0,
        existingTests: 0,
        springBoot: false,
      },
    };

    return {
      ecosystem: "node",
      probeRoutes: [],
      impact,
      analysis: emptyAnalysis,
      namespaces: { packages: [], simpleClassNames: [] },
      reachability: [],
      changedCoverage: {
        referencingMethods: 0,
        coveredReferencingMethods: 0,
        referencingClasses: 0,
      },
      coverage: {
        ok: false,
        covered: new Set<string>(),
        coveredMethodCount: 0,
        classCount: 0,
        note: "Node project: test-level verification",
      },
      probe: {
        buildOk: baseline.buildOk,
        existing: baseline.existing,
        probePassed: true,
        probeFailureText: null,
        goldens: [],
        httpGoldens: new Map<string, number>(),
      },
      baseline,
      candidate: candidateResult,
      remediated: remediatedResult,
    };
  }

  async run(
    base: string,
    candidate: string,
    remediated?: string
  ): Promise<RunSummary> {
    this.refLabels = new Map<string, RefName>([
      [base, "baseline"],
      [candidate, "candidate"],
    ]);
    if (remediated) this.refLabels.set(remediated, "remediated");
    const nodeProject = await this.withWorktree(base, ({ projectDir }) =>
      isNodeProject(projectDir)
    );
    if (nodeProject) return this.runNode(base, candidate, remediated);
    const baseGraph = await this.getGraph(base);
    const candGraph = await this.getGraph(candidate);
    const impact = this.adapter.analyzeUpgradeImpact(baseGraph, candGraph, {
      skipLinkage: this.skipLinkage,
    });
    const pomChanges = await this.withWorktree(base, async ({ projectDir: baseProjectDir }) =>
      this.withWorktree(candidate, ({ projectDir: candProjectDir }) =>
        diffMavenPomDeclarations(baseProjectDir, candProjectDir)
      )
    );
    for (const pomChange of pomChanges) {
      const duplicate = impact.changes.some(
        (change) =>
          change.groupId === pomChange.groupId &&
          change.artifactId === pomChange.artifactId &&
          change.oldVersion === pomChange.from &&
          change.newVersion === pomChange.to
      );
      if (duplicate) continue;
      impact.changes.push({
        groupId: pomChange.groupId,
        artifactId: pomChange.artifactId,
        oldVersion: pomChange.from,
        newVersion: pomChange.to,
        isTransitive: pomChange.kind !== "parent",
        parentDirectArtifact: pomChange.kind === "parent" ? "parent-pom" : null,
      });
    }

    let changedJars = this.collectChangedJars(impact);
    if (impact.changes.length > 0 && changedJars.length === 0) {
      await this.withWorktree(base, ({ projectDir }) => {
        this.runMvn(projectDir, ["dependency:resolve"]);
      });
      changedJars = this.collectChangedJars(impact);
    }
    const namespaces = extractNamespaces(changedJars);
    const baselineScan = await this.withWorktree(base, ({ projectDir }) => ({
      analysis: this.analyzeProject(projectDir, namespaces),
      requests: this.deriveProjectRequests(projectDir),
    }));
    const analysis = baselineScan.analysis;

    const bytecodeGraph = await this.withWorktree(base, ({ projectDir }) => {
      this.runMvn(projectDir, ["test-compile"]);
      return this.buildBytecodeGraph(projectDir);
    });

    const coverage = await this.withWorktree(base, ({ projectDir }) => {
      if (detectLayout(projectDir).multiModule) {
        return {
          ok: false,
          covered: new Set<string>(),
          coveredMethodCount: 0,
          classCount: 0,
          note: "multi-module coverage is not aggregated",
        };
      }
      return runJacoco(projectDir, (args) => this.runMvn(projectDir, args));
    });

    const reachability = analyzeReachability(
      bytecodeGraph,
      namespaces.packages,
      coverage.covered,
      baselineScan.requests
    );
    const changedCoverage = analyzeChangedCoverage(
      bytecodeGraph,
      namespaces.packages,
      coverage.covered
    );

    const probeRoutes = this.mergeProbeRoutes(analysis, reachability);
    const probe = await this.probeBaseline(base, analysis, probeRoutes);
    const baseline = await this.verifyRef(base, analysis, probe, 18082, probeRoutes);
    const candidateResult = await this.verifyRef(candidate, analysis, probe, 18083, probeRoutes);
    const remediatedResult = remediated
      ? await this.verifyRef(remediated, analysis, probe, 18084, probeRoutes)
      : undefined;

    return {
      ecosystem: "maven",
      probeRoutes,
      impact,
      analysis,
      namespaces,
      reachability,
      changedCoverage,
      coverage,
      probe,
      baseline,
      candidate: candidateResult,
      remediated: remediatedResult,
      diagnostics: [...this.globalDiagnostics, ...Array.from(this.diagnosticsByRef.values()).flat()],
    };
  }
}

export type { CallSite, DiscoveredRoute, SourceAnalysis };
