# ReLink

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
- GitHub composite Action, Maven plugin wrapper and a CLI (`relink`) with explicit `--demo`.
- Automated tests covering config, state/policy, evidence, probes, secrets, monorepo services,
  Docker isolation/cleanup, and controlled Node/Python/Flask/Java Maven/Java Gradle fixtures.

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

- `relink-sandbox-node:0.1.0` (Node 22, npm/corepack, git, curl)
- `relink-sandbox-python:0.1.0` (Python 3.12, pytest, Flask, FastAPI, Uvicorn, git, curl)
- `relink-sandbox-java:0.1.0` (JDK 21, Maven 3.9, Gradle 8.10.2, git, curl)

Java/Spring Maven/Gradle verification uses these images by default. Custom images can be selected
with `execution.image`; they must provide the ecosystem toolchain and `curl` for HTTP probes.

### Development checks

```bash
bun install
bun run test          # unit/integration tests; Docker tests skip if daemon/images unavailable
bun run build:npm
```

`bun run test` runs Docker tests when Docker and the three sandbox images are present. The suite
currently covers config/validation, state transitions, classification/policy, evidence/graph,
probe derivation, secrets/redaction, monorepo services, Docker isolation/timeout/cleanup and
controlled Node/Python/Flask/Java Maven/Java Gradle regression fixtures.

## Running ReLink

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
| `--fail-on-regression` | Exit 1 when candidate-only regressions are found |
| `--fail-on-unverified` | Exit 1 unless policy decision is `VERIFIED` |
| `--demo` | Explicit demo: ephemeral Java SnakeYAML fixture (not a hidden fallback) |
| `--help`, `-h` | Usage |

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
| `bun run test` | **60 pass, 0 fail**; 407 `expect()` calls across 8 files; ~145s with Docker fixtures |
| `bun run build:npm` | Pass; bundled `dist/cli.js` |
| `npm pack --dry-run` | Pass; 6 files, 101.3 kB tarball |
| `mvn -q -f maven-plugin/pom.xml package -DskipTests` | Pass |

The test files cover config/validation, state transitions, policy/classification, evidence and
behavior graph, probe derivation, secrets/redaction, monorepo services, submodule preparation,
Docker isolation/timeout/cleanup, and controlled regression fixtures.

### Controlled regression fixtures

| Fixture | Result |
| --- | --- |
| Node/TypeScript runtime regression | Existing tests pass on both refs; candidate HTTP endpoint returns `500` vs baseline `200`; policy `REGRESSION` |
| Python Flask runtime regression | Existing tests pass on both refs in Docker; candidate endpoint returns `500` vs baseline `200`; policy `REGRESSION` |
| Java/Spring Maven SnakeYAML | Maven tests pass on both refs; `POST /api/invoices/export-yaml` returns `200 → 500 → 200` for baseline/candidate/remediated; policy `REGRESSION` |
| Java/Spring Gradle runtime fixture | Candidate endpoint returns `500` vs baseline `200`; policy `REGRESSION` in Docker |
| Pre-existing failure fixture | Failures present on baseline and candidate are classified as `PRE_EXISTING_FAILURE` / `INCONCLUSIVE`, not attributed to the candidate |
| Docker isolation/cleanup fixture | Host secrets/files are unavailable inside the container; default network denies egress; timeouts remove containers; worktrees are cleaned up; logs are secret-redacted |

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

Real-repository outcomes depend on the configured service command, readiness check and probes.
The fixture suite is the primary source of truth; absent coverage is reported as `UNVERIFIED`, not
claimed as safe.

## Evidence outputs

- **Markdown report** — decision, coverage, execution matrix, dependency changes, probe comparison,
  regressions, pre-existing failures, Java route coverage, remediation suggestions, limitations,
  versions and commands.
- **Summary JSON** (`relink.summary.v2`) — machine-readable policy/regressions/probes/refs.
- **Evidence JSON** (`relink.evidence.v1`) — run/commit/config/execution environment metadata,
  commands with exit code/timing/hashes/log references, tests, probes, runtime lifecycle stages,
  route evidence, limitations, policy and a typed `relink.behavior-graph.v1`.
- **Command logs** — under `<artifactsDir>/<runId>/logs/`; secrets redacted; response bodies are
  not stored (status/body hash/byte count only).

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
      - uses: actions/checkout@v4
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
Requirements: `fetch-depth: 0`, a project toolchain/creds in the runner, and `pull-requests: write`
for comments. The action installs Bun (default `1.4.4`), Java 21, Node 22 and Python 3. With the
default `executor: docker`, the action builds the three sandbox images before verification; use
`network: registry` (explicit opt-in) when package downloads are required, or `executor: local` for
trusted runner-only execution.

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
- The GitHub Action/Maven plugin have not been exercised in a live hosted CI environment as part
  of this repository's tests. Both support an explicit config path so project runtime commands,
  readiness checks, probes and secret references are used instead of auto-detected defaults.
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
- `docker/` — sandbox images for Node, Python and Java.

### Contributor checks

```bash
bun install
bun run typecheck       # TypeScript strict check
bun run test:unit       # fast tests (no Docker containers required)
bun run test            # full suite including Docker fixtures when available
bun run check           # typecheck + full suite
bun run build:npm       # bundled CLI in dist/cli.js
bun run docker:build    # build the three sandbox images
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
