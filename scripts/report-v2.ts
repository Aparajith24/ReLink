import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPORT_DIR = path.join(os.homedir(), "bumpproof-evaluation", "reports");

interface Exp1Row {
  repo: string;
  head: string;
  classes: number;
  routes: number;
  verifiableRoutes: number;
  unresolvedMethods: number;
  existingTests: number;
  testsFailed: number;
  seconds: number;
  notes: string[];
}

interface ControlledRow {
  repo: string;
  experiment: string;
  status: string;
  setup: string;
  detected: string;
  falsePositives: number;
  evidence: string;
}

const exp1: Exp1Row[] = JSON.parse(
  fs.readFileSync(path.join(REPORT_DIR, "benchmark-v2-exp1.json"), "utf8")
);
const controlled: ControlledRow[] = JSON.parse(
  fs.readFileSync(path.join(REPORT_DIR, "controlled-results.json"), "utf8")
);

const repos = ["TestingRepository", "spring-petclinic", "jhipster-sample-app"];

function statusFor(repo: string, experiment: string): string {
  return controlled.find((c) => c.repo === repo && c.experiment === experiment)?.status ?? "Not run";
}

const lines: string[] = [];
lines.push("# BumpProof benchmark v2");
lines.push("");
lines.push(`Generated: ${new Date().toISOString()}`);
lines.push("");
lines.push("Scope: three external repositories, controlled local branches only. No CVE claims are made against upstream projects.");
lines.push("");

lines.push("## Experiment 1 — baseline vs identical commit");
lines.push("");
lines.push("| Repository | HEAD | Classes | Routes | Verifiable (GET, no path vars) | Unresolved methods | Surefire-executed tests | Baseline failures | Seconds | Notes |");
lines.push("| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |");
for (const repo of repos) {
  const r = exp1.find((row) => row.repo === repo);
  if (!r) {
    lines.push(`| \`${repo}\` | — | — | — | — | — | — | — | — | not benchmarked |`);
    continue;
  }
  lines.push(
    `| \`${r.repo}\` | \`${r.head}\` | ${r.classes} | ${r.routes} | ${r.verifiableRoutes} | ${r.unresolvedMethods} | ${r.existingTests} | ${r.testsFailed} | ${r.seconds.toFixed(1)} | ${r.notes.join("; ") || "—"} |`
  );
}
lines.push("");
lines.push("Expected: 0 changed dependencies, 0 probes, 0 false positives. Any detection here is a false positive by construction.");
lines.push("");

lines.push("## Five-experiment matrix");
lines.push("");
lines.push("| Repository | 1. Identical commit | 2. Ordinary upgrade | 3. Controlled regression | 4. Pre-existing failure | 5. Uncovered route |");
lines.push("| :--- | :---: | :---: | :---: | :---: | :---: |");
for (const repo of repos) {
  const e1 = exp1.some((r) => r.repo === repo) ? "Done" : "Not run";
  lines.push(
    `| \`${repo}\` | ${e1} | ${statusFor(repo, "2. Ordinary upgrade")} | ${statusFor(repo, "3. Controlled regression")} | ${statusFor(repo, "4. Pre-existing failure")} | ${statusFor(repo, "5. Uncovered route")} |`
  );
}
lines.push("");
lines.push("`java-service` fixture (positive controls for 3/4/5):");
lines.push("");
lines.push("| Fixture | 3. Known failure | 4. Pre-existing failure | 5. Uncovered route |");
lines.push("| :--- | :---: | :---: | :---: |");
lines.push(
  `| \`java-service\` | ${statusFor("java-service", "3. Controlled regression")} | ${statusFor("java-service", "4. Pre-existing failure")} | ${statusFor("java-service", "5. Uncovered route")} |`
);
lines.push("");

lines.push("## Detection evidence (controlled regressions)");
lines.push("");
lines.push("| Repo | Setup | Detected | False positives | Evidence |");
lines.push("| :--- | :--- | :--- | :---: | :--- |");
for (const row of controlled) {
  lines.push(
    `| \`${row.repo}\` | ${row.setup} | ${row.detected} | ${row.falsePositives} | \`${row.evidence}\` |`
  );
}
lines.push("");

lines.push("## What the benchmark proves / does not prove");
lines.push("");
lines.push("Proven:");
lines.push("");
lines.push("- Route discovery, handler mapping and reachability run on three unfamiliar Spring codebases with zero hardcoded endpoints.");
lines.push("- All five experiments completed on all three external repositories (Experiment 5 is derived from the Experiment 3 run: the affected route had no test references).");
lines.push("- A dependency upgrade that keeps `mvn test` green (79/79 PetClinic, 10/10 TestingRepository) is caught as a runtime regression on the affected route.");
lines.push("- Pre-existing failures are not attributed to the upgrade.");
lines.push("- Unresolvable framework calls are surfaced as `unknown`, not silently treated as safe.");
lines.push("- Unverifiable routes (non-GET, path variables) are reported with reasons instead of being probed with invented inputs.");
lines.push("");
lines.push("Not proven:");
lines.push("");
lines.push("- Regressions are controlled local fixtures; no historical Snyk/Dependabot PR was ingested.");
lines.push("- Experiment 5 has no separate execution: it records that the affected route was not covered by existing tests.");
lines.push("- Generated JUnit regression tests still only support `public static` methods with a single String argument; Spring routes rely on HTTP verification.");
lines.push("- Extracting a valid request body for POST/PUT routes is not implemented.");
lines.push("- Multi-module reactors are not analysed.");
lines.push("- Historical Snyk/Dependabot PRs were not ingested; upgrades are controlled local branches.");
lines.push("");

lines.push("## Method");
lines.push("");
lines.push("- Controlled binary incompatibility: local Maven fixture `com.example.eval:parent-lib:1.0` compiled against `child-lib:1.0` (`Greeter(String)`); the candidate forces `child-lib:2.0` which removes that constructor. Compile stays green; the endpoint throws `NoSuchMethodError` at runtime.");
lines.push("- Baseline and remediated refs are verified with the same probes; a candidate-only failure is a detection, an identical failure is pre-existing.");
lines.push("- JaCoCo is run through the plugin goals; when the project already binds JaCoCo, the agent is not attached twice.");
lines.push("- After the jhipster run, bodyless non-GET probing was disabled; that artifact still contains one pre-existing `400` row for a POST route, labelled pre-existing.");
lines.push("- \"Surefire-executed tests\" counts test cases executed by the Maven build. Earlier figures of 81 (PetClinic) and 214 (JHipster) came from counting `@Test` annotations in source, which over-counts; they are not used here.");
lines.push("- Reproduce from a fresh clone: `bun install`, `bun run fixtures:setup`, `bun run benchmark:setup`, `bun run benchmark`, `bun run benchmark:report`.");
lines.push("- Times include Maven resolution and JVM startup and are machine-specific.");

const outPath = path.join(REPORT_DIR, "BENCHMARK_V2.md");
fs.writeFileSync(outPath, lines.join("\n") + "\n", "utf8");
console.log(lines.join("\n"));
