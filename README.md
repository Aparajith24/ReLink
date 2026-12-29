# ReLink

[![CI](https://github.com/Aparajith24/ReLink/actions/workflows/ci.yml/badge.svg)](https://github.com/Aparajith24/ReLink/actions/workflows/ci.yml)

Relink checks whether a software update changes how your application behaves.

It runs the old and new versions of your project, executes the build, tests and HTTP checks, and
compares the results. You get a clear answer: **VERIFIED**, **REGRESSION**, **INCONCLUSIVE** or
**UNVERIFIED**.

For example, your tests may still pass after a library upgrade while an API endpoint starts
returning `500`. Relink runs both versions and reports that runtime regression.

Relink is not a vulnerability scanner and does not merge code. It is built for dependency-upgrade
pull requests from tools such as Dependabot, Renovate, Snyk or manual changes.

## What it does

- Compares a baseline ref (for example `origin/main`) with a candidate ref (for example `HEAD`).
- Runs configured build, test and HTTP probes in isolated environments.
- Supports JavaScript/TypeScript, Python and Java/Spring (Maven and Gradle).
- Discovers projects, commands, runtime settings and probes automatically with `--discover` /
  `--auto-config`.
- Produces a clear decision, failure reason, developer guidance and reproducible evidence.
- Can run as a CLI, GitHub Action or Maven plugin.

## Install and run

### Try the demo (no Docker required)

Requires Bun 1.4+, Java 21+ and Maven 3.9+:

```bash
bun install
bun run demo
```

This runs the bundled Java SnakeYAML fixture and writes `relink-report.md`,
`relink-summary.json` and `relink-evidence.json` in the current directory. Expected result:
`REGRESSION` (`POST /api/invoices/export-yaml`: `200 → 500`, remediated `200`).

The local executor used by the demo is not sandboxed. Use Docker for real repositories.

Or run the same demo with only Docker installed (no Bun, Java or Maven on the host):

```bash
docker run --rm -v "$PWD:/work" -w /work "$(docker build -q -f docker/demo.Dockerfile .)"
```

### Install the CLI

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

### Build the Docker sandbox

```bash
bun run docker:build
```

### Run on a repository

Auto-discover and verify:

```bash
relink --auto-config --repo /path/to/your/repo \
  --base origin/main --candidate HEAD \
  --fail-on-regression --fail-on-unverified
```

Or write a config and run it:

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

For noisy suites, enable the baseline self-check to classify flaky tests/probes as
`INCONCLUSIVE` instead of making them look like upgrade regressions:

```bash
relink --config relink.config.json --noise-baseline \
  --fail-on-regression --fail-on-unverified
```

If you want a quick candidate-only preflight before the full comparison:

```bash
relink --smoke --repo /path/to/your/repo \
  --base origin/main --candidate HEAD
```

## Benchmark

21 public application repositories with generic auto-configuration (Node/TypeScript, Python,
Java/Spring; no repository-specific source edits):

| Metric | Result |
| --- | --- |
| Repositories attempted | 21 |
| `VERIFIED` | 8 |
| `INCONCLUSIVE` | 8 |
| `BLOCKED` by discovery preflight | 5 |
| `UNVERIFIED` / `TIMEOUT` | 0 |
| Runtime-probe coverage achieved | 16 / 21 |
| Same-commit false `REGRESSION` signals | 0 |
| `VERIFIED` without runtime probes | 0 |

Detailed benchmarks, controlled fixtures and validation results are in
[docs/VALIDATION.md](docs/VALIDATION.md).

## Current limitations

- The Docker executor is a local isolation boundary, not a production multi-tenant sandbox.
  Host Git worktree operations and Java bytecode analysis helpers still run on the host.
- `execution.network: "registry"` uses normal Docker bridge networking; it is not a registry
  allowlist. The default is `network: "none"`.
- Local mode (`--executor local`) is unsandboxed and is intended only for trusted repositories and
  development machines.
- Real-repository success depends on being able to configure/start the service and define useful
  probes. Databases are auto-provisioned for PostgreSQL, MySQL/MariaDB, MongoDB and Redis, but
  application-specific credentials, seed data and external services can still block verification.
- Browser/React flows, React Native, Flutter and Electron are not supported.
- Gradle dependency diffing is manifest-level only; there is no resolved graph or bytecode linkage.
- Python has no automatic virtual environment creation or lockfile resolver.
- Lockfile transitive dependency diffs are limited; deep FastAPI/Django model support and real
  Spring Boot database/auth fixture orchestration are not complete.
- Sharing a cache directory between baseline and candidate can be risky; use isolated caches for
  untrusted or multi-tenant use.

## Future work

- Deeper real-world runtime coverage: framework-specific fixtures, database migrations/seeds,
  auth and external-service configuration.
- Browser and UI verification, plus additional ecosystems beyond Node/TypeScript, Python and
  Java/Spring.
- A GitHub App and vulnerability finding ingestion from Snyk, Dependabot, Renovate and OSV.
- Optional AI remediation on top of deterministic verification, with human approval.
- Stronger production sandbox isolation and per-run cache/network isolation.
- Publish the npm package and cut a clean versioned release tag.

## Documentation

- [Architecture and supported stacks](docs/ARCHITECTURE.md)
- [Configuration and usage](docs/CONFIGURATION.md)
- [CI integrations and packaging](docs/INTEGRATIONS.md)
- [Security and limitations](docs/SECURITY.md)
- [Validation and benchmarks](docs/VALIDATION.md)
- [Pipeline failure analysis](docs/RELINK_PIPELINE_FAILURE_ANALYSIS.md)
- [Contributing](docs/CONTRIBUTING.md)

## License

Apache License 2.0 — see [LICENSE](LICENSE) and [NOTICE](NOTICE).
