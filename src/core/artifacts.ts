import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function sha256(value: string | Buffer): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export interface ArtifactRef {
  /** Absolute path on this machine. */
  path: string;
  /** Path relative to the artifact store root. */
  relativePath: string;
  sha256: string;
  bytes: number;
}

function safeSegment(value: string): string {
  return (
    value
      .trim()
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 96) || "artifact"
  );
}

/**
 * Writes run logs/artifacts into one run-specific directory. Paths are always
 * constrained under the store root; callers never pass absolute or `..` paths.
 */
export class ArtifactStore {
  readonly rootDir: string;

  constructor(rootDir: string, runId: string) {
    this.rootDir = path.resolve(rootDir, safeSegment(runId));
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  private resolveSafe(relativeName: string): string {
    const normalized = relativeName.replace(/\\/g, "/");
    if (normalized.startsWith("/") || normalized.split("/").includes("..")) {
      throw new Error(`invalid artifact path: ${relativeName}`);
    }
    const resolved = path.resolve(this.rootDir, normalized);
    const rootWithSep = this.rootDir.endsWith(path.sep)
      ? this.rootDir
      : this.rootDir + path.sep;
    if (!resolved.startsWith(rootWithSep)) {
      throw new Error(`artifact path escapes store: ${relativeName}`);
    }
    return resolved;
  }

  writeText(relativeName: string, content: string): ArtifactRef {
    const safeRelative = relativeName
      .replace(/\\/g, "/")
      .split("/")
      .map((segment) => (segment === "" ? "" : safeSegment(segment)))
      .join("/");
    const target = this.resolveSafe(safeRelative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
    return {
      path: target,
      relativePath: safeRelative,
      sha256: sha256(content),
      bytes: Buffer.byteLength(content),
    };
  }

  writeLog(id: string, label: string, content: string): ArtifactRef {
    return this.writeText(
      `logs/${safeSegment(id)}-${safeSegment(label)}.log`,
      content
    );
  }

  writeJson(relativeName: string, value: unknown): ArtifactRef {
    return this.writeText(relativeName, `${JSON.stringify(value, null, 2)}\n`);
  }
}
