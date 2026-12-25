import fs from "node:fs";
import path from "node:path";

export interface PythonDependency {
  name: string;
  version: string;
  source: string;
}

const PYTHON_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "vendor",
  "__pycache__",
  ".venv",
  "venv",
  "env",
  ".tox",
  ".nox",
  ".mypy_cache",
  ".pytest_cache",
  "build",
  "dist",
  "site-packages",
]);

function walkPythonDependencyFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()!;
    if (depth > 10) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (PYTHON_SKIP_DIRS.has(entry.name)) continue;
        stack.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      const relative = path.relative(root, path.join(dir, entry.name)).replace(/\\/g, "/");
      const base = entry.name;
      const inRequirementsDir = /(^|\/)(?:requirements?|constraints)(?:[-_.][^/]*)?\//i.test(relative);
      if (
        base === "pyproject.toml" ||
        base === "setup.cfg" ||
        /^requirements.*\.txt$/i.test(base) ||
        /^constraints.*\.txt$/i.test(base) ||
        (inRequirementsDir && /\.(?:txt|in)$/i.test(base))
      ) {
        out.push(path.join(dir, entry.name));
      }
    }
  }
  return out.sort();
}

function normalizeName(raw: string): string {
  return raw.trim().toLowerCase().replace(/[_.]+/g, "-");
}

/** Parses one PEP 508 requirement/constraint line into name + version specifier. */
export function parseRequirementSpec(raw: string): { name: string; version: string } | null {
  let line = raw.replace(/#.*$/, "").trim();
  if (!line) return null;
  if (line.startsWith("-")) return null;
  // Join escaped line continuation fragments and strip environment markers.
  line = line.replace(/\\\s*$/g, "").trim();
  const markerIndex = line.indexOf(";");
  if (markerIndex >= 0) line = line.slice(0, markerIndex).trim();
  if (!line || /^(?:https?:|git\+|file:|\.|\.\.\/|\/)/i.test(line)) return null;
  const match = /^([A-Za-z0-9_.-]+)(?:\[[^\]]*\])?\s*(.*)$/.exec(line);
  if (!match) return null;
  const name = normalizeName(match[1]);
  let spec = match[2].trim();
  if (spec.startsWith("@")) {
    // PEP 508 direct reference, e.g. pkg @ https://... - not a version constraint.
    spec = spec.slice(0, 120);
  }
  if (spec.startsWith("==")) {
    spec = spec.slice(2).trim();
  } else if (spec.startsWith("=") && !spec.startsWith("==")) {
    spec = `=${spec.slice(1)}`;
  }
  return { name, version: spec || "(any)" };
}

function parseRequirementsFile(
  projectDir: string,
  file: string,
  visited: Set<string>
): PythonDependency[] {
  const resolved = path.resolve(file);
  if (visited.has(resolved) || !fs.existsSync(resolved)) return [];
  visited.add(resolved);
  const relative = path.relative(projectDir, resolved).replace(/\\/g, "/");
  const deps: PythonDependency[] = [];
  let content: string;
  try {
    content = fs.readFileSync(resolved, "utf8");
  } catch {
    return [];
  }
  // Join backslash continuations.
  const lines = content.replace(/\\\r?\n/g, " ").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const include = /^-(?:r|requirement|-requirement)\s+(.+)$/i.exec(line);
    const constraint = /^-(?:c|constraint|-constraint)\s+(.+)$/i.exec(line);
    if (include || constraint) {
      const target = (include ?? constraint)![1].trim().split(/\s+/)[0];
      const targetPath = path.resolve(path.dirname(resolved), target);
      const targetRelative = path.relative(projectDir, targetPath);
      if (!targetRelative.startsWith("..") && !path.isAbsolute(targetRelative)) {
        deps.push(...parseRequirementsFile(projectDir, targetPath, visited));
      }
      continue;
    }
    if (line.startsWith("-")) continue;
    const parsed = parseRequirementSpec(line);
    if (!parsed) continue;
    deps.push({ ...parsed, source: relative });
  }
  return deps;
}

function sectionMap(content: string): Map<string, string> {
  const sections = new Map<string, string>();
  let current = "";
  let lines: string[] = [];
  const flush = () => {
    if (current || lines.length > 0) sections.set(current, lines.join("\n"));
  };
  for (const line of content.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      flush();
      current = header[1].trim().toLowerCase();
      lines = [];
    } else {
      lines.push(line);
    }
  }
  flush();
  return sections;
}

function parseQuotedSpecs(block: string): string[] {
  const values: string[] = [];
  const stringRegex = /["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = stringRegex.exec(block)) !== null) {
    const value = match[1].trim();
    if (value) values.push(value);
  }
  return values;
}

function parseInlineAssignments(sectionText: string): Array<{ key: string; value: string }> {
  const results: Array<{ key: string; value: string }> = [];
  const lines = sectionText.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const assignment = /^\s*([A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(line);
    if (!assignment) continue;
    const key = assignment[1];
    let value = assignment[2].trim();
    if (value.startsWith("[")) {
      let depth = 0;
      const buffer: string[] = [];
      let rest = value;
      while (true) {
        for (const char of rest) {
          if (char === "[") depth++;
          if (char === "]") depth--;
        }
        buffer.push(rest);
        if (depth <= 0) break;
        index++;
        if (index >= lines.length) break;
        rest = lines[index];
      }
      results.push({ key, value: buffer.join("\n") });
    } else {
      results.push({ key, value });
    }
  }
  return results;
}

function parsePyprojectFile(projectDir: string, file: string): PythonDependency[] {
  let content: string;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const relative = path.relative(projectDir, file).replace(/\\/g, "/");
  const sections = sectionMap(content);
  const deps: PythonDependency[] = [];

  const addSpec = (raw: string, source: string) => {
    const parsed = parseRequirementSpec(raw);
    if (!parsed) return;
    deps.push({ ...parsed, source });
  };

  const projectSection = sections.get("project") ?? "";
  for (const assignment of parseInlineAssignments(projectSection)) {
    if (assignment.key !== "dependencies") continue;
    for (const raw of parseQuotedSpecs(assignment.value)) {
      addSpec(raw, `${relative}[project.dependencies]`);
    }
  }

  for (const optionalSection of ["project.optional-dependencies", "dependency-groups"]) {
    const text = sections.get(optionalSection);
    if (!text) continue;
    for (const assignment of parseInlineAssignments(text)) {
      for (const raw of parseQuotedSpecs(assignment.value)) {
        addSpec(raw, `${relative}[${optionalSection}.${assignment.key}]`);
      }
    }
  }

  for (const [section, text] of sections.entries()) {
    if (
      section === "tool.poetry.dependencies" ||
      section === "tool.poetry.dev-dependencies" ||
      /^tool\.poetry\.group\.[^.]+\.dependencies$/.test(section)
    ) {
      for (const line of text.split(/\r?\n/)) {
        const match = /^\s*([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
        if (!match) continue;
        const name = normalizeName(match[1]);
        if (name === "python") continue;
        let value = match[2].trim();
        const inlineTable = /^\{\s*(.*)\s*\}$/.exec(value);
        if (inlineTable) {
          const versionMatch = /version\s*=\s*["']([^"']+)["']/.exec(inlineTable[1]);
          value = versionMatch ? versionMatch[1] : "(any)";
        } else {
          const quoted = /^["']([^"']+)["']/.exec(value);
          value = quoted ? quoted[1] : "(any)";
        }
        deps.push({ name, version: value, source: `${relative}[${section}]` });
      }
    }
  }
  return deps;
}

function parseSetupCfg(projectDir: string, file: string): PythonDependency[] {
  let content: string;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const relative = path.relative(projectDir, file).replace(/\\/g, "/");
  const deps: PythonDependency[] = [];
  let inInstallRequires = false;
  for (const rawLine of content.split(/\r?\n/)) {
    if (/^\s*install_requires\s*=/.test(rawLine)) {
      inInstallRequires = true;
      continue;
    }
    if (inInstallRequires) {
      if (/^\S/.test(rawLine) && !rawLine.trimStart().startsWith("#")) {
        inInstallRequires = false;
        continue;
      }
      if (/^\s+\S/.test(rawLine)) {
        const parsed = parseRequirementSpec(rawLine.trim());
        if (parsed) deps.push({ ...parsed, source: `${relative}[install_requires]` });
      }
    }
  }
  return deps;
}

/** Collects dependency declarations from requirements, constraints, pyproject and setup.cfg files. */
export function collectPythonDependencies(projectDir: string): Map<string, PythonDependency> {
  const deps = new Map<string, PythonDependency>();
  const files = walkPythonDependencyFiles(projectDir);
  const visited = new Set<string>();
  for (const file of files) {
    const base = path.basename(file).toLowerCase();
    const entries: PythonDependency[] = [];
    if (base === "pyproject.toml") entries.push(...parsePyprojectFile(projectDir, file));
    else if (base === "setup.cfg") entries.push(...parseSetupCfg(projectDir, file));
    else entries.push(...parseRequirementsFile(projectDir, file, visited));
    for (const dep of entries) {
      deps.set(`${dep.source}|${dep.name}`, dep);
    }
  }
  return deps;
}

/** Returns manifest/requirements files discovered for planning and diagnostics. */
export function discoverPythonDependencyFiles(projectDir: string): string[] {
  return walkPythonDependencyFiles(projectDir).map((file) =>
    path.relative(projectDir, file).replace(/\\/g, "/")
  );
}

export interface PythonDependencyChange {
  name: string;
  from: string;
  to: string;
  source: string;
}

export function diffPythonDependencies(
  baselineDir: string,
  candidateDir: string
): PythonDependencyChange[] {
  const before = collectPythonDependencies(baselineDir);
  const after = collectPythonDependencies(candidateDir);
  const changes: PythonDependencyChange[] = [];
  for (const [key, next] of after) {
    const previous = before.get(key);
    if (!previous) {
      changes.push({
        name: next.name,
        from: "not declared",
        to: next.version,
        source: next.source,
      });
    } else if (previous.version !== next.version) {
      changes.push({
        name: next.name,
        from: previous.version,
        to: next.version,
        source: next.source,
      });
    }
  }
  for (const [key, previous] of before) {
    if (!after.has(key)) {
      changes.push({
        name: previous.name,
        from: previous.version,
        to: "removed",
        source: previous.source,
      });
    }
  }
  return changes;
}
