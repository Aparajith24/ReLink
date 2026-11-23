# ReLink

ReLink verifies dependency and framework upgrades for Java/Maven services: it turns an upgrade ref into a merge decision backed by real execution evidence.

Given a **Baseline** ref and a **Candidate** upgrade ref, it:

1. Diffs `mvn dependency:tree` to find changed direct/transitive artifacts.
2. Indexes compiled bytecode (ASM) and builds a Spring MVC graph: routes → handlers → services → repositories.
3. Marks each route `reached`, `unknown` or `not_reached` against the changed dependency, and intersects with JaCoCo coverage.
4. Generates JUnit 5 regression tests where the call site is a supported static method.
5. Runs baseline, candidate and remediated refs in isolated `git worktree` checkouts, boots the service and probes verifiable routes.

The generated regression test is the proof: it passes on the baseline ref and fails on the upgrade ref with the real JVM error (`NoSuchMethodError`), before anyone deploys or clicks through the app.

---

## Quick Start

Prerequisites: Java 21+ (`java`, `javap`, `jar`), Maven 3.9+ (`mvn`), Bun 1.1+.

```bash
bun run verify
```

Or with explicit refs:

```bash
bun run src/cli.ts \
  --project java-service \
  --base main \
  --candidate snyk/upgrade-snakeyaml-2.2 \
  --remediated fix/upgrade-jackson-yaml-2.15.4
```

If the demo branches do not exist in the current repo, the CLI creates them in a temporary `/tmp` Git repo (your repo history is untouched) and removes it afterwards.

Report: `docs/JAVA_UPGRADE_VERIFICATION_REPORT.md`.

A full run takes ~25s cold (3 refs × Maven build + JVM boot), and it never writes to your working tree.

### CI usage

```bash
bun run src/cli.ts --repo . --project . \
  --base "$BASE_SHA" --candidate "$HEAD_SHA" \
  --out relink-report.md --json relink-summary.json \
  --fail-on-regression
```

Exits non-zero when the candidate build fails or a probed route regresses. A composite
GitHub Action (`.github/actions` → `action/action.yml`) and a reference workflow that posts
the matrix on the PR live in this repository; see `action/README.md`.

### Suggested remediation

```bash
bun run src/cli.ts ... --remediate
```

When a parent artifact causes the regression, ReLink tries newer parent versions (local
repository first, then Maven Central), re-runs the same baseline probes, and reports the
first verified bump. Example: `com.example.eval:parent-lib 1.0 → 1.1` — build ok, 0 failed
tests, 0 failed probes.

---

### Use it on your project

```bash
bun install
bun run relink --repo /path/to/repo --project . \
  --base origin/main --candidate HEAD \
  --out relink-report.md --json relink-summary.json \
  --fail-on-regression
```

- **Maven, single module:** the command above.
- **Maven reactor:** add `--module <module>` and, for large reactors, `--no-linkage` (and optionally `--test-filter <Class>`).
- **Node (npm/pnpm/yarn/bun):** the same command; ReLink detects `package.json`, installs with the project's lockfile, runs the test script, and compares baseline vs candidate.
- **Exit code:** `0` clean, `1` when the candidate build fails, tests regress, or a probed route changes.

| Ecosystem | Build | Tests | Route reachability | HTTP probes | Parent remediation |
| --- | --- | --- | --- | --- | --- |
| Maven / Spring | yes | yes | yes | yes | yes |
| Node | yes | yes | no | no | no |

Supported Node test reporters: Vitest, Jest, `node:test`.

## Packaging

**npm**

```bash
bun run build:npm        # bundles .ts -> dist/cli.js with a Node shebang
npm pack                 # produces relink-0.1.0.tgz
npm i -g ./relink-0.1.0.tgz
relink --help
```

The package ships `dist/`, `tools/` (the ASM indexer source) and the README. Node 18+ is required.

**Maven plugin (JAR)**

```bash
mvn -f maven-plugin/pom.xml install

mvn com.relink:relink-maven-plugin:0.1.0:verify \
  -Drelink.base=origin/main \
  -Drelink.candidate=HEAD \
  -Drelink.failOnRegression=true
```

The plugin runs the ReLink CLI and fails the build on a regression, writing
`target/relink-report.md` and `target/relink-summary.json`. Resolve the CLI from one of:

- `-Drelink.command="npx --yes relink"` (default, once published)
- `-Drelink.command="node /abs/path/to/dist/cli.js"` (local build)

Node 18+ is required; the JAR is a wrapper, not a standalone verifier.

## 90-Second Demo Script

```bash
git log --oneline --all --decorate -n 5   # show baseline / snyk / fix refs
bun run verify                             # runs the whole pipeline
sed -n '/## 4/,/## 6/p' docs/JAVA_UPGRADE_VERIFICATION_REPORT.md
```

What to point at on screen, in order:

1. **Section 1** — the tool found `InvoiceServer#exportInvoiceAsYaml()` by itself.
2. **Section 1, Existing Tests column** — `None`; that is the coverage gap.
3. **Section 4** — `mvn test` is green on all three refs, but the auto-generated regression test and the live route fail only on the Snyk ref.
4. **Section 5** — the real `NoSuchMethodError` with the deleted `ParserImpl(StreamReader)` constructor.

---

## How Auto-Generation Works

```mermaid
flowchart LR
    A["1. Dependency diff<br/>snakeyaml 1.31 -> 2.2"] --> B["2. JAR namespaces<br/>org.yaml.snakeyaml.*<br/>com.fasterxml...yaml.*"]
    B --> C["3. Call-site scan<br/>InvoiceServer.exportInvoiceAsYaml()<br/>+ route POST /api/invoices/export-yaml"]
    C --> D["4. Coverage gap<br/>absent from src/test/java"]
    D --> E["5. Baseline probe<br/>captures golden output"]
    E --> F["6. Generated JUnit regression test<br/>PASS on baseline / FAIL on upgrade"]
```

Generated test classes are written into the worktree's `src/test/java` (never into your working tree) and are named `GeneratedUpgradeProbe_<method>Test` / `GeneratedUpgradeRegression_<method>Test` so Maven Surefire discovers them.

---

## Demo: `CVE-2022-1471` (SnakeYAML)

Three refs reproduce a real transitive binary-incompatibility failure:

| Ref | Change | `mvn test` | Generated test | Live `POST /api/invoices/export-yaml` |
| --- | --- | --- | --- | --- |
| `main` | `jackson-dataformat-yaml:2.13.4` → `snakeyaml:1.31` | PASS | PASS | PASS (200) |
| `snyk/upgrade-snakeyaml-2.2` | `<dependencyManagement>` pins `snakeyaml:2.2` | PASS | **FAIL** (`NoSuchMethodError`) | **FAIL** (500) |
| `fix/upgrade-jackson-yaml-2.15.4` | parent bumped to `2.15.4` | PASS | PASS | PASS (200) |

Why `mvn test` is green on the candidate: `javac` only compiles application sources against the direct parent JAR, and the repo's existing test only exercises the JSON path. The removed `ParserImpl(StreamReader)` constructor is only touched at runtime by the YAML endpoint.

---

## What Works Today

- Real `git worktree` isolation per ref; no in-place `pom.xml` mutation, no dirty working tree.
- Dynamic dependency-graph diffing (`mvn dependency:tree`) with no hardcoded coordinates.
- Whole-JAR bytecode linkage scan (`jar tf` + `javap -c` / `javap -s`) between parent and upgraded JARs.
- ASM bytecode index and Spring MVC graph (routes, handlers, services, repositories; inherited-method resolution).
- `reached` / `unknown` / `not_reached` classification against the changed dependency, plus JaCoCo coverage correlation.
- **Probe requests derived from the project's own tests** (MockMvc `perform(...)` and `RequestEntity`), including URI template values and form parameters. PetClinic: 17/17 routes verifiable.
- Baseline golden capture, JUnit 5 regression test generation, Surefire result parsing.
- Baseline vs candidate vs remediated execution matrix; `--fail-on-regression` CI exit code; JSON summary.
- GitHub Action + reference workflow that comments the matrix on a pull request.
- `--remediate`: parent-version bump tried and re-verified automatically.

## Current Limitations (honest)

- **Request derivation sources:** MockMvc `perform(get|post|...)` and `RequestEntity` only; OpenAPI specs and recorded traffic are not used yet. Routes without such a request remain `unverified`.
- **Generated JUnit tests:** only `public static` methods returning non-void with a single `String` argument; other signatures are reported as `skipped (unsupported signature)`. Spring apps rely on HTTP verification.
- **Multi-module Maven:** not supported; the root project is analysed.
- **Linkage depth:** direct parent JARs against their upgraded child JARs (1 hop).
- **Service startup:** assumes `java -cp <classpath> <mainClass> <port>` (or Spring Boot `--server.port`), and no Docker/Testcontainers services.
- **Remediation scope:** parent-version bumps only; no arbitrary code patches, no automatic merge.
- **Node coverage:** test-level only; no route graph, HTTP probes or remediation.
- **Not built:** historical Snyk/Dependabot PR ingestion, Python/Go/Rust adapters, AI diagnosis.

## Roadmap (not built)

Multi-module Maven, N-hop linkage chains, JaCoCo-based test selection, AI-diagnosed parent-version remediation, Docker/Testcontainers execution, GitHub App PR checks.

---

## Project Status

**Milestone 1 — real Git baseline-vs-candidate verification: done.**

| Milestone | Status | Notes |
| --- | --- | --- |
| 1. Real Git-based verification | **Done** | `git worktree` per ref; no in-place `pom.xml` mutation |
| 2. Generic Java verification contract | **Done (auto-discovery)** | `verify.config.json` removed; call sites and routes are discovered from source |
| 3. Generalised impact analysis | Partial | 1-hop linkage, single-module; route reachability + JaCoCo done |
| 4. GitHub integration | **Action + workflow** | Composite action and PR comment workflow in repo; no hosted app |
| 5. Intelligent diagnosis & remediation | **Parent bump** | `--remediate` tries newer parent versions and re-verifies |

Outreach readiness (advisor checklist):

| Item | Status |
| --- | --- |
| Working baseline-vs-candidate engine | Done |
| Reproducible SnakeYAML runtime failure | Done |
| Configurable/auto-discovery setup (no hardcoded endpoints) | Done |
| README with what works / what doesn't | Done |
| 90-second demo video | **To do (you)** |
| One independent Java/Maven repo tested | **To do (you)** — using a different public repo surfaces real framework/route gaps |

Next steps before talking to engineers:

1. Record the 90-second demo above.
2. Run `bun run src/cli.ts --project <path> --base <sha> --candidate <sha>` against one external public Java/Maven repo and note every discovery gap.
3. Audit 10 real Snyk/Dependabot Java upgrade PRs: compile failure vs. green-CI runtime regression vs. no regression.
4. Then 15 engineer conversations.

---

## Layout

- `java-service/` — Java 21 + Maven fixture service with JSON and YAML invoice endpoints.
- `src/maven-adapter.ts` — dependency-tree diff + `javap`/`jar tf` bytecode linkage scanner.
- `src/jar-namespaces.ts` — JAR namespace/symbol extraction.
- `src/java-source-analyzer.ts` — call-site, route, input synthesis and coverage-gap analysis.
- `src/request-derivation.ts` — derives probe requests from the project's own tests.
- `src/spring-graph.ts` — Spring route/bean graph, reachability, coverage intersection.
- `src/remediation.ts` — parent-version bump trials with re-verification.
- `src/test-generator.ts` — JUnit 5 probe and regression test generation.
- `src/verification-engine.ts` — worktree orchestration, probe/verify, Surefire parsing, HTTP probing.
- `src/cli.ts` — CLI, ephemeral demo repo, report rendering, CI exit code and JSON summary.
- `action/` — composite GitHub Action; `.github/workflows/relink-verify.yml` — reference workflow.
- `benchmark/` — reproducible fixtures and published results.
- `docs/` — generated report + research notes (gitignored).
