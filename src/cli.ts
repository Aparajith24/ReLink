import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  GitRefExecutionResult,
  JavaUpgradeVerificationEngine,
} from "./verification-engine.js";
import { UpgradeImpactReport } from "./maven-adapter.js";
const REPORT_OUTPUT_PATH = path.resolve("docs/JAVA_UPGRADE_VERIFICATION_REPORT.md");

function parseArgs(argv: string[]) {
  const args: Record<string, string> = {
    project: "java-service",
    base: "main",
    candidate: "snyk/upgrade-snakeyaml-2.2",
    remediated: "fix/upgrade-jackson-yaml-2.15.4",
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--") && argv[i + 1]) {
      args[argv[i].slice(2)] = argv[i + 1];
      i++;
    }
  }
  return args;
}

function renderReport(
  impact: UpgradeImpactReport,
  baseline: GitRefExecutionResult,
  candidate: GitRefExecutionResult,
  remediated?: GitRefExecutionResult
): string {
  const lines: string[] = [];
  lines.push("# Git Baseline-vs-Candidate Java/Maven Upgrade Verification Report");
  lines.push(
    `- **Baseline Ref:** \`${baseline.gitRef}\` (\`${baseline.commitSha}\`)`
  );
  lines.push(
    `- **Candidate Ref:** \`${candidate.gitRef}\` (\`${candidate.commitSha}\`)`
  );
  if (remediated) {
    lines.push(
      `- **Remediated Ref:** \`${remediated.gitRef}\` (\`${remediated.commitSha}\`)`
    );
  }
  lines.push("");

  // Section 1: Dependency Diff & Bytecode Linkage Analysis
  lines.push("## 1. Dependency Diff & Bytecode Linkage Analysis (`mvn dependency:tree` + `javap`)");
  if (impact.changes.length === 0) {
    lines.push("- No Maven dependency version changes detected between Baseline and Candidate.");
  } else {
    for (const c of impact.changes) {
      lines.push(
        `- **Changed Artifact:** \`${c.groupId}:${c.artifactId}\` (\`${c.oldVersion} -> ${c.newVersion}\`) — **${
          c.isTransitive ? `Transitive (via ${c.parentDirectArtifact})` : "Direct"
        }**`
      );
    }
  }

  if (impact.bytecodeLinkageIssues.length > 0) {
    for (const issue of impact.bytecodeLinkageIssues) {
      lines.push(
        `- **Bytecode Linkage Breakage (\`javap -c\`):** \`${issue.callerJar}\` (\`${issue.callerClass}\`) invokes \`${issue.missingMethodDescriptor}\`, which does not exist in \`${issue.targetJar}\` (available: \`${issue.availableSignaturesInTarget.join(", ")}\`).`
      );
    }
  } else {
    lines.push("- **Bytecode Linkage Check:** 0 broken method descriptors detected.");
  }
  lines.push("");

  // Section 2: Runtime Verification Matrix
  lines.push("## 2. Baseline vs. Candidate Runtime Execution Matrix");
  const headerCols = [
    "Verification Check",
    `Baseline (\`${baseline.gitRef}@${baseline.commitSha}\`)`,
    `Candidate (\`${candidate.gitRef}@${candidate.commitSha}\`)`,
  ];
  const alignCols = [":---", ":---:", ":---:"];
  if (remediated) {
    headerCols.push(`Remediated (\`${remediated.gitRef}@${remediated.commitSha}\`)`);
    alignCols.push(":---:");
  }

  lines.push(`| ${headerCols.join(" | ")} |`);
  lines.push(`| ${alignCols.join(" | ")} |`);

  const mvnRow = [
    "`mvn test` (Compile & Unit Tests)",
    baseline.mavenCompileAndUnitTestPassed ? "PASS" : "**FAIL**",
    candidate.mavenCompileAndUnitTestPassed ? "PASS" : "**FAIL**",
  ];
  if (remediated) {
    mvnRow.push(remediated.mavenCompileAndUnitTestPassed ? "PASS" : "**FAIL**");
  }
  lines.push(`| ${mvnRow.join(" | ")} |`);

  for (let i = 0; i < baseline.httpFlowResults.length; i++) {
    const b = baseline.httpFlowResults[i];
    const c = candidate.httpFlowResults[i];
    const row = [
      `**${b.flowName}** (\`${b.endpoint}\`)`,
      b.passed ? `PASS (HTTP ${b.httpStatus})` : `**FAIL (HTTP ${b.httpStatus})**`,
      c.passed
        ? `PASS (HTTP ${c.httpStatus})`
        : `**FAIL (HTTP ${c.httpStatus} ${c.errorType?.split(".").pop() ?? ""})**`,
    ];
    if (remediated) {
      const r = remediated.httpFlowResults[i];
      row.push(r.passed ? `PASS (HTTP ${r.httpStatus})` : `**FAIL (HTTP ${r.httpStatus})**`);
    }
    lines.push(`| ${row.join(" | ")} |`);
  }
  lines.push("");

  // Section 3: Runtime Failure Evidence
  const candidateFailures = candidate.httpFlowResults.filter((f) => !f.passed);
  if (candidateFailures.length > 0) {
    lines.push("## 3. Runtime Regression Evidence Caught on Candidate Ref");
    for (const f of candidateFailures) {
      lines.push(`- **Failing Check:** **${f.flowName}** (\`${f.endpoint}\`) → \`HTTP ${f.httpStatus}\``);
      if (f.errorMessage) {
        lines.push(`- **JVM Exception Stack Trace:** \`${f.errorMessage}\``);
      }
    }
  }

  return lines.join("\n");
}

function gitRefExists(repoDir: string, ref: string): boolean {
  try {
    execFileSync("git", ["rev-parse", "--verify", ref], {
      cwd: repoDir,
      stdio: "pipe",
    });
    return true;
  } catch {
    return false;
  }
}

function createEphemeralDemoGitRepo(sourceProjectDir: string): string {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "maven-demo-repo-"));
  const destProject = path.join(tmpRepo, "java-service");
  fs.cpSync(sourceProjectDir, destProject, {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}target`),
  });

  const git = (...gitArgs: string[]) =>
    execFileSync("git", gitArgs, { cwd: tmpRepo, stdio: "pipe" });

  git("init", "-b", "main");
  git("config", "user.name", "Demo");
  git("config", "user.email", "demo@example.com");
  git("add", ".");
  git("commit", "-m", "Baseline: jackson-dataformat-yaml 2.13.4");

  // Branch 2: snyk/upgrade-snakeyaml-2.2
  git("checkout", "-b", "snyk/upgrade-snakeyaml-2.2");
  const pomPath = path.join(destProject, "pom.xml");
  const basePom = fs.readFileSync(pomPath, "utf8");
  const snykPom = basePom.replace(
    "</properties>",
    `</properties>\n\n    <dependencyManagement>\n        <dependencies>\n            <dependency>\n                <groupId>org.yaml</groupId>\n                <artifactId>snakeyaml</artifactId>\n                <version>2.2</version>\n            </dependency>\n        </dependencies>\n    </dependencyManagement>`
  );
  fs.writeFileSync(pomPath, snykPom, "utf8");
  git("commit", "-am", "fix(snyk): override transitive org.yaml:snakeyaml to 2.2");

  // Branch 3: fix/upgrade-jackson-yaml-2.15.4
  git("checkout", "-b", "fix/upgrade-jackson-yaml-2.15.4");
  const fixedPom = snykPom.replace(
    "<jackson.yaml.version>2.13.4</jackson.yaml.version>",
    "<jackson.yaml.version>2.15.4</jackson.yaml.version>"
  );
  fs.writeFileSync(pomPath, fixedPom, "utf8");
  git("commit", "-am", "fix(deps): upgrade parent jackson-dataformat-yaml to 2.15.4");
  git("checkout", "main");

  return tmpRepo;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const useOuterRepo =
    gitRefExists(process.cwd(), args.base) &&
    gitRefExists(process.cwd(), args.candidate);

  const targetRepoRoot = useOuterRepo
    ? process.cwd()
    : createEphemeralDemoGitRepo(path.resolve(args.project));

  try {
    const engine = new JavaUpgradeVerificationEngine(targetRepoRoot, args.project);

    console.log(`1. Verifying Baseline Git ref [${args.base}] in isolated git worktree...`);
    const baseline = await engine.executeGitRef(args.base, 18081);

    console.log(`2. Verifying Candidate Git ref [${args.candidate}] in isolated git worktree...`);
    const candidate = await engine.executeGitRef(args.candidate, 18082);

    console.log("3. Diffing Maven dependency trees & scanning JAR bytecode linkage (jar tf + javap)...");
    const impact = engine.computeUpgradeImpact(baseline, candidate);

    let remediated: GitRefExecutionResult | undefined;
    if (args.remediated && gitRefExists(targetRepoRoot, args.remediated)) {
      console.log(`4. Verifying Remediated Git ref [${args.remediated}] in isolated git worktree...`);
      remediated = await engine.executeGitRef(args.remediated, 18083);
    }

    const report = renderReport(impact, baseline, candidate, remediated);
    fs.mkdirSync(path.dirname(REPORT_OUTPUT_PATH), { recursive: true });
    fs.writeFileSync(REPORT_OUTPUT_PATH, report, "utf8");

    console.log("\n" + "=".repeat(92));
    console.log(report);
    console.log("=".repeat(92));
  } finally {
    if (!useOuterRepo) {
      fs.rmSync(targetRepoRoot, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
