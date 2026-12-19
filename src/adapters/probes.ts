import fs from "node:fs";
import path from "node:path";
import type { HttpMethod, ProbeSpec } from "../core/types.js";

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "vendor",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  "build",
  "target",
  "coverage",
  ".next",
  ".nuxt",
  ".relink",
]);

const MAX_DERIVED_PROBES = 40;

function walkFiles(root: string, extensions: string[], skipDirs: Set<string> = SKIP_DIRS): string[] {
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  const visited = new Set<string>();
  const walk = (dir: string, depth: number) => {
    if (depth > 8) return;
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
        if (skipDirs.has(entry.name)) continue;
        walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile() && extensions.some((ext) => entry.name.endsWith(ext))) {
        out.push(path.join(dir, entry.name));
      }
    }
  };
  walk(root, 0);
  return out.sort();
}

function safeProbeName(method: string, probePath: string, index: number): string {
  const slug = `${method}-${probePath}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 44);
  return `derived-${slug || "probe"}-${index + 1}`;
}

function hasUnsafeTemplateParam(probePath: string): boolean {
  return probePath.includes(":") || probePath.includes("*") || probePath.includes("{") || probePath.includes("<");
}

function addCandidate(
  output: ProbeSpec[],
  seen: Set<string>,
  explicitNames: Set<string>,
  method: HttpMethod,
  rawPath: string,
  source: string,
  explicit: boolean
): void {
  if (output.length >= MAX_DERIVED_PROBES && !explicit) return;
  let probePath = rawPath.trim();
  if (!probePath.startsWith("/")) return;
  if (/\s/.test(probePath) || probePath.length > 1024) return;
  if (hasUnsafeTemplateParam(probePath) && !explicit) return;
  const key = `${method} ${probePath}`;
  if (seen.has(key)) return;
  seen.add(key);
  let name = safeProbeName(method, probePath, output.length);
  const existingNames = new Set([...explicitNames]);
  while (existingNames.has(name)) {
    name = `${name}-x`;
  }
  explicitNames.add(name);
  output.push({
    name,
    method,
    path: probePath,
    compareBody: false,
    source,
  });
}

function extractPathPatterns(
  content: string,
  patterns: Array<{ regex: RegExp; methodIndex?: number; pathIndex: number }>
): Array<{ method: HttpMethod; path: string }> {
  const found: Array<{ method: HttpMethod; path: string }> = [];
  for (const pattern of patterns) {
    const regex = new RegExp(pattern.regex.source, pattern.regex.flags);
    let match: RegExpExecArray | null;
    while ((match = regex.exec(content)) !== null) {
      const rawMethod = pattern.methodIndex === undefined ? "GET" : match[pattern.methodIndex]?.toUpperCase();
      const rawPath = match[pattern.pathIndex];
      if (!rawMethod || !["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].includes(rawMethod)) continue;
      if (typeof rawPath === "string" && rawPath.startsWith("/")) {
        found.push({ method: rawMethod as HttpMethod, path: rawPath });
      }
      if (match.index === regex.lastIndex) regex.lastIndex++;
    }
  }
  return found;
}

function addOpenApiProbes(
  projectDir: string,
  probes: ProbeSpec[],
  seen: Set<string>,
  names: Set<string>
): void {
  const files = walkFiles(projectDir, [".json", ".yaml", ".yml"]).filter((file) =>
    /(?:^|\/)(?:openapi|swagger)\.(?:json|ya?ml)$/i.test(file.replace(/\\/g, "/"))
  );
  for (const file of files) {
    const relative = path.relative(projectDir, file).replace(/\\/g, "/");
    const content = fs.readFileSync(file, "utf8");
    const paths: Array<{ path: string; methods: string[] }> = [];
    if (file.endsWith(".json")) {
      try {
        const parsed = JSON.parse(content) as { paths?: Record<string, Record<string, unknown>> };
        for (const [routePath, operations] of Object.entries(parsed.paths ?? {})) {
          if (!operations || typeof operations !== "object") continue;
          paths.push({
            path: routePath,
            methods: Object.keys(operations).map((method) => method.toUpperCase()),
          });
        }
      } catch {
        // Invalid JSON spec; ignore.
      }
    } else {
      let inPaths = false;
      let currentPath: string | null = null;
      for (const rawLine of content.split(/\r?\n/)) {
        if (/^\s*paths:\s*$/.test(rawLine)) {
          inPaths = true;
          continue;
        }
        if (inPaths && /^\S/.test(rawLine) && !rawLine.startsWith("paths:")) {
          inPaths = false;
          currentPath = null;
          continue;
        }
        if (!inPaths) continue;
        const pathMatch = /^  (["']?)(\/[^"']+)\1:\s*$/.exec(rawLine);
        if (pathMatch) {
          currentPath = pathMatch[2];
          continue;
        }
        const methodMatch = /^    (get|head):\s*$/.exec(rawLine);
        if (currentPath && methodMatch) {
          let entry = paths.find((candidate) => candidate.path === currentPath);
          if (!entry) {
            entry = { path: currentPath, methods: [] };
            paths.push(entry);
          }
          entry.methods.push(methodMatch[1].toUpperCase());
        }
      }
    }
    for (const entry of paths) {
      for (const method of entry.methods) {
        if (method !== "GET" && method !== "HEAD") continue;
        addCandidate(
          probes,
          seen,
          names,
          method as HttpMethod,
          entry.path,
          `derived:openapi:${relative}`,
          false
        );
      }
    }
  }
}

function deriveDecoratorProbes(
  _projectDir: string,
  content: string,
  relative: string,
  probes: ProbeSpec[],
  seen: Set<string>,
  names: Set<string>
): void {
  const nestedNode = /@(Get|Head)\s*\(\s*(?:["']([^"']*)["'])?\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = nestedNode.exec(content)) !== null) {
    const method = match[1].toUpperCase() as HttpMethod;
    const routePath = match[2] && match[2].trim() ? (match[2].startsWith("/") ? match[2] : `/${match[2]}`) : "/";
    addCandidate(probes, seen, names, method, routePath, `derived:source:${relative}`, false);
  }
  const prefixMatch = /=\s*Blueprint\s*\([^)]*url_prefix\s*=\s*["']([^"']+)["']/.exec(content);
  const blueprintPrefix = prefixMatch ? prefixMatch[1].replace(/\/+$/, "") : "";
  const flaskRoute = /@[A-Za-z_][A-Za-z0-9_]*\.route\s*\(\s*["'](\/[^"']*)["']([^)]*)\)/g;
  while ((match = flaskRoute.exec(content)) !== null) {
    const rawRoutePath = match[1];
    const routePath =
      blueprintPrefix && !rawRoutePath.startsWith(blueprintPrefix)
        ? `${blueprintPrefix}${rawRoutePath}`
        : rawRoutePath;
    const args = match[2] ?? "";
    const methodsMatch = /methods\s*=\s*(?:\[([^\]]*)\]|\(([^)]*)\))/.exec(args);
    const methods = methodsMatch ? (methodsMatch[1] ?? methodsMatch[2] ?? "") : "GET";
    const allowed = /["'](GET|HEAD)["']/i.test(methods) || methods.includes("GET") || methods.includes("HEAD");
    if (allowed) addCandidate(probes, seen, names, "GET", routePath, `derived:source:${relative}`, false);
  }
  const djangoPath = /\b(?:path|re_path|url)\s*\(\s*r?["']([^"']+)["']\s*,/g;
  while ((match = djangoPath.exec(content)) !== null) {
    const raw = match[1];
    if (raw.includes("<") || raw.includes("^") || raw.includes("$") || raw.includes("(")) continue;
    const routePath = raw.startsWith("/") ? raw : `/${raw}`;
    addCandidate(probes, seen, names, "GET", routePath, `derived:source:${relative}`, false);
  }
}

const NODE_TEST_PATTERNS = [
  {
    regex: /(?:client|request|agent|supertest)\s*(?:\([^)]*\))?\s*\.\s*(get|post|put|patch|delete|head)\s*\(\s*["'`](\/[^"'`\s?]*)/g,
    methodIndex: 1,
    pathIndex: 2,
  },
  {
    regex: /(?:fetch|axios\.(?:get|post|put|patch|delete|head)|axios)\s*\(\s*["'`](?:(?:https?:)?\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)?(\/[^"'`\s?]*)/g,
    methodIndex: undefined,
    pathIndex: 1,
  },
];

const NODE_SOURCE_PATTERNS = [
  {
    regex: /\b(?:app|router|server|fastify|api)\s*\.\s*(get|post|put|patch|delete|head)\s*\(\s*["'`](\/[^"'`\s]*)/g,
    methodIndex: 1,
    pathIndex: 2,
  },
];

const PYTHON_TEST_PATTERNS = [
  {
    regex: /(?:client|self\.client|requests|httpx)\s*\.\s*(get|post|put|patch|delete|head)\s*\(\s*["'](\/[^"'\s]*)/g,
    methodIndex: 1,
    pathIndex: 2,
  },
];

const PYTHON_SOURCE_PATTERNS = [
  {
    regex: /@[A-Za-z_][A-Za-z0-9_]*\.(get|head|post|put|patch|delete)\s*\(\s*["'](\/[^"'\s]*)/g,
    methodIndex: 1,
    pathIndex: 2,
  },
];

function isNodeTestFile(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/");
  return (
    /(^|\/)(__tests__|test|tests)\//.test(normalized) ||
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(normalized)
  );
}

function isPythonTestFile(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/");
  const base = path.basename(normalized);
  return /(^|\/)tests?\//.test(normalized) || /^test_.*\.py$/.test(base) || /_test\.py$/.test(base);
}

/**
 * Combines explicitly configured probes with deterministic HTTP probes derived
 * from existing project tests and simple route declarations. Only safe GET
 * probes are auto-derived; body-bearing POST/PUT/PATCH probes must be configured
 * explicitly until request-body extraction is implemented.
 */
export function deriveNodeProbes(projectDir: string, configured: ProbeSpec[]): ProbeSpec[] {
  const probes: ProbeSpec[] = [];
  const seen = new Set<string>();
  const names = new Set<string>();
  for (const probe of configured) {
    probes.push(probe);
    seen.add(`${probe.method} ${probe.path}`);
    names.add(probe.name);
  }
  addOpenApiProbes(projectDir, probes, seen, names);
  for (const file of walkFiles(projectDir, [".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts"])) {
    const relative = path.relative(projectDir, file).replace(/\\/g, "/");
    const content = fs.readFileSync(file, "utf8");
    const testFile = isNodeTestFile(relative);
    deriveDecoratorProbes(projectDir, content, relative, probes, seen, names);
    const nextRoute = /(?:^|\/)app\/(?:.*\/)?route\.(?:js|ts)$/.test(relative);
    if (nextRoute && !testFile) {
      const routePath = `/${relative}`
        .replace(/^\/(?:src\/)?app/, "")
        .replace(/\/route\.(?:js|ts)$/, "");
      if (!routePath.includes("[") && /\bexport\s+(?:async\s+)?(?:function|const)\s+GET\b/.test(content)) {
        addCandidate(probes, seen, names, "GET", routePath || "/", `derived:source:${relative}`, false);
      }
      if (!routePath.includes("[") && /\bexport\s+(?:async\s+)?(?:function|const)\s+HEAD\b/.test(content)) {
        addCandidate(probes, seen, names, "HEAD", routePath || "/", `derived:source:${relative}`, false);
      }
    }
    const patterns = testFile ? NODE_TEST_PATTERNS : NODE_SOURCE_PATTERNS;
    for (const hit of extractPathPatterns(content, patterns)) {
      // Test-derived requests are real project-authored inputs; only derive safe GET/HEAD.
      if (!testFile && hit.method !== "GET" && hit.method !== "HEAD") continue;
      if (testFile && hit.method !== "GET" && hit.method !== "HEAD") continue;
      addCandidate(
        probes,
        seen,
        names,
        hit.method,
        hit.path,
        `derived:${testFile ? "test" : "source"}:${relative}`,
        false
      );
    }
  }
  return probes;
}

export function derivePythonProbes(projectDir: string, configured: ProbeSpec[]): ProbeSpec[] {
  const probes: ProbeSpec[] = [];
  const seen = new Set<string>();
  const names = new Set<string>();
  for (const probe of configured) {
    probes.push(probe);
    seen.add(`${probe.method} ${probe.path}`);
    names.add(probe.name);
  }
  addOpenApiProbes(projectDir, probes, seen, names);
  for (const file of walkFiles(projectDir, [".py"])) {
    const relative = path.relative(projectDir, file).replace(/\\/g, "/");
    const content = fs.readFileSync(file, "utf8");
    const testFile = isPythonTestFile(relative);
    deriveDecoratorProbes(projectDir, content, relative, probes, seen, names);
    const patterns = testFile ? PYTHON_TEST_PATTERNS : PYTHON_SOURCE_PATTERNS;
    for (const hit of extractPathPatterns(content, patterns)) {
      if (hit.method !== "GET" && hit.method !== "HEAD") continue;
      addCandidate(
        probes,
        seen,
        names,
        hit.method,
        hit.path,
        `derived:${testFile ? "test" : "source"}:${relative}`,
        false
      );
    }
  }
  return probes;
}
