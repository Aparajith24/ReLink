import fs from "node:fs";
import path from "node:path";

export interface CoverageReport {
  ok: boolean;
  /** method keys `${internalClass}#${name}${desc}` executed by the test suite */
  covered: Set<string>;
  coveredMethodCount: number;
  classCount: number;
  note: string | null;
}

const JACOCO_VERSION = "0.8.12";

/**
 * Runs the project's test suite under JaCoCo and parses `target/site/jacoco/jacoco.xml`.
 * Uses the plugin goals directly so no pom.xml edit is required.
 */
export function runJacoco(
  projectDir: string,
  runMvn: (args: string[]) => void
): CoverageReport {
  const pom = path.join(projectDir, "pom.xml");
  const pomSource = fs.existsSync(pom) ? fs.readFileSync(pom, "utf8") : "";
  const projectManagesJacoco = pomSource.includes("jacoco-maven-plugin");

  if (projectManagesJacoco) {
    // The project already binds the agent; adding our own would attach two agents
    // to the same fork (observed: JVM abort trap 6).
    runMvn(["test", "jacoco:report"]);
  } else {
    const plugin = `org.jacoco:jacoco-maven-plugin:${JACOCO_VERSION}`;
    runMvn([`${plugin}:prepare-agent`, "test", `${plugin}:report`]);
  }

  const xmlPath = path.join(projectDir, "target", "site", "jacoco", "jacoco.xml");
  if (!fs.existsSync(xmlPath)) {
    return {
      ok: false,
      covered: new Set(),
      coveredMethodCount: 0,
      classCount: 0,
      note: "jacoco.xml not produced (tests skipped, plugin failure, or no test sources)",
    };
  }

  const xml = fs.readFileSync(xmlPath, "utf8");
  const covered = new Set<string>();
  let classCount = 0;

  const classRegex = /<class\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/class>/g;
  let classMatch: RegExpExecArray | null;
  while ((classMatch = classRegex.exec(xml)) !== null) {
    classCount++;
    const className = classMatch[1];
    const body = classMatch[2];

    const methodRegex = /<method\s+name="([^"]+)"\s+desc="([^"]+)"[^>]*>([\s\S]*?)<\/method>/g;
    let methodMatch: RegExpExecArray | null;
    while ((methodMatch = methodRegex.exec(body)) !== null) {
      const coveredMatch = /<counter\s+type="METHOD"\s+missed="\d+"\s+covered="(\d+)"/.exec(
        methodMatch[3]
      );
      if (coveredMatch && Number(coveredMatch[1]) > 0) {
        covered.add(`${className}#${methodMatch[1]}${methodMatch[2]}`);
      }
    }
  }

  return {
    ok: true,
    covered,
    coveredMethodCount: covered.size,
    classCount,
    note: null,
  };
}
