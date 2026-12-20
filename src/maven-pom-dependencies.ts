import fs from "node:fs";
import path from "node:path";

export interface PomDependencyDeclaration {
  relativePom: string;
  groupId: string;
  artifactId: string;
  version: string;
  scope: string;
  kind: "dependency" | "parent" | "property";
  property?: string;
}

const POM_SKIP_DIRS = new Set([".git", "target", "node_modules", "build", "dist", ".idea", ".mvn"]);

function walkPomFiles(root: string): string[] {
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
        if (POM_SKIP_DIRS.has(entry.name)) continue;
        stack.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
      } else if (entry.isFile() && entry.name === "pom.xml") {
        out.push(path.join(dir, entry.name));
      }
    }
  }
  return out.sort();
}

function tagValue(block: string, tag: string): string | null {
  const match = new RegExp(`<${tag}\\b[^>]*>\\s*([\\s\\S]*?)\\s*</${tag}>`, "i").exec(block);
  if (!match) return null;
  return match[1]
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
}

function stripTagBlocks(content: string, tag: string): string {
  const regex = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, "gi");
  return content.replace(regex, `\n<!--${tag}-->\n`);
}

function resolveProperty(version: string, properties: Map<string, string>): string {
  if (!version) return version;
  return version.replace(/\$\{([^}]+)\}/g, (_whole, name) => properties.get(name) ?? `\${${name}}`);
}

function parsePomFile(file: string, relativePom: string): PomDependencyDeclaration[] {
  let content: string;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const declarations: PomDependencyDeclaration[] = [];
  const properties = new Map<string, string>();
  const propertiesBlock =
    /<properties\b[^>]*>([\s\S]*?)<\/properties>/i.exec(content)?.[1] ?? "";
  const propRegex = /<([A-Za-z0-9_.-]+)\b[^>]*>\s*([^<\s][^<]*?)\s*<\/\1>/g;
  let propMatch: RegExpExecArray | null;
  while ((propMatch = propRegex.exec(propertiesBlock)) !== null) {
    properties.set(propMatch[1], propMatch[2].trim());
  }

  const parentBlock = /<parent\b[^>]*>([\s\S]*?)<\/parent>/i.exec(content)?.[1];
  if (parentBlock) {
    const groupId = tagValue(parentBlock, "groupId");
    const artifactId = tagValue(parentBlock, "artifactId");
    const version = tagValue(parentBlock, "version");
    if (groupId && artifactId) {
      declarations.push({
        relativePom,
        groupId,
        artifactId,
        version: version ? resolveProperty(version, properties) : "",
        scope: "parent",
        kind: "parent",
      });
    }
  }

  const withoutDeps = content.replace(/<dependencyManagement\b[^>]*>[\s\S]*?<\/dependencyManagement>/gi, "");
  const depsBlock = /<dependencies\b[^>]*>([\s\S]*?)<\/dependencies>/i.exec(withoutDeps)?.[1] ?? "";
  const depRegex = /<dependency\b[^>]*>([\s\S]*?)<\/dependency>/gi;
  let depMatch: RegExpExecArray | null;
  while ((depMatch = depRegex.exec(depsBlock)) !== null) {
    const block = depMatch[1];
    const groupId = tagValue(block, "groupId");
    const artifactId = tagValue(block, "artifactId");
    const rawVersion = tagValue(block, "version") ?? "";
    const scope = tagValue(block, "scope") ?? "compile";
    if (!groupId || !artifactId) continue;
    declarations.push({
      relativePom,
      groupId,
      artifactId,
      version: resolveProperty(rawVersion, properties),
      scope,
      kind: "dependency",
    });
  }

  // Property changes are included so version-bump PRs that only edit properties are visible
  // even when Maven cannot resolve the reactor (e.g. offline/Docker failures).
  for (const [name, value] of properties.entries()) {
    declarations.push({
      relativePom,
      groupId: "property",
      artifactId: name,
      version: value,
      scope: "property",
      kind: "property",
      property: name,
    });
  }
  return declarations;
}

export function collectMavenPomDeclarations(root: string): Map<string, PomDependencyDeclaration> {
  const map = new Map<string, PomDependencyDeclaration>();
  for (const file of walkPomFiles(root)) {
    const relativePom = path.relative(root, file).replace(/\\/g, "/") || "pom.xml";
    for (const decl of parsePomFile(file, relativePom)) {
      const key =
        decl.kind === "property"
          ? `${decl.relativePom}|property|${decl.artifactId}`
          : `${decl.relativePom}|${decl.kind}|${decl.groupId}:${decl.artifactId}`;
      map.set(key, decl);
    }
  }
  // Resolve property placeholders in module POMs using properties declared in any POM.
  const properties = new Map<string, string>();
  for (const decl of map.values()) {
    if (decl.kind === "property") properties.set(decl.artifactId, decl.version);
  }
  for (const decl of map.values()) {
    if (decl.kind !== "dependency" && decl.kind !== "parent") continue;
    if (decl.version.includes("${")) decl.version = resolveProperty(decl.version, properties);
  }
  return map;
}

export function discoverMavenPomProjects(root: string): string[] {
  return walkPomFiles(root).map((file) => {
    const dir = path.dirname(file);
    const relative = path.relative(root, dir).replace(/\\/g, "/");
    return relative || ".";
  });
}

export interface MavenPomDependencyChange {
  groupId: string;
  artifactId: string;
  from: string;
  to: string;
  relativePom: string;
  kind: "dependency" | "parent" | "property";
  scope: string;
}

export function diffMavenPomDeclarations(
  baselineDir: string,
  candidateDir: string
): MavenPomDependencyChange[] {
  const before = collectMavenPomDeclarations(baselineDir);
  const after = collectMavenPomDeclarations(candidateDir);
  const changes: MavenPomDependencyChange[] = [];
  for (const [key, next] of after) {
    const previous = before.get(key);
    if (!previous) {
      changes.push({
        groupId: next.groupId,
        artifactId: next.artifactId,
        from: "not declared",
        to: next.version || "(managed)",
        relativePom: next.relativePom,
        kind: next.kind,
        scope: next.scope,
      });
    } else if (previous.version !== next.version) {
      changes.push({
        groupId: next.groupId,
        artifactId: next.artifactId,
        from: previous.version || "(none)",
        to: next.version || "(none)",
        relativePom: next.relativePom,
        kind: next.kind,
        scope: next.scope,
      });
    }
  }
  for (const [key, previous] of before) {
    if (!after.has(key)) {
      changes.push({
        groupId: previous.groupId,
        artifactId: previous.artifactId,
        from: previous.version || "(none)",
        to: "removed",
        relativePom: previous.relativePom,
        kind: previous.kind,
        scope: previous.scope,
      });
    }
  }
  return changes;
}
