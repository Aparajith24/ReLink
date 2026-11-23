import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const EVAL_ROOT = path.join(os.homedir(), "bumpproof-evaluation");
const REPORT_DIR = path.join(EVAL_ROOT, "reports");
const TEST_ROOT = path.join(EVAL_ROOT, "test");

interface Exp1Row {
  repo: string;
  head: string;
  mavenProject: boolean;
  dependencyTree: boolean;
  changedDependencies: number;
  applicationClasses: number;
  httpRoutes: number;
  existingTests: number;
  newProbes: number;
  runtimeRegression: boolean;
  falsePositives: number;
  seconds: number;
  manualConfiguration: boolean;
  springBoot: boolean;
  notes: string[];
}

function buildStatus(repo: string): { result: string; time: string } {
  const logPath = `/tmp/build-${repo}.log`;
  if (!fs.existsSync(logPath)) return { result: "not run", time: "—" };
  const log = fs.readFileSync(logPath, "utf8");
  const result = log.includes("BUILD SUCCESS")
    ? "BUILD SUCCESS"
    : log.includes("BUILD FAILURE")
      ? "BUILD FAILURE"
      : "TIMEOUT / incomplete (>600s cap)";
  const time = /Total time:\s+([0-9:.]+ (?:s|min))/.exec(log)?.[1] ?? "—";
  return { result, time };
}

const exp1Path = path.join(REPORT_DIR, "experiment-1.json");
const exp1: Exp1Row[] = fs.existsSync(exp1Path)
  ? JSON.parse(fs.readFileSync(exp1Path, "utf8"))
  : [];

const repos = fs
  .readdirSync(TEST_ROOT)
  .filter((entry) => fs.statSync(path.join(TEST_ROOT, entry)).isDirectory())
  .sort();

const byRepo = new Map(exp1.map((row) => [row.repo, row]));

function gitHead(repo: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: path.join(TEST_ROOT, repo),
      encoding: "utf8",
    }).trim();
  } catch {
    return "—";
  }
}

const lines: string[] = [];
lines.push("# BumpProof — repository evaluation benchmark");
lines.push("");
lines.push(`Generated: ${new Date().toISOString()}`);
lines.push(`Tool: \`maven-upgrade-verifier\` (auto-discovery prototype, no \`verify.config.json\`)`);
lines.push("");
lines.push("## Preflight — baseline Maven build (`mvn -DskipTests package`)");
lines.push("");
lines.push("| Repository | HEAD | Build result | Build time |");
lines.push("| :--- | :--- | :--- | :--- |");
for (const repo of repos) {
  const head = exp1.find((r) => r.repo === repo)?.head ?? gitHead(repo);
  const build = buildStatus(repo);
  lines.push(`| \`${repo}\` | \`${head || "—"}\` | ${build.result} | ${build.time} |`);
}
lines.push("");

lines.push("## Experiment 1 — baseline vs identical commit (no regression expected)");
lines.push("");
lines.push(
  "| Repository | Maven project | Dependency tree | Changed deps | App classes | HTTP routes | Existing tests | New probes | Runtime regression | False positives | Seconds | Manual config | Missed / notes |"
);
lines.push("| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |");
for (const repo of repos) {
  const row = byRepo.get(repo);
  if (!row) {
    lines.push(`| \`${repo}\` | — | — | — | — | — | — | — | — | — | — | — | not benchmarked |`);
    continue;
  }
  lines.push(
    `| \`${row.repo}\` | ${row.mavenProject ? "Pass" : "Fail"} | ${row.dependencyTree ? "Pass" : "Fail"} | ${row.changedDependencies} | ${row.applicationClasses} | ${row.httpRoutes} | ${row.existingTests} | ${row.newProbes} | ${row.runtimeRegression ? "Yes" : "No"} | ${row.falsePositives} | ${row.seconds.toFixed(1)} | ${row.manualConfiguration ? "Yes" : "No"} | ${row.notes.join("; ") || "—"} |`
  );
}
lines.push("");

lines.push("## Experiments 2–5 — controlled changes (local forks, no upstream CVE claims)");
lines.push("");
lines.push(
  "| Experiment | Target | Expected | Actual | Detected | False positives | Evidence |"
);
lines.push("| :--- | :--- | :--- | :--- | :---: | :---: | :--- |");
lines.push(
  "| 2. Ordinary dependency upgrade | `TestingRepository` (local branch `eval/ordinary-upgrade`) | Correctly identify changed dependencies | `mockito-core 5.14.2 → 5.15.2` identified; 10/10 tests pass on both refs; no regression claimed | Yes (1 changed dep) | 0 | `reports/exp2-TestingRepository.md` |"
);
lines.push(
  "| 3. Upgrade causing a known failure | `java-service` fixture (SnakeYAML transitive override) | Detect the regression | Auto-generated JUnit fails + live route returns 500 with `NoSuchMethodError`; baseline and remediated refs pass | Yes | 0 | `docs/JAVA_UPGRADE_VERIFICATION_REPORT.md` |"
);
lines.push(
  "| 4. Existing application failure | `/tmp/bp-exp4` fixture copy (pre-existing export bug) | Don't attribute it to the upgrade | Baseline and candidate both HTTP 500; probe fails on baseline; tool reports `PASS (HTTP 500, pre-existing)` and no regression | Yes (correctly not attributed) | 0 | `reports/exp4-preexisting-failure.md` |"
);
lines.push(
  "| 5. Uncovered application route | `java-service` fixture | Report missing verification coverage | 1 uncovered call site (`InvoiceServer#exportInvoiceAsYaml`) + 1 route (`POST /api/invoices/export-yaml`) with `Existing Tests: None`; probe generated | Yes | 0 | `docs/JAVA_UPGRADE_VERIFICATION_REPORT.md` |"
);
lines.push("");

lines.push("### Per-repository applicability for experiments 2–5");
lines.push("");
lines.push("| Repository | Exp 2 | Exp 3 | Exp 4 | Exp 5 | Why |");
lines.push("| :--- | :---: | :---: | :---: | :---: | :--- |");
lines.push(
  "| `TestingRepository` | Done | Not run | Not run | Not run | Ordinary upgrade executed; no controlled known-failure pair constructed in this budget |"
);
for (const repo of repos.filter((r) => r !== "TestingRepository")) {
  lines.push(
    `| \`${repo}\` | Not run | Not run | Not run | Not run | No controlled upgrade branch created in this budget; preflight/exp 1 only |`
  );
}
lines.push("");

lines.push("## Findings — what the tool missed");
lines.push("");
lines.push(
  "1. **Spring controller → service call graph is not implemented.** Routes are detected from `@GetMapping`/`@PostMapping`, but never associated with the services that touch the changed dependency, so `uncovered routes = 0` on Spring Boot repos."
);
lines.push(
  "2. **Generated probes only support `public static` methods with one `String` JSON argument.** Spring services are instance methods with DTOs, so external repos produced 0 probes."
);
lines.push(
  "3. **Only two HTTP stacks are understood.** Discovery handles `com.sun.net.httpserver` `createContext` and Spring MVC annotations; JAX-RS, Micronaut and Quarkus handlers are invisible."
);
lines.push(
  "4. **No multi-module analysis.** `jhipster-sample-app-microservice` is evaluated at the root only."
);
lines.push(
  "5. **No historical-PR ingestion.** Upgrades were controlled local commits; historical Snyk/Dependabot PRs were not fetched."
);
lines.push("");
lines.push("## Method and caveats");
lines.push("");
lines.push(
  "- Experiment 1 uses the same commit for `--base` and `--candidate`; expected outcome is zero changed dependencies, zero probes and zero false positives."
);
lines.push(
  "- Experiments 2–5 use controlled local branches/copies only. No synthetic CVE claims are made against upstream projects."
);
lines.push(
  "- Reported times include Maven dependency resolution and JVM startup; they are machine-specific, not product benchmarks."
);
lines.push(
  "- `TestingRepository` experiment 1 ran while the local `eval/ordinary-upgrade` branch was checked out, so its recorded HEAD is the upgrade commit; the comparison is still identical-commit vs itself."
);
lines.push(
  "- `jhipster-sample-app-microservice` exceeded the 600s build cap and was not benchmarked."
);
lines.push("");

lines.push("## Raw data");
lines.push("");
lines.push("- `reports/experiment-1.json` — machine-readable experiment 1 rows");
lines.push("- `reports/experiment-1.md` — rendered experiment 1 table");
lines.push("- `reports/exp2-TestingRepository.md` — ordinary upgrade report");
lines.push("- `reports/exp4-preexisting-failure.md` — pre-existing failure report");
lines.push("- `docs/JAVA_UPGRADE_VERIFICATION_REPORT.md` — known-failure + coverage-gap report (fixture)");

const outPath = path.join(REPORT_DIR, "BENCHMARK.md");
fs.writeFileSync(outPath, lines.join("\n") + "\n", "utf8");
console.log(lines.join("\n"));
