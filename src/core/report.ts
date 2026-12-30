import type {
  CheckOutcome,
  CheckStatus,
  EvidenceArtifacts,
  ProbeComparison,
  RunEvidence,
  TestOutcome,
} from "./types.js";

function cell(value: unknown): string {
  return String(value ?? "—")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

function codeCell(value: unknown): string {
  const text = cell(value);
  return text === "—" || text === "" ? "—" : `\`${text.replace(/`/g, "'")}\``;
}

function statusText(status: CheckStatus): string {
  if (status === "FAIL") return "**FAIL**";
  if (status === "PASS") return "PASS";
  return `**${status}**`;
}

function policyText(decision: RunEvidence["policy"]["decision"]): string {
  if (decision === "VERIFIED") return "**VERIFIED**";
  if (decision === "REGRESSION") return "**REGRESSION**";
  return `**${decision}**`;
}

function refValue(ref: string, summary: { commitSha: string } | undefined): string {
  if (!summary) return "—";
  return `\`${ref}\` (\`${summary.commitSha}\`)`;
}

function checkFor(
  checks: CheckOutcome[],
  ref: string,
  kind: CheckOutcome["kind"]
): CheckOutcome | undefined {
  return checks.find((check) => check.ref === ref && check.kind === kind);
}

function testsFor(tests: TestOutcome[], ref: string): TestOutcome | undefined {
  return tests.find((test) => test.ref === ref);
}

function probeCell(
  comparison: ProbeComparison | undefined,
  ref: "baseline" | "candidate" | "remediated"
): string {
  if (!comparison) return "—";
  const execution = comparison[ref];
  if (!execution) return "—";
  const http = execution.httpStatus === null ? "no HTTP" : `HTTP ${execution.httpStatus}`;
  return `${statusText(execution.status)} (${http})`;
}

function artifactsList(artifacts: EvidenceArtifacts): string[] {
  const lines: string[] = [];
  if (artifacts.evidencePath) lines.push(`- Evidence JSON: \`${artifacts.evidencePath}\``);
  if (artifacts.reportPath) {
    lines.push(
      `- Report: \`${artifacts.reportPath}\`${artifacts.reportSha256 ? ` (sha256 \`${artifacts.reportSha256}\`)` : ""}`
    );
  }
  if (artifacts.summaryPath) {
    lines.push(
      `- Summary JSON: \`${artifacts.summaryPath}\`${artifacts.summarySha256 ? ` (sha256 \`${artifacts.summarySha256}\`)` : ""}`
    );
  }
  if (artifacts.artifactDir) lines.push(`- Command logs/artifacts: \`${artifacts.artifactDir}\``);
  return lines;
}

export function renderVerificationReport(evidence: RunEvidence): string {
  const lines: string[] = [];
  const { repository, policy, probeComparisons } = evidence;

  lines.push("# ReLink Verification Report");
  lines.push("");
  if (evidence.mode === "demo") {
    lines.push(
      "> **DEMO MODE:** This run used ReLink's ephemeral local fixture, not a customer repository or a real pull request."
    );
    lines.push("");
  }
  lines.push(`**Policy decision:** ${policyText(policy.decision)}`);
  lines.push("");
  lines.push(`- **Ecosystem:** \`${evidence.ecosystem}\``);
  lines.push(`- **Run:** \`${evidence.runId}\` (${evidence.createdAt})`);
  lines.push(`- **Baseline:** ${refValue(repository.baseRef, { commitSha: repository.baseCommit })}`);
  lines.push(
    `- **Candidate:** ${refValue(repository.candidateRef, { commitSha: repository.candidateCommit })}`
  );
  if (repository.remediatedCommit) {
    lines.push(
      `- **Remediated:** ${refValue(repository.remediatedRef ?? "remediated", {
        commitSha: repository.remediatedCommit,
      })}`
    );
  }
  lines.push(`- **Project subpath:** \`${repository.projectSubpath}\``);
  lines.push(`- **Config SHA-256:** \`${evidence.config.configSha256}\``);
  lines.push(`- **Config sources:** ${evidence.config.configSources.map((s) => `\`${cell(s)}\``).join(", ")}`);
  lines.push(
    `- **Executor:** ${evidence.environment.executor} (${evidence.environment.executor === "docker" ? `sandbox image ${evidence.environment.image ?? "unknown"}, network=${evidence.environment.network ?? "unknown"}` : "local process runner, no container sandbox"})`
  );
  lines.push("");

  lines.push("## 1. Verification decision and coverage");
  lines.push("");
  lines.push(policyText(policy.decision));
  lines.push("");
  for (const reason of policy.reasons) lines.push(`- ${cell(reason)}`);
  lines.push("");
  if (evidence.stability) {
    lines.push(
      `- Baseline noise check: ${evidence.stability.baselineRepeatPerformed ? "performed" : "not performed"}${
        evidence.stability.noisyTests.length > 0
          ? `; noisy tests: ${evidence.stability.noisyTests.map((name) => `\`${cell(name)}\``).join(", ")}`
          : ""
      }${
        evidence.stability.noisyProbes.length > 0
          ? `; noisy probes: ${evidence.stability.noisyProbes.map((name) => `\`${cell(name)}\``).join(", ")}`
          : ""
      }`
    );
    if (evidence.stability.reason) lines.push(`- Stability detail: ${cell(evidence.stability.reason)}`);
  }
  lines.push("");
  const failureReasons = policy.failureReasons ?? [];
  if (failureReasons.length > 0) {
    lines.push("### Failure reasons and developer actions");
    lines.push("");
    lines.push("| Reason | Category | Check | Ref | Detail | Suggested fix |");
    lines.push("| :--- | :--- | :--- | :--- | :--- | :--- |");
    for (const reason of failureReasons) {
      lines.push(
        `| ${codeCell(reason.code)} | ${codeCell(reason.category)} | ${codeCell(reason.check)} | ${codeCell(reason.ref ?? "—")} | ${cell(reason.summary)}${reason.detail && reason.detail !== reason.summary ? ` — ${cell(reason.detail)}` : ""} | ${cell(reason.guidance.join(" "))} |`
      );
    }
    lines.push("");
  }
  lines.push(
    `- Required coverage: ${policy.coverage.required.length > 0 ? policy.coverage.required.map((x) => `\`${x}\``).join(", ") : "none explicitly required"}`
  );
  lines.push(
    `- Achieved coverage: ${policy.coverage.achieved.length > 0 ? policy.coverage.achieved.map((x) => `\`${x}\``).join(", ") : "none"}`
  );
  if (policy.coverage.missing.length > 0) {
    lines.push(`- Missing: ${policy.coverage.missing.map((x) => `\`${x}\``).join(", ")}`);
  }
  if (policy.coverage.unverified.length > 0) {
    lines.push(`- Unverified: ${policy.coverage.unverified.map((x) => cell(x)).join("; ")}`);
  }
  if (policy.coverage.incomplete.length > 0) {
    lines.push(`- Incomplete: ${policy.coverage.incomplete.map((x) => cell(x)).join("; ")}`);
  }
  lines.push("");

  if (evidence.plan) {
    const plan = evidence.plan;
    lines.push("## 1b. Verification plan (preflight)");
    lines.push("");
    lines.push(`- Projects: ${plan.projects.length > 0 ? plan.projects.map((project) => `\`${cell(project.path)}\``).join(", ") : "—"}`);
    lines.push(`- Dependency files: ${plan.dependencyFiles.length > 0 ? plan.dependencyFiles.map((file) => `\`${cell(file)}\``).join(", ") : "—"}`);
    lines.push(`- Declared dependencies discovered: ${plan.dependencies.length}`);
    lines.push(`- Resolved build: ${codeCell(plan.commands.resolvedBuild)}`);
    lines.push(`- Resolved test: ${codeCell(plan.commands.resolvedTest)}`);
    lines.push(`- Runtime command: ${plan.services.runtimeCommand ? codeCell(plan.services.runtimeCommand.join(" ")) : "—"}`);
    lines.push(`- Health/readiness: ${cell(plan.services.readiness.type === "http" ? `HTTP ${plan.services.readiness.path ?? "/"}${plan.services.readiness.expectedStatus ? ` (${plan.services.readiness.expectedStatus})` : ""}` : "TCP")}`);
    if (plan.services.runtimeDependencies.length > 0) {
      lines.push(`- Runtime dependencies: ${plan.services.runtimeDependencies.map((dep) => `\`${cell(dep.name)}\``).join(", ")}`);
    }
    lines.push(`- Available probes: ${plan.availableProbes.length}`);
    lines.push(`- Expected coverage: ${plan.expectedCoverage.length > 0 ? plan.expectedCoverage.map((item) => `\`${item}\``).join(", ") : "none"}`);
    if (plan.missingConfiguration.length > 0) {
      for (const missing of plan.missingConfiguration) lines.push(`- Missing configuration: ${cell(missing)}`);
    }
    if (plan.blockers.length > 0) {
      for (const blocker of plan.blockers) lines.push(`- Plan blocker: **${cell(blocker)}**`);
    }
    lines.push("");
  }

  if (evidence.aiPlan) {
    const aiPlan = evidence.aiPlan;
    lines.push("## 1c. AI configuration plan (opt-in)");
    lines.push("");
    lines.push(`- **Status:** ${cell(aiPlan.status)}`);
    lines.push(`- **Model:** \`${cell(aiPlan.model)}\``);
    lines.push(`- **Endpoint host:** \`${cell(aiPlan.endpointHost)}\``);
    lines.push(`- **Attempts:** ${aiPlan.attempts.length}`);
    if (aiPlan.acceptedConfigSha256) {
      lines.push(`- **Accepted config SHA-256:** \`${cell(aiPlan.acceptedConfigSha256)}\``);
    }
    if (aiPlan.error) lines.push(`- **Error:** ${cell(aiPlan.error)}`);
    for (const rationale of aiPlan.rationale) lines.push(`- Rationale: ${cell(rationale)}`);
    for (const attempt of aiPlan.attempts) {
      lines.push(
        `- Attempt ${attempt.attempt} (${attempt.stage}): ${cell(attempt.outcome)}${attempt.error ? ` — ${cell(attempt.error)}` : ""}${attempt.validationErrors.length > 0 ? ` — ${cell(attempt.validationErrors[0])}` : ""}`
      );
    }
    lines.push("");
  }

  if (evidence.findings && evidence.findings.length > 0) {
    lines.push("## 1d. Vulnerability findings");
    lines.push("");
    lines.push("| Source | Advisory IDs | Package | Installed | Fixed | Severity | Manifest |");
    lines.push("| :--- | :--- | :--- | :--- | :--- | :--- | :--- |");
    for (const finding of evidence.findings) {
      lines.push(
        `| ${codeCell(finding.source)} | ${codeCell(finding.advisoryIds.join(", ") || "—")} | ${codeCell(`${finding.packageName} (${finding.ecosystem})`)} | ${codeCell(finding.installedVersion ?? "—")} | ${codeCell(finding.fixedVersion ?? "—")} | ${codeCell(finding.severity)} | ${codeCell(finding.manifestPath ?? "—")} |`
      );
    }
    lines.push("");
  }

  lines.push("## 2. Regression evidence");
  lines.push("");
  if (evidence.regressions.length === 0) {
    lines.push("- No candidate-only regressions detected.");
  } else {
    lines.push("| Kind | Check | Message | Baseline | Candidate | Command |");
    lines.push("| :--- | :--- | :--- | :--- | :--- | :--- |");
    for (const regression of evidence.regressions) {
      lines.push(
        `| ${codeCell(regression.kind)} | ${codeCell(regression.name)} | ${cell(regression.message)} | ${cell(regression.baseline)} | ${cell(regression.candidate)} | ${codeCell(regression.commandId ?? "—")} |`
      );
    }
  }
  lines.push("");
  if (evidence.preExistingFailures.length > 0) {
    lines.push("### Pre-existing failures / non-candidate issues");
    lines.push("");
    for (const failure of evidence.preExistingFailures) lines.push(`- ${cell(failure)}`);
    lines.push("");
  }

  const classifications = policy.classifications ?? [];
  if (classifications.length > 0) {
    lines.push("### Failure and environment classifications");
    lines.push("");
    lines.push("| Category | Check | Ref | Message |");
    lines.push("| :--- | :--- | :--- | :--- |");
    const seenClass = new Set<string>();
    for (const item of classifications) {
      const key = `${item.category}|${item.check}|${item.ref ?? ""}|${item.message}`;
      if (seenClass.has(key)) continue;
      seenClass.add(key);
      lines.push(`| ${codeCell(item.category)} | ${codeCell(item.check)} | ${codeCell(item.ref ?? "—")} | ${cell(item.message)} |`);
    }
    lines.push("");
  }

  lines.push("## 3. Execution matrix");
  lines.push("");
  lines.push("| Check | Baseline | Candidate | Remediated |");
  lines.push("| :--- | :---: | :---: | :---: |");
  const refs: Array<"baseline" | "candidate" | "remediated"> = ["baseline", "candidate", "remediated"];
  for (const [label, kind] of [
    ["Dependency install", "install"],
    ["Build", "build"],
    ["Existing tests", "test"],
    ["Runtime start", "runtime-start"],
  ] as const) {
    if (label === "Dependency install" && !evidence.checks.some((check) => check.kind === "install")) {
      continue;
    }
    const cells = refs.map((ref) => {
      if (kind === "test") {
        const outcome = testsFor(evidence.tests, ref);
        return outcome
          ? `${statusText(outcome.status)}${outcome.total > 0 ? ` (${outcome.passed}/${outcome.total} passed)` : ""}`
          : "—";
      }
      if (kind === "runtime-start") {
        const check = checkFor(evidence.checks, ref, kind);
        return check ? statusText(check.status) : "—";
      }
      const check = checkFor(evidence.checks, ref, kind);
      return check ? statusText(check.status) : "—";
    });
    lines.push(`| ${label} | ${cells.join(" | ")} |`);
  }
  const probeCells = refs.map((ref) => {
    const execution = evidence.probes.filter((probe) => probe.ref === ref);
    if (execution.length === 0) return "—";
    const passed = execution.filter((probe) => probe.status === "PASS").length;
    const failed = execution.filter((probe) => probe.status === "FAIL").length;
    return `executed ${execution.length} (PASS ${passed}, FAIL ${failed})`;
  });
  lines.push(`| Runtime probes | ${probeCells.join(" | ")} |`);
  lines.push("");

  if (evidence.runtimeStages && evidence.runtimeStages.length > 0) {
    lines.push("## 3b. Runtime lifecycle stages");
    lines.push("");
    lines.push("| Ref | Stage | Status | Duration | Message |");
    lines.push("| :--- | :--- | :---: | ---: | :--- |");
    for (const entry of evidence.runtimeStages) {
      for (const stage of entry.stages) {
        lines.push(
          `| ${codeCell(entry.ref)} | ${codeCell(stage.name)} | ${codeCell(stage.status)} | ${stage.durationMs}ms | ${cell(stage.message ?? "—")} |`
        );
      }
    }
    lines.push("");
  }

  lines.push("## 4. Dependency changes");
  lines.push("");
  if (evidence.dependencyChanges.length === 0) {
    lines.push("- No dependency declaration version changes detected.");
  } else {
    lines.push("| Ecosystem | Dependency | From | To | Kind |");
    lines.push("| :--- | :--- | :--- | :--- | :--- |");
    for (const change of evidence.dependencyChanges) {
      lines.push(
        `| ${codeCell(change.ecosystem)} | ${codeCell(change.name)} | ${codeCell(change.from)} | ${codeCell(change.to)} | ${cell(change.kind)} |`
      );
    }
  }
  lines.push("");

  lines.push("## 5. Runtime probe comparison");
  lines.push("");
  if (probeComparisons.length === 0) {
    lines.push("- No runtime probes were executed. This is marked as unverified coverage, not a pass.");
  } else {
    lines.push("| Probe | Endpoint | Baseline | Candidate | Remediated | Classification | Timing (base/cand) | Reasons |");
    lines.push("| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |");
    for (const comparison of probeComparisons) {
      const timing = `${comparison.baseline?.durationMs ?? "—"}ms / ${comparison.candidate?.durationMs ?? "—"}ms`;
      lines.push(
        `| ${codeCell(comparison.probe.name)} | ${codeCell(
          `${comparison.probe.method} ${comparison.probe.path}`
        )} | ${probeCell(comparison, "baseline")} | ${probeCell(comparison, "candidate")} | ${probeCell(
          comparison,
          "remediated"
        )} | ${codeCell(comparison.classification)} | ${cell(timing)} | ${cell(comparison.reasons.join("; "))} |`
      );
    }
  }
  const assertionRows = evidence.probes.flatMap((execution) =>
    (execution.assertionResults ?? []).map((result) => ({ execution, result }))
  );
  if (assertionRows.length > 0) {
    lines.push("### Probe assertion details");
    lines.push("");
    lines.push("| Ref | Probe | Assertion | Result | Detail |");
    lines.push("| :--- | :--- | :--- | :---: | :--- |");
    for (const { execution, result } of assertionRows) {
      const assertion =
        result.type === "json-path"
          ? `json-path ${result.path ?? ""}`
          : "status";
      lines.push(
        `| ${codeCell(execution.ref)} | ${codeCell(execution.probe.name)} | ${codeCell(assertion)} | ${statusText(
          result.passed ? "PASS" : "FAIL"
        )} | ${cell(result.message)} |`
      );
    }
    lines.push("");
  }
  lines.push("");

  let sectionNumber = 5;
  if (evidence.routeEvidence.length > 0) {
    sectionNumber += 1;
    lines.push(`## ${sectionNumber}. Route reachability and coverage`);
    lines.push("");
    lines.push("| Route | Status | Verifiable | Covered/Reachable methods | Unverified reason |");
    lines.push("| :--- | :--- | :---: | :---: | :--- |");
    for (const route of evidence.routeEvidence) {
      lines.push(
        `| ${codeCell(`${route.method} ${route.path}`)} | ${cell(route.status ?? "—")} | ${
          route.verifiable === undefined ? "—" : route.verifiable ? "yes" : "no"
        } | ${route.coveredMethods ?? "—"}/${route.reachableMethods ?? "—"} | ${cell(route.unverifiedReason ?? "—")} |`
      );
    }
    lines.push("");
  }

  if (evidence.remediation.length > 0) {
    sectionNumber += 1;
    lines.push(`## ${sectionNumber}. Remediation suggestions`);
    lines.push("");
    lines.push("| Parent | From | To | Commit | Build | Failed tests | Failed probes | Verified |");
    lines.push("| :--- | :--- | :--- | :--- | :---: | :---: | :---: | :---: |");
    for (const attempt of evidence.remediation) {
      lines.push(
        `| ${codeCell(attempt.parent)} | ${codeCell(attempt.from)} | ${codeCell(attempt.to)} | ${codeCell(attempt.commit.slice(0, 12))} | ${
          attempt.buildOk ? "ok" : "failed"
        } | ${attempt.testsFailed} | ${attempt.failedProbes} | ${attempt.verified ? "yes" : "no"} |`
      );
    }
    lines.push("");
  }

  if (evidence.history) {
    const history = evidence.history;
    sectionNumber += 1;
    lines.push(`## ${sectionNumber}. Historical verification context`);
    lines.push("");
    lines.push(`- Prior evidence runs loaded: ${history.priorRuns}`);
    if (history.sourceDir) lines.push(`- History directory: \`${cell(history.sourceDir)}\``);
    if (history.graph) {
      lines.push(
        `- Prior evidence graph: ${history.graph.entities.length} entities, ${history.graph.relations.length} relations`
      );
    }
    const riskyProbes = history.probes.filter(
      (probe) => probe.regressions > 0 || probe.failures > 0
    );
    if (riskyProbes.length > 0) {
      lines.push("");
      lines.push("| Probe | Executions | Regressions | Failures | Last decision |");
      lines.push("| :--- | ---: | ---: | ---: | :--- |");
      for (const probe of riskyProbes.slice(0, 15)) {
        lines.push(
          `| ${codeCell(probe.key)} | ${probe.executions} | ${probe.regressions} | ${probe.failures} | ${cell(
            probe.lastDecision ?? "—"
          )} |`
        );
      }
    }
    if (history.regressions.length > 0) {
      lines.push("");
      lines.push("- Historical regression records:");
      for (const regression of history.regressions.slice(0, 15)) {
        lines.push(
          `  - ${codeCell(regression.key)} — ${regression.count} occurrence(s): ${cell(regression.lastMessage)}`
        );
      }
    }
    if (history.recommendations.length > 0) {
      lines.push("");
      lines.push("### History-informed recommendations");
      lines.push("");
      for (const recommendation of history.recommendations) {
        lines.push(`- ${cell(recommendation)}`);
      }
    }
    lines.push("");
  }

  sectionNumber += 1;
  lines.push(`## ${sectionNumber}. Limitations and evidence provenance`);
  lines.push("");
  lines.push(`- **Sandbox:** ${cell(evidence.environment.sandboxNote)}`);
  const diagnostics = evidence.diagnostics ?? [];
  if (diagnostics.length > 0) {
    for (const diagnostic of diagnostics) {
      lines.push(`- **${cell(diagnostic.code)}** (${cell(diagnostic.severity)}, ${cell(diagnostic.stage)}${diagnostic.ref ? `, ${cell(diagnostic.ref)}` : ""}): ${cell(diagnostic.message)}`);
    }
  }
  if (evidence.limitations.length === 0) {
    lines.push("- No additional adapter limitations were recorded.");
  } else {
    for (const limitation of evidence.limitations) lines.push(`- ${cell(limitation)}`);
  }
  lines.push("");
  lines.push("### Tool versions");
  lines.push("");
  const tools = Object.entries(evidence.environment.toolVersions);
  if (tools.length === 0) {
    lines.push("- No tool versions collected.");
  } else {
    lines.push("| Tool | Version |");
    lines.push("| :--- | :--- |");
    for (const [tool, version] of tools) {
      lines.push(`| ${codeCell(tool)} | ${cell(version)} |`);
    }
  }
  lines.push("");
  lines.push("### Artifacts");
  lines.push("");
  lines.push(...artifactsList(evidence.artifacts));
  lines.push("");
  lines.push(
    `- **Commands recorded:** ${evidence.commands.length}; full stdout/stderr logs and exit times are in the evidence JSON and artifact logs.`
  );
  lines.push(
    `- **Evidence graph:** ${evidence.behaviorGraph.entities.length} entities, ${evidence.behaviorGraph.relations.length} relations (schema \`${evidence.behaviorGraph.schemaVersion}\`).`
  );
  lines.push("");

  const relevantCommands = evidence.commands.slice(-30);
  if (relevantCommands.length > 0) {
    lines.push("### Commands (most recent 30)");
    lines.push("");
    lines.push("| ID | Ref | Label | Command | Exit | Duration |");
    lines.push("| :--- | :--- | :--- | :--- | :---: | :---: |");
    for (const command of relevantCommands) {
      lines.push(
        `| ${codeCell(command.id)} | ${codeCell(command.ref ?? "—")} | ${codeCell(command.label)} | ${codeCell(
          command.display
        )} | ${codeCell(command.exitCode === null ? "null" : command.exitCode)} | ${command.durationMs}ms |`
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

export function buildSummaryJson(evidence: RunEvidence): Record<string, unknown> {
  const ref = (name: "baseline" | "candidate" | "remediated") => {
    const checks = evidence.checks.filter((check) => check.ref === name);
    const tests = evidence.tests.find((test) => test.ref === name);
    const probes = evidence.probes.filter((probe) => probe.ref === name);
    return {
      buildOk: checks.find((check) => check.kind === "build")?.status === "PASS",
      buildStatus: checks.find((check) => check.kind === "build")?.status ?? "UNVERIFIED",
      tests: tests
        ? {
            status: tests.status,
            total: tests.total,
            failed: tests.failed,
          }
        : null,
      probesExecuted: probes.length,
      failedProbes: probes.filter((probe) => probe.status === "FAIL").length,
    };
  };

  return {
    schemaVersion: "relink.summary.v2",
    runId: evidence.runId,
    mode: evidence.mode,
    ecosystem: evidence.ecosystem,
    baseRef: evidence.repository.baseRef,
    candidateRef: evidence.repository.candidateRef,
    remediatedRef: evidence.repository.remediatedRef ?? null,
    baseCommit: evidence.repository.baseCommit,
    candidateCommit: evidence.repository.candidateCommit,
    remediatedCommit: evidence.repository.remediatedCommit ?? null,
    policy: evidence.policy,
    regressions: evidence.regressions.map((regression) => regression.message),
    regressionDetails: evidence.regressions,
    preExistingFailures: evidence.preExistingFailures,
    stability: evidence.stability ?? null,
    changedDependencies: evidence.dependencyChanges.map((change) => ({
      ecosystem: change.ecosystem,
      artifact: change.name,
      from: change.from,
      to: change.to,
      kind: change.kind,
    })),
    routes: evidence.probeComparisons.length,
    runtimeStages: evidence.runtimeStages ?? [],
    verifiableRoutes: evidence.probeComparisons.filter(
      (comparison) =>
        comparison.classification !== "unverified" && comparison.classification !== "unknown"
    ).length,
    probes: evidence.probes.length,
    baseline: ref("baseline"),
    candidate: ref("candidate"),
    remediated: evidence.repository.remediatedCommit ? ref("remediated") : null,
    coverage: evidence.policy.coverage,
    classifications: evidence.policy.classifications ?? [],
    failureReasons: evidence.policy.failureReasons ?? [],
    diagnostics: evidence.diagnostics ?? [],
    plan: evidence.plan
      ? {
          projects: evidence.plan.projects.map((project) => project.path),
          dependencyFiles: evidence.plan.dependencyFiles,
          expectedCoverage: evidence.plan.expectedCoverage,
          missingConfiguration: evidence.plan.missingConfiguration,
          blockers: evidence.plan.blockers,
          failureReasons: evidence.plan.failureReasons ?? [],
          availableProbes: evidence.plan.availableProbes.length,
        }
      : null,
    limitations: evidence.limitations,
    toolVersions: evidence.environment.toolVersions,
    artifacts: evidence.artifacts,
    configSha256: evidence.config.configSha256,
    behaviorGraph: {
      schemaVersion: evidence.behaviorGraph.schemaVersion,
      entities: evidence.behaviorGraph.entities.length,
      relations: evidence.behaviorGraph.relations.length,
    },
    findings: evidence.findings ?? [],
    aiPlan: evidence.aiPlan
      ? {
          schemaVersion: evidence.aiPlan.schemaVersion,
          status: evidence.aiPlan.status,
          model: evidence.aiPlan.model,
          endpointHost: evidence.aiPlan.endpointHost,
          attempts: evidence.aiPlan.attempts.length,
          acceptedConfigSha256: evidence.aiPlan.acceptedConfigSha256 ?? null,
          rationale: evidence.aiPlan.rationale,
          error: evidence.aiPlan.error ?? null,
        }
      : null,
    history: evidence.history
      ? {
          schemaVersion: evidence.history.schemaVersion,
          priorRuns: evidence.history.priorRuns,
          probeHistory: evidence.history.probes.slice(0, 20),
          regressionHistory: evidence.history.regressions.slice(0, 20),
          dependencyHistory: evidence.history.dependencies.slice(0, 20),
          recommendations: evidence.history.recommendations,
          graphEntities: evidence.history.graph?.entities.length ?? 0,
          graphRelations: evidence.history.graph?.relations.length ?? 0,
        }
      : null,
  };
}
