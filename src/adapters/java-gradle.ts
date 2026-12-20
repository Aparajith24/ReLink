import fs from "node:fs";
import path from "node:path";
import type {
  AdapterContext,
  Capability,
  CheckOutcome,
  DependencyChange,
  NormalizedConfig,
  ProbeSpec,
  RefRun,
  SetupDiagnostic,
  TestFailure,
  TestOutcome,
} from "../core/types.js";
import { outcomeStatusFromExit } from "../core/policy.js";
import { resolveSecretTemplates } from "../core/redaction.js";
import { runRuntimeProbes } from "../core/runtime.js";
import { analyzeJavaSources } from "../java-source-analyzer.js";

export function isGradleProjectAt(projectDir: string): boolean {
  return (
    fs.existsSync(path.join(projectDir, "build.gradle")) ||
    fs.existsSync(path.join(projectDir, "build.gradle.kts"))
  );
}

interface GradleDependency {
  group: string;
  artifact: string;
  version: string;
}

function readGradleFile(projectDir: string): string {
  for (const name of ["build.gradle", "build.gradle.kts"]) {
    const file = path.join(projectDir, name);
    if (fs.existsSync(file)) return fs.readFileSync(file, "utf8");
  }
  return "";
}

function walkGradleFiles(root: string): string[] {
  const out: string[] = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()!;
    if (depth > 8) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if ([".git", "build", "target", "node_modules", ".gradle"].includes(entry.name)) continue;
        stack.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
      } else if (entry.isFile() && (entry.name === "build.gradle" || entry.name === "build.gradle.kts")) {
        out.push(path.join(dir, entry.name));
      }
    }
  }
  return out.sort();
}

function parseGradleFileDependencies(file: string): Map<string, GradleDependency> {
  const deps = new Map<string, GradleDependency>();
  let content = "";
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    return deps;
  }
  const regex =
    /(?:implementation|api|compileOnly|runtimeOnly|testImplementation|testRuntimeOnly)\s*\(?\s*["']([^"'$:]+):([^"'$:]+):([^"'$:]+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    const dep = { group: match[1], artifact: match[2], version: match[3] };
    deps.set(`${dep.group}:${dep.artifact}`, dep);
  }
  return deps;
}

function parseGradleDependencies(projectDir: string): Map<string, GradleDependency> {
  const deps = new Map<string, GradleDependency>();
  const content = readGradleFile(projectDir);
  const regex =
    /(?:implementation|api|compileOnly|runtimeOnly|testImplementation|testRuntimeOnly)\s*\(?\s*["']([^"'$:]+):([^"'$:]+):([^"'$:]+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    const dep = { group: match[1], artifact: match[2], version: match[3] };
    deps.set(`${dep.group}:${dep.artifact}`, dep);
  }
  return deps;
}

function parseGradleTestReports(projectDir: string): {
  total: number;
  failed: number;
  failures: TestFailure[];
  failureText: string | null;
} {
  const root = path.join(projectDir, "build", "test-results", "test");
  if (!fs.existsSync(root)) return { total: 0, failed: 0, failures: [], failureText: null };
  const files: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.startsWith("TEST-") && entry.name.endsWith(".xml")) files.push(full);
    }
  }
  let total = 0;
  let failed = 0;
  const failures: TestFailure[] = [];
  let failureText: string | null = null;
  for (const file of files.sort()) {
    const xml = fs.readFileSync(file, "utf8");
    const suiteName = path.basename(file).replace(/^TEST-/, "").replace(/\.xml$/, "");
    total += Number(/\btests="(\d+)"/.exec(xml)?.[1] ?? "0");
    failed +=
      Number(/\bfailures="(\d+)"/.exec(xml)?.[1] ?? "0") +
      Number(/\berrors="(\d+)"/.exec(xml)?.[1] ?? "0");
    const caseRegex = /<testcase\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/testcase>/g;
    let match: RegExpExecArray | null;
    while ((match = caseRegex.exec(xml)) !== null) {
      if (/<(failure|error)\b/.test(match[2])) {
        failures.push({ name: `${suiteName}#${match[1]}` });
        if (!failureText) {
          const block = /<(?:failure|error)\b[^>]*>([\s\S]*?)<\/(?:failure|error)>/.exec(match[2]);
          failureText = (block?.[1] ?? match[2])
            .replace(/<!\[CDATA\[|\]\]>/g, "")
            .trim()
            .split(/\r?\n/)[0]
            .slice(0, 400);
        }
      }
    }
  }
  return { total, failed, failures: failures.slice(0, 30), failureText };
}

function safeTemplateFree(routePath: string): boolean {
  return !routePath.includes(":") && !routePath.includes("*") && !routePath.includes("{") && !routePath.includes("<");
}

function deriveGradleProbes(projectDir: string, configured: ProbeSpec[]): ProbeSpec[] {
  const probes = [...configured];
  const seen = new Set(probes.map((probe) => `${probe.method} ${probe.path}`));
  const names = new Set(probes.map((probe) => probe.name));
  const analysis = analyzeJavaSources(projectDir, { packages: [], simpleClassNames: [] });
  for (const route of analysis.routes) {
    if (route.httpMethod !== "GET") continue;
    if (!route.path.startsWith("/") || !safeTemplateFree(route.path)) continue;
    const key = `${route.httpMethod} ${route.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let name = `derived-${route.httpMethod.toLowerCase()}-${route.path}`
      .replace(/[^a-z0-9]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
    while (names.has(name)) name = `${name}-x`;
    names.add(name);
    probes.push({
      name,
      method: route.httpMethod,
      path: route.path,
      compareBody: false,
      source: `derived:java-source:${route.filePath ?? "src"}`,
    });
  }
  return probes;
}

/**
 * Lightweight Gradle adapter for Java/Spring projects. It covers dependency
 * manifest diffing, Gradle build/test execution and configured/source-derived
 * HTTP probes. Maven-only bytecode linkage and Spring route reachability remain
 * in the JavaSpringAdapter.
 */
export class JavaGradleAdapter {
  readonly id = "java-spring" as const;

  capabilities(): Capability[] {
    return ["dependency-diff", "build", "test", "runtime-probe"];
  }

  async diffDependencies(
    baselineDir: string,
    candidateDir: string
  ): Promise<DependencyChange[]> {
    const changes: DependencyChange[] = [];
    const beforeFiles = new Map(walkGradleFiles(baselineDir).map((file) => [path.relative(baselineDir, file).replace(/\\/g, "/"), file]));
    const afterFiles = new Map(walkGradleFiles(candidateDir).map((file) => [path.relative(candidateDir, file).replace(/\\/g, "/"), file]));
    const seen = new Set<string>();
    const add = (change: DependencyChange) => {
      const key = `${change.name}|${change.from}|${change.to}|${change.kind}`;
      if (seen.has(key)) return;
      seen.add(key);
      changes.push(change);
    };
    for (const rel of new Set([...beforeFiles.keys(), ...afterFiles.keys()])) {
      const before = beforeFiles.has(rel) ? parseGradleFileDependencies(beforeFiles.get(rel)!) : new Map<string, GradleDependency>();
      const after = afterFiles.has(rel) ? parseGradleFileDependencies(afterFiles.get(rel)!) : new Map<string, GradleDependency>();
      for (const [key, dep] of after) {
        const old = before.get(key);
        if (!old) add({ ecosystem: "java-spring", name: key, from: "not declared", to: dep.version, kind: `gradle:${rel}` });
        else if (old.version !== dep.version) add({ ecosystem: "java-spring", name: key, from: old.version, to: dep.version, kind: `gradle:${rel}` });
      }
      for (const [key, dep] of before) {
        if (!after.has(key)) add({ ecosystem: "java-spring", name: key, from: dep.version, to: "removed", kind: `gradle:${rel}` });
      }
    }
    return changes;
  }

  async verifyRef(ctx: AdapterContext): Promise<RefRun> {
    const { config, projectDir, env, refName, commitSha, gitRef } = ctx;
    const secretValuesForCommands = ctx.secretValues ?? {};
    const commandEnv = config.commands.env
      ? Object.fromEntries(
          Object.entries(config.commands.env).map(([key, value]) => [
            key,
            resolveSecretTemplates(value, secretValuesForCommands, `commands.env.${key}`),
          ])
        )
      : undefined;
    const limitations: string[] = [
      env.mode === "docker"
        ? "Gradle verification runs build/test/runtime commands inside the configured Docker sandbox"
        : "Gradle verification executes build/test/runtime commands on the local host; no container sandbox (dev-only execution mode)",
      "Gradle support performs manifest dependency diff, Gradle test XML parsing and source-configured/GET probes; it does not run Maven-style bytecode linkage or Gradle resolved dependency-graph diff yet",
    ];
    const checks: CheckOutcome[] = [];
    const setupDiagnostics: SetupDiagnostic[] = [];
    const gradle = ["gradle", "--no-daemon", "--console=plain"];

    let setup: CheckOutcome | undefined;
    if (config.commands.setup && config.commands.setup.length > 0) {
      const run = await env.run(config.commands.setup[0], config.commands.setup.slice(1), {
        cwd: projectDir,
        label: "gradle-setup",
        ref: refName,
        commitSha,
        ...(commandEnv ? { env: commandEnv } : {}),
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
      if (!run.result.ok) {
        setupDiagnostics.push({
          code: "GRADLE_SETUP_FAILED",
          stage: "setup",
          severity: "error",
          message: run.result.error ?? "configured setup/fixture command failed",
          ref: refName,
          commandId: run.record.id,
        });
      }
    }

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
          label: "gradle-install",
          ref: refName,
          commitSha,
          ...(commandEnv ? { env: commandEnv } : {}),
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
    } else {
      install = {
        id: "install",
        kind: "install",
        name: "dependency install",
        ref: refName,
        status: "UNVERIFIED",
        commandId: null,
        reason: "Gradle resolves dependencies during build/test; no separate install command configured",
      };
    }

    const buildCommand =
      config.commands.build !== undefined && config.commands.build.length > 0
        ? config.commands.build
        : [...gradle, "classes", "testClasses"];
    let build: CheckOutcome;
    if (config.commands.build !== undefined && config.commands.build.length === 0) {
      build = {
        id: "build",
        kind: "build",
        name: "Gradle build",
        ref: refName,
        status: "UNVERIFIED",
        commandId: null,
        reason: "build skipped by explicit empty commands.build",
      };
    } else {
      const run = await env.run(buildCommand[0], buildCommand.slice(1), {
        cwd: projectDir,
        label: "gradle-build",
        ref: refName,
        commitSha,
        ...(commandEnv ? { env: commandEnv } : {}),
        timeoutMs: config.timeoutMs,
      });
      build = {
        id: "build",
        kind: "build",
        name: "Gradle build",
        ref: refName,
        status: outcomeStatusFromExit(run.result.exitCode, run.result.timedOut),
        commandId: run.record.id,
        durationMs: run.result.durationMs,
        reason: run.result.ok ? undefined : run.result.error ?? "Gradle build failed",
      };
    }
    checks.push(build);

    let tests: TestOutcome;
    if (build.status === "FAIL" || build.status === "UNKNOWN") {
      tests = {
        status: "UNVERIFIED",
        total: 0,
        passed: 0,
        failed: 0,
        failures: [],
        failureText: null,
        commandId: null,
        skippedReason: "Gradle tests skipped because build did not complete",
      };
    } else if (config.commands.test !== undefined && config.commands.test.length === 0) {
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
    } else {
      const testCommand =
        config.commands.test !== undefined && config.commands.test.length > 0
          ? config.commands.test
          : [...gradle, "test"];
      const run = await env.run(testCommand[0], testCommand.slice(1), {
        cwd: projectDir,
        label: "gradle-test",
        ref: refName,
        commitSha,
        ...(commandEnv ? { env: commandEnv } : {}),
        timeoutMs: config.timeoutMs,
      });
      const parsed = parseGradleTestReports(projectDir);
      let status: TestOutcome["status"];
      if (run.result.timedOut || run.result.exitCode === null) status = "UNKNOWN";
      else if (parsed.total > 0) status = parsed.failed > 0 ? "FAIL" : "PASS";
      else status = run.result.exitCode === 0 ? "UNVERIFIED" : "FAIL";
      tests = {
        status,
        total: parsed.total,
        passed: Math.max(0, parsed.total - parsed.failed),
        failed: parsed.failed,
        failures: parsed.failures,
        failureText:
          parsed.failureText ??
          (run.result.ok
            ? null
            : `${run.result.stderr || run.result.stdout}`.trim().split(/\r?\n/).slice(-1)[0]?.slice(0, 400) ?? null),
        commandId: run.record.id,
        ...(status === "UNVERIFIED" ? { skippedReason: "Gradle test command exited 0 but reported zero tests" } : {}),
      };
    }
    checks.push({
      id: "tests",
      kind: "test",
      name: "Gradle existing tests",
      ref: refName,
      status: tests.status,
      commandId: tests.commandId,
      reason: tests.skippedReason,
      details: { total: tests.total, failed: tests.failed },
    });

    const probes = deriveGradleProbes(projectDir, config.probes);
    const runtime = await runRuntimeProbes(ctx, {
      probes,
      command: config.runtime.command,
      commandSource: config.runtime.command ? "configured" : "missing",
    });
    if (runtime.limitation) {
      limitations.push(runtime.limitation);
      setupDiagnostics.push({
        code: runtime.available ? "RUNTIME_PROBES_UNVERIFIED" : "RUNTIME_NOT_CONFIGURED",
        stage: "runtime",
        severity: "warning",
        message: runtime.limitation,
        ref: refName,
      });
    }
    if (runtime.available && !runtime.started && runtime.error) {
      setupDiagnostics.push({
        code: "RUNTIME_START_FAILED",
        stage: "runtime",
        severity: "error",
        message: runtime.error,
        ref: refName,
        commandId: runtime.serviceCommandId,
      });
    }

    return {
      refName,
      gitRef,
      commitSha,
      setup,
      install,
      build,
      tests,
      runtime,
      setupDiagnostics,
      commands: env.getCommands().filter((command) => command.ref === refName),
      limitations,
    };
  }
}
