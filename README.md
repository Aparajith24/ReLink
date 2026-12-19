# ReLink

ReLink independently verifies software changes. It runs a **baseline** Git ref and a **candidate**
ref (plus an optional remediated ref) in isolated worktrees/containers, executes builds, tests and
HTTP probes, then reports exactly what passed, failed, was inconclusive or could not be verified.

It is **not** a vulnerability scanner and does not auto-merge. Its first product is a
**Verified Upgrade Check** for dependency-upgrade PRs from Dependabot, Renovate, Snyk or manual
changes.

## What exists now

- Explicit validated JSON configuration (refs, commands, probes, runtime, limits, secrets,
  per-service multi-project config).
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
- Structured evidence (`relink.evidence.v1`), summary JSON (`relink.summary.v2`), Markdown report,
  hashed command logs, failure record (`relink.failure.v1`) and a typed
  `relink.behavior-graph.v1` projection.
- GitHub composite Action, Maven plugin wrapper and a CLI (`relink`) with explicit `--demo`.
- Automated tests covering config, state/policy, evidence, probes, secrets, monorepo services,
  Docker isolation/cleanup, and controlled Node/Python/Flask/Java Maven/Java Gradle fixtures.

### Currently supported stacks

| Stack | Build / test | Dependency diff | Probes / runtime | Scope and honest gaps |
| --- | --- | --- | --- | --- |
| **JavaScript / TypeScript** | npm/pnpm/yarn/bun install detection, configured build/test, `node --check` fallback, Jest/Vitest/Mocha/node:test output parsing | `package.json` dependency sections (no lockfile transitive diff yet) | Configured + derived GET/HEAD probes from Express/Fastify-style route calls, Nest `@Get`/`@Head`, Next route handlers, OpenAPI/Swagger JSON/YAML (simple YAML subset), test requests; runtime HTTP comparison | No React/Playwright/browser, React Native, Electron or lockfile graph diff; Node services only |
| **Python** | Configured build/test, `python3 -m compileall`, pytest/unittest auto-discovery/output parsing | `requirements*.txt` and basic `pyproject.toml` (no lockfile resolver) | Configured + derived GET/HEAD probes from Flask/FastAPI decorators, Flask `route(methods=...)`, Django `path()`/`url()` (template-free), OpenAPI, test client requests; runtime HTTP comparison | Explicit `commands.install` required for dependencies; no automatic venv creation; no deep FastAPI/Django fixture/model support yet |
| **Java / Spring (Maven)** | `mvn test` / `test-compile`, Surefire XML, JaCoCo, narrow generated JUnit probe/regression tests | Maven dependency tree diff, JAR/bytecode linkage (ASM + `javap`), parent-bump remediation experiments | Spring MVC route → controller/service graph, test-derived requests, live HTTP probes; source route discovery for `HttpServer` fixtures | Maven only (no Kotlin source/WebFlux/Testcontainers fixture startup); analysis helpers (`jar`/`javap`/ASM) still run on host artifacts; Gradle deep linkage not covered |
| **Java / Spring (Gradle)** | Gradle `classes/testClasses` and `test` with JUnit XML parsing (configured commands override) | Direct manifest dependency-line diff (`implementation`, `api`, `compileOnly`, `runtimeOnly`, test configurations) | Configured + source-derived GET/HEAD probes; runtime HTTP comparison | Manifest-line diff only (no resolved dependency graph), no bytecode/JAR linkage; Gradle projects without `pom.xml` are dispatched to this lightweight adapter |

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
    "startupTimeoutMs": 30000,
    "probeTimeoutMs": 10000,
    "env": { "API_TOKEN": "${secret:API_TOKEN}" }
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

A passing build or test suite without runtime probes is **not** a verified behavior pass.
Pre-existing baseline failures are recorded separately and never blamed on the candidate.

## Evidence outputs

- **Markdown report** — decision, coverage, execution matrix, dependency changes, probe comparison,
  regressions, pre-existing failures, Java route coverage, remediation suggestions, limitations,
  versions and commands.
- **Summary JSON** (`relink.summary.v2`) — machine-readable policy/regressions/probes/refs.
- **Evidence JSON** (`relink.evidence.v1`) — run/commit/config/execution environment metadata,
  commands with exit code/timing/hashes/log references, tests, probes, route evidence, limitations,
  policy and a typed `relink.behavior-graph.v1`.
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
  -Drelink.base=origin/main -Drelink.candidate=HEAD \
  -Drelink.failOnRegression=true
```

The plugin invokes `npx --yes relink-cli` by default (override `-Drelink.command=...`) and writes
`target/relink-report.md`, `target/relink-summary.json` and `target/relink-evidence.json`. The npm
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
- Not implemented yet: finding ingestion (Snyk/Dependabot/Renovate/OSV), GitHub App, hosted
  evidence store/graph, RBAC/SSO, AI remediation, automatic PR generation, cross-run history,
  React/Playwright browser flows, React Native/Flutter, deep FastAPI/Django model support, Gradle
  resolved-dependency/bytecode-linkage depth, and real Spring Boot DB/auth fixture orchestration.
- The GitHub Action/Maven plugin have not been exercised in a live hosted CI environment as part
  of this repository's tests.

## Future roadmap

1. **Phase 2 — Ingestion/orchestration:** GitHub App, Dependabot/Renovate PR detection,
   Snyk/OSV findings, queue/Postgres, minimal API, RBAC/audit.
2. **Phase 3 — Bounded AI remediation:** isolated worktree agent proposals with tool allowlists,
   budgets and plan approval; deterministic ReLink verification remains the judge; no auto-merge.
3. **Phase 4 — Evidence platform:** managed workers, cross-repository Software Behaviour Evidence
   Graph, historical regression intelligence, team policies/approvals, SSO/RBAC/audit, analytics.
4. **Phase 5 — GitHub integration:** evidence-backed checks and PRs requiring human approval,
   re-verification on push, audit export.
5. **Deeper stack support:** React/Playwright `ui-e2e`, Gradle resolved graph/bytecode linkage,
   richer FastAPI/Django/Spring Boot fixture orchestration, lockfile transitive diffs.

## Contributing and license

Contributions are welcome. Open an issue for substantial design changes; keep changes focused and
add tests for behavior changes. Run `bun run test`, `bun run build:npm`, and Maven plugin/fixture
checks for Maven-related changes. Sign off commits with `git commit -s` under the Developer
Certificate of Origin (https://developercertificate.org/); no CLA is required. By contributing you
agree your contributions are licensed under Apache-2.0. Do not submit code copied from
incompatible licenses or employer-owned work without permission.

Report security issues privately via GitHub security advisories:
https://github.com/Aparajith24/ReLink/security/advisories/new — do not open public issues for
vulnerabilities. Include affected commit/version, reproduction and impact; redact secrets/logs.

**License:** Apache License 2.0 — see `LICENSE` and `NOTICE`.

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
