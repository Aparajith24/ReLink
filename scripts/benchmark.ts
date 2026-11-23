import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { JavaUpgradeVerificationEngine } from "../src/verification-engine.js";

const TEST_ROOT = path.join(os.homedir(), "bumpproof-evaluation", "test");
const REPORT_DIR = path.join(os.homedir(), "bumpproof-evaluation", "reports");
fs.mkdirSync(REPORT_DIR, { recursive: true });

interface Row {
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

const only = process.env.BP_REPOS?.split(",").map((r) => r.trim()).filter(Boolean);
const repos = fs
  .readdirSync(TEST_ROOT)
  .filter((entry) => fs.statSync(path.join(TEST_ROOT, entry)).isDirectory())
  .filter((entry) => !only || only.includes(entry))
  .sort();

const rows: Row[] = [];

for (const repo of repos) {
  const repoDir = path.join(TEST_ROOT, repo);
  const notes: string[] = [];
  const pomPath = path.join(repoDir, "pom.xml");
  const mavenProject = fs.existsSync(pomPath);
  const started = Date.now();

  let head = "";
  let dependencyTree = false;
  let applicationClasses = 0;
  let httpRoutes = 0;
  let existingTests = 0;
  let springBoot = false;

  if (!mavenProject) {
    notes.push("no pom.xml at repository root");
    rows.push({
      repo,
      head: "",
      mavenProject,
      dependencyTree,
      changedDependencies: 0,
      applicationClasses,
      httpRoutes,
      existingTests,
      newProbes: 0,
      runtimeRegression: false,
      falsePositives: 0,
      seconds: (Date.now() - started) / 1000,
      manualConfiguration: false,
      springBoot,
      notes,
    });
    continue;
  }

  try {
    head = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();

    const pom = fs.readFileSync(pomPath, "utf8");
    const modules = (pom.match(/<module>/g) ?? []).length;
    if (modules > 0) notes.push(`multi-module reactor (${modules} modules); analysis is root-only`);

    const engine = new JavaUpgradeVerificationEngine(repoDir, ".");

    // Experiment 1: baseline vs identical commit. Inspect once, then run existing tests once.
    const inspected = await engine.inspect(head);
    dependencyTree = inspected.graph.length > 0;
    applicationClasses = inspected.analysis.stats.classes;
    httpRoutes = inspected.analysis.stats.httpRoutes;
    existingTests = inspected.analysis.stats.existingTests;
    springBoot = inspected.analysis.stats.springBoot;

    if (inspected.analysis.stats.mainJavaFiles === 0) notes.push("no src/main/java at project root");
    if (!inspected.analysis.mainClass) notes.push("no `public static void main` discovered");
    if (springBoot) notes.push("Spring Boot: controller→service call-graph not implemented, so routes never map to uncovered call sites");
    if (httpRoutes === 0) notes.push("no HTTP routes discovered");
    notes.push("experiment 1 seeds no changed namespaces, so call-site discovery is not exercised");

    const tests = await engine.runExistingTests(head);
    if (tests.total === 0) notes.push("zero JUnit tests executed (module may skip tests or use a different runner)");
    if (tests.failed > 0) {
      notes.push(`existing tests already failing before any upgrade (${tests.failed}/${tests.total}) — must not be attributed to upgrades`);
    }
  } catch (err) {
    notes.push(`error: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
  }

  rows.push({
    repo,
    head,
    mavenProject,
    dependencyTree,
    changedDependencies: 0,
    applicationClasses,
    httpRoutes,
    existingTests,
    newProbes: 0,
    runtimeRegression: false,
    falsePositives: 0,
    seconds: (Date.now() - started) / 1000,
    manualConfiguration: false,
    springBoot,
    notes,
  });
}

const header = [
  "Repository",
  "Maven project",
  "Dependency tree",
  "Changed deps",
  "App classes",
  "HTTP routes",
  "Existing tests",
  "New probes",
  "Runtime regression",
  "False positives",
  "Seconds",
  "Manual config",
  "Missed / notes",
];

const lines: string[] = [];
lines.push("# BumpProof benchmark — Experiment 1 (baseline vs identical commit)");
lines.push("");
lines.push(`Generated: ${new Date().toISOString()}`);
lines.push("");
lines.push(`| ${header.join(" | ")} |`);
lines.push(`| ${header.map((h, i) => (i === 0 || i === header.length - 1 ? ":---" : ":---:")).join(" | ")} |`);

for (const row of rows) {
  lines.push(
    `| \`${row.repo}\` | ${row.mavenProject ? "Pass" : "Fail"} | ${row.dependencyTree ? "Pass" : "Fail"} | ${row.changedDependencies} | ${row.applicationClasses} | ${row.httpRoutes} | ${row.existingTests} | ${row.newProbes} | ${row.runtimeRegression ? "Yes" : "No"} | ${row.falsePositives} | ${row.seconds.toFixed(1)} | ${row.manualConfiguration ? "Yes" : "No"} | ${row.notes.join("; ")} |`
  );
}

fs.writeFileSync(path.join(REPORT_DIR, "experiment-1.json"), JSON.stringify(rows, null, 2));
fs.writeFileSync(path.join(REPORT_DIR, "experiment-1.md"), lines.join("\n") + "\n", "utf8");
console.log(lines.join("\n"));
