<h1 align="center">
  ReLink
</h1>

<p align="center">
  Verify that dependency upgrades and security fixes preserve application behavior
</p>

<p align="center">
  <a href="https://github.com/Aparajith24/ReLink/actions/workflows/ci.yml">
    <img alt="CI" src="https://github.com/Aparajith24/ReLink/actions/workflows/ci.yml/badge.svg">
  </a>
  <img alt="TypeScript" src="https://img.shields.io/badge/typescript-5.x-blue.svg">
  <img alt="Java" src="https://img.shields.io/badge/java-21-orange.svg">
  <img alt="Python" src="https://img.shields.io/badge/python-3.9%20to%203.14-blue.svg">
  <img alt="Bun" src="https://img.shields.io/badge/bun-1.4-black.svg">
  <img alt="License" src="https://img.shields.io/badge/license-Apache%202.0-blue.svg">
  <img alt="Status" src="https://img.shields.io/badge/status-early%20release-orange.svg">
</p>

ReLink is an independent verification layer for software changes. It takes a baseline ref
(before the change) and a candidate ref (the upgrade or fix), runs both in isolated environments,
and compares builds, tests, dependency changes, and live HTTP probe responses.

```bash
relink --auto-config --repo ./payments-api \
  --base origin/main --candidate HEAD \
  --fail-on-regression --fail-on-unverified
```

```
Policy: REGRESSION | ecosystem: java-spring | run: 2026-12-30-abc123
POST /api/invoices/export-yaml: baseline 200 -> candidate 500
```

Every run ends with one decision:

| Decision | Meaning |
| --- | --- |
| **VERIFIED** | Required checks ran and passed on both versions with no behavioral regression |
| **REGRESSION** | Something worked on baseline and broke on candidate |
| **INCONCLUSIVE** | Result cannot be determined, for example pre-existing failures or flaky checks |
| **UNVERIFIED** | Required verification could not be meaningfully executed |

## What it is

ReLink is built for dependency-upgrade pull requests from Dependabot, Renovate, Snyk, or manual
changes. A passing build or test suite is not enough: unit tests may stay green while an API
endpoint starts returning `500` because an upgraded library changed a method signature at runtime.

The engine is deterministic and language-neutral at the core. Per-ecosystem adapters handle
discovery, dependency diffs, build and test execution, service startup, and probe derivation for
JavaScript/TypeScript, Python, and Java/Spring.

It runs as a CLI, a GitHub Action, a Maven plugin, or the `relink-webhook` GitHub App service, and
can execute untrusted project code in a Docker sandbox with limits, a read-only root filesystem,
and no network by default.

## What it solves

Upgrade verification usually has two bad options:

- **Run CI only.** Fast, but tests often do not exercise runtime behavior after a transitive
  dependency change.
- **Manually run both versions and click through endpoints.** Catches failures, but does not
  scale and leaves no reproducible evidence.

ReLink automates the second option and keeps the result traceable to commits, commands, logs,
probes, and hashes. It can:

- Compare baseline and candidate dependency changes across Maven, Gradle, Node lockfiles, and
  Python requirements/pyproject files.
- Start the application on both refs with readiness checks, optional database provisioning,
  migrations, seeds, auth fixtures, and configured external dependencies.
- Execute existing tests plus configured or derived HTTP probes with semantic assertions,
  response normalization, repeated attempts, and latency checks.
- Distinguish pre-existing failures from candidate-only regressions, and flaky checks from real
  regressions with a baseline noise check.
- Produce Markdown, JSON, and structured evidence artifacts.

It also includes vulnerability finding ingestion for OSV, Snyk, Dependabot alerts, and Renovate PR
metadata, plus GitHub App webhook signature verification, normalized webhook events, App JWT
creation, installation token exchange, and REST helpers for Dependabot alerts, check runs, and PR
comments.

## What the tests show

Automated suite: 153 passing tests across 15 test files covering configuration validation,
classification, evidence, probes, discovery, sandbox setup, adapters, finding ingestion, GitHub
App helpers, and the webhook service. Some Docker integration tests skip automatically when the
Docker daemon is unavailable.

Public repository benchmark: 21 real application repositories across Node/TypeScript, Python, and
Java/Spring with generic auto-configuration and no repository-specific source edits:

| Metric | Result |
| --- | --- |
| Repositories attempted | 21 |
| `VERIFIED` | 8 |
| `INCONCLUSIVE` | 8 |
| `BLOCKED` by discovery preflight | 5 |
| Runtime-probe coverage achieved | 16 / 21 |
| False `REGRESSION` signals (same commit) | 0 |
| `VERIFIED` without runtime probes | 0 |

Controlled fixtures also cover a Java SnakeYAML upgrade where Maven tests pass but an endpoint
returns `500` (`NoSuchMethodError`), with remediation restoring `200`. Detailed validation data
lives in [docs/VALIDATION.md](docs/VALIDATION.md).

## Install

From a checkout:

```bash
git clone https://github.com/Aparajith24/ReLink.git
cd ReLink
bun install
bun run build:npm
bun link
relink --help
```

From a package tarball:

```bash
npm install -g ./relink-cli-*.tgz
relink --help
relink-docker   # build the sandbox images from the packaged Dockerfiles
```

The CLI requires Node.js 18+ when installed from the npm package. Development and tests use Bun
1.4+.

## Quick start

### Try the demo with only Docker

```bash
docker run --rm -v "$PWD:/work" -w /work "$(docker build -q -f docker/demo.Dockerfile .)"
```

This runs the bundled Java SnakeYAML fixture and writes `relink-report.md`,
`relink-summary.json`, and `relink-evidence.json`. Expected result: `REGRESSION` on
`POST /api/invoices/export-yaml` (`200 -> 500`, remediated `200`).

### Try the demo locally

Requires Bun 1.4+, Java 21+, and Maven 3.9+:

```bash
bun install
bun run demo
```

The local executor is not sandboxed. Use Docker for real repositories.

### Verify a repository

Auto-discover and verify:

```bash
relink --auto-config --repo /path/to/your/repo \
  --base origin/main --candidate HEAD \
  --fail-on-regression --fail-on-unverified
```

Generate a config, inspect it, then run it:

```bash
relink --discover --repo /path/to/your/repo \
  --base origin/main --candidate HEAD \
  --config-out relink.config.json

relink --config relink.config.json \
  --fail-on-regression --fail-on-unverified
```

In CI, read the config from the base ref so a pull request cannot silently remove probes:

```bash
relink --config relink.config.json --config-ref origin/main \
  --fail-on-regression --fail-on-unverified
```

For noisy suites, add `--noise-baseline` to detect flaky tests or probes and report them as
`INCONCLUSIVE` instead of false regressions.

### Run as a GitHub App webhook service

`relink-webhook` receives GitHub App webhooks, clones the pull request commits, runs verification
in the sandbox, and posts a check run and pull request comment automatically:

```bash
bun run docker:build   # once, builds the sandbox images
RELINK_WEBHOOK_SECRET=... GITHUB_APP_ID=... GITHUB_APP_PRIVATE_KEY_PATH=/path/app.pem \
  RELINK_HOST=0.0.0.0 RELINK_PORT=3000 bun run webhook
```

Point the GitHub App webhook URL at `https://<host>/webhook`. See
[docs/INTEGRATIONS.md](docs/INTEGRATIONS.md) for permissions, environment variables and limits.

### Ingest vulnerability findings

```bash
relink --ingest osv --input osv.json --findings-out findings.json
relink --ingest snyk --input snyk.json --findings-out findings.json
relink --ingest renovate --input renovate-pr.json --findings-out findings.json
relink --ingest dependabot --github-repo owner/name --findings-out findings.json
```

Attach normalized findings to a verification run so evidence and reports list which advisories
the upgrade addresses:

```bash
relink --config relink.config.json --findings findings.json \
  --fail-on-regression --fail-on-unverified
```

For Dependabot API ingestion, set `GITHUB_TOKEN` or configure GitHub App credentials
(`GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` or `GITHUB_APP_PRIVATE_KEY_PATH`,
`GITHUB_APP_INSTALLATION_ID`).

### Verify and normalize GitHub webhooks

```bash
RELINK_WEBHOOK_SECRET="$GITHUB_WEBHOOK_SECRET" \
  relink --webhook-event pull_request \
  --webhook-payload event.json \
  --webhook-signature "sha256=..." \
  --webhook-out event-plan.json
```

Supported events include `pull_request`, `dependabot_alert`, and
`repository_vulnerability_alert`. The command verifies the HMAC signature and emits a normalized
plan with refs, SHAs, dependency-upgrade detection, or parsed advisories.

## Who this is for

- Platform and application security teams handling frequent dependency-upgrade pull requests from
  Renovate, Dependabot, or Snyk.
- Teams adopting AI coding or remediation agents that want an independent deterministic check
  before a developer merges a change.
- Developers who want reproducible baseline-versus-candidate evidence without trusting a passing
  unit test suite alone.

## What this is not

- Not a vulnerability scanner. It does not discover CVEs by itself; it can ingest findings from
  scanners and verify the remediation.
- Not a merge bot. It never merges automatically, and every decision is meant for human review.
- Not a production multi-tenant sandbox. Docker mode is a local isolation boundary. Host Git
  worktree operations and Java bytecode helpers still run on the host.
- Not universal framework support. Current adapters focus on JavaScript/TypeScript, Python, and
  Java/Spring.

## Known limitations

- Real-repository verification depends on the application being startable with configured
  commands and useful probes. Databases are auto-provisioned for PostgreSQL, MySQL/MariaDB,
  MongoDB, and Redis, but application-specific credentials, seed data, and external services can
  still block a run.
- Browser/React UI flows, React Native, Flutter, and Electron are not supported.
- Gradle dependency diffing is manifest-level only, with no resolved graph or bytecode linkage.
- Python has no automatic virtual environment creation or lockfile resolver yet.
- Lockfile transitive dependency diffs are limited. Deep FastAPI/Django model support and real
  Spring Boot database/auth fixture orchestration are incomplete.
- `execution.network: "registry"` uses normal Docker bridge networking and is not a registry
  allowlist. The default is `network: "none"`.
- `--executor local` is unsandboxed and intended only for trusted repositories and development
  machines.
- Sharing a cache directory between baseline and candidate can be risky for untrusted or
  multi-tenant use.

## Future work

- Managed cloud hosting and multi-tenant deployment of the webhook service, including
  per-repository secret storage.
- Deeper real-world runtime coverage: framework fixtures, migration and seed handling, auth and
  external-service configuration.
- Browser and UI verification, plus ecosystems beyond Node/TypeScript, Python, and Java/Spring.
- Optional AI remediation on top of deterministic verification, with human approval.
- Stronger production sandbox isolation with per-run network and cache isolation.

## Documentation

- [Architecture and supported stacks](docs/ARCHITECTURE.md)
- [Configuration and usage](docs/CONFIGURATION.md)
- [CI integrations, finding ingestion, and GitHub App helpers](docs/INTEGRATIONS.md)
- [Security and limitations](docs/SECURITY.md)
- [Validation and benchmarks](docs/VALIDATION.md)
- [Pipeline failure analysis](docs/RELINK_PIPELINE_FAILURE_ANALYSIS.md)
- [Contributing](docs/CONTRIBUTING.md)

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
