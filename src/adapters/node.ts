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
import {
  diffNodeDependencies,
  parseNodeTestOutput,
  readPackageJson,
} from "../node-adapter.js";
import { outcomeStatusFromExit } from "../core/policy.js";
import { runRuntimeProbes } from "../core/runtime.js";
import { deriveNodeProbes } from "./probes.js";

type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

interface PackageManifest {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  main?: string;
}

function packageHasDependencies(pkg: PackageManifest | null): boolean {
  if (!pkg) return false;
  return Boolean(
    Object.keys(pkg.dependencies ?? {}).length > 0 ||
      Object.keys(pkg.devDependencies ?? {}).length > 0 ||
      Object.keys(pkg.optionalDependencies ?? {}).length > 0 ||
      Object.keys(pkg.peerDependencies ?? {}).length > 0
  );
}

function detectManager(projectDir: string, configured?: PackageManager): PackageManager {
  if (configured) return configured;
  if (fs.existsSync(path.join(projectDir, "pnpm-lock.yaml"))) return "pnpm";
  if (fs.existsSync(path.join(projectDir, "yarn.lock"))) return "yarn";
  if (
    fs.existsSync(path.join(projectDir, "bun.lock")) ||
    fs.existsSync(path.join(projectDir, "bun.lockb"))
  ) {
    return "bun";
  }
  return "npm";
}

function installCommand(manager: PackageManager, projectDir: string): string[] {
  const hasLock =
    manager === "npm"
      ? fs.existsSync(path.join(projectDir, "package-lock.json"))
      : manager === "pnpm"
        ? fs.existsSync(path.join(projectDir, "pnpm-lock.yaml"))
        : manager === "yarn"
          ? fs.existsSync(path.join(projectDir, "yarn.lock"))
          : fs.existsSync(path.join(projectDir, "bun.lock")) ||
            fs.existsSync(path.join(projectDir, "bun.lockb"));
  switch (manager) {
    case "npm":
      return hasLock ? ["npm", "ci"] : ["npm", "install", "--no-audit", "--no-fund"];
    case "pnpm":
      return hasLock ? ["pnpm", "install", "--frozen-lockfile"] : ["pnpm", "install"];
    case "yarn":
      return hasLock ? ["yarn", "install", "--frozen-lockfile"] : ["yarn", "install"];
    case "bun":
      return hasLock ? ["bun", "install", "--frozen-lockfile"] : ["bun", "install"];
  }
}

function runScriptCommand(manager: PackageManager, script: string, action: "test" | "build" | "start"): string[] {
  switch (manager) {
    case "npm":
      return action === "test" ? ["npm", "test"] : ["npm", "run", script];
    case "pnpm":
      return action === "test" ? ["pnpm", "test"] : ["pnpm", "run", script];
    case "yarn":
      return action === "test" ? ["yarn", "test"] : ["yarn", "run", script];
    case "bun":
      return ["bun", "run", script];
  }
}

function nodeFailureNames(output: string): TestFailure[] {
  const failures: TestFailure[] = [];
  const seen = new Set<string>();
  const add = (name: string, message?: string) => {
    const trimmed = name.trim().replace(/\s+/g, " ").slice(0, 200);
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    failures.push({ name: trimmed, message: message?.trim().slice(0, 300) });
  };
  for (const line of output.split(/\r?\n/)) {
    const notOk = /^\s*not ok\s+\d+\s*-\s+(.+)$/.exec(line);
    if (notOk) add(notOk[1]);
    const vitest = /^\s*(?:FAIL|×|✖)\s+(?:__tests__\/|tests?\/)?[^>]*>\s*(.+)$/.exec(line);
    if (vitest) add(vitest[1]);
    const jest = /^\s*●\s+(.+)$/.exec(line);
    if (jest) add(jest[1]);
    const failLine = /^\s*FAIL\s+(.+)$/.exec(line);
    if (failLine) add(failLine[1]);
  }
  return failures.slice(0, 30);
}

function parseNodeTests(output: string, resultOk: boolean): Omit<TestOutcome, "commandId" | "status"> {
  const parsed = parseNodeTestOutput(output, resultOk);
  const failures = nodeFailureNames(output);
  return {
    total: parsed.total,
    passed: Math.max(0, parsed.total - parsed.failed),
    failed: parsed.failed,
    failures,
    failureText: parsed.failureText,
  };
}

function runtimeCommand(
  projectDir: string,
  manifest: PackageManifest | null,
  manager: PackageManager,
  config: NormalizedConfig
): { command?: string[]; source?: string } {
  if (config.runtime.command && config.runtime.command.length > 0) {
    return { command: config.runtime.command, source: "config" };
  }
  if (manifest?.scripts?.start) {
    return { command: runScriptCommand(manager, "start", "start"), source: "package.json#scripts.start" };
  }
  if (manifest?.main && /\.(?:[cm]?js)$/.test(manifest.main)) {
    return { command: ["node", manifest.main], source: "package.json#main" };
  }
  return {};
}

export class NodeAdapter {
  readonly id = "node" as const;

  capabilities(): Capability[] {
    return ["dependency-diff", "build", "test", "runtime-probe"];
  }

  async diffDependencies(
    baselineDir: string,
    candidateDir: string,
    _config: NormalizedConfig
  ): Promise<DependencyChange[]> {
    const before = readPackageJson(baselineDir);
    const after = readPackageJson(candidateDir);
    return diffNodeDependencies(before, after).map((change) => ({
      ecosystem: "node" as const,
      name: change.name,
      from: change.from,
      to: change.to,
      kind: change.kind,
    }));
  }

  async verifyRef(ctx: AdapterContext): Promise<RefRun> {
    const { config, projectDir, env, refName, commitSha, gitRef } = ctx;
    const manifest = readPackageJson(projectDir) as PackageManifest | null;
    const manager = detectManager(projectDir, config.node.packageManager);
    const limitations: string[] = [
      env.mode === "docker"
        ? "Node verification runs project build/test scripts in the configured Docker sandbox container"
        : "Node verification executes project build/test scripts on the local host; no container sandbox (dev-only execution mode)",
      "Node runtime comparison checks configured/derived HTTP probes only; no browser/Playwright coverage",
    ];
    const checks: CheckOutcome[] = [];

    let install: CheckOutcome | undefined;
    const configuredInstall = config.commands.install;
    if (configuredInstall !== undefined) {
      if (configuredInstall.length === 0) {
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
        const run = await env.run(configuredInstall[0], configuredInstall.slice(1), {
          cwd: projectDir,
          label: "node-install",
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
        checks.push(install);
      }
      if (install && !checks.includes(install)) checks.push(install);
    } else if (packageHasDependencies(manifest) || fs.existsSync(path.join(projectDir, "package-lock.json"))) {
      const command = installCommand(manager, projectDir);
      const run = await env.run(command[0], command.slice(1), {
        cwd: projectDir,
        label: "node-install",
        ref: refName,
        commitSha,
        timeoutMs: config.timeoutMs,
      });
      let effective = run;
      if (!effective.result.ok && command[0] === "npm" && command.slice(1).includes("ci")) {
        // No lockfile fallback is explicit in the evidence and only runs when npm ci fails.
        effective = await env.run("npm", ["install", "--no-audit", "--no-fund"], {
          cwd: projectDir,
          label: "node-install-fallback",
          ref: refName,
          commitSha,
          timeoutMs: config.timeoutMs,
        });
      }
      install = {
        id: "install",
        kind: "install",
        name: "dependency install",
        ref: refName,
        status: outcomeStatusFromExit(effective.result.exitCode, effective.result.timedOut),
        commandId: effective.record.id,
        durationMs: effective.result.durationMs,
        reason: effective.result.ok ? undefined : effective.result.error ?? "install command failed",
      };
      checks.push(install);
    } else {
      install = {
        id: "install",
        kind: "install",
        name: "dependency install",
        ref: refName,
        status: "UNVERIFIED",
        commandId: null,
        reason: "no dependencies or lockfile present; install was not needed",
      };
    }

    let setup: CheckOutcome | undefined;
    if (config.commands.setup !== undefined && config.commands.setup.length > 0) {
      const run = await env.run(config.commands.setup[0], config.commands.setup.slice(1), {
        cwd: projectDir,
        label: "node-setup",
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

    // Build: explicit config, package build script, or node --check on the main entry.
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
          label: "node-build",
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
    } else if (manifest?.scripts?.build) {
      const command = runScriptCommand(manager, "build", "build");
      const run = await env.run(command[0], command.slice(1), {
        cwd: projectDir,
        label: "node-build",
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
        reason: run.result.ok ? undefined : run.result.error ?? "build script failed",
      };
    } else if (manifest?.main && /\.(?:[cm]?js)$/.test(manifest.main)) {
      const run = await env.run("node", ["--check", manifest.main], {
        cwd: projectDir,
        label: "node-build",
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
        reason: run.result.ok ? undefined : run.result.error ?? "node --check failed",
      };
    } else {
      build = {
        id: "build",
        kind: "build",
        name: "build",
        ref: refName,
        status: "UNVERIFIED",
        commandId: null,
        reason: "no build command configured and no build script/main entry found",
      };
    }
    checks.push(build);

    // Tests: explicit config or package test script.
    let tests: TestOutcome;
    if (config.commands.test !== undefined) {
      if (config.commands.test.length === 0) {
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
        const run = await env.run(config.commands.test[0], config.commands.test.slice(1), {
          cwd: projectDir,
          label: "node-test",
          ref: refName,
          commitSha,
          timeoutMs: config.timeoutMs,
        });
        const parsed = parseNodeTests(`${run.result.stdout}\n${run.result.stderr}`, run.result.ok);
        const timedOutOrUnknown = run.result.timedOut || run.result.exitCode === null;
        const status = timedOutOrUnknown
          ? "UNKNOWN"
          : run.result.exitCode === 0 && parsed.failed === 0
            ? parsed.total === 0
              ? "UNVERIFIED"
              : "PASS"
            : "FAIL";
        tests = {
          status,
          ...parsed,
          commandId: run.record.id,
          failureText:
            parsed.failureText ??
            (run.result.ok ? null : `${run.result.stderr}`.trim().split(/\r?\n/).slice(-1)[0]?.slice(0, 400) ?? null),
          ...(status === "UNVERIFIED"
            ? { skippedReason: "test command exited 0 but reported zero tests" }
            : {}),
        };
      }
    } else if (manifest?.scripts?.test) {
      const command = runScriptCommand(manager, "test", "test");
      const run = await env.run(command[0], command.slice(1), {
        cwd: projectDir,
        label: "node-test",
        ref: refName,
        commitSha,
        timeoutMs: config.timeoutMs,
      });
      const parsed = parseNodeTests(`${run.result.stdout}\n${run.result.stderr}`, run.result.ok);
      const timedOutOrUnknown = run.result.timedOut || run.result.exitCode === null;
      const status = timedOutOrUnknown
        ? "UNKNOWN"
        : run.result.exitCode === 0 && parsed.failed === 0
          ? parsed.total === 0
            ? "UNVERIFIED"
            : "PASS"
          : "FAIL";
      tests = {
        status,
        ...parsed,
        commandId: run.record.id,
        failureText:
          parsed.failureText ??
          (run.result.ok ? null : `${run.result.stderr}`.trim().split(/\r?\n/).slice(-1)[0]?.slice(0, 400) ?? null),
        ...(status === "UNVERIFIED"
          ? { skippedReason: "test command exited 0 but reported zero tests" }
          : {}),
      };
    } else {
      tests = {
        status: "UNVERIFIED",
        total: 0,
        passed: 0,
        failed: 0,
        failures: [],
        failureText: null,
        commandId: null,
        skippedReason: "package.json has no test script and no commands.test configured",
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

    // Runtime probes from config + deterministic static derivation.
    const probes = deriveNodeProbes(projectDir, config.probes);
    const runtime = runtimeCommand(projectDir, manifest, manager, config);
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
        packageManager: manager,
        runtimeCommandSource: runtime.source ?? null,
        probeCount: probes.length,
        checkIds: checks.map((check) => check.id),
      },
    };
  }
}
