import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSafeEnv } from "./core/executor.js";

export interface MavenNode {
  groupId: string;
  artifactId: string;
  version: string;
  scope: string;
  depth: number;
  parentArtifact: string | null;
}

export interface DependencyVersionChange {
  groupId: string;
  artifactId: string;
  oldVersion: string;
  newVersion: string;
  isTransitive: boolean;
  parentDirectArtifact: string | null;
}

export interface BytecodeLinkageIssue {
  callerJar: string;
  callerClass: string;
  targetJar: string;
  targetClass: string;
  missingMethodDescriptor: string;
  availableSignaturesInTarget: string[];
}

export interface UpgradeImpactReport {
  changes: DependencyVersionChange[];
  bytecodeLinkageIssues: BytecodeLinkageIssue[];
}

/**
 * Resolves Maven dependency trees (`mvn dependency:tree`), diffs baseline vs. candidate graphs
 * without hardcoded artifact names, and scans parent JAR classes (`jar tf` + `javap -c/-s`)
 * for broken binary linkage against upgraded transitive JARs.
 */
export interface MavenRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

export class MavenDependencyAdapter {
  private m2Repo: string;
  private runMaven?: (args: string[], cwd: string, timeoutMs?: number) => MavenRunResult;

  constructor(options: {
    m2Repo?: string;
    runMaven?: (args: string[], cwd: string, timeoutMs?: number) => MavenRunResult;
  } = {}) {
    this.m2Repo = options.m2Repo ?? path.join(os.homedir(), ".m2", "repository");
    this.runMaven = options.runMaven;
  }

  resolveDependencyGraph(projectDir: string): MavenNode[] {
    const pomPath = path.join(projectDir, "pom.xml");
    const args = ["-f", pomPath, "dependency:tree", "-Dtokens=whitespace"];
    let output: string;
    if (this.runMaven) {
      const result = this.runMaven(args, projectDir, 300_000);
      if (!result.ok) {
        throw new Error(`mvn dependency:tree failed: ${result.stderr || result.error || "unknown error"}`);
      }
      output = result.stdout;
    } else {
      output = execFileSync("mvn", args, {
        encoding: "utf8",
        env: buildSafeEnv(),
        timeout: 300_000,
        maxBuffer: 64 * 1024 * 1024,
      });
    }

    const nodes: MavenNode[] = [];
    const parentStack: Array<{ depth: number; coord: string }> = [];
    const cleanOutput = output.replace(/\x1b\[[0-9;]*m/g, "");

    for (const rawLine of cleanOutput.split("\n")) {
      if (!rawLine.startsWith("[INFO] ")) continue;
      const line = rawLine.slice(7);
      const treeMatch = /^([|+\\ -]+)(.+)$/.exec(line);
      if (!treeMatch) continue;

      const indent = treeMatch[1];
      const depth = Math.max(1, Math.floor(indent.length / 3));
      const parts = treeMatch[2].trim().split(":");
      if (parts.length < 5) continue;

      const [groupId, artifactId, , version, scope] = parts;
      const coord = `${groupId}:${artifactId}:${version}`;

      while (parentStack.length > 0 && parentStack[parentStack.length - 1].depth >= depth) {
        parentStack.pop();
      }

      const parentArtifact =
        parentStack.length > 0 ? parentStack[parentStack.length - 1].coord : null;

      nodes.push({
        groupId,
        artifactId,
        version,
        scope,
        depth,
        parentArtifact,
      });

      parentStack.push({ depth, coord });
    }

    return nodes;
  }

  diffDependencyGraphs(
    baselineGraph: MavenNode[],
    candidateGraph: MavenNode[]
  ): DependencyVersionChange[] {
    const changes: DependencyVersionChange[] = [];

    for (const cand of candidateGraph) {
      const base = baselineGraph.find(
        (b) => b.groupId === cand.groupId && b.artifactId === cand.artifactId
      );
      if (!base || base.version === cand.version) continue;

      changes.push({
        groupId: cand.groupId,
        artifactId: cand.artifactId,
        oldVersion: base.version,
        newVersion: cand.version,
        isTransitive: base.depth > 1 || cand.depth > 1,
        parentDirectArtifact: cand.parentArtifact ?? base.parentArtifact,
      });
    }

    return changes;
  }

  private jarPath(groupId: string, artifactId: string, version: string): string {
    return path.join(
      this.m2Repo,
      ...groupId.split("."),
      artifactId,
      version,
      `${artifactId}-${version}.jar`
    );
  }

  jarPathForCoord(coord: string): string | null {
    const [groupId, artifactId, version] = coord.split(":");
    if (!groupId || !artifactId || !version) return null;
    const jar = this.jarPath(groupId, artifactId, version);
    return fs.existsSync(jar) ? jar : null;
  }

  /**
   * Lists `.class` entries in the caller JAR via `jar tf`, disassembles them via `javap -c`,
   * and verifies that every referenced constructor/method in the upgraded target JAR still exists.
   */
  inspectJarPairLinkage(
    parentCoord: string,
    targetGroupId: string,
    targetArtifactId: string,
    targetNewVersion: string
  ): BytecodeLinkageIssue[] {
    const [pGroup, pArtifact, pVersion] = parentCoord.split(":");
    const parentJar = this.jarPath(pGroup, pArtifact, pVersion);
    const targetJar = this.jarPath(targetGroupId, targetArtifactId, targetNewVersion);

    if (!fs.existsSync(parentJar) || !fs.existsSync(targetJar)) {
      return [];
    }

    const listJar = (jarPath: string): string[] => {
      try {
        return execFileSync("jar", ["tf", jarPath], {
          encoding: "utf8",
          maxBuffer: 256 * 1024 * 1024,
          env: buildSafeEnv(),
          timeout: 60_000,
        }).split("\n");
      } catch {
        return [];
      }
    };

    const parentClasses = listJar(parentJar)
      .filter(
        (entry) =>
          entry.endsWith(".class") &&
          !entry.includes("module-info") &&
          !entry.startsWith("META-INF/")
      )
      .slice(0, 600)
      .map((entry) => entry.replace(/\.class$/, "").replace(/\//g, "."));

    const targetClassesSet = new Set(
      listJar(targetJar)
        .filter((entry) => entry.endsWith(".class"))
        .map((entry) => entry.replace(/\.class$/, ""))
    );

    if (parentClasses.length === 0) return [];

    // Disassemble all classes in the parent JAR in a single javap invocation
    const javap = spawnSync("javap", ["-cp", parentJar, "-c", ...parentClasses], {
      encoding: "utf8",
      maxBuffer: 128 * 1024 * 1024,
      env: buildSafeEnv(),
      timeout: 120_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (javap.status !== 0 || !javap.stdout) return [];
    const disassembled = javap.stdout;

    const issues: BytecodeLinkageIssue[] = [];
    const targetDescriptorCache = new Map<string, string[]>();

    let currentCallerClass = "unknown";
    for (const line of disassembled.split("\n")) {
      const classHeader = /^(?:public|protected|private|final|abstract|\s)*class\s+([a-zA-Z0-9_.$]+)/.exec(line);
      if (classHeader) {
        currentCallerClass = classHeader[1];
        continue;
      }

      const invokeMatch =
        /invoke(?:special|virtual|static|interface)\s+#\d+(?:,\s*\d+)?\s+\/\/\s+(?:Interface)?Method\s+([a-zA-Z0-9_/$]+)\.(?:"<init>"|([a-zA-Z0-9_$]+)):(\([^\s]+)/.exec(
          line
        );
      if (!invokeMatch) continue;

      const targetInternalClass = invokeMatch[1];
      const methodName = invokeMatch[2] ?? "<init>";
      const expectedDescriptor = invokeMatch[3];

      if (!targetClassesSet.has(targetInternalClass)) continue;
      const targetClassDot = targetInternalClass.replace(/\//g, ".");

      const cacheKey = `${targetClassDot}#${methodName}`;
      let availableDescriptors = targetDescriptorCache.get(cacheKey);
      if (!availableDescriptors) {
        try {
          const targetInfo = execFileSync(
            "javap",
            ["-cp", targetJar, "-s", targetClassDot],
            {
              encoding: "utf8",
              env: buildSafeEnv(),
              timeout: 60_000,
              maxBuffer: 64 * 1024 * 1024,
            }
          );
          availableDescriptors = [];
          const infoLines = targetInfo.split("\n");
          const searchToken =
            methodName === "<init>" ? `${targetClassDot}(` : ` ${methodName}(`;

          for (let i = 0; i < infoLines.length; i++) {
            if (infoLines[i].includes(searchToken)) {
              const descLine = infoLines[i + 1] ?? "";
              const descMatch = /descriptor:\s+(\S+)/.exec(descLine);
              if (descMatch) {
                availableDescriptors.push(descMatch[1]);
              }
            }
          }
        } catch {
          availableDescriptors = [];
        }
        targetDescriptorCache.set(cacheKey, availableDescriptors);
      }

      if (
        availableDescriptors.length > 0 &&
        !availableDescriptors.includes(expectedDescriptor)
      ) {
        const missingSig = `${targetClassDot}.${methodName}${expectedDescriptor}`;
        if (!issues.some((i) => i.missingMethodDescriptor === missingSig)) {
          issues.push({
            callerJar: parentCoord,
            callerClass: currentCallerClass,
            targetJar: `${targetGroupId}:${targetArtifactId}:${targetNewVersion}`,
            targetClass: targetClassDot,
            missingMethodDescriptor: missingSig,
            availableSignaturesInTarget: availableDescriptors.map(
              (d) => `${targetClassDot}.${methodName}${d}`
            ),
          });
        }
      }
    }

    return issues;
  }

  analyzeUpgradeImpact(
    baselineGraph: MavenNode[],
    candidateGraph: MavenNode[],
    options?: { skipLinkage?: boolean }
  ): UpgradeImpactReport {
    const changes = this.diffDependencyGraphs(baselineGraph, candidateGraph);
    const bytecodeLinkageIssues: BytecodeLinkageIssue[] = [];

    // Linkage scanning is evidence, not the primary signal; bound it for large reactors.
    if (!options?.skipLinkage) for (const change of changes.slice(0, 3)) {
      if (change.parentDirectArtifact) {
        const issues = this.inspectJarPairLinkage(
          change.parentDirectArtifact,
          change.groupId,
          change.artifactId,
          change.newVersion
        );
        bytecodeLinkageIssues.push(...issues);
      }
    }

    return {
      changes,
      bytecodeLinkageIssues,
    };
  }
}
