import fs from "node:fs";
import path from "node:path";
import type { EcosystemId, FrameworkProfile } from "./types.js";

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  "build",
  "target",
  "coverage",
  ".next",
  ".nuxt",
  ".gradle",
  ".relink",
]);

const MAX_SOURCE_FILES = 250;
const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_COMBINED_BYTES = 2 * 1024 * 1024;

export interface DetectFrameworkOptions {
  ecosystem: EcosystemId;
  projectDir: string;
  manifestText?: string;
  sourceText?: string;
  dependencies?: Record<string, string>;
}

function walkFiles(root: string, extensions: Set<string>): string[] {
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  const visited = new Set<string>();
  const walk = (dir: string, depth: number) => {
    if (out.length >= MAX_SOURCE_FILES || depth > 8) return;
    let real: string;
    try {
      real = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (visited.has(real)) return;
    visited.add(real);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile() && extensions.has(path.extname(entry.name).toLowerCase())) {
        out.push(path.join(dir, entry.name));
      }
      if (out.length >= MAX_SOURCE_FILES) break;
    }
  };
  walk(root, 0);
  return out.sort();
}

function readProjectSource(root: string, extensions: Set<string>): string {
  const chunks: string[] = [];
  let total = 0;
  for (const file of walkFiles(root, extensions)) {
    let text: string;
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) continue;
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    chunks.push(`\n/* ${path.relative(root, file).replace(/\\/g, "/")} */\n${text}`);
    total += text.length;
    if (total >= MAX_COMBINED_BYTES) break;
  }
  return chunks.join("");
}

function readManifestText(root: string): string {
  const names = [
    "package.json",
    "requirements.txt",
    "pyproject.toml",
    "setup.py",
    "setup.cfg",
    "Pipfile",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
  ];
  const chunks: string[] = [];
  for (const name of names) {
    const file = path.join(root, name);
    try {
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        chunks.push(fs.readFileSync(file, "utf8"));
      }
    } catch {
      // Best-effort metadata only.
    }
  }
  return chunks.join("\n");
}

function readPackageDependencies(root: string): Record<string, string> {
  const file = path.join(root, "package.json");
  try {
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const result: Record<string, string> = {};
    for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      const block = parsed[section];
      if (!block || typeof block !== "object" || Array.isArray(block)) continue;
      for (const [name, version] of Object.entries(block as Record<string, unknown>)) {
        if (typeof version === "string") result[name] = version;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function uniqueEvidence(values: string[]): string[] {
  return Array.from(new Set(values)).slice(0, 12);
}

function detectNode(
  projectDir: string,
  sourceText: string | undefined,
  manifestText: string | undefined,
  dependencies: Record<string, string> | undefined
): FrameworkProfile {
  const deps = dependencies ?? readPackageDependencies(projectDir);
  const source = sourceText ?? readProjectSource(projectDir, new Set([".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts"]));
  const manifest = manifestText ?? readManifestText(projectDir);
  const frameworks: string[] = [];
  const evidence: string[] = [];
  const add = (name: string, reason: string) => {
    if (!frameworks.includes(name)) frameworks.push(name);
    evidence.push(reason);
  };

  const hasDep = (name: string) => Object.prototype.hasOwnProperty.call(deps, name);
  if (hasDep("react-native") || hasDep("expo") || /\breact-native\b/.test(`${source}\n${manifest}`)) {
    add("react-native", "mobile runtime is not verified by Relink");
  }
  if (hasDep("electron") || /\belectron\b/.test(manifest)) {
    add("electron", "desktop Electron runtime is not verified by Relink");
  }
  if (hasDep("@nestjs/core") || /\bNestFactory\s*\.\s*create\b|\@Controller\s*\(/.test(source)) {
    add("nestjs", hasDep("@nestjs/core") ? "dependency:@nestjs/core" : "source:nest");
  }
  if (hasDep("next") || /next\.config\.(?:js|mjs|cjs|ts)$/i.test(manifest)) {
    add("next", hasDep("next") ? "dependency:next" : "file:next.config");
  }
  if (hasDep("nuxt") || /\bdefineNuxtConfig\b/.test(source)) {
    add("nuxt", hasDep("nuxt") ? "dependency:nuxt" : "source:nuxt");
  }
  if (hasDep("express") || /\bexpress\s*\(\s*\)/.test(source)) {
    add("express", hasDep("express") ? "dependency:express" : "source:express");
  }
  if (hasDep("fastify") || /\bFastify\s*\(/.test(source)) {
    add("fastify", hasDep("fastify") ? "dependency:fastify" : "source:fastify");
  }
  if (hasDep("koa") || /\bnew\s+Koa\s*\(/.test(source)) {
    add("koa", hasDep("koa") ? "dependency:koa" : "source:koa");
  }
  if (hasDep("@hapi/hapi") || hasDep("hapi")) add("hapi", "dependency:hapi");
  if (hasDep("restify")) add("restify", "dependency:restify");

  const unsupported = frameworks.find((name) => name === "react-native" || name === "electron");
  if (unsupported) {
    return {
      ecosystem: "node",
      frameworks,
      primary: unsupported,
      support: "unsupported",
      evidence: uniqueEvidence(evidence),
      reason: unsupported === "react-native"
        ? "React Native/mobile runtime verification is not supported"
        : "Electron desktop runtime verification is not supported",
    };
  }
  const primary = frameworks[0] ?? null;
  return {
    ecosystem: "node",
    frameworks,
    primary,
    support: primary ? "runtime" : "unknown",
    evidence: uniqueEvidence(evidence),
  };
}

function detectPython(
  projectDir: string,
  sourceText: string | undefined,
  manifestText: string | undefined
): FrameworkProfile {
  const source = sourceText ?? readProjectSource(projectDir, new Set([".py"]));
  const manifest = manifestText ?? readManifestText(projectDir);
  const combined = `${manifest}\n${source}`;
  const frameworks: string[] = [];
  const evidence: string[] = [];
  const add = (name: string, reason: string) => {
    if (!frameworks.includes(name)) frameworks.push(name);
    evidence.push(reason);
  };

  if (/\b(?:from\s+fastapi\s+import|import\s+fastapi|FastAPI\s*\()/.test(combined)) {
    add("fastapi", "source:fastapi");
  }
  if (/\b(?:from\s+flask\s+import|import\s+flask|Flask\s*\()/.test(combined)) {
    add("flask", "source:flask");
  }
  if (fs.existsSync(path.join(projectDir, "manage.py")) || /\b(?:django|DJANGO_SETTINGS_MODULE)\b/.test(combined)) {
    add("django", "source:django");
  }
  if (frameworks.length === 0 && /\b(?:tornado|aiohttp)\b/.test(combined)) {
    const unsupported = /\btornado\b/.test(combined) ? "tornado" : "aiohttp";
    add(unsupported, `source:${unsupported}`);
    return {
      ecosystem: "python",
      frameworks,
      primary: unsupported,
      support: "unsupported",
      evidence: uniqueEvidence(evidence),
      reason: `${unsupported} automatic startup/probe derivation is not supported`,
    };
  }
  const primary = frameworks[0] ?? null;
  return {
    ecosystem: "python",
    frameworks,
    primary,
    support: primary ? "runtime" : "unknown",
    evidence: uniqueEvidence(evidence),
  };
}

function detectJava(
  projectDir: string,
  sourceText: string | undefined,
  manifestText: string | undefined
): FrameworkProfile {
  const source = sourceText ?? readProjectSource(projectDir, new Set([".java", ".kt"]));
  const manifest = manifestText ?? readManifestText(projectDir);
  const combined = `${manifest}\n${source}`;
  const frameworks: string[] = [];
  const evidence: string[] = [];
  const springBoot = /\bspring-boot\b|org\.springframework\.boot|@SpringBootApplication/.test(combined);
  if (springBoot) {
    frameworks.push("spring-boot");
    evidence.push(/\bspring-boot-starter-actuator\b|actuator/i.test(combined) ? "dependency:spring-boot-actuator" : "source:spring-boot");
  }
  if (/\bspring-boot-starter-webflux\b|\bWebFlux\b/.test(combined)) {
    frameworks.push("spring-webflux");
    evidence.push("dependency:spring-webflux");
  }
  const primary = frameworks[0] ?? null;
  return {
    ecosystem: "java-spring",
    frameworks,
    primary,
    support: springBoot ? "runtime" : "unknown",
    evidence: uniqueEvidence(evidence),
  };
}

/**
 * Deterministically identifies the primary framework for a project without
 * running project code. A profile is evidence for startup/probe decisions and
 * for honest blocker classification; explicit configuration still wins.
 */
export function detectFrameworkProfile(options: DetectFrameworkOptions): FrameworkProfile {
  if (options.ecosystem === "node") {
    return detectNode(options.projectDir, options.sourceText, options.manifestText, options.dependencies);
  }
  if (options.ecosystem === "python") {
    return detectPython(options.projectDir, options.sourceText, options.manifestText);
  }
  return detectJava(options.projectDir, options.sourceText, options.manifestText);
}

export function unsupportedFrameworkBlocker(profile: FrameworkProfile | undefined): string | undefined {
  if (!profile || profile.support !== "unsupported") return undefined;
  const name = profile.primary ?? profile.frameworks[0] ?? "unknown";
  return `UNSUPPORTED_FRAMEWORK: ${name}${profile.reason ? ` (${profile.reason})` : ""}`;
}
