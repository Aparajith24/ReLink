import fs from "node:fs";
import path from "node:path";
import type {
  ConfiguredEcosystem,
  DockerNetworkMode,
  EcosystemId,
  ExecutorMode,
  FailureReason,
  FrameworkProfile,
  ProbeSpec,
  ReadinessConfig,
  RuntimeDataConfig,
  RuntimeDependencyConfig,
} from "./types.js";
import { deriveNodeProbes, derivePythonProbes } from "../adapters/probes.js";
import { analyzeJavaSources } from "../java-source-analyzer.js";
import { AUTO_PROVISIONED_SERVICES, provisionAutoServices } from "./database-providers.js";
import { detectDataLifecycle } from "./data-lifecycle.js";
import { discoverExternalRequirements, type ExternalRequirement } from "./external-dependencies.js";
import { classifyBlockerMessages } from "./failure-reasons.js";
import { detectFrameworkProfile, unsupportedFrameworkBlocker } from "./framework-profiles.js";

export class DiscoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiscoveryError";
  }
}

export interface DiscoveryOptions {
  repo: string;
  project?: string;
  ecosystem?: ConfiguredEcosystem;
}

export interface DiscoveryCommandEvidence {
  command?: string[];
  source?: string;
}

export interface DiscoveredProject {
  path: string;
  ecosystem: EcosystemId;
  manifest: string;
  name?: string;
  frameworkProfile?: FrameworkProfile;
  score: number;
  scoreReasons: string[];
  packageManager?: string;
  commands: {
    setup?: string[];
    install?: string[];
    build?: string[];
    test?: string[];
    env?: Record<string, string>;
  };
  runtime: {
    command?: string[];
    commandSource?: string;
    port?: number;
    portEnv: string;
    readyPath: string;
    readiness?: ReadinessConfig;
    probes: ProbeSpec[];
    startupTimeoutMs?: number;
    dependencies?: RuntimeDependencyConfig[];
    env?: Record<string, string>;
    data?: RuntimeDataConfig;
  };
  verification: {
    requireBuild: boolean;
    requireTests: boolean;
    requireRuntimeProbes: boolean;
  };
  envKeys: string[];
  requiredServices: string[];
  needsNetwork: boolean;
  executionImage?: string;
  externalRequirements?: ExternalRequirement[];
  evidence: string[];
  warnings: string[];
  blockers: string[];
}

export interface RepositoryProfile {
  schemaVersion: "relink.repo-profile.v1";
  repo: string;
  selectedProject?: string;
  frameworkProfile?: FrameworkProfile;
  projects: DiscoveredProject[];
  workspaceRoots: string[];
  envKeys: string[];
  requiredServices: string[];
  scannedFiles: number;
  scanTruncated: boolean;
  externalRequirements?: ExternalRequirement[];
  warnings: string[];
  blockers: string[];
  failureReasons?: FailureReason[];
}

export interface AutoConfigOptions {
  base: string;
  candidate: string;
  remediated?: string;
  repoValue?: string;
  executor?: ExecutorMode;
  network?: DockerNetworkMode;
}

export interface AutoConfigResult {
  profile: RepositoryProfile;
  config: Record<string, unknown>;
  warnings: string[];
  blockers: string[];
  failureReasons?: FailureReason[];
}

interface ScannedFiles {
  files: string[];
  truncated: boolean;
}

const SKIP_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".idea",
  ".vscode",
  "node_modules",
  ".venv",
  "venv",
  ".tox",
  ".nox",
  ".mypy_cache",
  ".pytest_cache",
  "__pycache__",
  ".gradle",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "dist",
  "build",
  "target",
  "coverage",
  "vendor",
  "tmp",
]);

const MAX_SCAN_FILES = 5000;
const MAX_ENV_SCAN_FILES = 300;
const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_PROBES = 20;

function toPosix(value: string): string {
  return value.replace(/\\/g, "/");
}

function projectRelDir(manifestRelative: string): string {
  const directory = path.posix.dirname(manifestRelative);
  return directory === "." ? "." : directory;
}

function relativeInProject(projectPath: string, file: string): boolean {
  return projectPath === "." || file === projectPath || file.startsWith(`${projectPath}/`);
}

function pathInProject(projectPath: string, file: string): string {
  if (projectPath === ".") return file;
  if (file === projectPath) return "";
  return file.startsWith(`${projectPath}/`) ? file.slice(projectPath.length + 1) : file;
}

function scanFiles(repo: string): ScannedFiles {
  const files: string[] = [];
  let truncated = false;
  const stack: string[] = [repo];
  while (stack.length > 0) {
    if (files.length >= MAX_SCAN_FILES) {
      truncated = true;
      break;
    }
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        stack.push(path.join(dir, entry.name));
      } else if (entry.isFile()) {
        files.push(toPosix(path.relative(repo, path.join(dir, entry.name))));
        if (files.length >= MAX_SCAN_FILES) {
          truncated = true;
          break;
        }
      }
    }
  }
  return { files: Array.from(new Set(files)).sort(), truncated };
}

function readText(file: string, maxBytes = MAX_TEXT_BYTES): string | null {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function parseJsonObject(file: string): Record<string, unknown> | null {
  const text = readText(file);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === "string") result[key] = raw;
  }
  return result;
}

function collectEnvFileKeys(repo: string, files: string[]): string[] {
  const keys = new Set<string>();
  for (const relative of files) {
    const base = path.posix.basename(relative);
    if (!(base === ".env.example" || base === ".env.sample" || base === ".env.template" || base.endsWith(".env.example"))) {
      continue;
    }
    const text = readText(path.join(repo, relative), 256 * 1024);
    if (!text) continue;
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
      if (match) keys.add(match[1]);
    }
  }
  return Array.from(keys).sort();
}

const SOURCE_ENV_EXTENSIONS = new Set([
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".py",
  ".java",
  ".kt",
  ".properties",
  ".yml",
  ".yaml",
  ".toml",
  ".cfg",
  ".ini",
]);

function envSourceCandidates(files: string[], projectPath: string): string[] {
  return files
    .filter((file) => relativeInProject(projectPath, file))
    .filter((file) => SOURCE_ENV_EXTENSIONS.has(path.posix.extname(file).toLowerCase()))
    .filter((file) => !/(^|\/)(?:tests?|__tests__|node_modules)\//.test(file))
    .slice(0, MAX_ENV_SCAN_FILES);
}

function collectSourceEnvKeys(repo: string, files: string[], projectPath: string): string[] {
  const keys = new Set<string>();
  for (const relative of envSourceCandidates(files, projectPath)) {
    const text = readText(path.join(repo, relative), 256 * 1024);
    if (!text) continue;
    const patterns = [
      /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
      /process\.env\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]/g,
      /(?:os\.(?:environ\.get|getenv))\s*\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g,
      /System\.getenv\(\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*\)/g,
    ];
    for (const pattern of patterns) {
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(text)) !== null) {
        keys.add(match[1]);
      }
    }
  }
  return Array.from(keys).sort();
}

function collectRequiredEnvKeys(repo: string, files: string[], projectPath: string): string[] {
  const keys = new Set<string>();
  for (const relative of envSourceCandidates(files, projectPath)) {
    if (!relative.endsWith(".py")) continue;
    const text = readText(path.join(repo, relative), 256 * 1024);
    if (!text) continue;
    for (const pattern of [
      /os\.environ\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]/g,
    ]) {
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(text)) !== null) {
        keys.add(match[1]);
      }
    }
    for (const line of text.split(/\r?\n/)) {
      const get = /os\.(?:environ\.get|getenv)\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\)(.*)$/.exec(line);
      if (
        get &&
        !/^\s*or\b/.test(get[2]) &&
        !get[2].includes("||") &&
        /^(?:DATABASE_URL|DB_URL|PG_?URL|POSTGRES_?URL|APP_SETTINGS)$/i.test(get[1])
      ) {
        keys.add(get[1]);
      }
    }
  }
  return Array.from(keys).sort();
}

function serviceForImage(image: string): string | null {
  const lower = image.toLowerCase();
  if (lower.includes("postgres")) return "postgres";
  if (lower.includes("mariadb")) return "mysql";
  if (lower.includes("mysql")) return "mysql";
  if (lower.includes("redis")) return "redis";
  if (lower.includes("mongo")) return "mongodb";
  if (lower.includes("rabbitmq")) return "rabbitmq";
  if (lower.includes("kafka")) return "kafka";
  if (lower.includes("elasticsearch")) return "elasticsearch";
  return null;
}

function detectServices(repo: string, files: string[]): string[] {
  const services = new Set<string>();
  for (const relative of files) {
    const base = path.posix.basename(relative);
    const isCompose = /^(?:docker-)?compose(?:\.[^/]+)?\.ya?ml$/i.test(base);
    const isWorkflow = /^\.github\/workflows\/.*\.ya?ml$/i.test(relative);
    if (!isCompose && !isWorkflow) continue;
    const text = readText(path.join(repo, relative), 512 * 1024);
    if (!text) continue;
    const imageRegex = /^\s*image:\s*["']?([^\s"'#]+)["']?/gm;
    let match: RegExpExecArray | null;
    while ((match = imageRegex.exec(text)) !== null) {
      const service = serviceForImage(match[1]);
      if (service) services.add(service);
    }
  }
  return Array.from(services).sort();
}

const SECRET_ENV_RE =
  /(?:SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|API_KEY|ACCESS_KEY|CREDENTIAL|AUTH_KEY)/i;
const LOCAL_TEST_SECRET_ENV =
  /^(?:SECRET_KEY|SECRET|JWT_SECRET|APP_SECRET|SESSION_SECRET|CONDUIT_SECRET)$/i;

interface AutoRuntimePlan {
  dependencies: RuntimeDependencyConfig[];
  env: Record<string, string>;
  warnings: string[];
  blockers: string[];
}

function projectManifestText(repo: string, files: string[], projectPath: string): string {
  const names = /^(?:requirements[^/]*\.txt|pyproject\.toml|setup\.py|setup\.cfg|Pipfile|prod\.txt|dev\.txt|package\.json|pom\.xml|build\.gradle(?:\.kts)?)$/i;
  return files
    .filter((file) => relativeInProject(projectPath, file))
    .filter((file) => names.test(path.posix.basename(file)))
    .slice(0, 60)
    .map((file) => readText(path.join(repo, file), 512 * 1024) ?? "")
    .join("\n");
}

function inferProjectServices(
  repo: string,
  files: string[],
  projectPath: string,
  ecosystem: EcosystemId,
  manifestText: string,
  requiredEnvKeys: string[],
  globalServices: string[]
): string[] {
  const services = new Set(globalServices);
  const text = `${manifestText}\n${projectManifestText(repo, files, projectPath)}`;
  if (ecosystem === "node") {
    if (/\b(?:mongoose|mongodb)\b/i.test(text)) services.add("mongodb");
    if (/\b(?:mysql2?|mariadb)\b/i.test(text)) services.add("mysql");
    if (/\b(?:pg|postgres)\b/i.test(text)) services.add("postgres");
    if (/\b(?:ioredis|redis)\b/i.test(text)) services.add("redis");
  } else if (ecosystem === "python") {
    const needsDatabase = requiredEnvKeys.some((key) => /^(?:DATABASE_URL|DB_URL|PG_?URL|POSTGRES_?URL)$/i.test(key));
    if (needsDatabase && /\b(?:psycopg2?|asyncpg|postgresql|postgres)\b/i.test(text)) services.add("postgres");
    if (needsDatabase && /\b(?:pymysql|mysqlclient|mysql)\b/i.test(text)) services.add("mysql");
    if (requiredEnvKeys.some((key) => /^MONGO/i.test(key)) && /\b(?:pymongo|motor|mongodb)\b/i.test(text)) services.add("mongodb");
    if (requiredEnvKeys.some((key) => /^REDIS/i.test(key)) && /\b(?:redis|rq)\b/i.test(text)) services.add("redis");
  }
  return Array.from(services).sort();
}

function planAutoRuntime(
  repo: string,
  projectPath: string,
  services: string[],
  requiredEnvKeys: string[]
): AutoRuntimePlan {
  const unsupported = services.filter((service) => !AUTO_PROVISIONED_SERVICES.has(service));
  const blockers: string[] = [];
  if (unsupported.length > 0) {
    blockers.push(
      `EXTERNAL_SERVICE_REQUIRED: ${unsupported.join(", ")} detected; automatic startup is not supported for these services`
    );
  }
  const provisioned = provisionAutoServices(services, requiredEnvKeys);
  const { dependencies, env, warnings } = provisioned;
  for (const key of requiredEnvKeys) {
    if (env[key] !== undefined) continue;
    if (LOCAL_TEST_SECRET_ENV.test(key)) {
      env[key] = "relink-local-test-secret";
      warnings.push(`AUTO_ENV_VALUE: ${key} set to a local test value`);
      continue;
    }
    if (key === "APP_SETTINGS") {
      const configFile = path.join(repo, projectPath, "config.py");
      const configText = readText(configFile, 256 * 1024) ?? "";
      if (/class\s+DevelopmentConfig\b/.test(configText)) {
        env.APP_SETTINGS = "config.DevelopmentConfig";
        warnings.push("AUTO_ENV_VALUE: APP_SETTINGS=config.DevelopmentConfig");
        continue;
      }
    }
    if (SECRET_ENV_RE.test(key) || /^(?:DATABASE_URL|DB_URL|PG_?URL|POSTGRES_?URL|REDIS|MONGO|MYSQL|KAFKA|RABBIT)/i.test(key)) {
      blockers.push(`ENV_CONFIGURATION_REQUIRED: ${key} is required but no safe local value or supported service was configured`);
    }
  }
  return { dependencies, env, warnings, blockers };
}

function envWarnings(envKeys: string[]): string[] {
  const sensitive = envKeys.filter(
    (key) =>
      SECRET_ENV_RE.test(key) ||
      /^DATABASE_URL$|^DB_URL$|^(?:POSTGRES|MYSQL|MONGO|REDIS|KAFKA|RABBIT)/i.test(key)
  );
  if (sensitive.length === 0) return [];
  return [
    `ENV_CONFIGURATION_DETECTED: ${sensitive.slice(0, 12).join(", ")}${sensitive.length > 12 ? ", ..." : ""} referenced; defaults are used unless required by the application`,
  ];
}

function healthPathFromProbes(probes: ProbeSpec[]): string | undefined {
  const health = probes.find((probe) =>
    /(?:^|\/)(?:health|healthz|healthcheck|ready|readyz|live|livez|ping)(?:\/|$)/i.test(probe.path)
  );
  return health?.path;
}

function isLowSignalProbe(probe: ProbeSpec): boolean {
  return (
    /\/(?:favicon\.ico|robots\.txt|static\/|assets\/|_next\/|\.well-known\/)/i.test(probe.path) ||
    /(?:^|\/)(?:error|oups)(?:\/|$)/i.test(probe.path) ||
    probe.method !== "GET" && probe.method !== "HEAD"
  );
}

function selectProbes(probes: ProbeSpec[]): ProbeSpec[] {
  const filtered = probes.filter((probe) => !isLowSignalProbe(probe));
  const health = filtered.filter((probe) => /(?:^|\/)(?:health|healthz|healthcheck|ready|readyz|live|livez|ping)(?:\/|$)/i.test(probe.path));
  const rest = filtered.filter((probe) => !health.includes(probe));
  rest.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  const selected: ProbeSpec[] = [];
  const seen = new Set<string>();
  for (const probe of [...health, ...rest]) {
    const key = `${probe.method} ${probe.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    selected.push(probe);
    if (selected.length >= MAX_PROBES) break;
  }
  return selected;
}

function readinessFor(
  probes: ProbeSpec[],
  runtimeCommand: string[] | undefined,
  explicitHealth?: string
): { readyPath: string; readiness?: ReadinessConfig } {
  if (probes.length > 0) {
    const readyPath = explicitHealth ?? healthPathFromProbes(probes) ?? probes[0].path;
    return {
      readyPath,
      readiness: { type: "http", path: readyPath, ...(explicitHealth ? { expectedStatus: 200 } : {}) },
    };
  }
  if (runtimeCommand) return { readyPath: "/", readiness: { type: "tcp" } };
  return { readyPath: "/" };
}

function scriptCommand(manager: string, script: string, testScript = false): string[] {
  switch (manager) {
    case "pnpm":
      return testScript && script === "test" ? ["pnpm", "test"] : ["pnpm", "run", script];
    case "yarn":
      return testScript && script === "test" ? ["yarn", "test"] : ["yarn", "run", script];
    case "bun":
      return ["bun", "run", script];
    default:
      return testScript && script === "test" ? ["npm", "test"] : ["npm", "run", script];
  }
}

function findNodeManager(repo: string, projectDir: string, manifest: Record<string, unknown>): string {
  const declared = typeof manifest.packageManager === "string" ? manifest.packageManager.split("@")[0] : "";
  if (["npm", "pnpm", "yarn", "bun"].includes(declared)) return declared;
  let dir = projectDir;
  while (true) {
    const absolute = path.resolve(repo, dir);
    if (fs.existsSync(path.join(absolute, "pnpm-lock.yaml"))) return "pnpm";
    if (fs.existsSync(path.join(absolute, "yarn.lock"))) return "yarn";
    if (fs.existsSync(path.join(absolute, "bun.lock")) || fs.existsSync(path.join(absolute, "bun.lockb"))) return "bun";
    if (fs.existsSync(path.join(absolute, "package-lock.json"))) return "npm";
    if (dir === ".") break;
    const parent = path.posix.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return "npm";
}

function nodePackageHasDependencies(manifest: Record<string, unknown>): boolean {
  return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].some(
    (section) => Object.keys(stringRecord(manifest[section])).length > 0
  );
}

function detectNodePort(projectDir: string, files: string[], projectPath: string): number | undefined {
  const candidates = files
    .filter((file) => relativeInProject(projectPath, file))
    .filter((file) => /\.(?:[cm]?[jt]sx?)$/.test(file))
    .filter((file) => !/(^|\/)(?:tests?|__tests__|node_modules|dist|build)\//.test(file))
    .slice(0, 80);
  for (const relative of candidates) {
    const text = readText(path.join(projectDir, pathInProject(projectPath, relative)), 256 * 1024);
    if (!text || !/\.listen\s*\(/.test(text)) continue;
    if (/process\.env\.PORT\b|process\.env\[\s*["']PORT["']\s*\]/.test(text)) return undefined;
    const direct = /\.listen\s*\(\s*(\d{2,5})/.exec(text);
    if (direct) return Number(direct[1]);
    const constant = /\b(?:const|let|var)\s+PORT\s*=\s*(\d{2,5})/.exec(text);
    if (constant) return Number(constant[1]);
  }
  return undefined;
}

function hasNodeTests(files: string[], projectPath: string): string[] {
  return files.filter((file) => {
    if (!relativeInProject(projectPath, file)) return false;
    const relative = pathInProject(projectPath, file);
    return (
      /(^|\/)(?:__tests__|test|tests)\//.test(relative) ||
      /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(relative)
    );
  });
}

function buildNodeCandidate(
  repo: string,
  manifestFile: string,
  manifest: Record<string, unknown>,
  files: string[],
  globalEnvKeys: string[],
  globalServices: string[]
): DiscoveredProject | null {
  const projectPath = projectRelDir(manifestFile);
  const projectDir = path.resolve(repo, projectPath);
  const scripts = stringRecord(manifest.scripts);
  const deps = {
    ...stringRecord(manifest.dependencies),
    ...stringRecord(manifest.devDependencies),
    ...stringRecord(manifest.optionalDependencies),
    ...stringRecord(manifest.peerDependencies),
  };
  const manager = findNodeManager(repo, projectPath, manifest);
  const frameworkNames = ["express", "fastify", "koa", "@nestjs/core", "next", "nuxt", "hapi", "restify"];
  const frameworks = Object.keys(deps).filter((name) => frameworkNames.includes(name));
  const testFiles = hasNodeTests(files, projectPath);
  const hasStartScript = Boolean(scripts.start || scripts["start:prod"] || scripts.serve);
  const hasBuildScript = Boolean(scripts.build);
  const testPlaceholder = /\bno test specified\b/i.test(scripts.test ?? "");
  const hasTestScript = Boolean(scripts.test && !testPlaceholder);
  const scoreReasons: string[] = [];
  let score = 0;
  const addScore = (value: number, reason: string) => {
    score += value;
    if (value !== 0) scoreReasons.push(`${value > 0 ? "+" : ""}${value} ${reason}`);
  };
  if (hasStartScript) addScore(5, "start script");
  if (manifest.main && /\.(?:[cm]?js)$/.test(String(manifest.main))) addScore(2, "JS main entry");
  if (frameworks.length > 0) addScore(3, `framework: ${frameworks.join(", ")}`);
  if (hasBuildScript) addScore(1, "build script");
  if (hasTestScript || testFiles.length > 0) addScore(1, "tests present");
  if (projectPath === ".") addScore(2, "repository root");
  if (/examples?|samples?|demos?|fixtures?|docs?|benchmarks?/i.test(projectPath)) addScore(-4, "example/doc path");
  if (/(?:^|[-_/])(?:api|server|backend|app)(?:$|[-_/])/i.test(projectPath) || /api|server|backend/i.test(String(manifest.name ?? ""))) {
    addScore(1, "application-like name");
  }
  if (manifest.workspaces && !hasStartScript && !manifest.main) addScore(-2, "workspace root without app entry");
  if (score < -2) return null;

  const frameworkProfile = detectFrameworkProfile({
    ecosystem: "node",
    projectDir,
    manifestText: JSON.stringify(manifest),
    dependencies: deps,
  });
  const unsupportedBlocker = unsupportedFrameworkBlocker(frameworkProfile);
  const evidence: string[] = [`package.json:${manifestFile}`, `packageManager:${manager}`];
  if (frameworkProfile.primary) evidence.push(`framework:${frameworkProfile.primary}`);
  const warnings: string[] = [];
  const blockers: string[] = [];
  if (unsupportedBlocker) blockers.push(unsupportedBlocker);
  const commands: DiscoveredProject["commands"] = {};
  if (hasBuildScript) commands.build = scriptCommand(manager, "build");
  let testCommand: string[] | undefined;
  if (hasTestScript) {
    testCommand = scriptCommand(manager, "test", true);
  } else if (testFiles.length > 0) {
    if (deps.vitest) {
      testCommand = manager === "pnpm" ? ["pnpm", "exec", "vitest", "run"] : manager === "yarn" ? ["yarn", "vitest", "run"] : manager === "bun" ? ["bun", "x", "vitest", "run"] : ["npx", "--no-install", "vitest", "run"];
    } else if (deps.jest) {
      testCommand = manager === "pnpm" ? ["pnpm", "exec", "jest", "--ci"] : manager === "yarn" ? ["yarn", "jest", "--ci"] : manager === "bun" ? ["bun", "x", "jest", "--ci"] : ["npx", "--no-install", "jest", "--ci"];
    } else if (testFiles.some((file) => /node:test/.test(readText(path.join(repo, file), 256 * 1024) ?? ""))) {
      testCommand = ["node", "--test"];
    } else {
      warnings.push("NO_TEST_RUNNER_DETECTED: test files exist but no test script or known runner dependency was found");
    }
  }
  if (testCommand) commands.test = testCommand;
  const hasTests = Boolean(testCommand);

  let runtimeCommand: string[] | undefined;
  let runtimeSource: string | undefined;
  const chooseStartScript = (name: string): string[] => scriptCommand(manager, name);
  if (scripts["start:prod"] && !/\b(?:watch|dev)\b/i.test(scripts["start:prod"])) {
    runtimeCommand = chooseStartScript("start:prod");
    runtimeSource = "package.json#scripts.start:prod";
  } else if (scripts.start && !/\b(?:watch|dev)\b/i.test(scripts.start)) {
    runtimeCommand = chooseStartScript("start");
    runtimeSource = "package.json#scripts.start";
  } else if (scripts.serve) {
    runtimeCommand = chooseStartScript("serve");
    runtimeSource = "package.json#scripts.serve";
  } else if (typeof manifest.main === "string" && /\.(?:[cm]?js)$/.test(manifest.main)) {
    const mainPath = path.resolve(projectDir, manifest.main);
    if (fs.existsSync(mainPath) || hasBuildScript) {
      runtimeCommand = ["node", manifest.main];
      runtimeSource = "package.json#main";
    }
  }
  if (!runtimeCommand) {
    const entryCandidates = [
      "server.js",
      "index.js",
      "app.js",
      "src/server.js",
      "src/index.js",
      "src/app.js",
      "dist/main.js",
      "dist/src/main.js",
      "dist/index.js",
    ];
    const entry = entryCandidates.find((candidate) => fs.existsSync(path.join(projectDir, candidate)));
    if (entry) {
      runtimeCommand = ["node", entry];
      runtimeSource = `entry:${entry}`;
    }
  }
  if (!runtimeCommand && deps.next) {
    runtimeCommand = manager === "npm" ? ["npx", "--no-install", "next", "start"] : manager === "pnpm" ? ["pnpm", "exec", "next", "start"] : manager === "yarn" ? ["yarn", "next", "start"] : ["bun", "x", "next", "start"];
    runtimeSource = "dependency:next";
  }
  if (!runtimeCommand && !unsupportedBlocker) {
    blockers.push("NO_RUNTIME_COMMAND: no start script, main entry or common Node server entry was found");
  }
  const probes = selectProbes(deriveNodeProbes(projectDir, []));
  if (probes.length === 0 && !unsupportedBlocker) {
    blockers.push("NO_PROBES: no safe GET/HEAD probes were derived from source, tests or OpenAPI files");
  }
  if (!hasTests) warnings.push("NO_TESTS_FOUND: no test script or runnable test setup was discovered");
  if (!commands.build && !hasBuildScript && !(typeof manifest.main === "string")) {
    warnings.push("NO_BUILD_COMMAND: no build script or JS main entry was discovered; build coverage will be skipped");
  }
  const readiness = readinessFor(probes, runtimeCommand);
  const detectedPort = detectNodePort(projectDir, files, projectPath);
  const envKeys = Array.from(
    new Set([
      ...globalEnvKeys,
      ...collectSourceEnvKeys(repo, files, projectPath),
    ])
  ).sort();
  const requiredEnvKeys = collectRequiredEnvKeys(repo, files, projectPath);
  const services = inferProjectServices(
    repo,
    files,
    projectPath,
    "node",
    JSON.stringify(manifest),
    requiredEnvKeys,
    globalServices
  );
  const autoRuntime = planAutoRuntime(repo, projectPath, services, requiredEnvKeys);
  warnings.push(...envWarnings(envKeys), ...autoRuntime.warnings);
  blockers.push(...autoRuntime.blockers);
  const dataLifecycle = detectDataLifecycle({
    repo,
    projectPath,
    files: files.filter((file) => relativeInProject(projectPath, file)).map((file) => pathInProject(projectPath, file)),
    ecosystem: "node",
    services,
    packageManager: manager,
    packageScripts: scripts,
    packageDependencies: deps,
    packageJson: manifest,
  });
  evidence.push(...dataLifecycle.evidence);
  warnings.push(...dataLifecycle.warnings);
  blockers.push(...dataLifecycle.blockers);
  const externalRequirements = discoverExternalRequirements({
    repo,
    projectPath,
    files: files.filter((file) => relativeInProject(projectPath, file)).map((file) => pathInProject(projectPath, file)),
    envKeys,
    requiredEnvKeys,
    services,
  });
  const hasDeps = nodePackageHasDependencies(manifest);
  const needsNetwork = hasDeps || fs.existsSync(path.join(projectDir, "package-lock.json")) || fs.existsSync(path.join(projectDir, "pnpm-lock.yaml")) || fs.existsSync(path.join(projectDir, "yarn.lock")) || fs.existsSync(path.join(projectDir, "bun.lock")) || fs.existsSync(path.join(projectDir, "bun.lockb"));
  return {
    path: projectPath,
    ecosystem: "node",
    manifest: manifestFile,
    ...(typeof manifest.name === "string" ? { name: manifest.name } : {}),
    frameworkProfile,
    score,
    scoreReasons,
    packageManager: manager,
    commands,
    runtime: {
      ...(runtimeCommand ? { command: runtimeCommand, commandSource: runtimeSource } : {}),
      portEnv: "PORT",
      readyPath: readiness.readyPath,
      ...(readiness.readiness ? { readiness: readiness.readiness } : {}),
      probes,
      startupTimeoutMs: 30_000,
      ...(detectedPort !== undefined ? { port: detectedPort } : {}),
      ...(autoRuntime.dependencies.length > 0 ? { dependencies: autoRuntime.dependencies } : {}),
      ...(Object.keys(autoRuntime.env).length > 0 ? { env: autoRuntime.env } : {}),
      ...(dataLifecycle.data ? { data: dataLifecycle.data } : {}),
    },
    ...(externalRequirements.length > 0 ? { externalRequirements } : {}),
    verification: {
      requireBuild: Boolean(
        commands.build ||
          (typeof manifest.main === "string" && /\.(?:[cm]?js)$/.test(manifest.main))
      ),
      requireTests: hasTests,
      requireRuntimeProbes: true,
    },
    envKeys,
    requiredServices: services,
    needsNetwork,
    evidence,
    warnings,
    blockers: Array.from(new Set(blockers)),
  };
}

function findPythonProjectDirs(files: string[]): string[] {
  const dirs = new Set<string>();
  for (const file of files) {
    const base = path.posix.basename(file);
    if (["pyproject.toml", "requirements.txt", "setup.py", "Pipfile", "manage.py"].includes(base)) {
      dirs.add(projectRelDir(file));
    }
    if (["app.py", "main.py"].includes(base)) {
      const dir = projectRelDir(file);
      if (!dir.includes("tests") && !dir.includes("test/")) dirs.add(dir);
    }
  }
  return Array.from(dirs).sort();
}

function hasPythonTests(files: string[], projectPath: string): string[] {
  return files.filter((file) => {
    if (!relativeInProject(projectPath, file)) return false;
    const relative = pathInProject(projectPath, file);
    if (!relative.endsWith(".py")) return false;
    return /(^|\/)(?:tests|test)\//.test(relative) || /^test_.*\.py$/.test(path.posix.basename(relative)) || /_test\.py$/.test(relative);
  });
}

function pythonModuleName(relative: string, stripSrc = false): string {
  const withoutExt = relative.replace(/\.py$/i, "");
  let parts = withoutExt.split("/").filter(Boolean);
  if (stripSrc && parts[0] === "src" && parts.length > 1) parts = parts.slice(1);
  if (parts[parts.length - 1] === "__init__") parts.pop();
  return parts.join(".");
}

function pythonExecutionImage(projectDir: string, manifestText: string): string | undefined {
  const versionFile = readText(path.join(projectDir, ".python-version"), 1024)?.trim() ?? "";
  if (
    /(?:requires-python|python_requires)[^\n]*3\.14/.test(manifestText) ||
    /^3\.14(?:\.|$)/.test(versionFile)
  ) {
    return "relink-sandbox-python314:0.1.0";
  }
  if (
    /\b(?:SQLAlchemy\s*==\s*1\.|SQLAlchemy\s*<\s*2|Flask\s*==\s*1\.|Flask\s*<\s*2|fastapi\s*==\s*0\.(?:[0-8]\d|9[0-4])(?!\d)|pydantic\s*==\s*1\.|pydantic\s*<\s*2|multidict\s*==\s*6\.[0-4]\.)/i.test(
      manifestText
    )
  ) {
    return "relink-sandbox-python39:0.1.0";
  }
  return undefined;
}

function isDjangoManageFile(filePath: string): boolean {
  const text = readText(filePath, 128 * 1024) ?? "";
  return /(?:from\s+django|import\s+django|django\.core\.management|DJANGO_SETTINGS_MODULE)/.test(text);
}

function findPythonRuntime(
  repo: string,
  projectPath: string,
  files: string[],
  manifestText = "",
  sourceText = ""
): { command?: string[]; source?: string; port?: number; health?: string; env?: Record<string, string> } {
  const legacyFlask = /\bflask\s*(?:==\s*(?:1\.|2\.[01])|<=\s*2\.[01]|<\s*2\.2)/i.test(manifestText);
  const projectDir = path.resolve(repo, projectPath);
  const stripSrc =
    fs.existsSync(path.join(projectDir, "src")) &&
    !fs.existsSync(path.join(projectDir, "src", "__init__.py"));
  const sourceUsesFastApi = /\b(?:from\s+fastapi\s+import|import\s+fastapi|FastAPI\s*\()/.test(sourceText);
  const sourceUsesFlask = /\b(?:from\s+flask\s+import|import\s+flask|Flask\s*\()/.test(sourceText);
  const managePy = path.join(projectDir, "manage.py");
  if (fs.existsSync(managePy) && isDjangoManageFile(managePy)) {
    return {
      command: ["python3", "manage.py", "runserver", "0.0.0.0:8000", "--noreload"],
      source: "entry:manage.py",
      port: 8000,
    };
  }
  const pyFiles = files
    .filter((file) => relativeInProject(projectPath, file) && file.endsWith(".py"))
    .filter((file) => !/(^|\/)(?:tests?|__tests__|migrations)\//.test(pathInProject(projectPath, file)));
  const preferred = (file: string) => {
    const relative = pathInProject(projectPath, file);
    return /(?:^|\/)(?:main|app|server|api|autoapp|wsgi)\.py$/i.test(relative) ? 0 : 1;
  };
  const depth = (file: string) => pathInProject(projectPath, file).split("/").length;
  const sorted = [...pyFiles].sort((a, b) => depth(a) - depth(b) || preferred(a) - preferred(b) || a.localeCompare(b));
  for (const file of sorted) {
    const text = readText(path.join(repo, file), 256 * 1024) ?? "";
    const moduleName = pythonModuleName(pathInProject(projectPath, file), stripSrc);
    const fileUsesFastApi = /\b(?:from\s+fastapi\s+import|import\s+fastapi|FastAPI\s*\()/.test(text);
    const fastApi = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*FastAPI\s*\(/m.exec(text);
    if (fastApi && fileUsesFastApi && moduleName) {
      return {
        command: ["uvicorn", `${moduleName}:${fastApi[1]}`, "--host", "0.0.0.0", "--port", "8000"],
        source: `entry:${file}`,
        port: 8000,
      };
    }
    const flask = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*Flask\s*\(/m.exec(text);
    if (flask && /\b(?:from\s+flask(?:\.|\s)|import\s+flask)/.test(text) && moduleName) {
      const debug = /get_debug_flag\s*\(/.test(text);
      const appSpec = `${moduleName}:${flask[1]}`;
      const env = {
        ...(debug ? { FLASK_DEBUG: "1" } : {}),
        ...(legacyFlask ? { FLASK_APP: appSpec } : {}),
      };
      return {
        command: legacyFlask
          ? ["python3", "-m", "flask", "run", "--host", "0.0.0.0", "--port", "8000"]
          : ["python3", "-m", "flask", "--app", appSpec, "run", "--host", "0.0.0.0", "--port", "8000"],
        source: `entry:${file}`,
        port: 8000,
        ...(Object.keys(env).length > 0 ? { env } : {}),
      };
    }
    const factory = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*create_app\s*\(/m.exec(text);
    if (factory && moduleName) {
      const fastApiFactory = fileUsesFastApi || (sourceUsesFastApi && !sourceUsesFlask);
      const appSpec = `${moduleName}:${factory[1]}`;
      if (fastApiFactory) {
        return {
          command: ["uvicorn", appSpec, "--host", "0.0.0.0", "--port", "8000"],
          source: `entry:${file}`,
          port: 8000,
        };
      }
      const debug = /get_debug_flag\s*\(/.test(text);
      const env = {
        ...(debug ? { FLASK_DEBUG: "1" } : {}),
        ...(legacyFlask ? { FLASK_APP: appSpec } : {}),
      };
      return {
        command: legacyFlask
          ? ["python3", "-m", "flask", "run", "--host", "0.0.0.0", "--port", "8000"]
          : ["python3", "-m", "flask", "--app", appSpec, "run", "--host", "0.0.0.0", "--port", "8000"],
        source: `entry:${file}`,
        port: 8000,
        ...(Object.keys(env).length > 0 ? { env } : {}),
      };
    }
  }
  for (const entry of ["app.py", "main.py", "server.py"]) {
    if (fs.existsSync(path.join(projectDir, entry))) {
      return { command: ["python3", entry], source: `entry:${entry}` };
    }
  }
  return {};
}

function buildPythonCandidate(
  repo: string,
  projectPath: string,
  files: string[],
  globalEnvKeys: string[],
  globalServices: string[]
): DiscoveredProject | null {
  const projectDir = path.resolve(repo, projectPath);
  const localFiles = files.filter((file) => relativeInProject(projectPath, file));
  const managePy = path.join(projectDir, "manage.py");
  const hasManage = fs.existsSync(managePy) && isDjangoManageFile(managePy);
  const hasRequirements = fs.existsSync(path.join(projectDir, "requirements.txt"));
  const hasPyproject = fs.existsSync(path.join(projectDir, "pyproject.toml"));
  const hasSetup = fs.existsSync(path.join(projectDir, "setup.py"));
  const hasPipfile = fs.existsSync(path.join(projectDir, "Pipfile"));
  if (!hasManage && !hasRequirements && !hasPyproject && !hasSetup && !hasPipfile) {
    const appEntries = ["app.py", "main.py", "server.py"].filter((entry) => fs.existsSync(path.join(projectDir, entry)));
    if (appEntries.length === 0) return null;
  }
  const manifest = hasManage
    ? "manage.py"
    : hasRequirements
      ? "requirements.txt"
      : hasPyproject
        ? "pyproject.toml"
        : hasSetup
          ? "setup.py"
          : hasPipfile
            ? "Pipfile"
            : "python-source";
  const manifestText = [manifest, "pyproject.toml", "requirements.txt", "setup.py", "Pipfile"]
    .filter((file) => fs.existsSync(path.join(projectDir, file)))
    .map((file) => readText(path.join(projectDir, file), 512 * 1024) ?? "")
    .join("\n");
  const sourceText = localFiles
    .filter((file) => file.endsWith(".py"))
    .slice(0, 200)
    .map((file) => readText(path.join(repo, file), 256 * 1024) ?? "")
    .join("\n");
  const frameworks: string[] = [];
  if (/\b(?:from\s+fastapi\s+import|import\s+fastapi|FastAPI\s*\()/i.test(`${manifestText}\n${sourceText}`)) frameworks.push("fastapi");
  if (/\b(?:from\s+flask\s+import|import\s+flask|Flask\s*\()/i.test(`${manifestText}\n${sourceText}`)) frameworks.push("flask");
  if (hasManage || /\b(?:django|DJANGO_SETTINGS_MODULE)\b/i.test(`${manifestText}\n${sourceText}`)) frameworks.push("django");
  const testFiles = hasPythonTests(files, projectPath);
  const runtimeInfo = findPythonRuntime(repo, projectPath, files, manifestText, sourceText);
  const frameworkProfile = detectFrameworkProfile({
    ecosystem: "python",
    projectDir,
    manifestText,
    sourceText,
  });
  const unsupportedBlocker = unsupportedFrameworkBlocker(frameworkProfile);
  const scoreReasons: string[] = [];
  let score = 0;
  const addScore = (value: number, reason: string) => {
    score += value;
    if (value !== 0) scoreReasons.push(`${value > 0 ? "+" : ""}${value} ${reason}`);
  };
  if (hasManage) addScore(5, "Django manage.py");
  if (frameworks.length > 0) addScore(4, `framework: ${frameworks.join(", ")}`);
  if (hasRequirements || hasPyproject || hasSetup) addScore(2, "Python manifest");
  if (runtimeInfo.command) addScore(3, runtimeInfo.source ?? "runtime entry");
  if (projectPath === "." && runtimeInfo.source?.startsWith("entry:") && runtimeInfo.source.includes("/")) {
    addScore(-2, "entrypoint belongs to a nested project");
  }
  if (testFiles.length > 0) addScore(1, "tests present");
  if (projectPath === ".") addScore(2, "repository root");
  if (/examples?|samples?|demos?|fixtures?|docs?|benchmarks?/i.test(projectPath)) addScore(-4, "example/doc path");
  if (/(?:^|[-_/])(?:api|server|backend|app)(?:$|[-_/])/i.test(projectPath)) addScore(1, "application-like path");
  if (score < -2) return null;
  const evidence: string[] = [`manifest:${manifest}`];
  if (frameworkProfile.primary) evidence.push(`framework:${frameworkProfile.primary}`);
  const warnings: string[] = [];
  const blockers: string[] = [];
  if (unsupportedBlocker) blockers.push(unsupportedBlocker);
  const commands: DiscoveredProject["commands"] = {};
  if (hasRequirements) {
    commands.install = ["python3", "-m", "pip", "install", "-r", "requirements.txt"];
    evidence.push("install:requirements.txt");
  } else if (hasPyproject) {
    commands.install = ["python3", "-m", "pip", "install", "."];
    evidence.push("install:pyproject.toml");
  } else if (hasPipfile) {
    blockers.push("PIPFILE_INSTALL_UNSUPPORTED: Pipfile is present but pipenv install is not automatically configured");
  }
  if (testFiles.length > 0) {
    commands.test = ["python3", "-m", "pytest", "-q"];
    evidence.push("test:pytest");
  } else {
    warnings.push("NO_TESTS_FOUND: no Python test files were discovered");
  }
  if (!runtimeInfo.command && !unsupportedBlocker) {
    blockers.push("NO_RUNTIME_COMMAND: no recognized FastAPI/Flask/Django/app.py entry point was found");
  }
  const probes = selectProbes(derivePythonProbes(projectDir, []));
  if (probes.length === 0 && !unsupportedBlocker) {
    blockers.push("NO_PROBES: no safe GET/HEAD probes were derived from source, tests or OpenAPI files");
  }
  const readiness = readinessFor(probes, runtimeInfo.command);
  const envKeys = Array.from(
    new Set([...globalEnvKeys, ...collectSourceEnvKeys(repo, files, projectPath)])
  ).sort();
  const requiredEnvKeys = collectRequiredEnvKeys(repo, files, projectPath);
  const executionImage = pythonExecutionImage(projectDir, `${manifestText}\n${projectManifestText(repo, files, projectPath)}`);
  const services = inferProjectServices(
    repo,
    files,
    projectPath,
    "python",
    manifestText,
    requiredEnvKeys,
    globalServices
  );
  if (testFiles.length > 0 && services.includes("postgres")) {
    commands.env = { ...(commands.env ?? {}), DATABASE_URL: "sqlite:///relink-test.db" };
    warnings.push("AUTO_TEST_DATABASE: SQLite URL configured for Python tests so tests can run before the Postgres runtime service starts");
  }
  const autoRuntime = planAutoRuntime(repo, projectPath, services, requiredEnvKeys);
  if (runtimeInfo.env) {
    Object.assign(autoRuntime.env, runtimeInfo.env);
    warnings.push(`AUTO_ENV_VALUE: ${Object.keys(runtimeInfo.env).sort().join(", ")} selected for Python entrypoint`);
  }
  warnings.push(...envWarnings(envKeys), ...autoRuntime.warnings);
  blockers.push(...autoRuntime.blockers);
  const dataLifecycle = detectDataLifecycle({
    repo,
    projectPath,
    files: localFiles.map((file) => pathInProject(projectPath, file)),
    ecosystem: "python",
    services,
    manifestText,
    pythonExecutable: "python3",
  });
  evidence.push(...dataLifecycle.evidence);
  warnings.push(...dataLifecycle.warnings);
  blockers.push(...dataLifecycle.blockers);
  const externalRequirements = discoverExternalRequirements({
    repo,
    projectPath,
    files: localFiles.map((file) => pathInProject(projectPath, file)),
    envKeys,
    requiredEnvKeys,
    services,
  });
  const needsNetwork = Boolean(commands.install) || hasRequirements || hasPyproject;
  return {
    path: projectPath,
    ecosystem: "python",
    manifest,
    frameworkProfile,
    score,
    scoreReasons,
    commands,
    runtime: {
      ...(runtimeInfo.command ? { command: runtimeInfo.command, commandSource: runtimeInfo.source } : {}),
      ...(runtimeInfo.port !== undefined ? { port: runtimeInfo.port } : {}),
      portEnv: "PORT",
      readyPath: readiness.readyPath,
      ...(readiness.readiness ? { readiness: readiness.readiness } : {}),
      probes,
      startupTimeoutMs: 30_000,
      ...(autoRuntime.dependencies.length > 0 ? { dependencies: autoRuntime.dependencies } : {}),
      ...(Object.keys(autoRuntime.env).length > 0 ? { env: autoRuntime.env } : {}),
      ...(dataLifecycle.data ? { data: dataLifecycle.data } : {}),
    },
    ...(externalRequirements.length > 0 ? { externalRequirements } : {}),
    verification: {
      requireBuild: true,
      requireTests: testFiles.length > 0,
      requireRuntimeProbes: true,
    },
    envKeys,
    requiredServices: services,
    needsNetwork,
    ...(executionImage ? { executionImage } : {}),
    evidence,
    warnings,
    blockers: Array.from(new Set(blockers)),
  };
}

function projectTextForExtensions(
  repo: string,
  files: string[],
  projectPath: string,
  extensions: Set<string>
): string {
  const chunks: string[] = [];
  for (const file of files) {
    if (!relativeInProject(projectPath, file)) continue;
    if (!extensions.has(path.posix.extname(file).toLowerCase())) continue;
    const text = readText(path.join(repo, file), 256 * 1024);
    if (text) chunks.push(text);
  }
  return chunks.join("\n");
}

function javaHasTests(files: string[], projectPath: string): boolean {
  return files.some((file) => {
    if (!relativeInProject(projectPath, file)) return false;
    const relative = pathInProject(projectPath, file);
    return /(^|\/)(?:src\/test|test|tests)\//.test(relative) && /\.(?:java|kt)$/.test(relative);
  });
}

function javaServerPort(projectDir: string): number | undefined {
  const resources = ["application.properties", "application.yml", "application.yaml"]
    .map((name) => path.join(projectDir, "src/main/resources", name))
    .filter((file) => fs.existsSync(file));
  for (const file of resources) {
    const text = readText(file, 256 * 1024) ?? "";
    const propertiesPort = /^\s*server\.port\s*=\s*(\d+)/m.exec(text);
    if (propertiesPort) return Number(propertiesPort[1]);
    const serverBlock = /(?:^|\n)server:\s*\n((?:[ \t]+.*(?:\n|$))+)/.exec(text);
    const yamlPort = serverBlock ? /^\s+port:\s*(\d+)/m.exec(serverBlock[1]) : null;
    if (yamlPort) return Number(yamlPort[1]);
  }
  return undefined;
}

function javaContextPath(projectDir: string): string {
  const resources = ["application.properties", "application.yml", "application.yaml"]
    .map((name) => path.join(projectDir, "src/main/resources", name))
    .filter((file) => fs.existsSync(file));
  for (const file of resources) {
    const text = readText(file, 256 * 1024) ?? "";
    const fromProperties = /^\s*server\.servlet\.context-path\s*=\s*([^\s#]+)/m.exec(text);
    const fromYaml = /context-path\s*:\s*["']?([^\s"'#]+)/.exec(text);
    const raw = fromProperties?.[1] ?? fromYaml?.[1];
    if (!raw) continue;
    const normalized = `/${raw}`.replace(/\/+/g, "/").replace(/\/+$/, "");
    return normalized === "/" ? "" : normalized;
  }
  return "";
}

function withContextPath(contextPath: string, routePath: string): string {
  if (!contextPath) return routePath;
  if (routePath === "/") return `${contextPath}/`;
  return `${contextPath}${routePath}`;
}

function javaSourceProbes(repo: string, projectPath: string, contextPath = ""): ProbeSpec[] {
  const projectDir = path.resolve(repo, projectPath);
  const probes: ProbeSpec[] = [];
  try {
    const analysis = analyzeJavaSources(projectDir, { packages: [], simpleClassNames: [] });
    for (const route of analysis.routes) {
      if (route.httpMethod !== "GET") continue;
      if (!route.path.startsWith("/") || /[:*{<]/.test(route.path)) continue;
      const probePath = withContextPath(contextPath, route.path);
      probes.push({
        name: `auto-java-${probePath}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "auto-java-route",
        method: route.httpMethod,
        path: probePath,
        compareBody: false,
        source: `derived:java-source:${route.filePath ?? "source"}`,
      });
    }
  } catch {
    // Route discovery is best-effort; absence becomes a blocker.
  }
  return probes;
}

function buildJavaCandidate(
  repo: string,
  manifestFile: string,
  buildSystem: "maven" | "gradle",
  files: string[],
  globalEnvKeys: string[],
  globalServices: string[]
): DiscoveredProject {
  const projectPath = projectRelDir(manifestFile);
  const projectDir = path.resolve(repo, projectPath);
  const manifestText = ["pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"]
    .filter((file) => fs.existsSync(path.join(projectDir, file)))
    .map((file) => readText(path.join(projectDir, file), 512 * 1024) ?? "")
    .join("\n");
  const sourceText = projectTextForExtensions(repo, files, projectPath, new Set([".java", ".kt"]));
  const directSourceText = files
    .filter((file) => {
      if (!relativeInProject(projectPath, file)) return false;
      const relative = pathInProject(projectPath, file);
      return relative.startsWith("src/main/") && /\.(?:java|kt)$/.test(relative);
    })
    .map((file) => readText(path.join(repo, file), 256 * 1024) ?? "")
    .join("\n");
  const frameworkProfile = detectFrameworkProfile({
    ecosystem: "java-spring",
    projectDir,
    manifestText,
    sourceText,
  });
  const isSpringBoot =
    /spring-boot|org\.springframework\.boot/i.test(manifestText) ||
    /@SpringBootApplication\b/.test(directSourceText);
  const hasActuator = /spring-boot-starter-actuator|actuator/i.test(manifestText);
  const contextPath = javaContextPath(projectDir);
  const hasTests = javaHasTests(files, projectPath);
  const testFiles = files.filter((file) => relativeInProject(projectPath, file) && /(^|\/)(?:src\/test|test|tests)\//.test(pathInProject(projectPath, file)) && /\.(?:java|kt)$/.test(file));
  const probes: ProbeSpec[] = [];
  if (hasActuator) {
    probes.push({
      name: "auto-actuator-health",
      method: "GET",
      path: withContextPath(contextPath, "/actuator/health"),
      compareBody: false,
      source: "derived:java-actuator",
    });
  }
  probes.push(...javaSourceProbes(repo, projectPath, contextPath));
  const selectedProbes = selectProbes(probes);
  const scoreReasons: string[] = [];
  let score = 0;
  const addScore = (value: number, reason: string) => {
    score += value;
    if (value !== 0) scoreReasons.push(`${value > 0 ? "+" : ""}${value} ${reason}`);
  };
  if (isSpringBoot) addScore(5, "Spring Boot markers");
  if (hasActuator) addScore(1, "Actuator health");
  if (hasTests || testFiles.length > 0) addScore(1, "Java tests present");
  if (projectPath === ".") addScore(2, "repository root");
  if (buildSystem === "maven" && /<modules>/i.test(manifestText)) {
    const hasDirectSource = files.some((file) => {
      if (!relativeInProject(projectPath, file)) return false;
      const relative = pathInProject(projectPath, file);
      return relative.startsWith("src/main/java/") && /\.(?:java|kt)$/.test(relative);
    });
    addScore(hasDirectSource ? 4 : -4, hasDirectSource ? "Maven multi-module root" : "Maven aggregator without application source");
  }
  if (/examples?|samples?|demos?|fixtures?|docs?|benchmarks?/i.test(projectPath)) addScore(-4, "example/doc path");
  const warnings: string[] = [];
  const blockers: string[] = [];
  const commands: DiscoveredProject["commands"] = {};
  const detectedJavaPort = javaServerPort(projectDir) ?? 8080;
  let runtimeCommand: string[] | undefined;
  let runtimePort: number | undefined;
  let runtimeSource: string | undefined;
  if (isSpringBoot) {
    if (buildSystem === "maven") {
      runtimeCommand = ["mvn", "-q", "spring-boot:run", `-Dspring-boot.run.arguments=--server.port=${detectedJavaPort}`];
      runtimeSource = "build:mvn-spring-boot-plugin";
    } else {
      runtimeCommand = ["gradle", "bootRun", `--args=--server.port=${detectedJavaPort}`];
      runtimeSource = "build:gradle-spring-boot-plugin";
    }
    runtimePort = detectedJavaPort;
  } else {
    blockers.push("NO_RUNTIME_COMMAND: Java project is not detected as Spring Boot; configure runtime.command");
  }
  if (selectedProbes.length === 0) {
    blockers.push("NO_PROBES: no safe GET/HEAD Java routes or Actuator health endpoint were discovered");
  }
  if (testFiles.length === 0) {
    warnings.push("NO_TESTS_FOUND: no Java test sources were discovered; tests are not required by this generated config");
  }
  if (buildSystem === "gradle") {
    warnings.push("GRADLE_LIGHTWEIGHT_ADAPTER: generated config uses the manifest/test/probe adapter, not Maven bytecode linkage");
  }
  const readiness = readinessFor(
    selectedProbes,
    runtimeCommand,
    hasActuator ? withContextPath(contextPath, "/actuator/health") : undefined
  );
  const envKeys = Array.from(
    new Set([...globalEnvKeys, ...collectSourceEnvKeys(repo, files, projectPath)])
  ).sort();
  const requiredEnvKeys = collectRequiredEnvKeys(repo, files, projectPath);
  const services = inferProjectServices(
    repo,
    files,
    projectPath,
    "java-spring",
    manifestText,
    requiredEnvKeys,
    []
  );
  const autoRuntime = planAutoRuntime(repo, projectPath, services, requiredEnvKeys);
  warnings.push(...envWarnings(envKeys), ...autoRuntime.warnings);
  blockers.push(...autoRuntime.blockers);
  const dataLifecycle = detectDataLifecycle({
    repo,
    projectPath,
    files: files.filter((file) => relativeInProject(projectPath, file)).map((file) => pathInProject(projectPath, file)),
    ecosystem: "java-spring",
    services,
    manifestText,
    buildSystem,
  });
  const javaEvidence = [`manifest:${manifestFile}`, `buildSystem:${buildSystem}`, ...dataLifecycle.evidence];
  if (frameworkProfile.primary) javaEvidence.push(`framework:${frameworkProfile.primary}`);
  warnings.push(...dataLifecycle.warnings);
  blockers.push(...dataLifecycle.blockers);
  const externalRequirements = discoverExternalRequirements({
    repo,
    projectPath,
    files: files.filter((file) => relativeInProject(projectPath, file)).map((file) => pathInProject(projectPath, file)),
    envKeys,
    requiredEnvKeys,
    services,
  });
  return {
    path: projectPath,
    ecosystem: "java-spring",
    manifest: manifestFile,
    frameworkProfile,
    score,
    scoreReasons,
    commands,
    runtime: {
      ...(runtimeCommand ? { command: runtimeCommand, commandSource: runtimeSource } : {}),
      ...(runtimePort !== undefined ? { port: runtimePort } : {}),
      portEnv: "PORT",
      readyPath: readiness.readyPath,
      ...(readiness.readiness ? { readiness: readiness.readiness } : {}),
      probes: selectedProbes,
      startupTimeoutMs: 60_000,
      ...(autoRuntime.dependencies.length > 0 ? { dependencies: autoRuntime.dependencies } : {}),
      ...(Object.keys(autoRuntime.env).length > 0 ? { env: autoRuntime.env } : {}),
      ...(dataLifecycle.data ? { data: dataLifecycle.data } : {}),
    },
    ...(externalRequirements.length > 0 ? { externalRequirements } : {}),
    verification: {
      requireBuild: true,
      requireTests: testFiles.length > 0,
      requireRuntimeProbes: true,
    },
    envKeys,
    requiredServices: services,
    needsNetwork: true,
    evidence: javaEvidence,
    warnings,
    blockers: Array.from(new Set(blockers)),
  };
}

function normalizeRequestedProject(project: string): string {
  const segments = toPosix(project)
    .split("/")
    .filter((part) => part !== "" && part !== ".");
  if (segments.includes("..")) throw new DiscoveryError("project path must not contain '..'");
  return segments.length > 0 ? segments.join("/") : ".";
}

/**
 * Deterministically inspects a repository for supported application roots,
 * commands, safe probes and blockers. It never executes project code and never
 * reads real `.env` files or secret values.
 */
export function discoverRepository(options: DiscoveryOptions): RepositoryProfile {
  const repo = path.resolve(options.repo);
  if (!fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) {
    throw new DiscoveryError(`repository directory does not exist: ${repo}`);
  }
  const scanned = scanFiles(repo);
  const files = scanned.files;
  const requestedProject = options.project ? normalizeRequestedProject(options.project) : undefined;
  if (requestedProject && requestedProject !== "." && !files.some((file) => relativeInProject(requestedProject, file))) {
    throw new DiscoveryError(`project path does not exist in repository: ${requestedProject}`);
  }
  const globalEnvKeys = collectEnvFileKeys(repo, files);
  const globalServices = detectServices(repo, files);
  const workspaceRoots = new Set<string>();
  const projects: DiscoveredProject[] = [];

  for (const relative of files) {
    const base = path.posix.basename(relative);
    if (base === "package.json") {
      const manifest = parseJsonObject(path.join(repo, relative));
      if (!manifest) continue;
      if (manifest.workspaces || fs.existsSync(path.join(path.dirname(path.join(repo, relative)), "pnpm-workspace.yaml"))) {
        workspaceRoots.add(projectRelDir(relative));
      }
      const project = buildNodeCandidate(repo, relative, manifest, files, globalEnvKeys, globalServices);
      if (project) projects.push(project);
    }
  }
  for (const projectPath of findPythonProjectDirs(files)) {
    const project = buildPythonCandidate(repo, projectPath, files, globalEnvKeys, globalServices);
    if (project) projects.push(project);
  }
  const javaDirs = new Map<string, { manifest: string; system: "maven" | "gradle" }>();
  for (const relative of files) {
    const base = path.posix.basename(relative);
    const dir = projectRelDir(relative);
    if (base === "pom.xml") {
      javaDirs.set(dir, { manifest: relative, system: "maven" });
    } else if ((base === "build.gradle" || base === "build.gradle.kts") && !javaDirs.has(dir)) {
      javaDirs.set(dir, { manifest: relative, system: "gradle" });
    }
  }
  for (const [projectPath, info] of javaDirs) {
    if (files.some((file) => relativeInProject(projectPath, file))) {
      projects.push(buildJavaCandidate(repo, info.manifest, info.system, files, globalEnvKeys, globalServices));
    }
  }

  let candidates = projects;
  if (requestedProject) candidates = candidates.filter((project) => project.path === requestedProject);
  if (options.ecosystem && options.ecosystem !== "auto") {
    candidates = candidates.filter((project) => project.ecosystem === options.ecosystem);
  }
  if (candidates.length === 0) {
    const where = requestedProject ? ` at project ${requestedProject}` : "";
    const ecosystem = options.ecosystem && options.ecosystem !== "auto" ? ` for ecosystem ${options.ecosystem}` : "";
    throw new DiscoveryError(`no supported project manifest was found${where}${ecosystem}`);
  }
  candidates.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.ecosystem.localeCompare(b.ecosystem));
  const selected = candidates[0];
  const warnings: string[] = [];
  const blockers: string[] = [];
  if (scanned.truncated) warnings.push(`FILE_SCAN_TRUNCATED: stopped after ${files.length} files; discovery is incomplete`);
  if (candidates.length > 1) {
    const near = candidates.slice(1).filter((project) => project.score >= selected.score - 1);
    if (near.length > 0) {
      warnings.push(
        `AMBIGUOUS_PROJECT_SELECTION: selected ${selected.path} (${selected.score}); also considered ${near
          .slice(0, 5)
          .map((project) => `${project.path} (${project.score})`)
          .join(", ")}`
      );
    }
  }
  warnings.push(...selected.warnings);
  blockers.push(...selected.blockers);
  const uniqueBlockers = Array.from(new Set(blockers));
  return {
    schemaVersion: "relink.repo-profile.v1",
    repo,
    selectedProject: selected.path,
    ...(selected.frameworkProfile ? { frameworkProfile: selected.frameworkProfile } : {}),
    projects: candidates,
    workspaceRoots: Array.from(workspaceRoots).sort(),
    envKeys: globalEnvKeys,
    requiredServices: selected.requiredServices,
    scannedFiles: files.length,
    scanTruncated: scanned.truncated,
    ...(selected.externalRequirements ? { externalRequirements: selected.externalRequirements } : {}),
    warnings: Array.from(new Set(warnings)),
    blockers: uniqueBlockers,
    failureReasons: classifyBlockerMessages(uniqueBlockers),
  };
}

/**
 * Turns a deterministic repository profile into a schema-v1 config object.
 * The config is strict by default: runtime probes are required unless the
 * caller explicitly edits the generated file. Discovery blockers are returned
 * alongside and are not hidden in the config.
 */
export function buildAutoConfig(profile: RepositoryProfile, options: AutoConfigOptions): AutoConfigResult {
  if (!profile.selectedProject) throw new DiscoveryError("cannot build auto-config without a selected project");
  const selected = profile.projects.find((project) => project.path === profile.selectedProject);
  if (!selected) throw new DiscoveryError(`selected project not found in profile: ${profile.selectedProject}`);
  const commands: Record<string, unknown> = {};
  for (const key of ["setup", "install", "build", "test"] as const) {
    if (selected.commands[key]) commands[key] = selected.commands[key];
  }
  if (selected.commands.env && Object.keys(selected.commands.env).length > 0) {
    commands.env = selected.commands.env;
  }
  const runtime: Record<string, unknown> = {
    portEnv: selected.runtime.portEnv,
    readyPath: selected.runtime.readyPath,
  };
  if (selected.runtime.command) runtime.command = selected.runtime.command;
  if (selected.runtime.port !== undefined) runtime.port = selected.runtime.port;
  if (selected.runtime.readiness) runtime.readiness = selected.runtime.readiness;
  if (selected.runtime.startupTimeoutMs !== undefined) runtime.startupTimeoutMs = selected.runtime.startupTimeoutMs;
  if (selected.runtime.dependencies && selected.runtime.dependencies.length > 0) {
    runtime.dependencies = selected.runtime.dependencies;
  }
  if (selected.runtime.env && Object.keys(selected.runtime.env).length > 0) {
    runtime.env = selected.runtime.env;
  }
  if (selected.runtime.data) runtime.data = selected.runtime.data;
  const probes = selected.runtime.probes.map((probe) => ({ ...probe }));
  const network = options.network ?? (selected.needsNetwork ? "registry" : "none");
  const warnings = [...profile.warnings, ...selected.warnings];
  const blockers = [...profile.blockers, ...selected.blockers];
  if (network === "registry" && options.network === undefined) {
    warnings.push("AUTO_CONFIG_NETWORK_REGISTRY: install/build may need package downloads; generated config explicitly opts into Docker bridge networking");
  }
  const ecosystem = selected.ecosystem;
  const executor = options.executor ?? "docker";
  if (
    executor === "local" &&
    selected.runtime.dependencies?.some((dep) => /^relink-/.test(dep.command[0]))
  ) {
    blockers.push(
      "AUTO_SERVICE_REQUIRES_DOCKER: discovery selected sandboxed database/Redis startup commands; rerun with the Docker executor or configure an existing reachable service manually"
    );
  }
  const execution: Record<string, unknown> = {
    mode: executor,
    network,
  };
  if (selected.executionImage) execution.image = selected.executionImage;
  const config: Record<string, unknown> = {
    version: 1,
    repo: options.repoValue ?? ".",
    project: selected.path,
    ecosystem,
    base: options.base,
    candidate: options.candidate,
    ...(options.remediated ? { remediated: options.remediated } : {}),
    ...(ecosystem === "node" && selected.packageManager ? { node: { packageManager: selected.packageManager } } : {}),
    ...(ecosystem === "python" ? { python: { executable: "python3", testRunner: "pytest" } } : {}),
    commands,
    runtime,
    probes,
    verification: selected.verification,
    execution,
  };
  const uniqueBlockers = Array.from(new Set(blockers));
  return {
    profile,
    config,
    warnings: Array.from(new Set(warnings)),
    blockers: uniqueBlockers,
    failureReasons: classifyBlockerMessages(uniqueBlockers),
  };
}
