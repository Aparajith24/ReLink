import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExecutionEnvironment } from "./executor.js";
import type { RefName, SetupDiagnostic } from "./types.js";

export class GitValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitValidationError";
  }
}

export const SAFE_SUBMODULE_UPDATE_ARGS = [
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "protocol.file.allow=never",
  "submodule",
  "update",
  "--init",
  "--recursive",
  "--checkout",
] as const;

export interface WorktreeHandle {
  refName: RefName;
  gitRef: string;
  commitSha: string;
  worktreeDir: string;
  projectDir: string;
  setupDiagnostics: SetupDiagnostic[];
  cleanup: () => Promise<void>;
}

export async function validateGitRepository(
  env: ExecutionEnvironment,
  repoRoot: string
): Promise<void> {
  if (!fs.existsSync(repoRoot) || !fs.statSync(repoRoot).isDirectory()) {
    throw new GitValidationError(`repository directory does not exist: ${repoRoot}`);
  }
  const check = await env.run("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd: repoRoot,
    label: "git-repository-check",
    timeoutMs: 15_000,
  });
  if (!check.result.ok || check.result.stdout.trim() !== "true") {
    throw new GitValidationError(
      `not a git work tree: ${repoRoot}${check.result.stderr.trim() ? ` — ${check.result.stderr.trim()}` : ""}`
    );
  }
}

export async function resolveCommit(
  env: ExecutionEnvironment,
  repoRoot: string,
  gitRef: string,
  refName: RefName
): Promise<string> {
  const result = await env.run(
    "git",
    ["rev-parse", "--verify", `${gitRef}^{commit}`],
    {
      cwd: repoRoot,
      label: `resolve-${refName}`,
      ref: refName,
      timeoutMs: 15_000,
    }
  );
  const sha = result.result.stdout.trim();
  if (!result.result.ok || !/^[0-9a-f]{40,64}$/i.test(sha)) {
    throw new GitValidationError(
      `cannot resolve ${refName} ref '${gitRef}': ${
        result.result.stderr.trim() || result.result.error || "not a commit"
      }`
    );
  }
  return sha;
}

export async function initializeSubmodules(
  env: ExecutionEnvironment,
  worktreeDir: string,
  refName: RefName,
  commitSha: string
): Promise<SetupDiagnostic[]> {
  if (!fs.existsSync(path.join(worktreeDir, ".gitmodules"))) return [];
  const result = await env.run("git", [...SAFE_SUBMODULE_UPDATE_ARGS], {
    cwd: worktreeDir,
    label: `submodules-${refName}`,
    ref: refName,
    commitSha,
    timeoutMs: 180_000,
  });
  if (result.result.ok) {
    return [{
      code: "SUBMODULES_INITIALIZED",
      stage: "git",
      severity: "info",
      message: "Git submodules initialized in temporary worktree",
      ref: refName,
      commandId: result.record.id,
    }];
  }
  return [{
    code: "SUBMODULES_INIT_FAILED",
    stage: "git",
    severity: "error",
    message: `Git submodule initialization failed: ${(result.result.error ?? result.result.stderr.trim()) || "unknown error"}`,
    ref: refName,
    commandId: result.record.id,
  }];
}

export async function createWorktree(
  env: ExecutionEnvironment,
  repoRoot: string,
  refName: RefName,
  gitRef: string,
  commitSha: string,
  projectSubpath: string
): Promise<WorktreeHandle> {
  const tempParent = fs.mkdtempSync(path.join(os.tmpdir(), `relink-wt-${refName}-`));
  const worktreeDir = path.join(tempParent, "repo");
  const add = await env.run(
    "git",
    ["worktree", "add", "--detach", worktreeDir, commitSha],
    {
      cwd: repoRoot,
      label: `worktree-add-${refName}`,
      ref: refName,
      commitSha,
      timeoutMs: 30_000,
    }
  );
  if (!add.result.ok) {
    fs.rmSync(tempParent, { recursive: true, force: true });
    throw new GitValidationError(
      `failed to create ${refName} worktree at ${commitSha}: ${
        add.result.stderr.trim() || add.result.error || "git worktree add failed"
      }`
    );
  }
  const projectDir = path.resolve(worktreeDir, projectSubpath);
  const worktreeWithSep = worktreeDir.endsWith(path.sep)
    ? worktreeDir
    : worktreeDir + path.sep;
  if (projectDir !== worktreeDir && !projectDir.startsWith(worktreeWithSep)) {
    await removeWorktree(env, repoRoot, refName, commitSha, worktreeDir, tempParent);
    throw new GitValidationError(`project path escapes worktree: ${projectSubpath}`);
  }
  if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) {
    await removeWorktree(env, repoRoot, refName, commitSha, worktreeDir, tempParent);
    throw new GitValidationError(
      `${refName} commit ${commitSha} does not contain project directory '${projectSubpath}'`
    );
  }

  let cleaned = false;
  const setupDiagnostics = await initializeSubmodules(env, worktreeDir, refName, commitSha);
  return {
    refName,
    gitRef,
    commitSha,
    worktreeDir,
    projectDir,
    setupDiagnostics,
    cleanup: async () => {
      if (cleaned) return;
      cleaned = true;
      await removeWorktree(env, repoRoot, refName, commitSha, worktreeDir, tempParent);
    },
  };
}

async function removeWorktree(
  env: ExecutionEnvironment,
  repoRoot: string,
  refName: RefName,
  commitSha: string,
  worktreeDir: string,
  tempParent: string
): Promise<void> {
  let removeError: string | undefined;
  try {
    const removed = await env.run(
      "git",
      ["worktree", "remove", "--force", worktreeDir],
      {
        cwd: repoRoot,
        label: `worktree-remove-${refName}`,
        ref: refName,
        commitSha,
        timeoutMs: 30_000,
      }
    );
    if (!removed.result.ok) {
      removeError = removed.result.stderr.trim() || removed.result.error;
    }
  } catch (err) {
    removeError = err instanceof Error ? err.message : String(err);
  }

  if (fs.existsSync(worktreeDir)) {
    fs.rmSync(worktreeDir, { recursive: true, force: true });
  }
  if (fs.existsSync(tempParent)) {
    fs.rmSync(tempParent, { recursive: true, force: true });
  }
  try {
    await env.run("git", ["worktree", "prune"], {
      cwd: repoRoot,
      label: `worktree-prune-${refName}`,
      ref: refName,
      commitSha,
      timeoutMs: 15_000,
    });
  } catch {
    // Cleanup is best-effort; preserve the primary failure and report tree state.
  }
  if (removeError && fs.existsSync(worktreeDir)) {
    throw new Error(`worktree cleanup failed for ${refName}: ${removeError}`);
  }
}
