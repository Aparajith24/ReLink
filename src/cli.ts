import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { JavaUpgradeVerificationEngine, RunSummary, TestSummary } from "./verification-engine.js";

function parseArgs(argv: string[]) {
  const args: Record<string, string> = {
    project: "java-service",
    repo: ".",
    out: "docs/JAVA_UPGRADE_VERIFICATION_REPORT.md",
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

  git("checkout", "-b", "snyk/upgrade-snakeyaml-2.2");
  const pomPath = path.join(destProject, "pom.xml");
  const basePom = fs.readFileSync(pomPath, "utf8");
  const snykPom = basePom.replace(
    "</properties>",
    `</properties>\n\n    <dependencyManagement>\n        <dependencies>\n            <dependency>\n                <groupId>org.yaml</groupId>\n                <artifactId>snakeyaml</artifactId>\n                <version>2.2</version>\n            </dependency>\n        </dependencies>\n    </dependencyManagement>`
  );
  fs.writeFileSync(pomPath, snykPom, "utf8");
  git("commit", "-am", "fix(snyk): override transitive org.yaml:snakeyaml to 2.2");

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

function testBadge(
  summary: TestSummary | null | undefined,
  buildOk = true
): string {
  if (!buildOk) return "**BUILD FAILED**";
  if (!summary) return "not run";
  if (summary.failed === 0) return `PASS (${summary.total}/${summary.total})`;
  return `**FAIL (${summary.failed}/${summary.total} failed)**`;
}

function renderReport(summary: RunSummary): string {
  const { analysis, impact, probe, baseline, candidate, remediated, reachability, coverage, changedCoverage } =
    summary;
  const lines: string[] = [];

  lines.push("# Git Baseline-vs-Candidate Java/Maven Upgrade Verification Report");
  lines.push(`- **Baseline:** \`${baseline.gitRef}\` (\`${baseline.commitSha}\`)`);
  lines.push(`- **Candidate:** \`${candidate.gitRef}\` (\`${candidate.commitSha}\`)`);
  if (remediated) {
    lines.push(`- **Remediated:** \`${remediated.gitRef}\` (\`${remediated.commitSha}\`)`);
  }
  lines.push("");

  // Section 1: Auto-discovered uncovered call sites
  lines.push("## 1. Auto-Discovered Uncovered Call Sites (changed dependency chain)");
  if (analysis.uncoveredCallSites.length === 0) {
    lines.push("- No uncovered call sites reference the changed dependency namespaces.");
  } else {
    lines.push("| Method | File | Matched Symbols | Existing Tests | Generated Test |");
    lines.push("| :--- | :--- | :--- | :---: | :---: |");
    for (const site of analysis.uncoveredCallSites) {
      lines.push(
        `| \`${site.className}#${site.methodName}()\` | \`${site.filePath}\` | ${site.matchedSymbols
          .slice(0, 4)
          .map((s) => `\`${s}\``)
          .join(", ")} | **None** | ${site.generatable ? "JUnit probe + regression" : "skipped (unsupported signature)"} |`
      );
    }
  }
  lines.push("");

  // Section 2: Auto-discovered HTTP routes
  lines.push("## 2. Auto-Discovered HTTP Routes for Uncovered Paths");
  if (analysis.uncoveredRoutes.length === 0) {
    lines.push("- No HTTP routes were mapped to uncovered call sites.");
  } else {
    lines.push("| Route | Handler | Input | File |");
    lines.push("| :--- | :--- | :--- | :--- |");
    for (const route of analysis.uncoveredRoutes) {
      lines.push(
        `| \`${route.httpMethod} ${route.path}\` | \`${route.handlerMethod ?? "unknown"}()\` | \`${
          route.inputJson ?? "none"
        }\` | \`${route.filePath}\` |`
      );
    }
  }
  lines.push("");

  // Section 3: Bytecode linkage
  lines.push("## 3. Bytecode Linkage Analysis (`mvn dependency:tree` + `javap`)");
  if (impact.changes.length === 0) {
    lines.push("- No dependency version changes detected.");
  } else {
    for (const change of impact.changes) {
      lines.push(
        `- **Changed:** \`${change.groupId}:${change.artifactId}\` (\`${change.oldVersion} -> ${change.newVersion}\`) — ${
          change.isTransitive ? `transitive via \`${change.parentDirectArtifact}\`` : "direct"
        }`
      );
    }
  }
  for (const issue of impact.bytecodeLinkageIssues) {
    lines.push(
      `- **Broken reference:** \`${issue.callerJar}\` (\`${issue.callerClass}\`) invokes \`${issue.missingMethodDescriptor}\`, absent from \`${issue.targetJar}\`.`
    );
  }
  if (impact.bytecodeLinkageIssues.length === 0) {
    lines.push("- No broken method descriptors detected in the scanned JAR pair.");
  }
  lines.push("");

  // Section 3b: Spring reachability and coverage correlation
  lines.push("## 3b. Spring Route Reachability & Test Coverage Correlation");
  lines.push(
    `- JaCoCo: ${coverage.ok ? "ok" : "unavailable"} (${coverage.coveredMethodCount} covered methods across ${coverage.classCount} classes)${coverage.note ? ` — ${coverage.note}` : ""}`
  );
  lines.push(
    `- Application methods referencing changed dependencies: **${changedCoverage.referencingMethods}** across ${changedCoverage.referencingClasses} classes; covered by existing tests: **${changedCoverage.coveredReferencingMethods}**`
  );
  if (reachability.length === 0) {
    lines.push("- No Spring MVC routes discovered (non-Spring app or no controllers).");
  } else {
    lines.push("");
    lines.push("| Route | Status | Changed refs | Unresolved on path | Covered methods | Verifiable |");
    lines.push("| :--- | :---: | :--- | :--- | :---: | :--- |");
    for (const r of reachability) {
      const refs = r.changedReferences.length > 0 ? r.changedReferences.slice(0, 3).map((x) => `\`${x}\``).join(", ") : "—";
      const unresolved =
        r.unresolvedOnPath.length > 0
          ? r.unresolvedOnPath.slice(0, 2).map((x) => `\`${x}\``).join(", ")
          : "—";
      const verifiable = r.verifiable ? "yes" : `no — ${r.unverifiedReason}`;
      lines.push(
        `| \`${r.route.httpMethod} ${r.route.path}\` | ${r.status} | ${refs} | ${unresolved} | ${r.coveredMethodCount}/${r.reachableMethodCount} | ${verifiable} |`
      );
    }
  }
  lines.push("");

  // Section 4: Execution matrix
  lines.push("## 4. Execution Matrix (existing tests → auto-generated tests → live HTTP)");
  const header = [
    "Check",
    `Baseline (\`${baseline.commitSha}\`)`,
    `Candidate (\`${candidate.commitSha}\`)`,
  ];
  const align = [":---", ":---:", ":---:"];
  if (remediated) {
    header.push(`Remediated (\`${remediated.commitSha}\`)`);
    align.push(":---:");
  }
  lines.push(`| ${header.join(" | ")} |`);
  lines.push(`| ${align.join(" | ")} |`);

  const existingRow = [
    "Existing `mvn test`",
    testBadge(baseline.existing, baseline.buildOk),
    testBadge(candidate.existing, candidate.buildOk),
  ];
  if (remediated) existingRow.push(testBadge(remediated.existing, remediated.buildOk));
  lines.push(`| ${existingRow.join(" | ")} |`);

  const generatedRow = [
    "Auto-generated JUnit regression",
    testBadge(baseline.generated),
    testBadge(candidate.generated),
  ];
  if (remediated) generatedRow.push(testBadge(remediated.generated));
  lines.push(`| ${generatedRow.join(" | ")} |`);

  for (const route of summary.probeRoutes) {
    const key = `${route.httpMethod} ${route.path}`;
    const cell = (ref: typeof baseline) => {
      const result = ref.http.find((h) => h.endpoint === key);
      if (!result) return "not probed";
      if (!result.passed) return `**FAIL (HTTP ${result.status})**`;
      return result.status >= 400
        ? `PASS (HTTP ${result.status}, pre-existing)`
        : `PASS (HTTP ${result.status})`;
    };
    const row = [`Live \`${key}\``, cell(baseline), cell(candidate)];
    if (remediated) row.push(cell(remediated));
    lines.push(`| ${row.join(" | ")} |`);
  }
  lines.push("");

  // Section 5: Evidence
  lines.push("## 5. Failure Evidence Caught Before Merge");
  const evidence: string[] = [];
  if (candidate.generated && candidate.generated.failed > 0) {
    evidence.push(
      `- **Generated JUnit test failed on candidate:** \`${candidate.generated.failureText ?? "assertion/error"}\``
    );
  }
  for (const http of candidate.http.filter((h) => !h.passed)) {
    evidence.push(
      `- **Live route \`${http.endpoint}\` failed on candidate:** \`HTTP ${http.status}\`${
        http.errorMessage ? ` — \`${http.errorMessage}\`` : ""
      }`
    );
  }
  if (evidence.length === 0) {
    evidence.push("- No candidate failures detected.");
  }
  lines.push(...evidence);
  lines.push("");

  lines.push("## 6. Baseline Probe");
  lines.push(`- Baseline build: ${probe.buildOk ? "ok" : "**FAILED**"}`);
  lines.push(`- Baseline existing tests: ${testBadge(probe.existing, probe.buildOk)}`);
  lines.push(`- Baseline probe generation: ${probe.probePassed ? "PASS" : `**FAIL** — \`${probe.probeFailureText ?? "unknown"}\``}`);
  lines.push(`- Golden values captured: ${probe.goldens.length}`);
  lines.push(
    `- HTTP golden statuses: ${
      probe.httpGoldens.size > 0
        ? Array.from(probe.httpGoldens.entries())
            .map(([k, v]) => `\`${k} -> ${v}\``)
            .join(", ")
        : "none"
    }`
  );

  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const repoRoot = path.resolve(args.repo);
  const useOuterRepo =
    gitRefExists(repoRoot, args.base) &&
    gitRefExists(repoRoot, args.candidate);

  const targetRepoRoot = useOuterRepo
    ? repoRoot
    : createEphemeralDemoGitRepo(path.resolve(args.project));
  const reportPath = path.resolve(args.out);

  try {
    const engine = new JavaUpgradeVerificationEngine(targetRepoRoot, args.project);

    console.log(`1. Diffing Maven dependency graphs for [${args.base}] vs [${args.candidate}]...`);
    console.log(`2. Extracting JAR namespaces and auto-discovering uncovered call sites...`);

    const remediatedRef =
      args.remediated && gitRefExists(targetRepoRoot, args.remediated)
        ? args.remediated
        : undefined;

    const summary = await engine.run(args.base, args.candidate, remediatedRef);

    const report = renderReport(summary);
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, report, "utf8");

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
