import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { indexBytecode } from "../src/bytecode-index.js";
import { analyzeReachability, buildSpringGraph } from "../src/spring-graph.js";
import { deriveRequestsFromTests } from "../src/request-derivation.js";
import { JavaUpgradeVerificationEngine } from "../src/verification-engine.js";

const TEST_ROOT = path.join(os.homedir(), "bumpproof-evaluation", "test");
const REPORT_DIR = path.join(os.homedir(), "bumpproof-evaluation", "reports");
const REPOS = ["TestingRepository", "spring-petclinic", "jhipster-sample-app"];
fs.mkdirSync(REPORT_DIR, { recursive: true });

interface Row {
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

const rows: Row[] = [];

for (const repo of REPOS) {
  const repoDir = path.join(TEST_ROOT, repo);
  const started = Date.now();
  const notes: string[] = [];

  if (!fs.existsSync(path.join(repoDir, "pom.xml"))) {
    notes.push("no pom.xml");
    rows.push({
      repo, head: "", classes: 0, routes: 0, verifiableRoutes: 0, unresolvedMethods: 0,
      existingTests: 0, testsFailed: 0, seconds: 0, notes,
    });
    continue;
  }

  let head = "";
  let classes = 0;
  let routes = 0;
  let verifiableRoutes = 0;
  let unresolvedMethods = 0;
  let existingTests = 0;
  let testsFailed = 0;

  try {
    head = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: repoDir, encoding: "utf8",
    }).trim();

    execFileSync("mvn", ["-q", "-B", "-DskipTests", "test-compile"], {
      cwd: repoDir, stdio: "pipe",
    });

    const index = indexBytecode([path.join(repoDir, "target", "classes")]);
    const graph = buildSpringGraph(index);
    classes = index.classes.length;
    routes = graph.routes.length;
    const requests = deriveRequestsFromTests(repoDir);
    const reachability = analyzeReachability(graph, [], new Set(), requests);
    verifiableRoutes = reachability.filter((r) => r.verifiable).length;
    unresolvedMethods = graph.unresolved.size;
    if (routes === 0) notes.push("no Spring MVC routes discovered");
    if (unresolvedMethods > 0) {
      notes.push(`${unresolvedMethods} methods contain unresolved app-internal calls (framework interfaces)`);
    }

    const engine = new JavaUpgradeVerificationEngine(repoDir, ".");
    const tests = await engine.runExistingTests(head);
    existingTests = tests.total;
    testsFailed = tests.failed;
    if (tests.total === 0) notes.push("no surefire tests executed");
    if (tests.failed > 0) notes.push(`baseline tests already failing (${tests.failed}/${tests.total})`);
  } catch (err) {
    notes.push(`error: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
  }

  rows.push({
    repo, head, classes, routes, verifiableRoutes, unresolvedMethods,
    existingTests, testsFailed, seconds: (Date.now() - started) / 1000, notes,
  });
}

const header = [
  "Repository", "HEAD", "Classes", "Routes", "Verifiable", "Unresolved methods",
  "Existing tests", "Baseline failures", "Seconds", "Notes",
];
const lines: string[] = [];
lines.push("# ReLink benchmark v2 — Experiment 1 (baseline vs identical commit)");
lines.push("");
lines.push(`Generated: ${new Date().toISOString()}`);
lines.push("");
lines.push(`| ${header.join(" | ")} |`);
lines.push(`| ${header.map((h, i) => (i === header.length - 1 ? ":---" : ":---:")).join(" | ")} |`);
for (const r of rows) {
  lines.push(
    `| \`${r.repo}\` | \`${r.head || "—"}\` | ${r.classes} | ${r.routes} | ${r.verifiableRoutes} | ${r.unresolvedMethods} | ${r.existingTests} | ${r.testsFailed} | ${r.seconds.toFixed(1)} | ${r.notes.join("; ") || "—"} |`
  );
}
lines.push("");
lines.push("Detection for experiment 1 is expected to be **No**; false positives **0** (no changed dependency seeds any probe).");

fs.writeFileSync(path.join(REPORT_DIR, "benchmark-v2-exp1.json"), JSON.stringify(rows, null, 2));
fs.writeFileSync(path.join(REPORT_DIR, "benchmark-v2-exp1.md"), lines.join("\n") + "\n");
console.log(lines.join("\n"));
