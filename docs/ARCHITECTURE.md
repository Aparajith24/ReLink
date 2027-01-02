# Architecture

Relink is a TypeScript CLI with a language-neutral verification core and per-ecosystem adapters.

## Components

- `src/cli.ts` - argument parsing, discovery/auto-config/smoke/AI-planning flow, output paths and exit codes.
- `src/core/` - configuration validation, framework profiles, run lifecycle, Git worktrees, local and Docker execution, runtime lifecycle, per-ref data lifecycle discovery/execution, external dependency inventory, auth fixture execution, probes, policy, failure classification, evidence, reports, redaction, historical context and AI configuration planning.
- `src/core/findings.ts` - normalized vulnerability finding ingestion for OSV, Snyk, Dependabot alerts, and Renovate PRs/update records.
- `src/core/github-app.ts` - GitHub App JWT creation, installation token exchange, webhook HMAC verification and event normalization, plus REST helpers for Dependabot alerts, check runs, and PR comments.
- `src/core/webhook-service.ts` and `src/webhook-server.ts` - self-hosted GitHub App webhook service: HTTP endpoints (`POST /webhook`, `GET /healthz`), HMAC-verified event intake, pull request job queue, base/head commit clone, CLI invocation, artifact persistence, and check run/PR comment reporting.
- `src/adapters/` - Node/TypeScript, Python, Java Maven/Spring and Java Gradle adapters.
- `src/verification-engine.ts` and Java/Spring helpers - deep Maven/Spring analysis (bytecode/JAR linkage, bytecode indexing, Spring route graph, JaCoCo coverage, test-derived probes, generated JUnit probes).
- `docker/` - sandbox images for Node 22, Python 3.9/3.12/3.14 and JDK 21/Maven/Gradle, plus local database bootstrap helpers.
- `action/` and `.github/workflows/` - GitHub composite Action and example workflow.
- `maven-plugin/` - Maven plugin wrapper around the CLI.
- `tools/bytecode-indexer/` - ASM helper used for Java bytecode indexing.
- `java-service/` - controlled Maven SnakeYAML regression fixture.
- `test/` - unit, integration and Docker fixtures.

## Execution flow

1. Load and validate explicit config, or run deterministic repository discovery (`--discover` / `--auto-config`).
2. Build a verification plan (`relink.plan.v1`) before expensive execution; surface blockers.
3. Create detached Git worktrees for baseline and candidate refs; initialize submodules where present.
4. Prepare environments and execute build/test commands in the selected executor.
5. For service projects, run the staged runtime lifecycle: prepare dependencies → migrate/seed (`runtime.data`, per-ref) → start → readiness → probes → logs → stop → cleanup.
6. Compare baseline and candidate checks and classify failures.
7. Write reports, summary JSON, evidence JSON, behavior graph and hashed command logs.

## GitHub App webhook flow

`relink-webhook` runs the same CLI per pull request job:

1. Receive `POST /webhook`, enforce a body-size limit and verify `X-Hub-Signature-256` before parsing JSON.
2. Accept dependency-upgrade `pull_request` actions (`opened`, `synchronize`, `reopened`, `ready_for_review`); dedupe by `repo#pr@headSha` while queued/running.
3. Resolve an installation token (cached) or static token, create an in-progress check run.
4. Clone base/head commits into a per-job workspace (shallow fetch by SHA with ref fallback) and check out the base commit.
5. Run the CLI in the sandbox executor: config comes from `relink.config.json` at the base commit when present, otherwise deterministic auto-config; outputs/artifacts are isolated per job.
6. Persist artifacts, upsert a PR comment containing the report, and complete the check run (`VERIFIED` success, `REGRESSION` failure, other decisions neutral, job errors failure); delete the cloned workspace.

## Result semantics

Every check is `PASS`, `FAIL`, `UNKNOWN` or `UNVERIFIED`. Overall policy is:

- **`VERIFIED`** - required build/tests/runtime probes executed and no candidate-only regression or unknown blocker was found.
- **`REGRESSION`** - a candidate-only regression was detected.
- **`INCONCLUSIVE`** - verification ran, but pre-existing failures, ambiguous changes or unknowns prevent a clean conclusion.
- **`UNVERIFIED`** - required verification coverage was missing or could not be executed.

Structured classifications: `PRE_EXISTING_FAILURE`, `CANDIDATE_REGRESSION`, `ENVIRONMENT_FAILURE`, `TOOL_FAILURE`, `TEST_INSTABILITY`, `SECURITY_UNRESOLVED`, `UNVERIFIED`.

## Supported stacks

| Stack | Build/test | Dependency diff | Runtime probes | Honest gaps |
| --- | --- | --- | --- | --- |
| JavaScript / TypeScript | npm/pnpm/yarn/bun install detection (workspace-root aware), configured build/test, `node --check` fallback, Jest/Vitest/Mocha/node:test output parsing | Recursive workspace/nested `package.json`; `package-lock.json` version diffs; pnpm/yarn/bun lockfile hashes | Framework profile plus configured/derived GET/HEAD probes from Express/Fastify mounted routers and route objects, Nest controller prefixes/`@Get`/`@Head`, Next route handlers, OpenAPI/Swagger, test requests | No React/Playwright browser, React Native or Electron (classified as `UNSUPPORTED_FRAMEWORK`); Node services only |
| Python | Configured build/test, `python3 -m compileall`, pytest/unittest discovery/output parsing; explicit `commands.install` with `commands.env` | Recursive requirements/constraints includes, `pyproject.toml` PEP 621 dependencies, optional/dependency groups, Poetry tables, `setup.cfg` | Framework-aware FastAPI/Flask/Django startup, including `create_app()` factories and `src/` layout; probes from routers/blueprints, Django `include()` prefixes, decorators, OpenAPI and test clients | No automatic venv creation/lockfile resolver; limited FastAPI/Django fixture/model support |
| Java / Spring (Maven) | `mvn test`/`test-compile` or configured commands, `mvnw` detection, Surefire XML, JaCoCo, narrow generated JUnit probes | Maven dependency tree diff, JAR/bytecode linkage (ASM + `javap`), parent-bump remediation experiments | Spring Boot module/main discovery, multi-module selection, `server.port`/context-path settings, staged runtime lifecycle, Actuator readiness and static source-derived GET probes | Maven only (no Kotlin/WebFlux/Testcontainers fixture startup); analysis helpers run on host artifacts; Gradle deep linkage not covered |
| Java / Spring (Gradle) | Gradle `classes/testClasses` and `test` with JUnit XML parsing | Recursive build-file manifest dependency diffs across multi-module builds | Spring Boot `bootRun` startup, configured/source-derived GET probes, runtime HTTP comparison | Manifest-line diff only; no resolved dependency graph or bytecode/JAR linkage |

Anything not listed is not claimed as supported.

## Evidence outputs

- **Markdown report** - decision, coverage, execution matrix, dependency changes, probe comparison/assertions, regressions, pre-existing failures, route coverage, remediation suggestions, limitations, versions and commands.
- **Summary JSON** (`relink.summary.v2`) - machine-readable policy, regressions, probes and refs.
- **Evidence JSON** (`relink.evidence.v1`) - run/commit/config/execution metadata, commands with exit code/timing/hashes/log refs, tests, probes with assertion results, repeated samples and latency stats, runtime lifecycle stages, route evidence, historical context (`relink.history.v1`), limitations, policy and typed `relink.behavior-graph.v1`.
- **Command logs** - under `<artifactsDir>/<runId>/logs/`; secrets redacted; response bodies are not stored (status/body hash/byte count only). Configured assertion actual values are recorded in evidence JSON (known secrets redacted).

If orchestration fails, worktrees/containers and per-ref local database data directories are cleaned up, a `relink.failure.v1` record is written and persisted logs are preserved. Database migration/seed failures are classified separately (`MIGRATION_COMMAND_FAILED`, `SEED_COMMAND_FAILED`, `MIGRATION_REQUIRED_NOT_CONFIGURED`, `SEED_REQUIRED_NOT_CONFIGURED`) and do not become candidate regressions when the same failure exists on baseline.

## Demo fixture

`java-service/` is an ephemeral Maven SnakeYAML fixture: Maven tests pass on all refs while `POST /api/invoices/export-yaml` returns `200 → 500` (`NoSuchMethodError`) → `200` for baseline/candidate/remediated.

```bash
bun run src/cli.ts --demo --executor local \
  --out /tmp/relink-demo.md --json /tmp/relink-demo.json \
  --evidence /tmp/relink-demo-evidence.json --fail-on-regression
```

Without `--executor local`, the demo uses Docker; Maven needs registry access for a fresh cache, so use `execution.network: "registry"` or a pre-warmed cache when running in a sandbox.
