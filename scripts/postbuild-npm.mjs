import fs from "node:fs";

const file = "dist/cli.js";
const source = fs.readFileSync(file, "utf8");
if (!source.startsWith("#!")) {
  fs.writeFileSync(file, `#!/usr/bin/env node\n${source}`);
}
fs.chmodSync(file, 0o755);
console.log("prepared", file);
