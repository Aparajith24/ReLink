# ReLink

[![CI](https://github.com/Aparajith24/ReLink/actions/workflows/ci.yml/badge.svg)](https://github.com/Aparajith24/ReLink/actions/workflows/ci.yml)

**Verify that a dependency upgrade doesn't break your app — before you merge it.**

Security tools tell you to upgrade a library. Your tests pass. Then production breaks.

ReLink runs your **old** and **new** versions side by side, checks both builds, tests and API
endpoints, and tells you exactly what changed.

It's not a vulnerability scanner, and it never merges code. It's a safety check for upgrade PRs
from Dependabot, Renovate, Snyk or any manual dependency change.

---

## The answer you get

Every run ends with one clear result:

| Result | Meaning |
| --- | --- |
| ✅ **VERIFIED** | Old and new versions behaved the same on everything checked. |
| ❌ **REGRESSION** | Something worked on the old version and broke on the new one. |
| ⚠️ **INCONCLUSIVE** | Couldn't tell — for example, tests were already failing or flaky. |
| 🚫 **UNVERIFIED** | Couldn't meaningfully check (missing setup, no probes, etc.). |

**A passing test suite is not proof.** Relink checks actual runtime behaviour — so when your unit
tests stay green but an endpoint starts returning `500`, it catches it.

---

## How it works

1. **Compare** — takes a baseline ref (`origin/main`) and a candidate ref (`HEAD`).
2. **Run** — builds, tests and starts both versions in isolated environments.
3. **Probe** — calls your API endpoints and checks responses, assertions and timing.
4. **Report** — gives a verdict, the exact reason, and reproducible evidence.

Works with **JavaScript/TypeScript, Python and Java/Spring** (Maven and Gradle).
Use it as a CLI, a GitHub Action, or a Maven plugin.

---

## Try it in one command

Only Docker required:

```bash
docker run --rm -v "$PWD:/work" -w /work "$(docker build -q -f docker/demo.Dockerfile .)"
```

It runs a bundled example and writes a report. Expected result: `REGRESSION` — a Java library
upgrade where tests pass but an endpoint breaks, then gets fixed.

**Or run locally** (needs Bun 1.4+, Java 21+, Maven 3.9+):

```bash
bun install
bun run demo
```

---

## Install and use

```bash
git clone https://github.com/Aparajith24/ReLink.git
cd ReLink
bun install
bun run build:npm
bun link
relink --help
```

Run on your repository (auto-discovers project, commands and probes):

```bash
relink --auto-config --repo /path/to/your/repo \
  --base origin/main --candidate HEAD \
  --fail-on-regression --fail-on-unverified
```

In CI, read the config from the base branch so a PR can't quietly delete checks:

```bash
relink --config relink.config.json --config-ref origin/main \
  --fail-on-regression --fail-on-unverified
```

For noisy test suites, add `--noise-baseline` to detect flaky checks and report them as
`INCONCLUSIVE` instead of false regressions.

---

## Benchmark

21 public application repositories, automatic configuration, no per-repo source edits:

| Metric | Result |
| --- | --- |
| Repositories attempted | 21 |
| `VERIFIED` | 8 |
| `INCONCLUSIVE` | 8 |
| `BLOCKED` by discovery preflight | 5 |
| Runtime-probe coverage achieved | 16 / 21 |
| False `REGRESSION` signals (same commit) | 0 |
| `VERIFIED` without runtime probes | 0 |

More detail: [docs/VALIDATION.md](docs/VALIDATION.md).

---

## Current limitations

- Docker mode is a local isolation boundary, **not** a production multi-tenant sandbox.
- Real-repo success depends on being able to start the app and define useful probes; some apps
  still need manual database credentials, seed data or external services.
- Browser/React Native/Flutter/Electron verification isn't supported yet.
- Gradle analysis is manifest-level (no resolved graph or bytecode linkage).
- Python has no automatic virtualenv or lockfile resolution yet.
- `registry` network mode is normal Docker bridge networking, not an allowlist.
- `--executor local` is unsandboxed — only for trusted repos and local dev.

---

## Future work

- Deeper real-world runtime coverage: framework fixtures, migrations/seeds, auth and
  external-service setup.
- Browser/UI verification and more ecosystems.
- GitHub App + vulnerability finding ingestion (Snyk, Dependabot, Renovate, OSV).
- Optional AI remediation on top of deterministic verification, with human approval.
- Stronger production sandbox isolation (per-run network and cache isolation).
- Published npm package and stable releases.

---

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
