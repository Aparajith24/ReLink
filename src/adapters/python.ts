import fs from "node:fs";
import path from "node:path";
import type {
  AdapterContext,
  Capability,
  CheckOutcome,
  DependencyChange,
  NormalizedConfig,
  ProbeExecution,
  RefRun,
  TestFailure,
  TestOutcome,
} from "../core/types.js";
import { outcomeStatusFromExit } from "../core/policy.js";
import { runRuntimeProbes } from "../core/runtime.js";
import { derivePythonProbes } from "./probes.js";

interface PythonDependency {
  name: string;
  version: string;
  source: string;
}

function readRequirements(file: string): PythonDependency[] {
  if (!fs.existsSync(file)) return [];
  const deps: PythonDependency[] = [];
  for (const rawLine of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line || line.startsWith("-")) continue;
    const match = /^([A-Za-z0-9_.-]+)(?:\[[^\]]*\])?\s*==\s*([^\s;]+)/.exec(line);
    if (!match) continue;
    deps.push({
      name: match[1].toLowerCase().replace(/[_.]+/g, "-"),
      version: match[2].trim(),
      source: path.basename(file),
    });
  }
  return deps;
}

function quotedDependencyVersions(block: string): Array<{ name: string; version: string }> {
  const deps: Array<{ name: string; version: string }> = [];
  const stringRegex = /["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = stringRegex.exec(block)) !== null) {
    const spec = match[1].trim();
    const parsed = /^([A-Za-z0-9_.-]+)(?:\[[^\]]*\])?\s*==\s*([^\s;]+)/.exec(spec);
    if (!parsed) continue;
    deps.push({
      name: parsed[1].toLowerCase().replace(/[_.]+/g, "-"),
      version: parsed[2].trim(),
    });
  }
  return deps;
}

function readPyprojectDeps(file: string): PythonDependency[] {
  if (!fs.existsSync(file)) return [];
  const source = fs.readFileSync(file, "utf8");
  const deps: PythonDependency[] = [];
  const projectDeps = /dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(source);
  if (projectDeps) {
    for (const dep of quotedDependencyVersions(projectDeps[1])) {
      deps.push({ ...dep, source: "pyproject.toml" });
    }
  }
  const poetryStart = source.search(/\[tool\.poetry\.dependencies\]/);
  if (poetryStart !== -1) {
    const rest = source.slice(poetryStart);
    const nextTable = rest.slice(1).search(/^\s*\[/m);
    const block = nextTable === -1 ? rest : rest.slice(0, nextTable + 1);
    const lineRegex = /^\s*([A-Za-z0-9_.-]+)\s*=\s*["']\^?([^"']+)["']/gm;
    let match: RegExpExecArray | null;
    while ((match = lineRegex.exec(block)) !== null) {
      if (match[1].toLowerCase() === "python") continue;
      deps.push({
        name: match[1].toLowerCase().replace(/[_.]+/g, "-"),
        version: match[2].trim(),
        source: "pyproject.toml",
      });
    }
  }
  return deps;
}

function collectPythonDependencies(projectDir: string): Map<string, PythonDependency> {
  const deps = new Map<string, PythonDependency>();
  for (const name of [
    "requirements.txt",
    "requirements-dev.txt",
    "requirements-test.txt",
  ]) {
    for (const dep of readRequirements(path.join(projectDir, name))) {
      deps.set(dep.name, dep);
    }
  }
  for (const dep of readPyprojectDeps(path.join(projectDir, "pyproject.toml"))) {
    deps.set(dep.name, dep);
  }
  return deps;
}

function hasPythonTestFiles(projectDir: string): boolean {
  const candidates = ["tests", "test"];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(projectDir, dir))) return true;
  }
  const stack = [projectDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (["node_modules", ".git", ".venv", "venv", "__pycache__"].includes(entry.name)) continue;
        stack.push(path.join(dir, entry.name));
      } else if (/^test_.*\.py$/.test(entry.name) || /_test\.py$/.test(entry.name)) {
        return true;
      }
    }
  }
  return false;
}

function chooseTestRunner(
  projectDir: string,
  configured: NormalizedConfig["python"]["testRunner"]
): "pytest" | "unittest" {
  if (configured !== "auto") return configured;
  const pytestMarkers =
    fs.existsSync(path.join(projectDir, "pytest.ini")) ||
    fs.existsSync(path.join(projectDir, "conftest.py")) ||
    fs.existsSync(path.join(projectDir, "tox.ini"));
  const pyproject = path.join(projectDir, "pyproject.toml");
  if (fs.existsSync(pyproject) && /\bpytest\b/i.test(fs.readFileSync(pyproject, "utf8"))) {
    return "pytest";
  }
  return pytestMarkers ? "pytest" : "unittest";
}

function defaultTestCommand(
  python: string,
  runner: "pytest" | "unittest"
): string[] {
  return runner === "pytest"
    ? [python, "-m", "pytest", "-q"]
    : [python, "-m", "unittest", "discover", "-v"];
}

interface ParsedPythonTests {
  parser: "pytest" | "unittest" | "unknown";
  total: number;
  passed: number;
  failed: number;
  failures: TestFailure[];
  failureText: string | null;
  noTestsCollected: boolean;
}

function parsePytestOutput(output: string): ParsedPythonTests {
  const failures: TestFailure[] = [];
  const seen = new Set<string>();
  const failureLines = output.split(/\r?\n/).filter((line) => /^FAILED\s+/.test(line.trim()) || /^ERROR\s+/.test(line.trim()));
  for (const line of failureLines) {
    const match = /^(FAILED|ERROR)\s+([^\s]+)(?:\s+-\s+(.*))?$/.exec(line.trim());
    if (!match) continue;
    if (seen.has(match[2])) continue;
    seen.add(match[2]);
    failures.push({ name: match[2], message: match[3]?.slice(0, 300) });
  }
  const passed = /(\d+)\s+passed/.exec(output)?.[1];
  const failed = /(\d+)\s+failed/.exec(output)?.[1];
  const errors = /(\d+)\s+errors?/.exec(output)?.[1];
  const skipped = /(\d+)\s+skipped/.exec(output)?.[1];
  const xfailed = /(\d+)\s+xfailed/.exec(output)?.[1];
  const noTests = /no tests ran/i.test(output) || /collected 0 items/i.test(output);
  if (passed !== undefined || failed !== undefined || errors !== undefined || skipped !== undefined || xfailed !== undefined) {
    const passedCount = Number(passed ?? "0");
    const failCount = Number(failed ?? "0") + Number(errors ?? "0");
    const total = passedCount + failCount + Number(skipped ?? "0") + Number(xfailed ?? "0");
    const failureText =
      failureLines[0]?.trim().slice(0, 400) ??
      /^E\s+.+$/m.exec(output)?.[0]?.trim().slice(0, 400) ??
      null;
    return {
      parser: "pytest",
      total,
      passed: passedCount,
      failed: failCount,
      failures,
      failureText,
      noTestsCollected: noTests || total === 0,
    };
  }
  const firstFailure = /^E\s+.+$/m.exec(output)?.[0]?.trim().slice(0, 400) ?? null;
  return {
    parser: "unknown",
    total: 0,
    passed: 0,
    failed: 0,
    failures,
    failureText: failureLines[0]?.trim().slice(0, 400) ?? firstFailure,
    noTestsCollected: false,
  };
}

function parseUnittestOutput(output: string): ParsedPythonTests {
  const failures: TestFailure[] = [];
  const seen = new Set<string>();
  const failureBlocks = output.split(/\r?\n/).filter((line) => /^(FAIL|ERROR):\s+/.test(line.trim()));
  for (const line of failureBlocks) {
    const match = /^(FAIL|ERROR):\s+(\S+)/.exec(line.trim());
    if (!match || seen.has(match[2])) continue;
    seen.add(match[2]);
    failures.push({ name: match[2] });
  }
  const ran = /Ran\s+(\d+)\s+tests?/i.exec(output);
  if (!ran) {
    const firstError = output.split(/\r?\n/).find((line) => /Error|Exception|Traceback/.test(line));
    return {
      parser: "unknown",
      total: 0,
      passed: 0,
      failed: 0,
      failures,
      failureText: failureBlocks[0]?.trim().slice(0, 400) ?? firstError?.trim().slice(0, 400) ?? null,
      noTestsCollected: false,
    };
  }
  const total = Number(ran[1]);
  const failedSummary = /FAILED\s*\(([^)]+)\)/.exec(output);
  let failed = 0;
  if (failedSummary) {
    const failuresMatch = /failures=(\d+)/.exec(failedSummary[1]);
    const errorsMatch = /errors=(\d+)/.exec(failedSummary[1]);
    failed = Number(failuresMatch?.[1] ?? "0") + Number(errorsMatch?.[1] ?? "0");
  }
  if (failed === 0 && failures.length > 0) failed = failures.length;
  const failureText = failureBlocks[0]?.trim().slice(0, 400) ?? null;
  return {
    parser: "unittest",
    total,
    passed: Math.max(0, total - failed),
    failed,
    failures,
    failureText,
    noTestsCollected: total === 0,
  };
}

function parsePythonTestOutput(
  command: string[],
  output: string,
  exitCode: number,
  explicit: boolean
): Omit<TestOutcome, "commandId"> {
  if (exitCode === 5) {
    return {
      status: "UNVERIFIED",
      total: 0,
      passed: 0,
      failed: 0,
      failures: [],
      failureText: null,
      skippedReason: "pytest reported no tests collected (exit code 5)",
    };
  }
  const joined = command.join(" ");
  const useUnittest = /\bunittest\b/.test(joined) || /\bRan\s+\d+\s+tests?/i.test(output);
  const parsed = useUnittest ? parseUnittestOutput(output) : parsePytestOutput(output);
  if (parsed.noTestsCollected) {
    return {
      status: "UNVERIFIED",
      total: parsed.total,
      passed: parsed.passed,
      failed: parsed.failed,
      failures: parsed.failures,
      failureText: parsed.failureText,
      skippedReason: "test command ran zero tests",
    };
  }
  if (parsed.failed > 0) {
    return {
      status: "FAIL",
      total: parsed.total,
      passed: parsed.passed,
      failed: parsed.failed,
      failures: parsed.failures,
      failureText: parsed.failureText,
    };
  }
  if (parsed.parser === "unknown") {
    if (explicit && exitCode === 0) {
      return {
        status: "PASS",
        total: 0,
        passed: 0,
        failed: 0,
        failures: [],
        failureText: null,
      };
    }
    return {
      status: "UNKNOWN",
      total: 0,
      passed: 0,
      failed: 0,
      failures: [],
      failureText: parsed.failureText ?? `test runner exited ${exitCode} without a parseable summary`,
    };
  }
  return {
    status: exitCode === 0 ? "PASS" : "FAIL",
    total: parsed.total,
    passed: parsed.passed,
    failed: parsed.failed,
    failures: parsed.failures,
    failureText: parsed.failureText,
  };
}

function pythonRuntimeCommand(
  projectDir: string,
  config: NormalizedConfig
): { command?: string[]; source?: string } {
  if (config.runtime.command && config.runtime.command.length > 0) {
    return { command: config.runtime.command, source: "config" };
  }
  for (const entry of ["app.py", "main.py"]) {
    if (fs.existsSync(path.join(projectDir, entry))) {
      return { command: [config.python.executable, entry], source: `project:${entry}` };
    }
  }
  return {};
}

export class PythonAdapter {
  readonly id = "python" as const;

  capabilities(): Capability[] {
    return ["dependency-diff", "build", "test", "runtime-probe"];
  }

  async diffDependencies(
    baselineDir: string,
    candidateDir: string,
    _config: NormalizedConfig
  ): Promise<DependencyChange[]> {
    const before = collectPythonDependencies(baselineDir);
    const after = collectPythonDependencies(candidateDir);
    const changes: DependencyChange[] = [];
    for (const [name, next] of after) {
      const previous = before.get(name);
      if (!previous) {
        changes.push({
          ecosystem: "python",
          name,
          from: "not declared",
          to: next.version,
          kind: `${next.source}:added`,
        });
      } else if (previous.version !== next.version) {
        changes.push({
          ecosystem: "python",
          name,
          from: previous.version,
          to: next.version,
          kind: next.source,
        });
      }
    }
    for (const [name, previous] of before) {
      if (!after.has(name)) {
        changes.push({
          ecosystem: "python",
          name,
          from: previous.version,
          to: "removed",
          kind: `${previous.source}:removed`,
        });
      }
    }
    return changes;
  }

  async verifyRef(ctx: AdapterContext): Promise<RefRun> {
    const { config, projectDir, env, refName, commitSha, gitRef } = ctx;
    const python = config.python.executable;
    const limitations: string[] = [
      env.mode === "docker"
        ? "Python verification runs project scripts in the configured Docker sandbox container"
        : "Python verification executes the configured interpreter/project scripts on the local host; no container sandbox (dev-only execution mode)",
      "Python support runs pytest/unittest and configured HTTP probes; Django/FastAPI/Flask are not deeply modeled yet",
    ];
    const checks: CheckOutcome[] = [];

    // Install: never silently install into the host interpreter. Requires explicit commands.install.
    let install: CheckOutcome | undefined;
    if (config.commands.install !== undefined) {
      if (config.commands.install.length === 0) {
        install = {
          id: "install",
          kind: "install",
          name: "dependency install",
          ref: refName,
          status: "UNVERIFIED",
          commandId: null,
          reason: "dependency install skipped by explicit empty commands.install",
        };
      } else {
        const run = await env.run(config.commands.install[0], config.commands.install.slice(1), {
          cwd: projectDir,
          label: "python-install",
          ref: refName,
          commitSha,
          timeoutMs: config.timeoutMs,
        });
        install = {
          id: "install",
          kind: "install",
          name: "dependency install",
          ref: refName,
          status: outcomeStatusFromExit(run.result.exitCode, run.result.timedOut),
          commandId: run.record.id,
          durationMs: run.result.durationMs,
          reason: run.result.ok ? undefined : run.result.error ?? "install command failed",
        };
      }
      checks.push(install);
    } else if (fs.existsSync(path.join(projectDir, "requirements.txt")) || fs.existsSync(path.join(projectDir, "pyproject.toml"))) {
      install = {
        id: "install",
        kind: "install",
        name: "dependency install",
        ref: refName,
        status: "UNVERIFIED",
        commandId: null,
        reason: "dependency declarations found but commands.install is not configured (no implicit host pip install)",
      };
    } else {
      install = {
        id: "install",
        kind: "install",
        name: "dependency install",
        ref: refName,
        status: "UNVERIFIED",
        commandId: null,
        reason: "no dependency declarations found; install was not needed",
      };
    }

    let setup: CheckOutcome | undefined;
    if (config.commands.setup !== undefined && config.commands.setup.length > 0) {
      const run = await env.run(config.commands.setup[0], config.commands.setup.slice(1), {
        cwd: projectDir,
        label: "python-setup",
        ref: refName,
        commitSha,
        timeoutMs: config.timeoutMs,
      });
      setup = {
        id: "setup",
        kind: "setup",
        name: "fixture/setup command",
        ref: refName,
        status: outcomeStatusFromExit(run.result.exitCode, run.result.timedOut),
        commandId: run.record.id,
        durationMs: run.result.durationMs,
        reason: run.result.ok ? undefined : run.result.error ?? "setup/fixture command failed",
      };
      checks.push(setup);
      if (!run.result.ok) limitations.push("configured setup/fixture command failed on this ref");
    }

    // Build/byte-compile check.
    let build: CheckOutcome;
    if (config.commands.build !== undefined) {
      if (config.commands.build.length === 0) {
        build = {
          id: "build",
          kind: "build",
          name: "build",
          ref: refName,
          status: "UNVERIFIED",
          commandId: null,
          reason: "build skipped by explicit empty commands.build",
        };
      } else {
        const run = await env.run(config.commands.build[0], config.commands.build.slice(1), {
          cwd: projectDir,
          label: "python-build",
          ref: refName,
          commitSha,
          timeoutMs: config.timeoutMs,
        });
        build = {
          id: "build",
          kind: "build",
          name: "build",
          ref: refName,
          status: outcomeStatusFromExit(run.result.exitCode, run.result.timedOut),
          commandId: run.record.id,
          durationMs: run.result.durationMs,
          reason: run.result.ok ? undefined : run.result.error ?? "build command failed",
        };
      }
    } else {
      const run = await env.run(python, ["-m", "compileall", "-q", "."], {
        cwd: projectDir,
        label: "python-build",
        ref: refName,
        commitSha,
        timeoutMs: config.timeoutMs,
      });
      build = {
        id: "build",
        kind: "build",
        name: "python byte-compile",
        ref: refName,
        status: outcomeStatusFromExit(run.result.exitCode, run.result.timedOut),
        commandId: run.record.id,
        durationMs: run.result.durationMs,
        reason: run.result.ok ? undefined : run.result.error ?? "compileall failed",
      };
    }
    checks.push(build);

    // Tests.
    let tests: TestOutcome;
    const hasTests = hasPythonTestFiles(projectDir);
    const runner = chooseTestRunner(projectDir, config.python.testRunner);
    const configuredTest = config.commands.test;
    if (configuredTest !== undefined && configuredTest.length === 0) {
      tests = {
        status: "UNVERIFIED",
        total: 0,
        passed: 0,
        failed: 0,
        failures: [],
        failureText: null,
        commandId: null,
        skippedReason: "tests skipped by explicit empty commands.test",
      };
    } else if (configuredTest !== undefined || hasTests) {
      const command = configuredTest ?? defaultTestCommand(python, runner);
      const run = await env.run(command[0], command.slice(1), {
        cwd: projectDir,
        label: "python-test",
        ref: refName,
        commitSha,
        timeoutMs: config.timeoutMs,
      });
      if (run.result.timedOut || run.result.exitCode === null) {
        tests = {
          status: "UNKNOWN",
          total: 0,
          passed: 0,
          failed: 0,
          failures: [],
          failureText: run.result.error ?? "test command timed out or did not exit",
          commandId: run.record.id,
        };
      } else {
        const parsed = parsePythonTestOutput(
          command,
          `${run.result.stdout}\n${run.result.stderr}`,
          run.result.exitCode,
          configuredTest !== undefined
        );
        tests = {
          ...parsed,
          commandId: run.record.id,
        };
      }
    } else {
      tests = {
        status: "UNVERIFIED",
        total: 0,
        passed: 0,
        failed: 0,
        failures: [],
        failureText: null,
        commandId: null,
        skippedReason: "no Python test files and no commands.test configured",
      };
    }
    checks.push({
      id: "tests",
      kind: "test",
      name: "existing tests",
      ref: refName,
      status: tests.status,
      commandId: tests.commandId,
      reason: tests.skippedReason,
      details: { total: tests.total, failed: tests.failed },
    });

    const probes = derivePythonProbes(projectDir, config.probes);
    const runtime = pythonRuntimeCommand(projectDir, config);
    const runtimeResult = await runRuntimeProbes(ctx, {
      probes,
      command: runtime.command,
      commandSource: runtime.source,
    });
    if (runtimeResult.limitation) limitations.push(runtimeResult.limitation);
    if (runtimeResult.started && runtimeResult.probes.length === 0) {
      limitations.push("service started but no probes were available");
    }

    return {
      refName,
      gitRef,
      commitSha,
      setup,
      install,
      build,
      tests,
      runtime: runtimeResult,
      commands: env.getCommands().filter((command) => command.ref === refName),
      limitations,
      details: {
        python,
        testRunner: runner,
        runtimeCommandSource: runtime.source ?? null,
        probeCount: probes.length,
        checkIds: checks.map((check) => check.id),
      },
    };
  }
}
