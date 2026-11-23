import fs from "node:fs";
import path from "node:path";

export interface ProjectLayout {
  root: string;
  /** module paths relative to root, from <module> entries that have a pom.xml */
  modules: string[];
  multiModule: boolean;
}

function readModuleNames(root: string): string[] {
  const pomPath = path.join(root, "pom.xml");
  if (!fs.existsSync(pomPath)) return [];
  const pom = fs.readFileSync(pomPath, "utf8");
  const names: string[] = [];
  const regex = /<module>\s*([^<]+?)\s*<\/module>/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(pom)) !== null) names.push(match[1]);
  return names;
}

/** Detects a Maven reactor and keeps only modules that actually contain a pom.xml. */
export function detectLayout(root: string): ProjectLayout {
  const modules = readModuleNames(root).filter((module) =>
    fs.existsSync(path.join(root, module, "pom.xml"))
  );
  return { root, modules, multiModule: modules.length > 0 };
}

/** Module directories to operate on; `only` restricts to a subset (e.g. --module gremlin). */
export function moduleDirs(layout: ProjectLayout, only?: string[]): string[] {
  if (!layout.multiModule) return [layout.root];
  const selected =
    only && only.length > 0
      ? layout.modules.filter((module) => only.includes(module))
      : layout.modules;
  return selected.map((module) => path.join(layout.root, module));
}

/** All target/surefire-reports/TEST-*.xml files under the project, excluding nested build dirs. */
export function findSurefireReports(root: string, maxDepth = 4): string[] {
  const reports: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (path.basename(dir) === "surefire-reports") {
      for (const entry of entries) {
        if (entry.isFile() && entry.name.startsWith("TEST-") && entry.name.endsWith(".xml")) {
          reports.push(path.join(dir, entry.name));
        }
      }
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === ".git" || entry.name === "node_modules" || entry.name === "src") continue;
      walk(path.join(dir, entry.name), depth + 1);
    }
  };
  walk(root, 0);
  return reports.sort();
}
