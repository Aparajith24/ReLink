#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const builds = [
  { file: "docker/node.Dockerfile", args: [], tag: "relink-sandbox-node:0.1.0" },
  {
    file: "docker/python.Dockerfile",
    args: ["--build-arg", "PYTHON_VERSION=3.12"],
    tag: "relink-sandbox-python:0.1.0",
  },
  {
    file: "docker/python.Dockerfile",
    args: ["--build-arg", "PYTHON_VERSION=3.9"],
    tag: "relink-sandbox-python39:0.1.0",
  },
  {
    file: "docker/python.Dockerfile",
    args: ["--build-arg", "PYTHON_VERSION=3.14"],
    tag: "relink-sandbox-python314:0.1.0",
  },
  { file: "docker/java.Dockerfile", args: [], tag: "relink-sandbox-java:0.1.0" },
];

for (const build of builds) {
  console.log(`Building ${build.tag} from ${build.file}...`);
  const result = spawnSync(
    "docker",
    ["build", "-f", build.file, ...build.args, "-t", build.tag, "."],
    { cwd: root, stdio: "inherit" }
  );
  if (result.error || result.status !== 0) {
    console.error(
      `Failed to build ${build.tag}: ${result.error?.message ?? `docker exited ${result.status}`}`
    );
    process.exit(result.status ?? 1);
  }
}

console.log("Built relink-sandbox-{node,python,python39,python314,java}:0.1.0");
