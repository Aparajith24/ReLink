import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSafeEnv } from "./core/executor.js";
import { UpgradeImpactReport } from "./maven-adapter.js";
import { DiscoveredRoute, SourceAnalysis } from "./java-source-analyzer.js";
import { BaselineProbe, JavaUpgradeVerificationEngine } from "./verification-engine.js";

export interface RemediationAttempt {
  parent: string;
  from: string;
  to: string;
  commit: string;
  buildOk: boolean;
  testsFailed: number;
  failedProbes: number;
  verified: boolean;
}

interface VersionCandidate {
  groupId: string;
  artifactId: string;
  current: string;
  versions: string[];
}

function versionGreater(a: string, b: string): boolean {
  const pa = a.split(/[.-]/).map((part) => Number.parseInt(part, 10));
  const pb = b.split(/[.-]/).map((part) => Number.parseInt(part, 10));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const va = Number.isFinite(pa[i]) ? pa[i] : 0;
    const vb = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (va !== vb) return va > vb;
  }
  return false;
}

function readMetadataVersions(file: string): string[] {
  if (!fs.existsSync(file)) return [];
  const xml = fs.readFileSync(file, "utf8");
  const versions: string[] = [];
  const regex = /<version>([^<]+)<\/version>/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml)) !== null) versions.push(match[1]);
  return versions;
}

/** Newer released versions of the parent artifact, local repository first, then Maven Central. */
async function candidateVersions(
  groupId: string,
  artifactId: string,
  current: string
): Promise<string[]> {
  const base = path.join(
    os.homedir(),
    ".m2",
    "repository",
    ...groupId.split("."),
    artifactId
  );
  const local = readMetadataVersions(path.join(base, "maven-metadata-local.xml"));
  const central = readMetadataVersions(path.join(base, "maven-metadata-central.xml"));

  let remote: string[] = [];
  try {
    const response = await fetch(
      `https://repo1.maven.org/maven2/${groupId.replace(/\./g, "/")}/${artifactId}/maven-metadata.xml`,
      { signal: AbortSignal.timeout(4000) }
    );
    if (response.ok) {
      const xml = await response.text();
      const regex = /<version>([^<]+)<\/version>/g;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(xml)) !== null) remote.push(match[1]);
    }
  } catch {
    // Offline: local metadata only.
  }

  const all = new Set([...local, ...central, ...remote]);
  return Array.from(all)
    .filter((version) => versionGreater(version, current))
    .sort((a, b) => (versionGreater(a, b) ? -1 : 1));
}

function parentTarget(impact: UpgradeImpactReport): VersionCandidate | null {
  for (const change of impact.changes) {
    if (!change.parentDirectArtifact) continue;
    const [groupId, artifactId, version] = change.parentDirectArtifact.split(":");
    if (groupId && artifactId && version) {
      return { groupId, artifactId, current: version, versions: [] };
    }
  }
  return null;
}

/**
 * Applies a parent-version bump in a detached worktree and returns the resulting commit SHA.
 * Version replacement is scoped to the artifact's dependency block (nearest <version>).
 */
function bumpParentVersion(
  repoRoot: string,
  candidateRef: string,
  groupId: string,
  artifactId: string,
  newVersion: string
): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relink-remediation-"));
  execFileSync("git", ["worktree", "add", "--detach", dir, candidateRef], {
    cwd: repoRoot,
    stdio: "pipe",
    env: buildSafeEnv(),
    timeout: 30_000,
  });

  try {
    const pomPath = path.join(dir, "pom.xml");
    const pom = fs.readFileSync(pomPath, "utf8");
    const marker = `<artifactId>${artifactId}</artifactId>`;
    const index = pom.indexOf(marker);
    if (index === -1) throw new Error(`${groupId}:${artifactId} not found in pom.xml`);

    const blockStart = pom.lastIndexOf("<dependency>", index);
    const blockEnd = pom.indexOf("</dependency>", index);
    if (blockStart === -1 || blockEnd === -1) {
      throw new Error(`dependency block not found for ${artifactId}`);
    }

    const block = pom.slice(blockStart, blockEnd);
    const updatedBlock = block.replace(/<version>[^<]+<\/version>/, `<version>${newVersion}</version>`);
    if (updatedBlock === block) throw new Error(`no version to replace for ${artifactId}`);

    fs.writeFileSync(
      pomPath,
      pom.slice(0, blockStart) + updatedBlock + pom.slice(blockEnd),
      "utf8"
    );
    execFileSync("git", ["add", "pom.xml"], {
      cwd: dir,
      stdio: "pipe",
      env: buildSafeEnv(),
      timeout: 15_000,
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=ReLink",
        "-c",
        "user.email=relink@localhost",
        "commit",
        "-q",
        "--no-verify",
        "-m",
        `relink: bump ${groupId}:${artifactId} to ${newVersion}`,
      ],
      { cwd: dir, stdio: "pipe", env: buildSafeEnv(), timeout: 30_000 }
    );
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
      env: buildSafeEnv(),
      timeout: 15_000,
    }).trim();
  } finally {
    execFileSync("git", ["worktree", "remove", "--force", dir], {
      cwd: repoRoot,
      stdio: "pipe",
      env: buildSafeEnv(),
      timeout: 30_000,
    });
  }
}

/**
 * Tries newer parent versions until the candidate ref re-verifies, returning every attempt.
 * Verification reuses the same baseline probe and derived requests as the failing candidate.
 */
export async function attemptRemediation(params: {
  engine: JavaUpgradeVerificationEngine;
  repoRoot: string;
  candidateRef: string;
  impact: UpgradeImpactReport;
  analysis: SourceAnalysis;
  probe: BaselineProbe;
  probeRoutes: DiscoveredRoute[];
  port: number;
  maxVersions?: number;
}): Promise<RemediationAttempt[]> {
  const target = parentTarget(params.impact);
  if (!target) return [];

  const versions = await candidateVersions(target.groupId, target.artifactId, target.current);
  const attempts: RemediationAttempt[] = [];
  const limit = params.maxVersions ?? 2;

  for (const version of versions.slice(0, limit)) {
    let commit: string;
    try {
      commit = bumpParentVersion(
        params.repoRoot,
        params.candidateRef,
        target.groupId,
        target.artifactId,
        version
      );
    } catch {
      continue;
    }

    const result = await params.engine.verifyRef(
      commit,
      params.analysis,
      params.probe,
      params.port,
      params.probeRoutes
    );

    const failedProbes = result.http.filter((probe) => !probe.passed).length;
    const testsFailed = result.generated?.failed ?? 0;
    const verified = result.buildOk && testsFailed === 0 && failedProbes === 0;

    attempts.push({
      parent: `${target.groupId}:${target.artifactId}`,
      from: target.current,
      to: version,
      commit,
      buildOk: result.buildOk,
      testsFailed,
      failedProbes,
      verified,
    });

    if (verified) break;
  }

  return attempts;
}
