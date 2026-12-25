# ReLink

[![CI](https://github.com/Aparajith24/ReLink/actions/workflows/ci.yml/badge.svg)](https://github.com/Aparajith24/ReLink/actions/workflows/ci.yml)

Relink checks whether a software update changes how your application behaves.

It runs the old and new versions of your project, executes the build, tests and HTTP checks, and
compares the results. You get a clear answer: **VERIFIED**, **REGRESSION**, **INCONCLUSIVE** or
**UNVERIFIED**.

For example, your tests may still pass after a library upgrade while an API endpoint starts
returning `500`. Relink runs both versions and reports that runtime regression.

It is not a vulnerability scanner and does not merge code. It is built for dependency-upgrade pull
requests from tools such as Dependabot, Renovate, Snyk or manual changes.

## Quick start

### Try the demo (no Docker required)

Requires Bun 1.4+, Java 21+ and Maven 3.9+ (for the bundled demo fixture):

```bash
bun install
bun run demo
```

`bun run demo` is the explicit `--demo --executor local` fixture path. It creates an ephemeral
Java SnakeYAML project, runs baseline/candidate/remediated verification, and writes
`relink-report.md`, `relink-summary.json` and `relink-evidence.json` in the current directory.
Expected result: `REGRESSION` (`POST /api/invoices/export-yaml`: `200 → 500`, remediated `200`).
The local executor is not sandboxed; use Docker for real repositories.

### Install the `relink` command

```bash
git clone https://github.com/Aparajith24/ReLink.git
cd ReLink
bun install
bun run build:npm
bun link          # or: npm link
relink --help
```

Then from a project directory:

```bash
relink --config relink.config.json --fail-on-regression --fail-on-unverified
```

### Set up the Docker sandbox

```bash
bun run docker:build
```

The default executor uses these local images; without them, Docker commands report a preflight
error. See [Setup](#setup) for the image list and full configuration.

## Current capabilities

- Explicit validated JSON configuration (refs, commands/probe/runtime env, readiness, dependency
  services, limits, secrets, per-service multi-project config).
- Semantic probe assertions (`status`, `json-path` equals/notEquals/valueType/exists), response
  normalization, repeated probes and latency distributions/comparisons.
- Optional historical evidence context (`historyDir` / `--history-dir`): aggregates prior
  `relink.evidence.v1` runs, merges behavior graphs, prioritizes historically risky probes and adds
  recurrence/dependency recommendations.
- Baseline/candidate/repaired verification with four-state checks
  (`PASS`, `FAIL`, `UNKNOWN`, `UNVERIFIED`) and four policy decisions
  (`VERIFIED`, `REGRESSION`, `INCONCLUSIVE`, `UNVERIFIED`).
- **Docker sandbox executor is the default**:
  - disposable container per command/service;
  - only the registered worktree and a per-run tool cache are mounted;
  - non-root user, `--cap-drop ALL`, `no-new-privileges`, PID/CPU/memory limits, read-only root
    filesystem with tmpfs `/tmp`;
  - network denied (`--network none`) by default; explicit `execution.network: "registry"` opts
    into bridge networking for package downloads (not a registry allowlist);
  - no host environment inherited; only explicit env/secret entries are passed;
  - command/service timeouts, container cleanup and log capture; secret values redacted from logs
    and evidence before writing;
  - HTTP probes for `network: none` services run through `curl` inside the service container, so
    loopback works without exposing the container network.
- **Local executor** for explicit dev-only/offline use (`--executor local` or
  `execution.mode: "local"`). It is not sandboxed and is clearly labelled in evidence.
- Preflight verification plan (`relink.plan.v1`) before execution: projects, dependency files,
  resolved commands, runtime/health requirements, available probes, expected coverage and blockers.
- Staged runtime lifecycle evidence (prepare, start, readiness, probes, stop, cleanup) with
  HTTP or TCP readiness, configurable runtime dependencies, request/response hashes, assertions,
  timing and failure reasons.
- Structured evidence (`relink.evidence.v1`), summary JSON (`relink.summary.v2`), Markdown report,
  hashed command logs, setup diagnostics, failure record (`relink.failure.v1`) and a typed
  `relink.behavior-graph.v1` projection.
 - Failure classification: `PRE_EXISTING_FAILURE`, `CANDIDATE_REGRESSION`, `ENVIRONMENT_FAILURE`,
   `TOOL_FAILURE`, `TEST_INSTABILITY`, `SECURITY_UNRESOLVED`, `UNVERIFIED`.
- Deterministic repository discovery preflight (`--discover`, `--config-out`) and opt-in
  `--auto-config` execution: repository profile, inferred commands/runtime/probes, compatible
  Python image selection, automatic local PostgreSQL provisioning for detected services, generated
  config and explicit blockers without modifying project source or reading real `.env` files.
- Cheap `--smoke` candidate preflight: one temporary worktree, optional install/setup/build,
  runtime start/readiness and one safe probe; no test suite and no baseline comparison.
- Opt-in AI configuration planning/repair (`--ai-config`): schema-constrained proposals from the
  structured discovery profile and smoke diagnostics, strict validation, deterministic execution
  authority, audit logs and no secret values in prompts; AI-proposed probes are GET/HEAD only
  without assertions/expectedStatus/normalization.
- GitHub composite Action, Maven plugin wrapper and a CLI (`relink`) with explicit `--demo`.
- Automated tests covering config, state/policy, evidence, probes, secrets, monorepo services,
  Docker isolation/cleanup, AI config planning, and controlled Node/Python/Flask/Java Maven/Gradle fixtures.

### Currently supported stacks

| Stack | Build / test | Dependency diff | Probes / runtime | Scope and honest gaps |
| --- | --- | --- | --- | --- |
| **JavaScript / TypeScript** | npm/pnpm/yarn/bun install detection (workspace-root aware), configured build/test, `node --check` fallback, Jest/Vitest/Mocha/node:test output parsing | Recursive workspace/nested `package.json` manifests; `package-lock.json` package version diffs and pnpm/yarn/bun lockfile change hashes | Configured + derived GET/HEAD probes from Express/Fastify-style route calls, Nest `@Get`/`@Head`, Next route handlers, OpenAPI/Swagger JSON/YAML (simple YAML subset), test requests; runtime HTTP comparison | No React/Playwright/browser, React Native or Electron; Node services only |
| **Python** | Configured build/test, `python3 -m compileall`, pytest/unittest auto-discovery/output parsing; explicit `commands.install` (now with `commands.env`) | Recursive requirements/constraints files (includes/`-r`/`-c`), `pyproject.toml` PEP 621 dependencies, optional groups, dependency groups, Poetry tables and `setup.cfg` install_requires | Configured + derived GET/HEAD probes from Flask/FastAPI decorators, Flask `route(methods=...)`, Django `path()`/`url()` (template-free), OpenAPI, test client requests; runtime HTTP comparison | No automatic venv creation/lockfile resolver; no deep FastAPI/Django fixture/model support yet |
| **Java / Spring (Maven)** | `mvn test` / `test-compile` (or configured `commands.build`/`commands.test`), Maven wrapper `mvnw` detection, Surefire XML, JaCoCo, narrow generated JUnit probe/regression tests | Maven dependency tree diff, JAR/bytecode linkage (ASM + `javap`), parent-bump remediation experiments | Configured `runtime.command` uses the staged readiness/probe/dependency lifecycle (HTTP/TCP); legacy auto-detected JVM boot remains the fallback when no runtime command is configured; Spring MVC route graph and source/test-derived probes | Maven only (no Kotlin source/WebFlux/Testcontainers fixture startup); analysis helpers (`jar`/`javap`/ASM) still run on host artifacts; Gradle deep linkage not covered |
| **Java / Spring (Gradle)** | Gradle `classes/testClasses` and `test` with JUnit XML parsing (configured commands override) | Recursive build-file manifest dependency diffs (`implementation`, `api`, `compileOnly`, `runtimeOnly`, test configurations) across multi-module builds | Configured + source-derived GET/HEAD probes; runtime HTTP comparison | Manifest-line diff only (no resolved dependency graph), no bytecode/JAR linkage; Gradle projects without `pom.xml` are dispatched to this lightweight adapter |

Anything not listed above is not claimed as supported.

## Setup

### Requirements

- Node.js 18+ (20/22 recommended), Bun 1.4+, Git.
- Docker daemon for the default sandbox execution mode. Build the local sandbox images once:

```bash
bun install
bun run docker:build
```

This builds:

- `relink-sandbox-node:0.1.0` (Node 22, npm/corepack, git, curl, PostgreSQL, Redis)
- `relink-sandbox-python:0.1.0` (Python 3.12, pytest, Flask, FastAPI, Uvicorn, git, curl, PostgreSQL, Redis)
- `relink-sandbox-python39:0.1.0` and `relink-sandbox-python314:0.1.0` (compatibility images selected automatically for legacy/modern Python manifests)
- `relink-sandbox-java:0.1.0` (JDK 21, Maven 3.9, Gradle 8.10.2, git, curl, PostgreSQL, Redis)

Java/Spring Maven/Gradle verification uses these images by default. Custom images can be selected
with `execution.image`; they must provide the ecosystem toolchain and `curl` for HTTP probes.

### Development checks

```bash
bun install
bun run test          # unit/integration tests; Docker tests skip if daemon/images unavailable
bun run build:npm
```

`bun run test` runs Docker tests when Docker and the sandbox images are present. The suite
currently covers config/validation, state transitions, classification/policy, evidence/graph,
probe derivation, secrets/redaction, monorepo services, Docker isolation/timeout/cleanup and
controlled Node/Python/Flask/Java Maven/Java Gradle regression fixtures.

## Running ReLink

### Auto-discovery preflight (deterministic)

Try this before writing a config by hand. It inspects the repository without running project
code, builds, containers or reading real `.env` files:

```bash
cd /path/to/your/repo
/path/to/ReLink/src/cli.ts --discover --base origin/main --candidate HEAD
```

Write the generated config to a file:

```bash
bun run /path/to/ReLink/src/cli.ts --discover \
  --repo /path/to/your/repo --base origin/main --candidate HEAD \
  --config-out relink.auto.json
```

Or generate and immediately verify with it:

```bash
bun run /path/to/ReLink/src/cli.ts --auto-config \
  --repo /path/to/your/repo --base origin/main --candidate HEAD \
  --fail-on-regression
```

Discovery reads project manifests (`package.json`, Python files, `pom.xml`/Gradle), package
scripts, lockfiles, OpenAPI, existing source/test route declarations, `.env.example`/`.sample`/
`.template`, and Compose/CI image declarations. It returns:

- `relink.repo-profile.v1`: candidate projects, scores/reasons, inferred commands, package
  manager, runtime command, readiness, probes, env key names, required services and warnings.
- `relink.discovery.v1` (CLI output): the profile, generated schema-v1 config, plan and explicit
  blockers/warnings.

It never modifies project files or invents credentials. Honest blockers are returned for missing
runtime entry points, missing probes, external services (PostgreSQL/Redis/etc.) and required
secret-like environment variables. `--discover` is a fast preflight; `--auto-config` stops before
execution when blockers exist unless you pass `--ignore-discovery-blockers`. Generated configs
remain strict: `requireRuntimeProbes: true`, so a run without live probes is `UNVERIFIED`, not
`VERIFIED`. When dependency install/build may download packages, generated configs explicitly set
`execution.network: "registry"` (review it before use). If `--base`/`--candidate` are omitted with
`--discover`, the output uses `HEAD/HEAD` only for discovery and warns you to set real refs.

Discovery is deterministic and does not use AI by default. `--ai-config` is an explicit opt-in
that uses this profile and smoke diagnostics to propose a validated configuration; the
verification verdict, execution and policy comparison remain deterministic.

### Opt-in AI config planning and repair

Enable the planning pass explicitly with `--auto-config --ai-config` (or repair a failed smoke
preflight with `--smoke --ai-config`):

```bash
# Discovery -> AI proposal -> schema validation -> deterministic verification
RELINK_AI_API_KEY=... bun run src/cli.ts --auto-config --ai-config \
  --repo /path/to/your/repo --base origin/main --candidate HEAD \
  --ai-model gpt-4o-mini --ai-log /tmp/relink-ai-audit.json

# Smoke failed -> AI repair from sanitized diagnostics -> smoke retry
bun run src/cli.ts --config relink.config.json --smoke --ai-config \
  --ai-endpoint http://127.0.0.1:8787/v1/chat/completions \
  --ai-model local-model --ai-log /tmp/relink-ai-audit.json
```

Environment values: `RELINK_AI_API_KEY` (or `OPENAI_API_KEY`), `RELINK_AI_ENDPOINT` (default
OpenAI-compatible chat-completions endpoint) and `RELINK_AI_MODEL` (default `gpt-4o-mini`).
`--ai-endpoint`, `--ai-model` and `--ai-log` override those values. The default OpenAI endpoint
requires an API key; custom local endpoints can run without one.

Safety and audit rules:

- Only `project`, `ecosystem`, `commands`, `runtime` and `probes` may be proposed. Repository refs,
  secrets, execution settings, outputs and verification policy are preserved or forbidden.
- Probes are restricted to read-only `GET`/`HEAD` paths; assertions, `expectedStatus`,
  normalization, headers/body, repeat counts and latency thresholds are rejected.
- No source file contents, host secret values or real `.env` values are sent. Repository profile,
  CI metadata and diagnostics are treated as untrusted data (prompt-injection resistant by rule).
- Every proposal is validated with the existing strict config validator and verification plan;
  any validation or plan blocker is recorded and retried up to the attempt limit.
- The deterministic verification engine and baseline/candidate policy remain the sole source of
  `VERIFIED`/`REGRESSION` decisions. AI planning cannot change a policy decision.
- `--ai-log <path>` writes `relink.ai-audit.v1` with model, endpoint host, request/response hashes,
  validation errors, rationale, accepted config hash and plan hash; API keys are never written.
- The accepted configuration is marked `ai:config-plan` in `configSources` and shown in the
  Markdown report / `relink.smoke.v1` evidence.

### Cheap smoke preflight

Before running the full baseline/candidate verification, check whether the candidate can
install/build, start and answer one safe probe:

```bash
# With an explicit config
bun run /path/to/ReLink/src/cli.ts --config relink.config.json --smoke

# With deterministic discovery (base is required by generated config validation)
bun run /path/to/ReLink/src/cli.ts --smoke \
  --repo /path/to/your/repo --base origin/main --candidate HEAD

# Same as --auto-config --smoke; optionally write report/JSON
bun run /path/to/ReLink/src/cli.ts --smoke --repo /path/to/your/repo \
  --base origin/main --candidate HEAD \
  --out smoke.md --json smoke.json
```

`--smoke` runs only on the candidate ref. It creates a temporary worktree, installs
dependencies when configured (or inferred for Node), runs configured setup/build commands,
starts `runtime.command`, waits for readiness and executes at most one safe health/GET/HEAD
probe. It skips the existing test suite and does not compare baseline/candidate responses, so it
is **never** a `VERIFIED` result — only a preflight. Output status is:

- `PASS`: candidate built, started, became ready and the selected probe passed;
- `FAIL`: install/setup/build/start/readiness or the selected probe failed;
- `BLOCKED`: required runtime/probes/secrets/environment were missing before execution.

The structured output (`relink.smoke.v1`) records phases, commands, diagnostics, probe evidence,
runtime stages, limitations and artifacts. `--smoke` prints the Markdown report (or writes it to
`--out`) and writes JSON when `--json` is supplied. Worktrees/containers are cleaned up on all
paths; a cleanup failure is reported and downgrades a passing status. `--smoke` without
`--config` implies auto-discovery and requires `--base`/`--candidate`.

### Explicit config (recommended)

Create `relink.config.json`:

```json
{
  "version": 1,
  "repo": ".",
  "project": "services/api",
  "ecosystem": "auto",
  "base": "origin/main",
  "candidate": "HEAD",
  "execution": {
    "mode": "docker",
    "network": "none",
    "cpus": 2,
    "memoryMb": 2048,
    "pidsLimit": 256,
    "tmpfsSizeMb": 256,
    "readOnlyRootfs": true
  },
  "commands": {
    "env": { "NODE_ENV": "test" },
    "setup": ["node", "scripts/prepare-fixture.js"],
    "install": ["npm", "ci"],
    "build": ["npm", "run", "build"],
    "test": ["npm", "test"]
  },
  "runtime": {
    "command": ["node", "server.js"],
    "port": 4100,
    "portEnv": "PORT",
    "readyPath": "/health",
    "readiness": { "type": "http", "path": "/health", "expectedStatus": 200 },
    "startupTimeoutMs": 30000,
    "probeTimeoutMs": 10000,
    "env": { "API_TOKEN": "${secret:API_TOKEN}" },
    "dependencies": [
      {
        "name": "cache",
        "command": ["node", "dependency-server.js"],
        "portEnv": "DEP_PORT",
        "readiness": { "type": "tcp" },
        "startupTimeoutMs": 10000
      }
    ]
  },
  "probes": [
    { "name": "health", "method": "GET", "path": "/health" }
  ],
  "secrets": {
    "API_TOKEN": { "fromEnv": "RELINK_API_TOKEN" }
  },
  "verification": {
    "requireBuild": true,
    "requireTests": true,
    "requireRuntimeProbes": true
  },
  "outputs": {
    "report": "relink-report.md",
    "summary": "relink-summary.json",
    "evidence": "relink-evidence.json",
    "artifactsDir": "relink-artifacts"
  },
  "timeoutMs": 120000
}
```

```bash
bun run src/cli.ts --config relink.config.json --fail-on-regression --fail-on-unverified
```

Validation fails before any worktree/container starts for unknown fields, unsafe refs, path
traversal, shell interpreter commands, unsafe/reserved env names, invalid probes/limits/images,
undefined secret references, or a referenced secret missing from the host environment. Plaintext
secret values are never written to config snapshots, logs, reports or evidence; resolved values
are injected only into the runtime service/probe request and redacted from captured output.

Secrets may be referenced as `${secret:NAME}` in `runtime.env`, `runtime.dependencies[*].env`,
`commands.env`, probe headers/paths/bodies; resolved values are injected only at execution and
redacted from logs/evidence/reports. Dependency ports are addressable with
`${dependency:NAME.port}` / `${dependency:NAME.url}` and are also exposed as
`RELINK_DEPENDENCY_<NAME>_PORT`.

Git submodules declared in `.gitmodules` are initialized inside each temporary worktree (host git,
with a recorded `setupDiagnostics` entry). Multi-module Maven dependencies are diffed from all POMs
and properties in addition to `mvn dependency:tree`; if the tree command cannot resolve a candidate
POM, Relink records a diagnostic and continues with manifest-level discovery instead of crashing.

`execution.mode` defaults to `docker`. **Local execution requires an explicit opt-in** via
`execution.mode: "local"` or `--executor local`; it runs project scripts on the host with an
allowlisted environment and must only be used with trusted repositories/dev machines.

#### Per-service / monorepo config

A top-level `services` array replaces single-project fields. Shared fields are `repo`, `base`,
`candidate`, `remediated`, `execution`, `secrets`, `timeoutMs` and `outputs`; each service defines
`name`, `project`, and per-service `ecosystem`, `commands` (including `setup`), `runtime` (including
`port`/`readyPath`/`probes`), `probes`, language settings and `verification`.

```json
{
  "version": 1,
  "repo": ".",
  "base": "origin/main",
  "candidate": "HEAD",
  "execution": { "mode": "docker", "network": "none" },
  "outputs": {
    "report": "out/report.md",
    "summary": "out/summary.json",
    "evidence": "out/evidence.json",
    "artifactsDir": "out/artifacts"
  },
  "services": [
    {
      "name": "web",
      "project": "apps/web",
      "ecosystem": "node",
      "commands": { "install": ["npm", "ci"], "test": ["npm", "test"] },
      "runtime": { "command": ["node", "server.js"], "readyPath": "/health", "port": 4100 },
      "probes": [{ "name": "health", "method": "GET", "path": "/health" }]
    },
    {
      "name": "api",
      "project": "apps/api",
      "ecosystem": "python",
      "commands": { "install": [], "test": ["python3", "-m", "pytest", "-q"] },
      "runtime": { "command": ["python3", "app.py"], "readyPath": "/health", "port": 4101 }
    }
  ]
}
```

Outputs are suffixed per service (`report.web.md`, `evidence.api.json`, artifacts under
`out/artifacts/<service>/`). `--out`, `--json`, `--evidence`, `--artifacts`, `--project` and
`--ecosystem` CLI overrides are rejected with `services` to avoid ambiguous overwrites.

### CLI flags

```bash
bun run src/cli.ts \
  --repo . --project . --base origin/main --candidate HEAD \
  --out relink-report.md --json relink-summary.json --evidence relink-evidence.json \
  --fail-on-regression --fail-on-unverified
```

| Flag | Purpose |
| --- | --- |
| `--config <path>` | Explicit JSON config (schema version 1) |
| `--repo`, `--project` | Repository root and project path inside the repo |
| `--ecosystem` | `auto`, `java-spring`, `node` or `python` |
| `--base`, `--candidate`, `--remediated` | Git refs to compare |
| `--out`, `--json`, `--evidence`, `--artifacts` | Output and artifact paths |
| `--module`, `--test-filter`, `--no-linkage`, `--remediate` | Maven/Spring options |
| `--executor <docker\|local>` | Execution mode; `docker` default, `local` explicit unsandboxed opt-in |
| `--network <none\|registry>` | Docker network mode override; `none` default, `registry` explicit bridge opt-in |
| `--history-dir <path>` | Directory of prior evidence JSON for historical context |
| `--discover` | Print deterministic repository profile, generated config, plan and blockers; does not execute |
| `--config-out <path>` | With `--discover`, write the generated config JSON to this path |
| `--auto-config` | Discover and verify with generated config (requires explicit `--base`/`--candidate`) |
| `--ignore-discovery-blockers` | With `--auto-config`, run despite discovery blockers (strict gates still apply) |
| `--smoke` | Cheap candidate-only install/build/start/readiness/one-probe preflight (not full verification) |
| `--ai-config` | Opt-in AI config proposal/repair; requires `--auto-config` or `--smoke` |
| `--ai-endpoint <url>` | OpenAI-compatible chat-completions endpoint (or `RELINK_AI_ENDPOINT`) |
| `--ai-model <name>` | AI model name (or `RELINK_AI_MODEL`; default `gpt-4o-mini`) |
| `--ai-log <path>` | Write `relink.ai-audit.v1` planning audit JSON (requires `--ai-config`) |
| `--fail-on-regression` | Exit 1 when candidate-only regressions are found |
| `--fail-on-unverified` | Exit 1 unless policy decision is `VERIFIED` |
| `--demo` | Explicit demo: ephemeral Java SnakeYAML fixture (not a hidden fallback) |
| `--help`, `-h` | Usage |

### Semantic probe assertions

Probes can declare assertions instead of relying only on status or a raw body hash:

```json
{
  "name": "get-account",
  "method": "GET",
  "path": "/api/accounts/123",
  "repeat": 3,
  "maxLatencyDeltaMs": 250,
  "normalize": {
    "jsonPaths": ["$.requestId", "$.serverTime"],
    "regex": [{ "pattern": "generated-[0-9]+", "replacement": "generated-X" }]
  },
  "assertions": [
    { "type": "status", "equals": 200 },
    { "type": "json-path", "path": "$.status", "equals": "ACTIVE" },
    { "type": "json-path", "path": "$.balance", "valueType": "number" },
    { "type": "json-path", "path": "$.items[0].id", "exists": true }
  ]
}
```

- `assertions` supports `status` and `json-path` assertions (`equals`, `notEquals`, `valueType`,
  `exists`; JSON paths are `$`, `$.field`, bracket keys and array indexes).
- `normalize` removes volatile JSON paths and applies regex replacements before the optional
  `compareBody` SHA-256 comparison. Raw and normalized hashes are both recorded.
- `repeat` executes a probe up to 20 times; responses are recorded per attempt and status, assertion
  or body inconsistency across attempts fails the probe.
- `latency` statistics (`min`, `max`, `mean`, `median`, `p95`, sample count) are recorded in evidence
  and the report. `maxLatencyDeltaMs` turns a median candidate latency increase over baseline into
  a probe regression.
- Assertion results are recorded in evidence JSON and rendered in the Markdown report's **Probe
  assertion details** table. Known configured secrets are redacted from assertion values.

Semantic assertions apply to configured/staged runtime probes (Node, Python, Gradle and Java Maven
with `runtime.command`). The legacy Maven auto-boot fallback still evaluates route-derived probes
using status and optional body hashes only.

### Historical evidence context

Set `historyDir` in `relink.config.json` to a directory of previous `relink.evidence.v1` JSON files
(or pass `--history-dir`). Relink:

- filters prior runs to the same repository root and project subpath;
- aggregates prior probe pass/failure/regression counts, dependency changes and regression history;
- merges prior `relink.behavior-graph.v1` entities/relations;
- executes historically regressed/failing probes first;
- adds history-informed recommendations and recurrence warnings to evidence, summary and Markdown
  reports without changing deterministic verification decisions.

```json
{
  "version": 1,
  "repo": ".",
  "historyDir": "relink-history",
  "base": "origin/main",
  "candidate": "HEAD"
}
```

Point `outputs.evidence` at that directory (or copy evidence files there) to accumulate history
between runs. History is local JSON evidence; no graph database is required. Private customer
evidence must remain isolated per tenant.

### Demo fixture

The demo creates an ephemeral Git repository from `java-service/` with a SnakeYAML regression:
Maven tests pass on all refs while `POST /api/invoices/export-yaml` returns 200 → 500
(`NoSuchMethodError`) → 200 on the candidate/remediated refs.

```bash
# Fast local fixture run (explicitly dev-only execution):
bun run src/cli.ts --demo --executor local \
  --out /tmp/relink-demo.md --json /tmp/relink-demo.json \
  --evidence /tmp/relink-demo-evidence.json --fail-on-regression
```

Without `--executor local`, the demo uses Docker; Maven needs registry access for a fresh cache, so
create a config with `execution.network: "registry"` (or a pre-warmed cache) when running it in a
sandbox.

## Result semantics

Every check has one of `PASS`, `FAIL`, `UNKNOWN` or `UNVERIFIED`. Overall policy:

- **`VERIFIED`** — required build/tests/runtime probes executed and no candidate-only regression or
  pre-existing/unknown blocker was found.
- **`REGRESSION`** — a candidate-only regression was detected (build, failure identity in existing
  tests, runtime probe status/body, or service startup).
- **`INCONCLUSIVE`** — verification ran but pre-existing failures, ambiguous behavior changes or
  unknowns prevent a clean conclusion.
- **`UNVERIFIED`** — required verification coverage was missing or could not be executed.

Each result also carries structured classifications: `PRE_EXISTING_FAILURE`, `CANDIDATE_REGRESSION`,
`ENVIRONMENT_FAILURE`, `TOOL_FAILURE`, `TEST_INSTABILITY`, `SECURITY_UNRESOLVED` and `UNVERIFIED`.
A passing build or test suite without runtime probes is **not** a verified behavior pass.
Pre-existing baseline failures are recorded separately and never blamed on the candidate.

## Validation results

### Automated checks

| Check | Result |
| --- | --- |
| `bun run typecheck` | Pass |
| `bun run test` | **95 pass, 0 skip, 0 fail**; 651 `expect()` calls across 12 files; ~144s (with Docker sandbox images built) |
| `bun run build:npm` | Pass; bundled `dist/cli.js` (`0.54 MB`) |
| `npm pack --dry-run` | Pass; 6 files, 142.1 kB tarball |
| `mvn -q -f maven-plugin/pom.xml package -DskipTests` | Pass |
| Hosted GitHub CI (`.github/workflows/ci.yml`) | Pass; tests, build, npm pack and Maven plugin build on Ubuntu |
| Hosted ReLink Action workflow (`workflow_dispatch`) | Pass; tests `1/1` passed on both refs, policy `UNVERIFIED` without configured runtime probes, report/evidence artifacts uploaded |
| Maven plugin end-to-end | Pass; `relink:0.1.0:verify` ran the CLI against `java-service` and wrote reports |
| Fresh clone verification | Pass; `bun install`, `bun run demo` produced the expected `REGRESSION` (`200 → 500 → 200`) |

The test files cover config/validation, state transitions, policy/classification, evidence and
behavior graph, probe derivation, semantic assertions, response normalization, repeated probes,
latency comparisons, secrets/redaction, monorepo services, submodule preparation, Docker
isolation/timeout/cleanup, deterministic discovery/auto-config, smoke preflight, opt-in AI config
planning/repair, and controlled regression fixtures.

### Controlled regression fixtures

| Fixture | Result |
| --- | --- |
| Node/TypeScript runtime regression | Existing tests pass on both refs; candidate HTTP endpoint returns `500` vs baseline `200`; policy `REGRESSION` |
| Python Flask runtime regression | Existing tests pass on both refs in Docker; candidate endpoint returns `500` vs baseline `200`; policy `REGRESSION` |
| Java/Spring Maven SnakeYAML | Maven tests pass on both refs; `POST /api/invoices/export-yaml` returns `200 → 500 → 200` for baseline/candidate/remediated; policy `REGRESSION` |
| Java/Spring Gradle runtime fixture | Candidate endpoint returns `500` vs baseline `200`; policy `REGRESSION` in Docker |
| Pre-existing failure fixture | Failures present on baseline and candidate are classified as `PRE_EXISTING_FAILURE` / `INCONCLUSIVE`, not attributed to the candidate |
| Docker isolation/cleanup fixture | Host secrets/files are unavailable inside the container; default network denies egress; timeouts remove containers; worktrees are cleaned up; logs are secret-redacted |
| Semantic assertion / repeated-probe fixture | JSON-path assertions pass on baseline and fail on candidate while HTTP status remains `200`; `repeat: 3` records latency stats/samples and normalization removes dynamic fields |
| Historical evidence fixture | Prior regression/probe/graph evidence is loaded, merged, used to prioritize risky probes, and produces recurrence recommendations |
| Deterministic discovery / auto-config fixture | Node workspace, FastAPI and Spring Boot profiles generate valid configs with runtime/probes; external services and env blockers are reported honestly; generated Node config runs live probes and catches a candidate-only `500` regression |
| Smoke preflight fixture | Candidate-only install/start/readiness and one health probe pass or fail; missing runtime/probes returns `BLOCKED`; worktree is cleaned up on all paths |
| AI config planning / repair fixture | Mock OpenAI-compatible endpoint returns proposals; forbidden assertions/expectedStatus/normalization/secret refs are rejected and retried; accepted local smoke runs a live HTTP probe; CLI writes `relink.ai-audit.v1` without API keys; repaired smoke succeeds |

### Real dependency PR validation

| Public PR | Stack | Result | Runtime evidence |
| --- | --- | --- | --- |
| `nestjs/typescript-starter#397` — Vite lockfile upgrade | Node/TS | `VERIFIED` | `GET /` `200 / 200` with body comparison; ~20.6s |
| `render-examples/render-workflows-examples-python#47` — FastAPI `0.165.0 → 0.165.2` | Python | `VERIFIED` | `GET /healthz` `200 / 200`; `GET /jobs/not-a-run` expected `404 / 404`; ~12.5s |
| `aradovanJava/thermohub-cra-demo#11` — Spring Boot parent `4.1.2 → 4.2.0` | Java/Spring | `VERIFIED` | `GET /actuator/health` `200 / 200`; authenticated `GET /api/devices` `200 / 200` with equal body SHA-256; Maven module tests `3/3` passed on both refs; ~70s |

A separate 16-PR Dependabot benchmark across Node, Python and Java produced **7 `VERIFIED`, 2
`REGRESSION`, 7 `INCONCLUSIVE` and 0 tool errors** after pipeline hardening; dependency changes
were detected in **16/16** runs. That benchmark used library/broken-baseline repositories with no
configured runtime service, so it produced **0 live runtime probes**; average runtime was 103.8s
(median 68.5s, max 363s). The three application PRs above are the live-probe validation.

### P1 real-world application benchmark

A separate P1 benchmark ran **21 additional public application repositories** with generic
auto-configuration (automatic project discovery, ecosystem detection, dependency install
heuristics and same-commit baseline/candidate refs; no repository-specific source edits or
per-repository code fixes) across Node/TypeScript, Python and Java/Spring.

| Metric | Result |
| --- | --- |
| Repositories attempted | 21 |
| Decision: `VERIFIED` | **10** |
| Decision: `INCONCLUSIVE` | 6 |
| Decision: `BLOCKED` by discovery preflight | 5 |
| Decision: `UNVERIFIED` / `TIMEOUT` | 0 |
| Build coverage achieved | 16 / 21 |
| Runtime-probe coverage achieved | 12 / 21 |
| Test coverage achieved | 9 / 21 |
| Probe records (baseline + candidate, all outcomes) | 112 |
| Same-commit false `REGRESSION` signals | 0 |
| `VERIFIED` without runtime probes | 0 |

`VERIFIED` repositories: `express-example`, `express-typescript`, `flask-by-example`,
`gs-rest-service`, `gs-serving-web-content`, `gs-spring-boot`, `gs-uploading-files`, `microblog`,
`spring-petclinic`, `spring-petclinic-rest`.

The rerun improved from 1 to 10 `VERIFIED` repositories after these generic changes:
auto-provisioning PostgreSQL for detected/runtime-required services (with throwaway local
credentials inside the sandbox), hardcoded Node port detection, Python version/image selection
(3.9 / 3.12 / 3.14), Flask/FastAPI route-prefix discovery and auth-route filtering, Java Spring
`server.servlet.context-path` probe prefixing, skipping the `git-commit-id` Maven plugin in Docker
worktrees, and exposing user-local Python console scripts on the sandbox `PATH`.

Remaining `INCONCLUSIVE` repositories are honest application/environment failures:
`fastapi-crud-sync` (pre-existing `anyio`/Starlette incompatibility in the old test stack),
`flask-realworld-example-app` (legacy Flask-SQLAlchemy incompatible with unpinned Flask),
`full-stack-fastapi-postgresql` and `full-stack-fastapi-template` (runtime requires a built
frontend directory and template environment), `node-express-realworld-example-app` (pre-existing
test failures), `spring-boot-realworld-example-app` (old Gradle plugin incompatible with the
sandbox Gradle version).
`BLOCKED` repositories: `gs-accessing-data-jpa` and `gs-scheduling-tasks` (no safe HTTP probes),
`nestjs-realworld-example-app` (MySQL unsupported), `node-express-mongoose` (MongoDB unsupported),
`template-nodejs` (no safe HTTP probes).

Real-repository outcomes depend on the configured service command, readiness check and probes.
The fixture suite is the primary source of truth; absent coverage is reported as `UNVERIFIED`, not
claimed as safe.

## Evidence outputs

- **Markdown report** — decision, coverage, execution matrix, dependency changes, probe comparison
  and assertion details, regressions, pre-existing failures, Java route coverage, remediation
  suggestions, limitations, versions and commands.
- **Summary JSON** (`relink.summary.v2`) — machine-readable policy/regressions/probes/refs.
- **Evidence JSON** (`relink.evidence.v1`) — run/commit/config/execution environment metadata,
  commands with exit code/timing/hashes/log references, tests, probes with assertion results,
  repeated samples and latency distributions, runtime lifecycle stages, route evidence,
  historical context (`relink.history.v1`), limitations, policy and a typed
  `relink.behavior-graph.v1`.
- **Command logs** — under `<artifactsDir>/<runId>/logs/`; secrets redacted; response bodies are
  not stored (status/body hash/byte count only). Configured semantic assertion actual values are
  recorded in evidence JSON (known secrets redacted).

If orchestration fails, worktrees/containers are cleaned up, a `relink.failure.v1` record is written
and persisted logs are preserved.

## CI wrappers

### GitHub Action

`action/action.yml` is a composite Action that installs dependencies, runs ReLink on the PR refs,
uploads report/summary/evidence and optionally posts/updates a PR comment. Example:

```yaml
permissions:
  contents: read
  pull-requests: write
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with: { fetch-depth: 0 }
      - uses: Aparajith24/ReLink/action@main
        with:
          config: relink.config.json   # optional; supplies project, commands, runtime, probes
          project: .
          base: ${{ github.event.pull_request.base.sha }}
          candidate: ${{ github.event.pull_request.head.sha }}
          fail-on-regression: "true"
          fail-on-unverified: "true"
          network: none
```

The workflow in `.github/workflows/relink-verify.yml` triggers on dependency manifests/lockfiles.
It sets `fail-on-unverified: "false"` for the bundled fixture because that project does not
declare runtime probes; set it to `"true"` in your own workflow for a strict gate. Requirements:
`fetch-depth: 0`, a project toolchain/creds in the runner, and `pull-requests: write` for comments
(skipped for fork PRs where the token is read-only). The action installs Bun (default `1.4.4`),
Java 21, Node 22 and Python 3. With the default `executor: docker`, the action builds the
sandbox images before verification; use `network: registry` (explicit opt-in) when package
downloads are required, or `executor: local` for trusted runner-only execution.

### Maven plugin

```bash
mvn -f maven-plugin/pom.xml install
mvn com.relink:relink-maven-plugin:0.1.0:verify \
  -Drelink.config=relink.config.json \
  -Drelink.executor=docker -Drelink.network=registry \
  -Drelink.failOnRegression=true
# Or direct flags: -Drelink.base=origin/main -Drelink.candidate=HEAD
```

The plugin invokes `npx --yes relink-cli` by default (override `-Drelink.command=...`) and writes
`target/relink-report.md`, `target/relink-summary.json` and `target/relink-evidence.json` (or the
`relink.evidence` override); optional
parameters include `relink.config`, `relink.base`, `relink.candidate`, `relink.project`,
`relink.ecosystem`, `relink.executor`, `relink.network`, `relink.evidence`,
`relink.failOnRegression` and `relink.failOnUnverified`. The npm
package name is `relink-cli` because `relink` is already claimed on the public registry; publishing
has not been performed and registry availability must be rechecked before publish.

### npm packaging

```bash
bun run build:npm
npm pack
npm i -g ./relink-cli-*.tgz
relink --help
```

Node 18+ is required for the bundled CLI.

## Fixture hooks and framework testing

- **`commands.setup`** runs a fixture/setup command on every ref worktree before build/test
  (Node, Python, Java Maven and Java Gradle). Use it for generated fixtures/DB bootstrap scripts.
- **`runtime.env`** supports explicit env values and `${secret:NAME}` references mapped in
  `secrets` to host env vars. `runtime.port`/`portEnv`/`readyPath`/timeouts are per service.
- **Probes** can be configured explicitly or derived from tests/routes/OpenAPI. Body-bearing probes
  (POST/PUT/PATCH/DELETE) must be configured explicitly; auto-derived probes are GET/HEAD only and
  skip templated paths (`:id`, `{id}`, `<id>`, `*`).
- Controlled fixtures in `test/` cover Node/TS runtime regression, Python stdlib + Flask runtime
  regression, Java SnakeYAML Maven regression, Java Gradle runtime regression, pre-existing
  failure attribution, multi-service monorepo, Docker network/secret/host isolation, timeout kill
  and cleanup.

## Security and current limitations

**The default Docker executor is a meaningful isolation boundary, not a production-grade
multi-tenant security boundary.** Docker daemon access remains a host privilege; no Kubernetes,
seccomp custom profiles, gVisor/Firecracker, audit storage encryption or untrusted multi-tenant
service is implemented.

- `execution.network: "registry"` uses a normal Docker bridge (internet access); it is not a
  registry allowlist. Default `network: "none"` blocks outbound network; configure a pre-warmed
  cache or an allowlisting proxy for offline/locked-down builds.
- Local mode (`--executor local`) runs project scripts directly on the host with an allowlisted
  environment; it is an explicit dev-only opt-in and is not sandboxed.
- Mounted worktrees are writable; build scripts can modify files inside their own worktree and
  consume CPU/memory up to configured limits.
- Git ref resolution/worktree management runs host `git` commands; project build/test/runtime
  commands run in the selected execution environment.
- Java `jar`/`javap` and ASM bytecode indexing run on the host against artifacts produced in
  containers (they parse data rather than executing project code, but they are not sandboxed).
- Secrets are redacted from logs/evidence, but command logs and artifacts may still contain
  sensitive project output; treat evidence as customer data.
- Not supported yet: React/Playwright browser flows, React Native/Flutter, deep FastAPI/Django
  model support, Gradle resolved-dependency/bytecode-linkage depth, real Spring Boot DB/auth
  fixture orchestration, and lockfile transitive diffs.
- The GitHub Action, contributor CI and Maven plugin have been exercised in hosted/end-to-end
  runs. The bundled fixture workflow accepts `UNVERIFIED` when no runtime probes are configured;
  configure `runtime.command` and probes (or a `config` path) for strict verification gates.
  Fork PR comments are skipped when the token is read-only; use a trusted token or local reviewer
  workflow for comment updates on forks.
- Maven runtime commands configured via `runtime.command` use the staged lifecycle; without one,
  Maven falls back to legacy auto-detected JVM boot and does not record the same stage model.
- Maven deep verification uses configured `commands.build`/`commands.test` when supplied, otherwise
  `mvn test`; `commands.env` is passed to Maven/setup commands and a local `mvnw` wrapper is detected.
  Deep Java analysis still runs host-side `jar`/`javap`/ASM helpers against container artifacts.

## Contributing and license

Contributions are welcome. Open an issue for substantial design changes; keep changes focused and
add tests for behavior changes.

### Repository layout

- `src/cli.ts` — CLI argument parsing, demo mode and output paths.
- `src/core/` — language-neutral config validation, run lifecycle, policy, plans, evidence,
  reporting, redaction, local/Docker execution and runtime probes.
- `src/adapters/` — Node/TypeScript, Python, Java Maven/Spring and Java Gradle adapters.
- `src/verification-engine.ts`, `maven-adapter.ts`, `spring-graph.ts`, `java-source-analyzer.ts`,
  `jacoco.ts`, `request-derivation.ts`, `test-generator.ts`, `bytecode-index.ts` — deep Java/Spring
  static analysis and legacy Maven verification engine.
- `test/` — automated unit, integration and Docker fixtures.
- `java-service/` — controlled Maven SnakeYAML regression fixture.
- `action/`, `.github/workflows/`, `maven-plugin/` — CI wrappers.
- `tools/bytecode-indexer/` — ASM helper invoked for Java bytecode indexing.
- `docker/` — sandbox images for Node, Python (3.9/3.12/3.14) and Java, plus the local Postgres bootstrap script.

### Contributor checks

```bash
bun install
bun run typecheck       # TypeScript strict check
bun run test:unit       # fast tests (no Docker containers required)
bun run test            # full suite including Docker fixtures when available
bun run check           # typecheck + full suite
bun run build:npm       # bundled CLI in dist/cli.js
bun run docker:build    # build the five sandbox images
mvn -q -f maven-plugin/pom.xml package -DskipTests
```

Docker fixtures skip when Docker or the sandbox images are unavailable; run `bun run docker:build`
first for full coverage. Add a controlled regression fixture whenever changing probe derivation,
dependency parsing, execution isolation or failure classification.

Sign off commits with `git commit -s` under the Developer Certificate of Origin
(https://developercertificate.org/); no CLA is required. By contributing you agree your
contributions are licensed under Apache-2.0. Do not submit code copied from incompatible licenses
or employer-owned work without permission.

Report security issues privately via GitHub security advisories:
https://github.com/Aparajith24/ReLink/security/advisories/new — do not open public issues for
vulnerabilities. Include affected commit/version, reproduction and impact; redact secrets/logs.

**License:** Apache License 2.0 — see `LICENSE` and `NOTICE`.

### Third-party notices

ReLink's own source is licensed under Apache-2.0. Third-party components (not vendored) used by
manifests/tools/tests include: TypeScript (Apache-2.0), `@types/node` and `undici-types` (MIT), ASM
9.7.1 (BSD-3-Clause, resolved via Maven for bytecode indexing), Jackson/SnakeYAML (Apache-2.0),
JUnit Jupiter (EPL-2.0), Maven plugins/base libraries (Apache-2.0), and Docker base images
(`node:22-bookworm-slim`, `python:3.12-slim`, `maven:3.9-eclipse-temurin-21`, Gradle 8.10.2)
under their upstream licenses. GitHub Actions and external benchmark repositories keep their own
licenses. When distributing a binary/container bundle, regenerate notices for the exact shipped
versions and include upstream license texts. ReLink is an independent project and is not
affiliated with or endorsed by any scanner, AI coding assistant, cloud provider or employer
mentioned in its documentation.
