import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { buildSafeEnv } from "./core/executor.js";

export interface NodeTestSummary {
  total: number;
  failed: number;
  failureText: string | null;
}

export interface NodeRunResult {
  buildOk: boolean;
  tests: NodeTestSummary;
}

export interface NodeDependencyChange {
  name: string;
  from: string;
  to: string;
  kind: "dependencies" | "devDependencies" | "peerDependencies" | "optionalDependencies";
}

const DEP_SECTIONS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

/** A Node project is a package.json without a Maven pom alongside it. */
export function isNodeProject(projectDir: string): boolean {
  return (
    fs.existsSync(path.join(projectDir, "package.json")) &&
    !fs.existsSync(path.join(projectDir, "pom.xml"))
  );
}

function detectManager(projectDir: string): { install: string[]; test: string[] } {
  const has = (name: string) => fs.existsSync(path.join(projectDir, name));
  if (has("pnpm-lock.yaml")) {
    return { install: ["pnpm", "install", "--frozen-lockfile"], test: ["pnpm", "test"] };
  }
  if (has("yarn.lock")) {
    return { install: ["yarn", "install", "--frozen-lockfile"], test: ["yarn", "test"] };
  }
  if (has("bun.lock") || has("bun.lockb")) {
    return { install: ["bun", "install", "--frozen-lockfile"], test: ["bun", "run", "test"] };
  }
  return { install: ["npm", "ci"], test: ["npm", "test"] };
}

function run(cwd: string, args: string[]): { ok: boolean; output: string } {
  try {
    const output = execFileSync(args[0], args.slice(1), {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: buildSafeEnv(),
      timeout: 300_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { ok: true, output };
  } catch (err) {
    const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    const stdout = e.stdout ? e.stdout.toString() : "";
    const stderr = e.stderr ? e.stderr.toString() : "";
    return { ok: false, output: `${stdout}\n${stderr}\n${e.message ?? ""}` };
  }
}

function count(regex: RegExp, text: string): number | null {
  const match = regex.exec(text);
  return match ? Number(match[1]) : null;
}

/** Parses Vitest, Jest and node:test summaries. */
export function parseNodeTestOutput(output: string, exitOk: boolean): NodeTestSummary {
  let failed: number | null = null;
  let passed: number | null = null;

  const vitestFailed = count(/Tests\s+(\d+) failed/, output);
  const vitestPassed = count(/Tests\s+\d+ failed\s*\|\s*(\d+) passed/, output) ?? count(/Tests\s+(\d+) passed/, output);
  if (vitestFailed !== null || vitestPassed !== null) {
    failed = vitestFailed ?? 0;
    passed = vitestPassed ?? 0;
  }

  if (failed === null) {
    const jestFailed = count(/Tests:\s+(\d+) failed/, output);
    const jestPassed = count(/Tests:\s+(?:\d+ failed,\s*)?(\d+) passed/, output);
    if (jestFailed !== null || jestPassed !== null) {
      failed = jestFailed ?? 0;
      passed = jestPassed ?? 0;
    }
  }

  if (failed === null) {
    const nodeFail = count(/^\s*[ℹ#]\s*fail\s+(\d+)$/m, output);
    const nodePass = count(/^\s*[ℹ#]\s*pass\s+(\d+)$/m, output);
    const nodeTotal = count(/^\s*[ℹ#]\s*tests\s+(\d+)$/m, output);
    if (nodeFail !== null || nodePass !== null || nodeTotal !== null) {
      failed = nodeFail ?? 0;
      passed = nodePass ?? (nodeTotal !== null ? Math.max(0, nodeTotal - failed) : 0);
    }
  }

  if (failed === null) {
    // Unknown reporter: fall back to exit status so a failure is never lost.
    failed = exitOk ? 0 : 1;
    passed = 0;
  }

  const failureLine =
    /^\s*(?:FAIL|not ok|✖|✗|×)\b.*$/m.exec(output)?.[0] ??
    /^\s*(?:Error|SyntaxError|TypeError):.*$/m.exec(output)?.[0] ??
    null;

  return {
    total: (passed ?? 0) + (failed ?? 0),
    failed: failed ?? 0,
    failureText: failureLine ? failureLine.trim().slice(0, 400) : null,
  };
}

/** Installs dependencies (frozen lockfile when possible) and runs the test script. */
export function installAndTest(projectDir: string): NodeRunResult {
  const manager = detectManager(projectDir);

  let install = run(projectDir, manager.install);
  if (!install.ok && manager.install[0] === "npm") {
    install = run(projectDir, ["npm", "install"]);
  }
  if (!install.ok) {
    return {
      buildOk: false,
      tests: { total: 0, failed: 0, failureText: "dependency installation failed" },
    };
  }

  const test = run(projectDir, manager.test);
  return { buildOk: true, tests: parseNodeTestOutput(test.output, test.ok) };
}

export function readPackageJson(projectDir: string): Record<string, unknown> | null {
  const file = path.join(projectDir, "package.json");
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Compares dependency declarations between two parsed package.json files. */
export function diffNodeDependencies(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null
): NodeDependencyChange[] {
  if (!before || !after) return [];
  const changes: NodeDependencyChange[] = [];

  for (const section of DEP_SECTIONS) {
    const b = (before[section] ?? {}) as Record<string, string>;
    const a = (after[section] ?? {}) as Record<string, string>;
    for (const name of Object.keys(a)) {
      const from = b[name];
      const to = a[name];
      if (from && to && from !== to) changes.push({ name, from, to, kind: section });
    }
  }

  return changes;
}
