import { indexBytecode } from "../src/bytecode-index.js";
import path from "node:path";
import os from "node:os";

const idx = indexBytecode([
  path.join(os.homedir(), "bumpproof-evaluation/test/spring-petclinic/target/classes"),
]);

console.log("indexed classes:", idx.classes.length);

const isHttpMapping = (a: { desc: string }) =>
  a.desc.includes("GetMapping") ||
  a.desc.includes("PostMapping") ||
  a.desc.includes("RequestMapping");

let annotatedMethods = 0;
const examples: string[] = [];
for (const c of idx.classes) {
  for (const m of c.methods) {
    if (m.annotations.some(isHttpMapping)) {
      annotatedMethods++;
      if (examples.length < 6) {
        examples.push(
          `${c.name}#${m.name}  [${m.annotations
            .filter(isHttpMapping)
            .map((a) => `${a.desc.split("/").pop()?.replace(";", "")}${JSON.stringify(a.values)}`)
            .join(", ")}]`
        );
      }
    }
  }
}
console.log("methods with HTTP mapping annotations:", annotatedMethods);
console.log(examples.join("\n"));
