import fs from "node:fs";
import path from "node:path";
import {
  ConfigError,
  loadConfigs,
  parseCliArgs,
  type CliOptions,
} from "./core/config.js";
import { createEphemeralDemoGitRepo } from "./core/demo.js";
import { runVerification } from "./core/engine.js";
import { GitValidationError } from "./core/git.js";
import type { RunMode } from "./core/types.js";

function printUsage(): void {
  console.log(`ReLink — verifies dependency upgrades against reproducible execution evidence

Usage:
  relink --config <relink.config.json>
  relink --repo <path> --project <subpath> --base <ref> --candidate <ref> [options]
  relink --demo [--out report.md] [--json summary.json] [--evidence evidence.json]
  (from a checkout: bun run src/cli.ts ...)

Required unless provided by --config:
  --repo <path>             Repository root
  --project <subpath>       Project path inside the repository (usually .)
  --base <ref>              Baseline git ref
  --candidate <ref>         Candidate git ref

Options:
  --config <path>           Explicit JSON configuration (schema version 1)
  --ecosystem <name>        auto | java-spring | node | python (default: auto)
  --remediated <ref>        Optional repaired/alternative ref to verify too
  --out <path>              Markdown report path
  --json <path>             Machine-readable summary path
  --evidence <path>         Structured evidence JSON path (default: alongside report)
  --artifacts <path>        Command-log artifact directory
  --module a,b              Maven reactor modules to verify
  --test-filter PATTERN     Maven Surefire test filter
  --no-linkage              Skip the JAR linkage scan (large reactors)
  --remediate               Try newer Maven parent versions when a regression is found
  --fail-on-regression      Exit 1 when a candidate-only regression is detected
  --fail-on-unverified      Exit 1 unless policy decision is VERIFIED
  --executor <mode>         docker (default) or local (explicit unsandboxed dev opt-in)
  --network <mode>          none (default) or registry (Docker bridge network opt-in)
  --demo                    Explicit demo mode: ephemeral java-service fixture
  --help, -h                Show this message

Examples:
  Java:   bun run src/cli.ts --repo . --project . --base origin/main --candidate HEAD --fail-on-regression
  Config: bun run src/cli.ts --config relink.config.json --fail-on-regression
  Node:   bun run src/cli.ts --repo . --project web --base origin/main --candidate HEAD --fail-on-regression
  Python: bun run src/cli.ts --repo . --project api --base origin/main --candidate HEAD --fail-on-regression
  Demo:   bun run src/cli.ts --demo --out /tmp/relink-demo.md --fail-on-regression
`);
}

function demoCli(cli: CliOptions): { cli: CliOptions; repo: string } {
  if (cli.configPath) {
    throw new ConfigError("--demo cannot be combined with --config");
  }
  const sourceProject = path.resolve(process.cwd(), cli.project ?? "java-service");
  const repo = createEphemeralDemoGitRepo(sourceProject);
  const base = cli.base ?? "main";
  const candidate = cli.candidate ?? "snyk/upgrade-snakeyaml-2.2";
  const remediated = cli.remediated ?? "fix/upgrade-jackson-yaml-2.15.4";
  return {
    repo,
    cli: {
      ...cli,
      demo: false,
      repo,
      project: "java-service",
      base,
      candidate,
      remediated,
    },
  };
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    printUsage();
    return;
  }

  let demoRepo: string | undefined;
  let effectiveCli = cli;
  let mode: RunMode = "real";
  try {
    if (cli.demo) {
      const demo = demoCli(cli);
      demoRepo = demo.repo;
      effectiveCli = demo.cli;
      mode = "demo";
    }
    const configs = loadConfigs({
      cli: effectiveCli,
      cwd: process.cwd(),
    });
    for (const config of configs) {
      const result = await runVerification({ config, mode });
      console.log(`\n${"=".repeat(92)}`);
      if (config.serviceName) console.log(`Service: ${config.serviceName}`);
      console.log(result.reportMarkdown);
      console.log("=".repeat(92));
      console.log(
        `Policy: ${result.evidence.policy.decision} | ecosystem: ${result.evidence.ecosystem} | run: ${result.runId}`
      );
      console.log(`Report:   ${result.reportPath}`);
      console.log(`Evidence: ${result.evidencePath}`);
      if (result.summaryPath) console.log(`Summary:  ${result.summaryPath}`);

      if (config.verification.failOnRegression && result.evidence.regressions.length > 0) {
        process.exitCode = 1;
      } else if (
        config.verification.failOnUnverified &&
        result.evidence.policy.decision !== "VERIFIED"
      ) {
        process.exitCode = 1;
      }
    }
  } finally {
    if (demoRepo) {
      fs.rmSync(demoRepo, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  if (err instanceof ConfigError || err instanceof GitValidationError) {
    console.error(`ReLink error: ${err.message}`);
  } else {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  }
  process.exit(1);
});
