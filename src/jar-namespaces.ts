import { execFileSync } from "node:child_process";
import fs from "node:fs";

export interface NamespaceIndex {
  packages: string[];
  simpleClassNames: string[];
}

/**
 * Extracts package namespaces and top-level public class simple names from a set of JARs.
 * Used to trace which application source files / methods actually touch an upgraded dependency chain.
 */
export function extractNamespaces(jarPaths: string[]): NamespaceIndex {
  const packages = new Set<string>();
  const simpleClassNames = new Set<string>();

  for (const jarPath of jarPaths) {
    if (!fs.existsSync(jarPath)) continue;

    const entries = execFileSync("jar", ["tf", jarPath], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    }).split("\n");

    for (const entry of entries) {
      if (!entry.endsWith(".class")) continue;
      if (entry.startsWith("META-INF/")) continue;
      if (entry.endsWith("module-info.class")) continue;
      if (entry.includes("$")) continue;

      const internal = entry.slice(0, -".class".length);
      const slash = internal.lastIndexOf("/");
      if (slash <= 0) continue;

      packages.add(internal.slice(0, slash).replace(/\//g, "."));

      const simpleName = internal.slice(slash + 1);
      if (/^[A-Z][A-Za-z0-9]{3,}$/.test(simpleName)) {
        simpleClassNames.add(simpleName);
      }
    }
  }

  return {
    packages: Array.from(packages).sort(),
    simpleClassNames: Array.from(simpleClassNames).sort(),
  };
}
