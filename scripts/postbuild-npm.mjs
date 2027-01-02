import fs from "node:fs";

for (const file of ["dist/cli.js", "dist/webhook-server.js"]) {
  const source = fs.readFileSync(file, "utf8");
  if (!source.startsWith("#!")) {
    fs.writeFileSync(file, `#!/usr/bin/env node\n${source}`);
  }
  fs.chmodSync(file, 0o755);
  console.log("prepared", file);
}
