# Configuration and usage

## Requirements

- Node.js 18+ (20/22 recommended), Bun 1.4+, Git.
- Java 21+, Maven 3.9+ for the bundled demo fixture.
- Docker daemon for the default sandbox execution mode.

Build the sandbox images once:

```bash
bun install
bun run docker:build
```

This builds:

- `relink-sandbox-node:0.1.0` (Node 22, npm/corepack, git, curl, PostgreSQL, MySQL/MariaDB, MongoDB, Redis)
- `relink-sandbox-python:0.1.0` (Python 3.12, pytest, Flask, FastAPI, Uvicorn, git, curl, PostgreSQL, MySQL/MariaDB, MongoDB, Redis)
- `relink-sandbox-python39:0.1.0` and `relink-sandbox-python314:0.1.0` (compatibility images selected from Python manifests)
- `relink-sandbox-java:0.1.0` (JDK 21, Maven 3.9, Gradle 8.10.2, git, curl, PostgreSQL, MySQL/MariaDB, MongoDB, Redis)

Java/Spring Maven/Gradle verification uses these images by default. Custom images can be selected with `execution.image`; they must provide the ecosystem toolchain and `curl` for HTTP probes.

## Auto-discovery preflight

Inspect a repository without executing project code, builds, containers or reading real `.env` files:

```bash
bun run src/cli.ts --discover --repo /path/to/your/repo --base origin/main --candidate HEAD
```

Write the generated config:

```bash
bun run src/cli.ts --discover \
  --repo /path/to/your/repo --base origin/main --candidate HEAD \
  --config-out relink.auto.json
```

Or generate and verify immediately:

```bash
bun run src/cli.ts --auto-config \
  --repo /path/to/your/repo --base origin/main --candidate HEAD \
  --fail-on-regression
```

Discovery reads project manifests, package scripts, lockfiles, OpenAPI, source/test route declarations, `.env.example`/`.sample`/`.template`, and Compose/CI image declarations. It never modifies project files or invents credentials.

Outputs:

- `relink.repo-profile.v1`: candidate projects, scores/reasons, inferred commands, package manager, runtime command, readiness, probes, env key names, required services and warnings.
- `relink.discovery.v1` (CLI output): profile, generated schema-v1 config, plan and explicit blockers/warnings.

Honest blockers are returned for missing runtime entry points, missing probes, unsupported external services and required secret-like environment variables. `--discover` is fast preflight; `--auto-config` stops before execution when blockers exist unless `--ignore-discovery-blockers` is passed. Generated configs set `requireRuntimeProbes: true`, so runs without live probes are `UNVERIFIED`, not `VERIFIED`. When install/build may download packages, generated configs set `execution.network: "registry"` (review before use). If `--base`/`--candidate` are omitted with `--discover`, output uses `HEAD/HEAD` only for discovery and warns you to set real refs.

Discovery is deterministic and does not use AI by default. `--ai-config` is an explicit opt-in.

## Opt-in AI config planning and repair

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

Environment values: `RELINK_AI_API_KEY` (or `OPENAI_API_KEY`), `RELINK_AI_ENDPOINT` (OpenAI-compatible chat-completions endpoint) and `RELINK_AI_MODEL` (default `gpt-4o-mini`). CLI flags override them.

Safety rules:

- Only `project`, `ecosystem`, `commands`, `runtime` and `probes` may be proposed. Refs, secrets, execution settings, outputs and policy are preserved or forbidden.
- Probes are GET/HEAD only; assertions, `expectedStatus`, normalization, headers/body, repeat counts and latency thresholds are rejected.
- No source contents, host secret values or real `.env` values are sent. Repository profile, CI metadata and diagnostics are treated as untrusted data.
- Every proposal is validated with strict config validation and the verification plan.
- Deterministic execution and policy remain the sole source of `VERIFIED`/`REGRESSION` decisions.
- `--ai-log` writes `relink.ai-audit.v1` with model, endpoint host, request/response hashes, validation errors, rationale, accepted config hash and plan hash; API keys are never written.

## Cheap smoke preflight

```bash
# With an explicit config
bun run src/cli.ts --config relink.config.json --smoke

# With deterministic discovery
bun run src/cli.ts --smoke \
  --repo /path/to/your/repo --base origin/main --candidate HEAD

# Same as --auto-config --smoke
bun run src/cli.ts --smoke --repo /path/to/your/repo \
  --base origin/main --candidate HEAD \
  --out smoke.md --json smoke.json
```

`--smoke` runs only on the candidate ref: temporary worktree, inferred/configured install, setup/build, `runtime.command`, readiness and at most one safe health/GET/HEAD probe. It skips the test suite and does not compare baseline/candidate responses, so it is never a `VERIFIED` result.

Status values: `PASS` (built, started, ready, probe passed), `FAIL` (install/build/start/readiness/probe failed) and `BLOCKED` (missing runtime/probes/secrets/environment before execution). Structured output is `relink.smoke.v1`. Worktrees/containers are cleaned up on all paths; cleanup failure is reported and downgrades a passing status. `--smoke` without `--config` implies auto-discovery and requires `--base`/`--candidate`.

## Explicit config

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
    "requireRuntimeProbes": true,
    "noiseBaseline": false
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

Validation fails before any worktree/container starts for unknown fields, unsafe refs, path traversal, shell interpreter commands, unsafe/reserved env names, invalid probes/limits/images, undefined secret references, or a referenced secret missing from the host environment. Plaintext secret values are never written to config snapshots, logs, reports or evidence; resolved values are injected only into the runtime service/probe request and redacted from captured output.

Secrets may be referenced as `${secret:NAME}` in `runtime.env`, `runtime.dependencies[*].env`, `commands.env`, probe headers/paths/bodies; resolved values are redacted from logs/evidence/reports. Dependency ports are addressable with `${dependency:NAME.port}` / `${dependency:NAME.url}` and exposed as `RELINK_DEPENDENCY_<NAME>_PORT`.

Git submodules in `.gitmodules` are initialized inside each temporary worktree (host git, recorded in `setupDiagnostics`). Multi-module Maven dependencies are diffed from all POMs and properties in addition to `mvn dependency:tree`; if tree resolution fails, Relink records a diagnostic and continues with manifest-level discovery.

`execution.mode` defaults to `docker`. Local execution requires explicit opt-in via `execution.mode: "local"` or `--executor local`; it runs project scripts on the host with an allowlisted environment and must only be used with trusted repositories/dev machines.

### Per-service / monorepo config

A top-level `services` array replaces single-project fields. Shared fields: `repo`, `base`, `candidate`, `remediated`, `execution`, `secrets`, `timeoutMs`, `outputs`; each service defines `name`, `project`, and per-service `ecosystem`, `commands` (including `setup`), `runtime` (including `port`/`readyPath`/`probes`), `probes`, language settings and `verification`.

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

Outputs are suffixed per service (`report.web.md`, `evidence.api.json`, artifacts under `out/artifacts/<service>/`). `--out`, `--json`, `--evidence`, `--artifacts`, `--project` and `--ecosystem` overrides are rejected with `services`.

## CLI flags

```bash
bun run src/cli.ts \
  --repo . --project . --base origin/main --candidate HEAD \
  --out relink-report.md --json relink-summary.json --evidence relink-evidence.json \
  --fail-on-regression --fail-on-unverified
```

| Flag | Purpose |
| --- | --- |
| `--config <path>` | Explicit JSON config (schema version 1) |
| `--config-ref <ref>` | Read `--config` from a git ref instead of the working tree; use `origin/main` or the PR base in CI |
| `--repo`, `--project` | Repository root and project path inside the repo |
| `--ecosystem` | `auto`, `java-spring`, `node` or `python` |
| `--base`, `--candidate`, `--remediated` | Git refs to compare |
| `--out`, `--json`, `--evidence`, `--artifacts` | Output and artifact paths |
| `--module`, `--test-filter`, `--no-linkage`, `--remediate` | Maven/Spring options |
| `--executor <docker\|local>` | Execution mode; `docker` default, `local` explicit unsandboxed opt-in |
| `--network <none\|registry>` | Docker network override; `none` default, `registry` explicit bridge opt-in |
| `--history-dir <path>` | Directory of prior evidence JSON for historical context |
| `--discover` | Print deterministic repository profile, generated config, plan and blockers without executing |
| `--config-out <path>` | With `--discover`, write generated config JSON |
| `--auto-config` | Discover and verify with generated config (requires explicit `--base`/`--candidate`) |
| `--ignore-discovery-blockers` | With `--auto-config`, run despite discovery blockers |
| `--smoke` | Candidate-only install/build/start/readiness/one-probe preflight |
| `--ai-config` | Opt-in AI config proposal/repair; requires `--auto-config` or `--smoke` |
| `--ai-endpoint <url>` | OpenAI-compatible chat-completions endpoint |
| `--ai-model <name>` | AI model name (default `gpt-4o-mini`) |
| `--ai-log <path>` | Write `relink.ai-audit.v1` planning audit JSON |
| `--fail-on-regression` | Exit 1 when candidate-only regressions are found |
| `--fail-on-unverified` | Exit 1 unless policy decision is `VERIFIED` |
| `--noise-baseline` | Run baseline twice and classify pre-existing test/probe flakiness as `INCONCLUSIVE` |
| `--demo` | Explicit demo: ephemeral Java SnakeYAML fixture |
| `--help`, `-h` | Usage |

## Semantic probe assertions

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

- `assertions` supports `status` and `json-path` (`equals`, `notEquals`, `valueType`, `exists`; paths support `$`, `$.field`, bracket keys and array indexes).
- `normalize` removes volatile JSON paths and applies regex replacements before optional `compareBody` SHA-256 comparison. Raw and normalized hashes are recorded.
- `repeat` runs a probe up to 20 times; responses are recorded per attempt and status/assertion/body inconsistency fails the probe.
- `latency` stats (`min`, `max`, `mean`, `median`, `p95`, sample count) are recorded; `maxLatencyDeltaMs` turns a median candidate latency increase over baseline into a probe regression.
- Assertion results are written to evidence JSON and the Markdown report. Known configured secrets are redacted from assertion values.

Semantic assertions apply to configured/staged runtime probes (Node, Python, Gradle and Java Maven with `runtime.command`). The legacy Maven auto-boot fallback evaluates route-derived probes with status and optional body hashes only.

## Historical evidence context

Set `historyDir` in `relink.config.json` to a directory of previous `relink.evidence.v1` JSON files (or pass `--history-dir`). Relink filters prior runs to the same repository root and project subpath, aggregates probe/dependency/regression history, merges prior `relink.behavior-graph.v1` entities/relations, runs historically failing/regressed probes first, and adds recurrence/recommendation context without changing deterministic decisions.

```json
{
  "version": 1,
  "repo": ".",
  "historyDir": "relink-history",
  "base": "origin/main",
  "candidate": "HEAD"
}
```

Point `outputs.evidence` at that directory (or copy evidence files there) to accumulate history. History is local JSON; no graph database is required. Keep customer evidence isolated per tenant.

## Fixture hooks

- `commands.setup` runs a fixture/setup command on every ref worktree before build/test (Node, Python, Java Maven and Gradle).
- `runtime.env` supports explicit values and `${secret:NAME}` references mapped in `secrets` to host env vars. `runtime.port`/`portEnv`/`readyPath`/timeouts are per service.
- `runtime.data` is the typed per-ref data lifecycle:
  ```json
  {
    "runtime": {
      "data": {
        "reset": "per-ref",
        "migrate": [["node", "scripts/migrate.js"]],
        "seed": [["node", "scripts/seed.js"]]
      }
    }
  }
  ```
  `reset` defaults to `"per-ref"`. In `"per-ref"` mode baseline and candidate each get a fresh database instance/data directory. In `"shared"` mode one database directory is created for the whole run: baseline runs migrations and seeds, and the candidate reuses the same seeded database (running candidate migrations but not re-running the baseline seed). Shared data is removed after the run on success and failure. Migrations run before seeds, then legacy `runtime.preStart`, after configured dependencies are ready and before the app starts.
- `runtime.preStart` remains a backward-compatible escape hatch for additional argv commands after dependencies are ready and before the app starts.
- Discovery detects common migration/seed setups (Prisma, Sequelize, TypeORM, Knex, Drizzle, Django/Alembic, Flyway/Liquibase) and emits `runtime.data` only for deterministic, safe commands. Detected-but-unconfigured migration or seed requirements become `MIGRATION_REQUIRED_NOT_CONFIGURED` / `SEED_REQUIRED_NOT_CONFIGURED` blockers; Spring Boot auto-migration is reported as an explicit warning rather than a duplicate command.
- `verification.noiseBaseline: true` (or `--noise-baseline`) runs the baseline ref twice before comparing the candidate. If tests or probes differ between two identical baseline runs, those checks are marked `TEST_INSTABILITY` / `baseline_instability` and the policy decision is `INCONCLUSIVE`, not `REGRESSION`. Baseline repeat is currently implemented for the staged Node, Python and Gradle adapters; the Maven deep engine reports an explicit stability coverage gap if requested.
- Probes can be configured explicitly or derived from tests/routes/OpenAPI. Body-bearing probes (POST/PUT/PATCH/DELETE) must be configured explicitly; auto-derived probes are GET/HEAD only and skip templated paths (`:id`, `{id}`, `<id>`, `*`).

## Auth fixtures and external services

Auth fixtures let protected probes authenticate without hardcoding tokens in configuration:

```json
{
  "secrets": {
    "TEST_USER_EMAIL": { "fromEnv": "RELINK_TEST_EMAIL" },
    "TEST_USER_PASSWORD": { "fromEnv": "RELINK_TEST_PASSWORD" }
  },
  "auth": {
    "default": {
      "login": {
        "method": "POST",
        "path": "/api/login",
        "headers": { "content-type": "application/json" },
        "body": "{\"email\":\"${secret:TEST_USER_EMAIL}\",\"password\":\"${secret:TEST_USER_PASSWORD}\"}",
        "tokenPath": "$.token",
        "header": "Authorization",
        "scheme": "Bearer"
      }
    }
  },
  "probes": [
    { "name": "me", "method": "GET", "path": "/api/me", "auth": "default" }
  ]
}
```

- `probe.auth` must reference a defined fixture.
- `login.path` is an absolute path, `login.tokenPath` is a JSONPath, and `header`/`scheme` default to `Authorization` and `Bearer`.
- Each ref performs its own login against its own service instance; tokens are never shared between baseline and candidate.
- Credentials and extracted tokens are redacted from logs, evidence and reports.
- If login fails, protected probes are `UNVERIFIED`; a candidate-only login failure while baseline succeeds is reported as a regression, and the same failure on both refs is treated as pre-existing/environment failure.

External requirements are inventoried during discovery (`.env.example`, source, manifests and compose files) and exposed in `relink.repo-profile.v1` as `externalRequirements` with `auto-provisioned`, `safe-local-default`, `user-required` or `unsupported` classification.

For explicit configuration, user-required external services can be declared and checked before worktrees are created:

```json
{
  "externalServices": [
    { "name": "stripe", "requiredEnv": ["STRIPE_API_KEY"], "mode": "user-required" }
  ]
}
```

Modes are `user-required` (missing required env variables abort before execution), `mock` (explicit local mock configuration), and `disabled`. Relink never invents credentials or automatically mocks external SaaS APIs.

## Finding ingestion and attachment

CLI options:

- `--ingest osv|snyk|dependabot|renovate`: parse input into the normalized `relink.findings.v1` schema.
- `--input <path|->`: JSON input file, or `-` for stdin.
- `--findings-out <path>`: write normalized findings JSON. Without it, JSON is printed to stdout and status messages go to stderr.
- `--github-repo owner/name`: repository to fetch open Dependabot alerts from when ingesting Dependabot without `--input`.
- `--github-token-env <name>`: environment variable containing a GitHub token. Defaults to `GITHUB_TOKEN` or `GH_TOKEN`, then falls back to GitHub App credentials (`GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` or `GITHUB_APP_PRIVATE_KEY_PATH`, `GITHUB_APP_INSTALLATION_ID`).
- `--findings <path>`: attach a normalized findings document to a verification run. Accepted shapes are a `relink.findings.v1` document with a `findings` array, or a bare findings array.
- `--webhook-event`, `--webhook-payload`, `--webhook-signature`, `--webhook-secret-env`, `--webhook-out`: verify and normalize GitHub webhook events.

Findings are deduplicated by source, ecosystem, package, installed version, and advisory IDs. See
[INTEGRATIONS.md](INTEGRATIONS.md) for accepted input shapes and webhook examples.
