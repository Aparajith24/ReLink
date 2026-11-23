# ReLink

ReLink verifies dependency upgrades against real execution: given a **baseline** ref, an
**upgrade** ref and (optionally) a **repaired** ref, it builds and tests each one in an
isolated `git worktree`, probes the affected HTTP routes where it can, and reports whether
behaviour was preserved.

Supported today: **Maven / Spring (single module and reactors)** and **Node (npm, pnpm, yarn,
bun)**.

```
baseline ref ─┐
candidate ref ├─> git worktree per ref ─> build ─> tests ─> route probes (Spring) ─> report
repaired ref ─┘
```

Exit code is `0` when clean and `1` when the candidate build fails, tests regress, or a
probed route changes. Nothing is ever written to your working tree.

---

## Install

### npm (local tarball until published)

```bash
bun run build:npm
npm pack                    # relink-0.1.0.tgz
npm i -g ./relink-0.1.0.tgz
relink --help
```

Node 18+ is required. Maven projects additionally need `git`, `mvn` and a JDK.

### From source

```bash
bun install
bun run relink --help
```

### Maven plugin (JAR)

```bash
mvn -f maven-plugin/pom.xml install
```

---

## Use it

```bash
relink \
  --repo /path/to/repo \
  --project . \
  --base origin/main \
  --candidate HEAD \
  --out relink-report.md \
  --json relink-summary.json \
  --fail-on-regression
```

| Flag | Meaning |
| --- | --- |
| `--repo` | Repository root |
| `--project` | Maven/Node project path inside the repo (usually `.`) |
| `--base` / `--candidate` | Git refs to compare |
| `--out` / `--json` | Markdown report and machine-readable summary paths |
| `--fail-on-regression` | Exit `1` on build failure, test regression or changed route |
| `--module a,b` | Maven reactor modules to verify |
| `--test-filter PATTERN` | Maven Surefire test filter |
| `--no-linkage` | Skip the JAR linkage scan (recommended for large reactors) |
| `--remediate` | Try newer parent versions and re-verify (Maven only) |
| `--help` | Usage |

Examples:

```bash
# single-module Maven
relink --repo . --project . --base origin/main --candidate HEAD --fail-on-regression

# Maven reactor
relink --repo . --project . --module service --test-filter MyTest --no-linkage --fail-on-regression

# Node
relink --repo . --project . --base origin/main --candidate HEAD --fail-on-regression
```

### Maven plugin

```bash
mvn com.relink:relink-maven-plugin:0.1.0:verify \
  -Drelink.base=origin/main \
  -Drelink.candidate=HEAD \
  -Drelink.failOnRegression=true
```

The plugin runs the CLI and fails the build on a regression, writing
`target/relink-report.md` and `target/relink-summary.json`. Resolve the CLI with:

- `-Drelink.command="npx --yes relink"` (default, after publishing)
- `-Drelink.command="node /abs/path/to/dist/cli.js"` (local build)

The JAR is a wrapper; Node 18+ must be available in the build environment.

### GitHub Action

`.github/workflows/relink-verify.yml` is a reference workflow that runs on `pom.xml` changes
and comments the matrix on the PR. The composite action lives in `action/`; see
`action/README.md` and `action/examples/dependabot.yml` (comment-only trial mode).

---

## What gets verified

| Ecosystem | Build | Tests | Route reachability | HTTP probes | Parent remediation |
| --- | --- | --- | --- | --- | --- |
| Maven / Spring, single module | yes | yes | yes | yes | yes |
| Maven reactor (`--module`) | yes | yes (two-phase) | per module | per module | yes |
| Node (npm/pnpm/yarn/bun) | install | yes (Vitest, Jest, `node:test`) | no | no | no |

**Maven path**

1. `mvn dependency:tree` diff between baseline and candidate.
2. ASM bytecode index + Spring MVC graph: routes → handlers → services → repositories.
3. Each route classified `reached` / `unknown` / `not_reached` against the changed dependency,
   intersected with JaCoCo coverage.
4. Probe requests derived from the project's own tests (MockMvc `perform(...)`,
   `RequestEntity`), including URI-template values and form parameters.
5. Baseline / candidate / repaired runs in isolated worktrees; JUnit 5 regression tests are
   generated where a supported static call site exists.
6. Reactors use two phases: install dependencies with `-DskipTests`, then test only the
   selected modules.

**Node path**

Detect `package.json`, install with the project's lockfile, run the test script, and compare
baseline vs candidate. Failures are reported with the first error line. No route graph or
probes yet.

---

## Evidence

Controlled cross-tenant/reference fixtures, three external repositories, `mvn test` green on
all refs:

| Repo | Tests baseline / candidate / repaired | Route | Result |
| --- | --- | --- | --- |
| TestingRepository | 10/10 · 10/10 · 10/10 | `GET /api/invoices/format` | 200 → **500** → 200 |
| spring-petclinic | 79/79 · 79/79 · 79/79 | `GET /api/invoices/format` | 200 → **500** → 200 |
| jhipster-sample-app | 53/53 · 53/53 · 53/53 | `GET /api/eval/invoice-format` | 200 → **500** → 200 |
| java-service fixture | 1/1 · 1/1 · 1/1 | `POST /api/invoices/export-yaml` | 200 → **500** → 200 |

Node: `js-wacz` #41 (`glob 8 → 10`) — baseline 32/32 pass, upgrade-only 2/13 failed
(`SyntaxError: ... does not provide an export named 'default'`), repaired 32/32 pass.

DepBench triage (Java): Spoon #6087 is a valid compile-level four-state case; ArcadeDB #2808
runs in 120s but its merged repaired head fails two tests in this environment, so it is
excluded from ground truth. See `benchmark/depbench/README.md`.

Published matrix: `benchmark/RESULTS.md`.

---

## Packaging

| Artifact | Build command | Output |
| --- | --- | --- |
| npm package | `bun run build:npm && npm pack` | `relink-0.1.0.tgz` |
| Maven plugin | `mvn -f maven-plugin/pom.xml install` | `maven-plugin/target/relink-maven-plugin-0.1.0.jar` |

The npm payload ships `dist/cli.js` (88 KB bundle), `tools/` (the ASM indexer source) and this
README. `*.tgz` and `dist/` are gitignored.

---

## Honest limitations

- **Request derivation** comes from MockMvc `perform(...)` and `RequestEntity` only; OpenAPI
  specs and recorded traffic are not used. Routes without a derived request stay `unverified`.
- **Generated JUnit tests** only cover `public static` methods returning non-void with one
  `String` argument; Spring apps rely on HTTP probes.
- **Linkage depth** is one hop (direct parent JAR against upgraded child JAR); very large
  dependency sets are capped and can be skipped with `--no-linkage`.
- **Service startup** assumes `java -cp <classpath> <mainClass> <port>` or Spring Boot
  `--server.port`; Docker/Testcontainers services are not started.
- **Remediation** is parent-version bumps only — no source patches, no auto-merge.
- **Node** is test-level only: no route graph, HTTP probes or remediation.
- **Historical PRs**: most runnable ones fail at compile/build/test, which CI already blocks.
  The distinguishing evidence (green tests, changed behaviour) comes from controlled fixtures.
- **Not built**: Python/Go/Rust adapters, historical Snyk/Dependabot ingestion, AI diagnosis.

## Project status

Development stopped at a usable state. What exists is the CLI, the npm package payload, the
Maven plugin wrapper, the GitHub Action, and the reproducible benchmark fixtures.

Working tree is clean; generated reports under `docs/` and packaging tarballs are gitignored.

---

## Layout

- `java-service/` — Java 21 + Maven fixture service (JSON and YAML endpoints).
- `src/maven-adapter.ts` — dependency-tree diff + `javap` / `jar tf` linkage scanner.
- `src/project-layout.ts` — Maven reactor detection and Surefire discovery.
- `src/jar-namespaces.ts` — JAR namespace/symbol extraction.
- `src/java-source-analyzer.ts` — call-site, route, input synthesis and coverage-gap analysis.
- `src/request-derivation.ts` — probes derived from the project's own tests.
- `src/spring-graph.ts` — Spring route/bean graph, reachability, coverage intersection.
- `src/jacoco.ts` — coverage run and parse.
- `src/remediation.ts` — parent-version bump trials with re-verification.
- `src/node-adapter.ts` — Node detection, install, test parsing and dependency diff.
- `src/test-generator.ts` — JUnit 5 probe and regression test generation.
- `src/verification-engine.ts` — worktree orchestration, Maven/Node execution, reports.
- `src/cli.ts` — CLI, demo fallback, report rendering, exit codes, JSON summary.
- `action/` — composite GitHub Action; `.github/workflows/relink-verify.yml` — reference workflow.
- `maven-plugin/` — Maven plugin wrapper (`com.relink:relink-maven-plugin`).
- `benchmark/` — reproducible fixtures, DepBench triage and published results.
- `docs/` — generated reports (gitignored).
