import { execFileSync } from "node:child_process";
import { indexBytecode } from "../src/bytecode-index.js";
import { analyzeReachability, buildSpringGraph } from "../src/spring-graph.js";
import { runJacoco } from "../src/jacoco.js";
import os from "node:os";
import path from "node:path";

const repo = process.argv[2] ?? "spring-petclinic";
const changedPackages = (process.argv[3] ?? "org.springframework.data.domain").split(",");
const projectDir = path.join(os.homedir(), "bumpproof-evaluation/test", repo);

execFileSync("mvn", ["-q", "-B", "-DskipTests", "test-compile"], {
  cwd: projectDir,
  stdio: "pipe",
});

const index = indexBytecode([path.join(projectDir, "target", "classes")]);
const graph = buildSpringGraph(index);

const coverage = runJacoco(projectDir, (args) => {
  try {
    execFileSync("mvn", ["-q", "-B", ...args], { cwd: projectDir, stdio: "pipe" });
  } catch {
    // test failures still produce coverage; parse whatever exists
  }
});

const results = analyzeReachability(graph, changedPackages, coverage.covered);

const byStatus = { reached: 0, not_reached: 0, unknown: 0 };
for (const r of results) byStatus[r.status]++;

console.log(`repo: ${repo}`);
console.log(`changed packages: ${changedPackages.join(", ")}`);
console.log(`classes: ${index.classes.length}, routes: ${graph.routes.length}`);
console.log(
  `jacoco: ok=${coverage.ok} coveredMethods=${coverage.coveredMethodCount} classes=${coverage.classCount}${coverage.note ? ` note=${coverage.note}` : ""}`
);
console.log(`reachability: reached=${byStatus.reached} unknown=${byStatus.unknown} not_reached=${byStatus.not_reached}`);
console.log("");

for (const r of results) {
  console.log(
    `${r.status.padEnd(11)} ${`${r.route.httpMethod} ${r.route.path}`.padEnd(44)} covered=${r.coveredMethodCount}/${r.reachableMethodCount}` +
      (r.changedReferences.length > 0 ? `\n              refs: ${r.changedReferences.slice(0, 3).join(", ")}` : "") +
      (r.unresolvedOnPath.length > 0
        ? `\n              unresolved: ${r.unresolvedOnPath.slice(0, 2).join(", ")}`
        : "")
  );
}
