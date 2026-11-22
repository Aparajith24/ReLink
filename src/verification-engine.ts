import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MavenDependencyAdapter,
  MavenNode,
  UpgradeImpactReport,
} from "./maven-adapter.js";

export interface HttpSmokeCheckConfig {
  name: string;
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
  expectedStatus: number;
}

export interface ProjectVerifyConfig {
  projectName: string;
  mavenTestCommand?: string[];
  service: {
    mainClass: string;
    readinessStdoutPattern: string;
    startupTimeoutMs?: number;
  };
  httpSmokeChecks: HttpSmokeCheckConfig[];
}

export interface HttpFlowCheckResult {
  flowName: string;
  endpoint: string;
  httpStatus: number;
  passed: boolean;
  errorType?: string;
  errorMessage?: string;
}

export interface GitRefExecutionResult {
  gitRef: string;
  commitSha: string;
  mavenCompileAndUnitTestPassed: boolean;
  dependencyGraph: MavenNode[];
  httpFlowResults: HttpFlowCheckResult[];
}

/**
 * Git-native Baseline vs. Candidate Java/Maven Verification Engine.
 * Uses isolated `git worktree` checkouts and declarative `verify.config.json`
 * smoke checks (zero hardcoded endpoints or inline pom.xml mutations).
 */
export class JavaUpgradeVerificationEngine {
  private adapter = new MavenDependencyAdapter();

  constructor(
    private repoRoot: string,
    private projectSubpath: string
  ) {}

  /**
   * Checks out `gitRef` into an isolated temporary git worktree, builds and tests
   * the Maven project, starts the configured Java service, and runs all configured HTTP checks.
   */
  async executeGitRef(gitRef: string, port: number): Promise<GitRefExecutionResult> {
    const commitSha = execFileSync("git", ["rev-parse", "--short", gitRef], {
      cwd: this.repoRoot,
      encoding: "utf8",
    }).trim();

    const tmpWorktreeDir = fs.mkdtempSync(
      path.join(os.tmpdir(), `maven-verify-${commitSha}-`)
    );

    execFileSync("git", ["worktree", "add", "--detach", tmpWorktreeDir, gitRef], {
      cwd: this.repoRoot,
      stdio: "pipe",
    });

    try {
      const projectDir = path.join(tmpWorktreeDir, this.projectSubpath);
      const pomFile = path.join(projectDir, "pom.xml");
      const configPath = path.join(projectDir, "verify.config.json");
      const config: ProjectVerifyConfig = JSON.parse(
        fs.readFileSync(configPath, "utf8")
      );

      // 1. Run configured Maven unit test command (default: `mvn test -q`)
      let mavenCompileAndUnitTestPassed = false;
      try {
        execFileSync("mvn", ["-f", pomFile, "test", "-q"], { stdio: "pipe" });
        mavenCompileAndUnitTestPassed = true;
      } catch {
        mavenCompileAndUnitTestPassed = false;
      }

      // 2. Resolve Maven dependency tree in this worktree
      const dependencyGraph = this.adapter.resolveDependencyGraph(projectDir);

      // 3. Build runtime classpath via `mvn dependency:build-classpath`
      const cpFile = path.join(projectDir, "target", "classpath.txt");
      execFileSync(
        "mvn",
        ["-f", pomFile, "dependency:build-classpath", `-Dmdep.outputFile=${cpFile}`, "-q"],
        { stdio: "pipe" }
      );
      const depsClasspath = fs.readFileSync(cpFile, "utf8").trim();
      const classesDir = path.join(projectDir, "target", "classes");
      const fullClasspath = `${classesDir}:${depsClasspath}`;

      // 4. Boot the configured Java service in an isolated child process
      const jvmProc = spawn(
        "java",
        ["-cp", fullClasspath, config.service.mainClass, String(port)],
        { stdio: ["ignore", "pipe", "pipe"] }
      );

      try {
        const { promise: readyPromise, resolve, reject } = Promise.withResolvers<void>();
        const timeoutMs = config.service.startupTimeoutMs ?? 8000;
        const timeout = setTimeout(
          () => reject(new Error(`JVM startup timeout after ${timeoutMs}ms`)),
          timeoutMs
        );

        jvmProc.stdout.on("data", (chunk: Buffer) => {
          if (chunk.toString("utf8").includes(config.service.readinessStdoutPattern)) {
            clearTimeout(timeout);
            resolve();
          }
        });
        jvmProc.on("exit", (code) => {
          clearTimeout(timeout);
          reject(new Error(`JVM exited prematurely with code ${code}`));
        });
        await readyPromise;

        const baseUrl = `http://127.0.0.1:${port}`;
        const httpFlowResults: HttpFlowCheckResult[] = [];

        // 5. Execute all declarative HTTP checks from verify.config.json
        for (const check of config.httpSmokeChecks) {
          const res = await fetch(`${baseUrl}${check.path}`, {
            method: check.method,
            headers: check.headers,
            body: check.body !== undefined ? JSON.stringify(check.body) : undefined,
          });

          const passed = res.status === check.expectedStatus;
          if (passed) {
            httpFlowResults.push({
              flowName: check.name,
              endpoint: `${check.method} ${check.path}`,
              httpStatus: res.status,
              passed: true,
            });
          } else {
            let errorType: string | undefined;
            let errorMessage: string | undefined;
            try {
              const rawBody = await res.text();
              const parsed = JSON.parse(rawBody);
              if (parsed && typeof parsed === "object") {
                if ("error" in parsed && typeof parsed.error === "string") {
                  errorType = parsed.error;
                }
                if ("stackTrace" in parsed && typeof parsed.stackTrace === "string") {
                  errorMessage = parsed.stackTrace;
                } else if ("message" in parsed && typeof parsed.message === "string") {
                  errorMessage = parsed.message;
                }
              }
            } catch {
              // Non-JSON error payload
            }

            httpFlowResults.push({
              flowName: check.name,
              endpoint: `${check.method} ${check.path}`,
              httpStatus: res.status,
              passed: false,
              errorType,
              errorMessage,
            });
          }
        }

        return {
          gitRef,
          commitSha,
          mavenCompileAndUnitTestPassed,
          dependencyGraph,
          httpFlowResults,
        };
      } finally {
        jvmProc.kill("SIGKILL");
      }
    } finally {
      execFileSync("git", ["worktree", "remove", "--force", tmpWorktreeDir], {
        cwd: this.repoRoot,
        stdio: "pipe",
      });
    }
  }

  computeUpgradeImpact(
    baseline: GitRefExecutionResult,
    candidate: GitRefExecutionResult
  ): UpgradeImpactReport {
    return this.adapter.analyzeUpgradeImpact(
      baseline.dependencyGraph,
      candidate.dependencyGraph
    );
  }
}
