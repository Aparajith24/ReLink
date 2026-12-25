import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

export function runGit(repo: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  }
}

export function initGitRepo(repo: string, files: Record<string, string>, message: string): void {
  fs.mkdirSync(repo, { recursive: true });
  runGit(repo, ["init", "-b", "main"]);
  runGit(repo, ["config", "user.name", "ReLink Test"]);
  runGit(repo, ["config", "user.email", "test@relink.invalid"]);
  writeFiles(repo, files);
  runGit(repo, ["add", "-A"]);
  runGit(repo, ["commit", "-m", message]);
}

export function commitFiles(repo: string, files: Record<string, string>, message: string): void {
  writeFiles(repo, files);
  runGit(repo, ["add", "-A"]);
  runGit(repo, ["commit", "-m", message]);
}

export function createBranch(repo: string, branch: string): void {
  runGit(repo, ["checkout", "-b", branch]);
}

export function checkout(repo: string, ref: string): void {
  runGit(repo, ["checkout", ref]);
}

export function writeConfig(file: string, value: unknown): string {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  return file;
}

export function readJson<T = Record<string, unknown>>(file: string): T {
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

export function worktreeCount(repo: string): number {
  const output = runGit(repo, ["worktree", "list", "--porcelain"]);
  return output
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree ")).length;
}
