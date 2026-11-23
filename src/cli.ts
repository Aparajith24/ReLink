import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { JavaUpgradeVerificationEngine, RunSummary, TestSummary } from "./verification-engine.js";
import { attemptRemediation, RemediationAttempt } from "./remediation.js";

function parseArgs(argv: string[]) {
  const args: Record<string, string> = {
    project: "java-service",
    repo: ".",
    out: "docs/JAVA_UPGRADE_VERIFICATION_REPORT.md",
    json: "",
    module: "",
    testFilter: "",
    base: "main",
    candidate: "snyk/upgrade-snakeyaml-2.2",
    remediated: "fix/upgrade-jackson-yaml-2.15.4",
  };
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) continue;
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      args[key] = next;
      i++;
    } else {
      args[key] = "true";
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
  const { analysis, impact, probe, baseline, candidate, remediated, reachability, coverage, changedCoverage, ecosystem } =
    summary;
  const lines: string[] = [];

  lines.push("# Git Baseline-vs-Candidate Java/Maven Upgrade Verification Report");
  lines.push(`- **Project type:** ${ecosystem === "node" ? "Node (package.json)" : "Maven"}`);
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
  lines.push(
    ecosystem === "node"
      ? "## 3. Dependency Change Analysis (`package.json`)"
      : "## 3. Bytecode Linkage Analysis (`mvn dependency:tree` + `javap`)"
  );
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
  if (ecosystem === "maven" && impact.bytecodeLinkageIssues.length === 0) {
    lines.push("- No broken method descriptors detected in the scanned JAR pair.");
  }
  if (ecosystem === "node") {
    lines.push("- Verification is test-level for Node projects: install, test, compare.");
  }
  lines.push("");

  // Section 3b: Spring reachability and coverage correlation
  if (ecosystem === "node") {
    lines.push("## 3b. Runtime Reachability");
    lines.push("- Not available for Node projects yet: route discovery and coverage correlation are Maven/Spring only.");
    lines.push("");
  } else {
  lines.push("## 3b. Spring Route Reachability & Test Coverage Correlation");
  lines.push(
    `- JaCoCo: ${coverage.ok ? "ok" : "unavailable"} (${coverage.coveredMethodCount} covered methods across ${coverage.classCount} classes)${coverage.note ? ` — ${coverage.note}` : ""}`
  );
  lines.push(
    `- Application methods referencing changed dependencies: **${changedCoverage.referencingMethods}** across ${changedCoverage.referencingClasses} classes; covered by existing tests: **${changedCoverage.coveredReferencingMethods}**`
  );
  if (reachability.length > 0) {
    const verifiableCount = reachability.filter((r) => r.verifiable).length;
    const percent = Math.round((verifiableCount / reachability.length) * 100);
    lines.push(`- Verifiable routes: **${verifiableCount}/${reachability.length} (${percent}%)**`);
  }
  }
  if (ecosystem === "node") {
    // Node projects have no route graph yet.
  } else if (reachability.length === 0) {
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
  lines.push(
    ecosystem === "node"
      ? "## 4. Execution Matrix (existing tests)"
      : "## 4. Execution Matrix (existing tests → auto-generated tests → live HTTP)"
  );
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
    ecosystem === "node" ? "Existing `npm test`" : "Existing `mvn test`",
    testBadge(baseline.existing, baseline.buildOk),
    testBadge(candidate.existing, candidate.buildOk),
  ];
  if (remediated) existingRow.push(testBadge(remediated.existing, remediated.buildOk));
  lines.push(`| ${existingRow.join(" | ")} |`);

  if (ecosystem === "maven") {
    const generatedRow = [
      "Auto-generated JUnit regression",
      testBadge(baseline.generated),
      testBadge(candidate.generated),
    ];
    if (remediated) generatedRow.push(testBadge(remediated.generated));
    lines.push(`| ${generatedRow.join(" | ")} |`);
  }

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
  if (!candidate.buildOk) {
    evidence.push("- **Candidate build failed** (no Surefire reports were produced).");
  }
  if (candidate.existing.failed > 0) {
    evidence.push(
      `- **Existing tests failed on candidate:** ${candidate.existing.failed}/${candidate.existing.total}${
        candidate.existing.failureText ? ` — \`${candidate.existing.failureText}\`` : ""
      }`
    );
  }
  if (baseline.existing.failed > 0) {
    evidence.push(
      `- **Baseline tests already failing:** ${baseline.existing.failed}/${baseline.existing.total} (pre-existing)`
    );
  }
  if (candidate.existing.failed > baseline.existing.failed) {
    evidence.push(
      `- **Existing tests regressed on candidate:** ${candidate.existing.failed} failed vs ${baseline.existing.failed} on baseline${
        candidate.existing.failureText ? ` — \`${candidate.existing.failureText}\`` : ""
      }`
    );
  }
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

function collectRegressions(summary: RunSummary): string[] {
  const regressions: string[] = [];
  if (!summary.candidate.buildOk) regressions.push("candidate build failed");
  if (summary.candidate.existing.failed > summary.baseline.existing.failed) {
    regressions.push(
      `existing tests regressed: ${summary.candidate.existing.failed} failed vs ${summary.baseline.existing.failed} on baseline`
    );
  }
  if (summary.candidate.generated && summary.candidate.generated.failed > 0) {
    regressions.push(
      `generated regression test failed: ${summary.candidate.generated.failureText ?? "unknown"}`
    );
  }
  for (const probe of summary.candidate.http.filter((result) => !result.passed)) {
    regressions.push(
      `${probe.endpoint} returned HTTP ${probe.status} (expected ${probe.expectedStatus})`
    );
  }
  return regressions;
}

function renderRemediation(attempts: RemediationAttempt[]): string {
  if (attempts.length === 0) {
    return "\n## 7. Suggested remediation\n\nNo newer parent version was available to test.\n";
  }
  const lines = ["", "## 7. Suggested remediation", ""];
  lines.push("| Parent | From → To | Build | Failed tests | Failed probes | Verified |");
  lines.push("| :--- | :--- | :---: | :---: | :---: | :---: |");
  for (const attempt of attempts) {
    lines.push(
      `| \`${attempt.parent}\` | \`${attempt.from}\` → \`${attempt.to}\` | ${
        attempt.buildOk ? "ok" : "failed"
      } | ${attempt.testsFailed} | ${attempt.failedProbes} | ${
        attempt.verified ? "**yes**" : "no"
      } |`
    );
  }
  return lines.join("\n") + "\n";
}

function summaryJson(
  summary: RunSummary,
  regressions: string[],
  remediation: RemediationAttempt[] = []
) {
  const verifiable = summary.reachability.filter((route) => route.verifiable).length;
  return {
    ecosystem: summary.ecosystem,
    baseRef: summary.baseline.gitRef,
    candidateRef: summary.candidate.gitRef,
    remediatedRef: summary.remediated?.gitRef ?? null,
    changedDependencies: summary.impact.changes.map((change) => ({
      artifact: `${change.groupId}:${change.artifactId}`,
      from: change.oldVersion,
      to: change.newVersion,
      transitive: change.isTransitive,
    })),
    routes: summary.reachability.length,
    verifiableRoutes: verifiable,
    probes: summary.probeRoutes.length,
    baseline: {
      buildOk: summary.baseline.buildOk,
      tests: summary.baseline.existing,
      failedProbes: summary.baseline.http.filter((probe) => !probe.passed).length,
    },
    candidate: {
      buildOk: summary.candidate.buildOk,
      tests: summary.candidate.existing,
      failedProbes: summary.candidate.http.filter((probe) => !probe.passed).length,
    },
    regressions,
    remediation,
  };
}

function printUsage() {
  console.log(`ReLink — verifies dependency upgrades against real execution

Usage:
  relink --repo <path> --project <subpath> --base <ref> --candidate <ref> [options]

  (from a checkout: bun run src/cli.ts ...)

Options:
  --out <path>            Markdown report (default docs/JAVA_UPGRADE_VERIFICATION_REPORT.md)
  --json <path>           Machine-readable summary
  --fail-on-regression    Exit 1 when build, tests or a probed route regress
  --module a,b            Maven reactor modules to verify
  --test-filter PATTERN   Maven Surefire test filter
  --no-linkage            Skip the JAR linkage scan (recommended for large reactors)
  --remediate             Try newer parent versions and re-verify (Maven only)
  --help                  Show this message

Examples:
  Maven:  bun run src/cli.ts --repo . --project . --base origin/main --candidate HEAD --fail-on-regression
  Reactor: bun run src/cli.ts --repo . --project . --module service --test-filter MyTest --no-linkage
  Node:   bun run src/cli.ts --repo . --project . --base origin/main --candidate HEAD --fail-on-regression
`);
}

async function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    printUsage();
    return;
  }
  const args = parseArgs(process.argv.slice(2));
  const failOnRegression = process.argv.includes("--fail-on-regression");
  const remediate = process.argv.includes("--remediate");
  const repoRoot = path.resolve(args.repo);
  const useOuterRepo =
    gitRefExists(repoRoot, args.base) &&
    gitRefExists(repoRoot, args.candidate);

  const targetRepoRoot = useOuterRepo
    ? repoRoot
    : createEphemeralDemoGitRepo(path.resolve(args.project));
  const reportPath = path.resolve(args.out);

  try {
    const moduleSelection = args.module
      ? args.module.split(",").map((entry) => entry.trim()).filter(Boolean)
      : undefined;
    const engine = new JavaUpgradeVerificationEngine(
      targetRepoRoot,
      args.project,
      moduleSelection,
      args.testFilter || undefined,
      process.argv.includes("--no-linkage")
    );

    console.log(`1. Diffing Maven dependency graphs for [${args.base}] vs [${args.candidate}]...`);
    console.log(`2. Extracting JAR namespaces and auto-discovering uncovered call sites...`);

    const remediatedRef =
      args.remediated && gitRefExists(targetRepoRoot, args.remediated)
        ? args.remediated
        : undefined;

    const summary = await engine.run(args.base, args.candidate, remediatedRef);

    const regressions = collectRegressions(summary);
    let remediation: RemediationAttempt[] = [];
    if (remediate && regressions.length > 0 && summary.ecosystem === "maven") {
      console.log("3. Attempting parent-version remediation with re-verification...");
      remediation = await attemptRemediation({
        engine,
        repoRoot: targetRepoRoot,
        candidateRef: args.candidate,
        impact: summary.impact,
        analysis: summary.analysis,
        probe: summary.probe,
        probeRoutes: summary.probeRoutes,
        port: 18095,
      });
    }

    const report = renderReport(summary) + (remediate ? renderRemediation(remediation) : "");
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, report, "utf8");

    if (args.json) {
      const jsonPath = path.resolve(args.json);
      fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
      fs.writeFileSync(
        jsonPath,
        JSON.stringify(summaryJson(summary, regressions, remediation), null, 2),
        "utf8"
      );
    }
    if (failOnRegression && regressions.length > 0) {
      process.exitCode = 1;
    }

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
