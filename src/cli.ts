import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { planConfigWithAI, serializeAIConfigAudit } from "./core/ai-config.js";
import {
  ConfigError,
  loadConfigs,
  parseCliArgs,
  validateRefSyntax,
  type CliOptions,
} from "./core/config.js";
import { createEphemeralDemoGitRepo } from "./core/demo.js";
import { runVerification } from "./core/engine.js";
import { classifyBlockerMessages } from "./core/failure-reasons.js";
import { GitValidationError } from "./core/git.js";
import { buildVerificationPlan } from "./core/plan.js";
import { buildAutoConfig, discoverRepository, DiscoveryError } from "./core/repo-discovery.js";
import { formatSmokeReport, runSmokeVerification } from "./core/smoke.js";
import type { RepositoryProfile } from "./core/repo-discovery.js";
import type { SmokeResult } from "./core/smoke.js";
import type {
  AIConfigDiagnostic,
  AIConfigPlanAudit,
  NormalizedConfig,
  RunMode,
} from "./core/types.js";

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
  --config-ref <ref>        Load --config from this git ref instead of the working tree (recommended in CI)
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
  --history-dir <path>      Directory of prior evidence JSON for historical context
  --discover                Inspect a repository and print a deterministic discovery report/config JSON
  --auto-config             Discover a deterministic config and verify with it (requires --base and --candidate)
  --config-out <path>       With --discover, write the generated config JSON to this path
  --ignore-discovery-blockers  With --auto-config, run even when discovery reported blockers
  --smoke                   Cheap candidate-only install/build/start/readiness/one-probe check (requires --config or auto-discovery)
  --noise-baseline          Run baseline twice to distinguish flaky baseline tests/probes from candidate regressions
  --ai-config               Opt-in AI config proposal/repair; requires --auto-config or --smoke
  --ai-endpoint <url>       OpenAI-compatible chat-completions endpoint (default: OpenAI; env RELINK_AI_ENDPOINT)
  --ai-model <name>         AI model name (env RELINK_AI_MODEL; default: gpt-4o-mini)
  --ai-log <path>           Write an AI planning audit JSON log (requires --ai-config)
  --demo                    Explicit demo mode: ephemeral java-service fixture
  --help, -h                Show this message

Examples:
  Java:   bun run src/cli.ts --repo . --project . --base origin/main --candidate HEAD --fail-on-regression
  Config: bun run src/cli.ts --config relink.config.json --fail-on-regression
  Discover: cd <repo> && bun run /path/to/relink/src/cli.ts --discover --base origin/main --candidate HEAD
  Auto:     bun run /path/to/relink/src/cli.ts --repo <repo> --auto-config --base origin/main --candidate HEAD
  Smoke:    bun run /path/to/relink/src/cli.ts --repo <repo> --smoke --base origin/main --candidate HEAD
  Node:   bun run src/cli.ts --repo . --project web --base origin/main --candidate HEAD --fail-on-regression
  Python: bun run src/cli.ts --repo . --project api --base origin/main --candidate HEAD --fail-on-regression
  Demo:   bun run src/cli.ts --demo --out /tmp/relink-demo.md --fail-on-regression
`);
}

function demoCli(cli: CliOptions): { cli: CliOptions; repo: string } {
  if (cli.configPath) {
    throw new ConfigError("--demo cannot be combined with --config");
  }
  const localProject = path.resolve(process.cwd(), cli.project ?? "java-service");
  const bundledProject = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "java-service"
  );
  const sourceProject =
    cli.project || fs.existsSync(path.join(localProject, "pom.xml"))
      ? localProject
      : bundledProject;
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

function discoveryEffectiveCli(cli: CliOptions): CliOptions {
  return {
    ...cli,
    configPath: undefined,
    configRef: undefined,
    repo: undefined,
    project: undefined,
    ecosystem: undefined,
    base: undefined,
    candidate: undefined,
    remediated: undefined,
    discover: undefined,
    autoConfig: undefined,
    configOut: undefined,
    ignoreDiscoveryBlockers: undefined,
  };
}

function loadConfigObjectFromGitRef(
  cli: CliOptions,
  cwd: string
): { configObject: unknown; configDir: string } | undefined {
  if (!cli.configRef) return undefined;
  if (!cli.configPath) throw new ConfigError("--config-ref requires --config");
  const ref = validateRefSyntax(cli.configRef, "--config-ref");
  const repo = path.resolve(cwd, cli.repo ?? ".");
  const configPath = path.resolve(cwd, cli.configPath);
  const relative = path.relative(repo, configPath).replace(/\\/g, "/");
  if (!relative || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) {
    throw new ConfigError(`--config-ref requires --config to be inside the repository (${configPath})`);
  }
  const shown = spawnSync("git", ["show", `${ref}:${relative}`], {
    cwd: repo,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (shown.error || shown.status !== 0) {
    throw new ConfigError(
      `cannot load config ${relative} from ${ref}: ${
        shown.error?.message ?? (shown.stderr.trim() || `git exited ${shown.status}`)
      }`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(shown.stdout);
  } catch (err) {
    throw new ConfigError(
      `invalid JSON in ${relative} at ${ref}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return { configObject: parsed, configDir: path.dirname(configPath) };
}

function writeConfigFile(filePath: string, config: Record<string, unknown>): string {
  const resolved = path.resolve(process.cwd(), filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return resolved;
}

function writeAIConfigAudit(filePath: string | undefined, plan: AIConfigPlanAudit): void {
  if (!filePath) return;
  const resolved = path.resolve(process.cwd(), filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, serializeAIConfigAudit(plan), "utf8");
  console.error(`AI config plan audit: ${resolved}`);
}

function smokeDiagnostics(smoke: SmokeResult): AIConfigDiagnostic[] {
  return smoke.diagnostics.slice(0, 20).map((diagnostic) => ({
    code: diagnostic.code,
    stage: diagnostic.stage,
    severity: diagnostic.severity,
    message: diagnostic.message,
  }));
}

function externalDiscoveryBlockers(blockers: string[]): string[] {
  return blockers.filter((blocker) =>
    /^(?:EXTERNAL_SERVICE_REQUIRED|ENV_CONFIGURATION_REQUIRED):/.test(blocker)
  );
}

function printDiscoveryBlockers(blockers: string[]): void {
  const reasons = classifyBlockerMessages(blockers);
  if (reasons.length === 0) {
    for (const blocker of blockers) console.error(`Discovery blocker: ${blocker}`);
    return;
  }
  for (const reason of reasons) {
    console.error(`Discovery blocker [${reason.code}]: ${reason.summary}`);
    if (reason.detail && reason.detail !== reason.summary) console.error(`  Detail: ${reason.detail}`);
    for (const guidance of reason.guidance) console.error(`  Fix: ${guidance}`);
  }
}

function runDiscovery(cli: CliOptions): void {
  if (cli.configPath || cli.demo || cli.autoConfig) {
    throw new ConfigError("--discover cannot be combined with --config, --demo or --auto-config");
  }
  if (cli.configOut && !cli.discover) {
    throw new ConfigError("--config-out requires --discover");
  }
  const repo = path.resolve(process.cwd(), cli.repo ?? ".");
  const configOut = cli.configOut ? path.resolve(process.cwd(), cli.configOut) : undefined;
  const profile = discoverRepository({
    repo,
    ...(cli.project ? { project: cli.project } : {}),
    ...(cli.ecosystem ? { ecosystem: cli.ecosystem } : {}),
  });
  const base = cli.base ?? "HEAD";
  const candidate = cli.candidate ?? "HEAD";
  const repoValue = configOut
    ? path.relative(path.dirname(configOut), repo).replace(/\\/g, "/") || "."
    : path.relative(process.cwd(), repo).replace(/\\/g, "/") || ".";
  const discovered = buildAutoConfig(profile, {
    base,
    candidate,
    ...(cli.remediated ? { remediated: cli.remediated } : {}),
    repoValue,
    ...(cli.executor ? { executor: cli.executor } : {}),
    ...(cli.network ? { network: cli.network } : {}),
  });
  const warnings = [...discovered.warnings];
  if (!cli.base || !cli.candidate) {
    warnings.push(
      "SAME_REF_DISCOVERY_CONFIG: --base/--candidate were not supplied; generated config uses HEAD/HEAD for environment discovery only; set real refs before upgrade verification"
    );
  }
  const configDir = configOut ? path.dirname(configOut) : process.cwd();
  let plan: ReturnType<typeof buildVerificationPlan> | undefined;
  try {
    const normalized = loadConfigs({
      cli: discoveryEffectiveCli(cli),
      cwd: process.cwd(),
      configObject: discovered.config,
      configDir,
    })[0];
    plan = buildVerificationPlan(normalized);
  } catch (err) {
    warnings.push(`CONFIG_VALIDATION_WARNING: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (configOut) writeConfigFile(configOut, discovered.config);
  console.log(
    JSON.stringify(
      {
        schemaVersion: "relink.discovery.v1",
        profile,
        config: discovered.config,
        ...(configOut ? { configPath: configOut } : {}),
        ...(plan ? { plan } : {}),
        warnings,
        blockers: discovered.blockers,
        failureReasons: discovered.failureReasons ?? classifyBlockerMessages(discovered.blockers),
      },
      null,
      2
    )
  );
  printDiscoveryBlockers(discovered.blockers);
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    printUsage();
    return;
  }
  if (cli.aiConfig && !cli.autoConfig && !cli.smoke) {
    throw new ConfigError("--ai-config requires --auto-config or --smoke");
  }
  if (cli.aiLog && !cli.aiConfig) {
    throw new ConfigError("--ai-log requires --ai-config");
  }
  if (cli.aiConfig && cli.discover) {
    throw new ConfigError("--ai-config cannot be combined with --discover");
  }
  if (cli.smoke && !cli.configPath && !cli.demo) {
    cli.autoConfig = true;
  }
  if (cli.smoke && cli.demo) {
    throw new ConfigError("--smoke cannot be combined with --demo");
  }

  let demoRepo: string | undefined;
  let effectiveCli = cli;
  let mode: RunMode = "real";
  let aiPlan: AIConfigPlanAudit | undefined;
  let aiProfile: RepositoryProfile | undefined;
  let preloadedConfigs: NormalizedConfig[] | undefined;
  try {
    if (cli.discover) {
      runDiscovery(cli);
      return;
    }
    if (cli.configOut) {
      throw new ConfigError("--config-out requires --discover");
    }
    if (cli.autoConfig) {
      if (cli.configPath || cli.demo) {
        throw new ConfigError("--auto-config cannot be combined with --config or --demo");
      }
      if (!cli.base || !cli.candidate) {
        throw new ConfigError("--auto-config requires --base and --candidate");
      }
    }
    if (cli.demo) {
      const demo = demoCli(cli);
      demoRepo = demo.repo;
      effectiveCli = demo.cli;
      mode = "demo";
    }
  let configObject: unknown;
  let configDir: string | undefined;
  const configFromRef =
    cli.configRef && !cli.autoConfig && !cli.demo
      ? loadConfigObjectFromGitRef(cli, process.cwd())
      : undefined;
    if (cli.autoConfig) {
      const repo = path.resolve(process.cwd(), cli.repo ?? ".");
      const profile = discoverRepository({
        repo,
        ...(cli.project ? { project: cli.project } : {}),
        ...(cli.ecosystem ? { ecosystem: cli.ecosystem } : {}),
      });
      aiProfile = profile;
      const discovered = buildAutoConfig(profile, {
        base: cli.base!,
        candidate: cli.candidate!,
        ...(cli.remediated ? { remediated: cli.remediated } : {}),
        repoValue: repo,
        ...(cli.executor ? { executor: cli.executor } : {}),
        ...(cli.network ? { network: cli.network } : {}),
      });
      let blockers = discovered.blockers;
      if (cli.aiConfig) {
        const baseConfig = loadConfigs({
          cli: discoveryEffectiveCli(cli),
          cwd: process.cwd(),
          configObject: discovered.config,
          configDir: repo,
        })[0];
        const planned = await planConfigWithAI({
          profile,
          baseConfig,
          blockers: discovered.blockers,
          warnings: discovered.warnings,
          stage: "initial",
          ...(cli.aiEndpoint ? { endpoint: cli.aiEndpoint } : {}),
          ...(cli.aiModel ? { model: cli.aiModel } : {}),
          hostEnv: process.env,
        });
        aiPlan = planned.plan;
        writeAIConfigAudit(cli.aiLog, aiPlan);
        console.error(
          `AI config plan: ${aiPlan.status} | model=${aiPlan.model} | endpoint=${aiPlan.endpointHost} | attempts=${aiPlan.attempts.length}`
        );
        if (planned.config) {
          preloadedConfigs = [planned.config];
          const verifiedPlan = buildVerificationPlan(planned.config);
          blockers = [
            ...new Set([
              ...verifiedPlan.blockers,
              ...externalDiscoveryBlockers(discovered.blockers),
            ]),
          ];
        } else if (aiPlan.error) {
          console.error(`AI config plan error: ${aiPlan.error}`);
        }
      }
      printDiscoveryBlockers(blockers);
      for (const warning of discovered.warnings) {
        console.error(`Discovery warning: ${warning}`);
      }
      if (blockers.length > 0) {
        if (!cli.ignoreDiscoveryBlockers) {
          throw new ConfigError(
            "auto-config found discovery blockers; resolve them or inspect `--discover` output. Pass --ignore-discovery-blockers to run anyway."
          );
        }
        console.error(
          "Discovery blockers ignored by explicit flag; the verification run remains strict and will not report VERIFIED without required runtime probes."
        );
      }
      configObject = discovered.config;
      configDir = repo;
      effectiveCli = discoveryEffectiveCli(effectiveCli);
    }
    if (configFromRef) {
      configObject = configFromRef.configObject;
      configDir = configFromRef.configDir;
    }
    const configs =
      preloadedConfigs ??
      loadConfigs({
        cli: effectiveCli,
        cwd: process.cwd(),
        ...(configObject !== undefined ? { configObject, configDir } : {}),
      });
    for (const config of configs) {
      if (cli.smoke) {
        let smoke = await runSmokeVerification({
          config,
          ...(aiPlan ? { aiPlan } : {}),
        });
        if (cli.aiConfig && smoke.status !== "PASS") {
          let profile = aiProfile;
          if (!profile) {
            try {
              profile = discoverRepository({
                repo: config.repo,
                project: config.project,
                ecosystem: config.ecosystem,
              });
              aiProfile = profile;
            } catch (err) {
              console.error(
                `AI config repair skipped: could not build a repository profile (${err instanceof Error ? err.message : String(err)})`
              );
            }
          }
          if (profile) {
            const repaired = await planConfigWithAI({
              profile,
              baseConfig: config,
              blockers: smoke.diagnostics
                .filter((diagnostic) => diagnostic.severity === "error")
                .map((diagnostic) => `${diagnostic.code}: ${diagnostic.message}`),
              warnings: [],
              diagnostics: smokeDiagnostics(smoke),
              stage: "smoke-repair",
              ...(aiPlan ? { previousPlan: aiPlan } : {}),
              ...(cli.aiEndpoint ? { endpoint: cli.aiEndpoint } : {}),
              ...(cli.aiModel ? { model: cli.aiModel } : {}),
              hostEnv: process.env,
            });
            aiPlan = repaired.plan;
            writeAIConfigAudit(cli.aiLog, aiPlan);
            console.error(
              `AI config repair: ${aiPlan.status} | model=${aiPlan.model} | attempts=${aiPlan.attempts.length}`
            );
            if (repaired.config) {
              smoke = await runSmokeVerification({ config: repaired.config, aiPlan });
            }
          }
        }
        const report = formatSmokeReport(smoke);
        if (cli.out) {
          const outPath = path.resolve(process.cwd(), cli.out);
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, `${report}\n`, "utf8");
          console.log(`Smoke report: ${outPath}`);
        } else {
          console.log(report);
        }
        if (cli.json) {
          const jsonPath = path.resolve(process.cwd(), cli.json);
          fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
          fs.writeFileSync(jsonPath, `${JSON.stringify(smoke, null, 2)}\n`, "utf8");
          console.log(`Smoke JSON:   ${jsonPath}`);
        }
        console.log(
          `Smoke status: ${smoke.status} | ecosystem: ${smoke.ecosystem} | run: ${smoke.runId}`
        );
        if (smoke.status !== "PASS") process.exitCode = 1;
        continue;
      }
      const result = await runVerification({
        config,
        mode,
        ...(aiPlan ? { aiPlan } : {}),
      });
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
  if (err instanceof ConfigError || err instanceof GitValidationError || err instanceof DiscoveryError) {
    console.error(`ReLink error: ${err.message}`);
  } else {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  }
  process.exit(1);
});
