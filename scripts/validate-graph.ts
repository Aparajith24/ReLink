import { indexBytecode } from "../src/bytecode-index.js";
import { buildSpringGraph, reachableMethods } from "../src/spring-graph.js";
import os from "node:os";
import path from "node:path";

const repo = process.argv[2] ?? "spring-petclinic";
const classesDir = path.join(
  os.homedir(),
  "bumpproof-evaluation/test",
  repo,
  "target/classes"
);

const index = indexBytecode([classesDir]);
const graph = buildSpringGraph(index);

console.log(`indexed classes: ${index.classes.length}`);
console.log(`controllers: ${graph.controllers.length}`);
console.log(`routes: ${graph.routes.length}`);

for (const route of graph.routes) {
  const reachable = reachableMethods(graph, [route.methodKey]);
  const services = Array.from(reachable)
    .filter((k) => k !== route.methodKey)
    .map((k) => k.replace(/\//g, "."))
    .slice(0, 4);
  console.log(
    `${route.httpMethod.padEnd(6)} ${route.path.padEnd(22)} <- ${route.controller.split("/").pop()}#${route.methodName}  (reachable methods: ${reachable.size})`
  );
  if (services.length > 0) console.log(`         => ${services.join(", ")}`);
}
