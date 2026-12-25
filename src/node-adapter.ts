import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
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
  kind: string;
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
  if (!before && !after) return [];
  const changes: NodeDependencyChange[] = [];
  const beforeObj = before ?? {};
  const afterObj = after ?? {};
  for (const section of DEP_SECTIONS) {
    const b = (beforeObj[section] ?? {}) as Record<string, string>;
    const a = (afterObj[section] ?? {}) as Record<string, string>;
    for (const name of new Set([...Object.keys(b), ...Object.keys(a)])) {
      const from = b[name];
      const to = a[name];
      if (from === to) continue;
      if (from === undefined) {
        changes.push({ name, from: "not declared", to: to ?? "", kind: `${section}:added` });
      } else if (to === undefined) {
        changes.push({ name, from: from ?? "", to: "removed", kind: `${section}:removed` });
      } else {
        changes.push({ name, from, to, kind: section });
      }
    }
  }
  return changes;
}

const NODE_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "vendor",
  "target",
]);

function walkNodeFiles(root: string, predicate: (name: string) => boolean): string[] {
  if (!fs.existsSync(root)) return [];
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
        if (NODE_SKIP_DIRS.has(entry.name)) continue;
        stack.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
      } else if (entry.isFile() && predicate(entry.name)) {
        out.push(path.join(dir, entry.name));
      }
    }
  }
  return out.sort();
}

/** Finds package.json files including nested workspace packages. */
export function collectNodePackageManifests(projectDir: string): Array<{
  relativePath: string;
  manifest: Record<string, unknown>;
}> {
  const manifests: Array<{ relativePath: string; manifest: Record<string, unknown> }> = [];
  for (const file of walkNodeFiles(projectDir, (name) => name === "package.json")) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const relative = path.relative(projectDir, file).replace(/\\/g, "/") || ".";
      manifests.push({ relativePath: relative, manifest: parsed as Record<string, unknown> });
    } catch {
      // Ignore malformed nested package files but keep scanning.
    }
  }
  return manifests.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

/** Lists workspace package directories from root package.json `workspaces` or pnpm-workspace.yaml. */
export function discoverNodeWorkspaceProjects(projectDir: string): Array<{ relativePath: string; name: string | null }> {
  const projects: Array<{ relativePath: string; name: string | null }> = [];
  const seen = new Set<string>();
  for (const { relativePath, manifest } of collectNodePackageManifests(projectDir)) {
    if (seen.has(relativePath)) continue;
    seen.add(relativePath);
    projects.push({
      relativePath: relativePath === "package.json" ? "." : path.posix.dirname(relativePath),
      name: typeof manifest.name === "string" ? manifest.name : null,
    });
  }
  return projects;
}

function parsePackageLockVersions(file: string): Map<string, string> {
  const versions = new Map<string, string>();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
      packages?: Record<string, { version?: string }>;
      dependencies?: Record<string, { version?: string }>;
    };
    for (const [key, value] of Object.entries(parsed.packages ?? {})) {
      if (!key || !value || typeof value.version !== "string") continue;
      const marker = key.lastIndexOf("node_modules/");
      const name = marker >= 0 ? key.slice(marker + "node_modules/".length) : key;
      versions.set(name, value.version);
    }
    if (versions.size === 0) {
      for (const [name, value] of Object.entries(parsed.dependencies ?? {})) {
        if (value && typeof value.version === "string") versions.set(name, value.version);
      }
    }
  } catch {
    // Non-JSON or malformed lockfile: caller falls back to hash comparison.
  }
  return versions;
}

function lockfileHash(file: string): string {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 16);
  } catch {
    return "changed";
  }
}

/**
 * Compares all package.json files and lockfiles under a Node project/monorepo.
 * Root dependency changes keep the legacy `kind` values; nested manifest changes
 * include their relative path in `kind`; lockfile-only changes include the file.
 */
export function diffNodeProjectDependencies(
  baselineDir: string,
  candidateDir: string
): NodeDependencyChange[] {
  const changes: NodeDependencyChange[] = [];
  const seen = new Set<string>();
  const add = (change: NodeDependencyChange) => {
    const key = `${change.kind}|${change.name}|${change.from}|${change.to}`;
    if (seen.has(key)) return;
    seen.add(key);
    changes.push(change);
  };
  const normalizeManifestKey = (relativePath: string) =>
    relativePath === "package.json" ? "." : relativePath;
  const before = new Map(
    collectNodePackageManifests(baselineDir).map((entry) => [normalizeManifestKey(entry.relativePath), entry.manifest])
  );
  const after = new Map(
    collectNodePackageManifests(candidateDir).map((entry) => [normalizeManifestKey(entry.relativePath), entry.manifest])
  );
  for (const rel of new Set([...before.keys(), ...after.keys()])) {
    const beforeManifest = before.get(rel) ?? null;
    const afterManifest = after.get(rel) ?? null;
    const prefix = rel === "." ? "" : `${rel}:`;
    for (const change of diffNodeDependencies(beforeManifest, afterManifest)) {
      add({
        name: change.name,
        from: change.from,
        to: change.to,
        kind: rel === "." ? change.kind : `${prefix}${change.kind}`,
      });
    }
  }

  const lockPredicate = (name: string) =>
    ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"].includes(name);
  const beforeLocks = new Map(
    walkNodeFiles(baselineDir, lockPredicate).map((file) => [
      path.relative(baselineDir, file).replace(/\\/g, "/"),
      file,
    ])
  );
  const afterLocks = new Map(
    walkNodeFiles(candidateDir, lockPredicate).map((file) => [
      path.relative(candidateDir, file).replace(/\\/g, "/"),
      file,
    ])
  );
  for (const rel of new Set([...beforeLocks.keys(), ...afterLocks.keys()])) {
    const oldFile = beforeLocks.get(rel);
    const newFile = afterLocks.get(rel);
    if (oldFile && newFile) {
      const oldBytes = fs.readFileSync(oldFile);
      const newBytes = fs.readFileSync(newFile);
      if (oldBytes.equals(newBytes)) continue;
    }
    const baseName = path.basename(rel);
    const parsedOld = oldFile && baseName === "package-lock.json" ? parsePackageLockVersions(oldFile) : new Map<string, string>();
    const parsedNew = newFile && baseName === "package-lock.json" ? parsePackageLockVersions(newFile) : new Map<string, string>();
    let emitted = 0;
    for (const name of new Set([...parsedOld.keys(), ...parsedNew.keys()])) {
      const from = parsedOld.get(name);
      const to = parsedNew.get(name);
      if (from === to) continue;
      if (emitted >= 200) break;
      add({
        name,
        from: from ?? "absent",
        to: to ?? "absent",
        kind: `lockfile:${rel}`,
      });
      emitted++;
    }
    if (emitted === 0) {
      add({
        name: rel,
        from: oldFile ? lockfileHash(oldFile) : "absent",
        to: newFile ? lockfileHash(newFile) : "absent",
        kind: "lockfile-changed",
      });
    }
  }
  return changes;
}
