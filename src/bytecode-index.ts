import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSafeEnv } from "./core/executor.js";

const ASM_VERSION = "9.7.1";
const INDEXER_SOURCE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "tools",
  "bytecode-indexer",
  "BytecodeIndexer.java"
);

export interface InvokeRef {
  opcode: string;
  owner: string;
  name: string;
  desc: string;
}

export interface FieldRef {
  opcode: string;
  owner: string;
  name: string;
  desc: string;
}

export interface IndexedAnnotation {
  desc: string;
  values: Record<string, string>;
}

export interface IndexedField {
  name: string;
  desc: string;
  annotations: IndexedAnnotation[];
}

export interface IndexedMethod {
  name: string;
  desc: string;
  isStatic: boolean;
  visibility: string;
  annotations: IndexedAnnotation[];
  calls: InvokeRef[];
  fieldAccess: FieldRef[];
}

export interface IndexedClass {
  name: string;
  superName: string;
  interfaces: string[];
  annotations: IndexedAnnotation[];
  fields: IndexedField[];
  methods: IndexedMethod[];
}

export interface BytecodeIndex {
  classes: IndexedClass[];
}

function ensureAsmJar(): string {
  const jar = path.join(
    os.homedir(),
    ".m2",
    "repository",
    "org",
    "ow2",
    "asm",
    "asm",
    ASM_VERSION,
    `asm-${ASM_VERSION}.jar`
  );
  if (!fs.existsSync(jar)) {
    execFileSync(
      "mvn",
      ["dependency:get", `-Dartifact=org.ow2.asm:asm:${ASM_VERSION}`, "-q"],
      { stdio: "pipe", env: buildSafeEnv(), timeout: 120_000 }
    );
  }
  return jar;
}

/**
 * Indexes directories of `.class` files and/or JARs via the single-file ASM indexer.
 * Returns parsed JSON; the index file lives only in a temp dir.
 */
export function indexBytecode(inputs: string[]): BytecodeIndex {
  if (inputs.length === 0) return { classes: [] };
  const asmJar = ensureAsmJar();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bp-index-"));
  const outFile = path.join(tmpDir, "index.json");
  try {
    try {
      execFileSync("java", ["-cp", asmJar, INDEXER_SOURCE, "--out", outFile, ...inputs], {
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 64 * 1024 * 1024,
        env: buildSafeEnv(),
        timeout: 120_000,
      });
    } catch (err) {
      const stderr =
        err && typeof err === "object" && "stderr" in err && err.stderr
          ? String(err.stderr)
          : "";
      const stdout =
        err && typeof err === "object" && "stdout" in err && err.stdout
          ? String(err.stdout)
          : "";
      throw new Error(
        `bytecode indexer failed: ${err instanceof Error ? err.message : String(err)} ${stderr} ${stdout}`.trim()
      );
    }
    return JSON.parse(fs.readFileSync(outFile, "utf8")) as BytecodeIndex;
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort temporary index cleanup.
    }
  }
}
