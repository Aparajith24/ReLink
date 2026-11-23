import { execFileSync } from "node:child_process";
import { indexBytecode } from "../src/bytecode-index.js";
import { analyzeReachability, buildSpringGraph } from "../src/spring-graph.js";
import { deriveRequestsFromTests } from "../src/request-derivation.js";
import os from "node:os";
import path from "node:path";

const repo = process.argv[2] ?? "spring-petclinic";
const projectDir = path.join(os.homedir(), "bumpproof-evaluation/test", repo);

execFileSync("mvn", ["-q", "-B", "-DskipTests", "test-compile"], {
  cwd: projectDir,
  stdio: "pipe",
});

const index = indexBytecode([path.join(projectDir, "target", "classes")]);
const graph = buildSpringGraph(index);
const requests = deriveRequestsFromTests(projectDir);
const reachability = analyzeReachability(graph, [], new Set(), requests);

const verifiable = reachability.filter((r) => r.verifiable).length;
const percent = reachability.length === 0 ? 0 : Math.round((verifiable / reachability.length) * 100);

console.log(`repo: ${repo}`);
console.log(`routes: ${reachability.length}, verifiable: ${verifiable} (${percent}%)`);
console.log(`derived requests from tests: ${requests.length}`);
console.log("");

for (const r of reachability) {
  const probe = r.probe
    ? `${r.probe.httpMethod} ${r.probe.path}${
        r.probe.formParams ? ` form=${Object.keys(r.probe.formParams).join(",")}` : ""
      }${r.probe.jsonBody ? " json" : ""}`
    : `unverified — ${r.unverifiedReason}`;
  console.log(`${r.route.httpMethod.padEnd(6)} ${r.route.path.padEnd(48)} ${probe}`);
}
