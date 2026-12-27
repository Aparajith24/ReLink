# Relink Pipeline Failure Analysis

Scope: the original 16-PR Dependabot benchmark (Node/TypeScript 5, Python 6, Java/Spring 5)
run before the pipeline hardening changes. The same base/head SHAs are used for the rerun.

## Execution path

```text
Repository discovery
  -> Git worktrees (+ submodules)
  -> Dependency discovery
  -> Environment preparation
  -> Baseline build/test
  -> Baseline startup/readiness
  -> Baseline probes
  -> Candidate build/test
  -> Candidate startup/readiness
  -> Candidate probes
  -> Comparison / failure classification
  -> Evidence + report
```

## Original benchmark: failures and root causes

| PR / run | Stage failed | Root cause | Responsible module | Failure class | Recommended fix | Regression test |
| --- | --- | --- | --- | --- | --- | --- |
| `koa-accepts` | Runtime readiness | Configured runtime command exited (library repo checked out as service); no live probe ran. Build/tests were fine. | Node adapter / benchmark config | Application/config (service command unsuitable for library) | Keep tests/build verification; mark missing service as `UNVERIFIED` rather than claiming runtime coverage; add lifecycle stage diagnostics. | Node regression fixture with runtime command and explicit probes; lifecycle test. |
| `nest-qs` | Dependency diff | Existing diff only read root `package.json`; changed dependency lived in `packages/platform-node/package.json` plus lockfile. | `src/node-adapter.ts` / Node adapter | Tooling gap | Recursively discover nested/workspace manifests and lockfile changes. | `test/pipeline.test.ts` workspace manifest + lockfile diff test. |
| `nest-ws` | Dependency diff | Same nested workspace manifest issue; root `package.json` also changed. | Node adapter | Tooling gap | Same recursive manifest/lockfile discovery. | Same Node workspace test. |
| `node-fetch-tsd` | Baseline/candidate tests, runtime | Existing test failure on both refs; no runtime service/probes. | Repository test suite / benchmark setup | Pre-existing failure + environment/config | Separate pre-existing failure classification; require explicit runtime config for runtime coverage. | Policy `INCONCLUSIVE`/pre-existing classification test; runtime `UNVERIFIED` tests. |
| `care-backend` | Setup/build/runtime | Prisma setup failed and TypeScript build errors existed on baseline; runtime service exited because Express 5 rejected legacy `*` route. | Repository / environment | Application/environment failure | Report structured setup diagnostics; classify environment/application failure separately; do not turn baseline failures into candidate regressions. | Lifecycle diagnostics test; classification tests. |
| `fastapi-users-email` | Dependency diff | Python parser only handled `==` in `[project].dependencies` and root requirements; missed `email-validator >=1.1.0,<2.4` -> `<2.5` constraint change. | `src/adapters/python.ts` / Python dependency parser | Tooling gap | Parse PEP 621/optional groups, Poetry tables, constraints and nested requirement files; preserve range specifiers. | `test/pipeline.test.ts` Python optional/constraints test. |
| `fastapi-users-redis` | Dependency diff | Missed `[project.optional-dependencies].redis` range change. | Python dependency parser | Tooling gap | Parse optional-dependency groups. | Same Python optional test. |
| `httpx-crypto` | Baseline/candidate tests, runtime | Existing 4 test failures on both refs; no runtime service. | Repository/environment | Pre-existing failure + config | Classify pre-existing failures separately; add runtime start config only when the project is a service. | Policy test asserts pre-existing failures do not become candidate regressions. |
| `httpx-group` | Baseline/candidate tests, runtime | Same existing 4 test failures; multiple requirements version changes were detected. | Repository/environment | Pre-existing failure + config | Same classification/runtime diagnostics. | Policy classification tests. |
| `aiohttp-pydiscovery` | Install/tests | Temporary worktrees lacked Git submodule `vendor/llhttp`; Python image lacked build toolchain after submodule fix. | Git worktree (`src/core/git.ts`), Python sandbox image | Environment/configuration | Initialize submodules in each worktree; add build-essential to Python image; expose setup diagnostics. | Submodule initialization test; Docker Python build fixture. |
| `aiohttp-platformdirs` | Install/tests | Same submodule/build environment failure. | Git worktree / Docker image | Environment/configuration | Same. | Same. |
| `api-diff-springdoc` | Tests | Existing `DiffControllerTest` failures on both baseline and candidate (7/21); no derivable runtime probes because routes use path variables. | Repository/environment + Java probe derivation | Pre-existing failure + unverified runtime | Mark pre-existing, leave route unverified with reason; do not claim runtime coverage. | Policy INCONCLUSIVE test; Java route evidence tests. |
| `api-diff-boot` | Candidate build | Candidate Spring Boot major upgrade fails Maven build while baseline builds; baseline also had pre-existing test failures. | Candidate change / Maven engine | Candidate regression | Detect candidate-only build failure; preserve baseline pre-existing failure separately. | Java regression/classification tests. |
| `math-equalsverifier` | Tests | Same 1 test failure on both refs; no runtime probes derived. | Repository/test environment | Pre-existing failure + config | Classify pre-existing; require explicit runtime config/probes. | Policy/classification tests. |
| `logdispatch-boot` | Dependency discovery | Maven `dependency:tree` failed inside Docker because `/tmp` tmpfs did not allow Jansi native library execution; Maven also tried to use `/root` in older setup. | `src/core/executor.ts` (Docker args) / Java engine | Tooling/environment | Mount `/tmp` with `exec`, set `MAVEN_USER_HOME`/`MAVEN_OPTS` and `jansi.passthrough`, record Maven commands, and fall back to multi-module POM manifest diff if `dependency:tree` fails. | Docker Java fixture; Maven POM diff test; logdispatch rerun. |
| `digital-banking-aws` | Tests/runtime | 19/24 tests fail on both refs (environment/Testcontainers-style dependencies); no runtime service config. | Repository/environment | Pre-existing/environment + unverified runtime | Report environment/pre-existing classification and runtime diagnostics; do not blame candidate. | Policy/classification tests; lifecycle diagnostics test. |

## Misclassification risks found

1. A pre-existing baseline test failure could be confused with a candidate regression when failure counts are compared without identity. Current policy compares failure identities and emits `PRE_EXISTING_FAILURE` for shared identities.
2. A candidate build failure caused by a dependency/POM change was previously surfaced as a tool crash (`TOOL_ERROR`) when `mvn dependency:tree` failed. The engine now catches dependency-tree failure, records a diagnostic, falls back to manifest diff, and lets the candidate build failure be classified as `CANDIDATE_REGRESSION`.
3. Missing runtime execution was previously only visible in generic limitations. The runtime lifecycle now records explicit prepare/start/readiness/probes/stop/cleanup stages and `UNVERIFIED` probe executions.
4. Environment failures (submodule init, Docker daemon/image, missing install) were mixed with product failures. They now appear in `diagnostics` and `policy.classifications` categories.

## Verification plan and blockers

Before creating worktrees or containers, `buildVerificationPlan` inspects the configured project and records projects, dependency files, declared dependencies, resolved build/test commands, runtime/health configuration, available probes, expected coverage, missing configuration and blockers. The plan is stored in evidence (`plan`) and synthesized into failure classifications (`PLAN_BLOCKER` => `UNVERIFIED`).

## Remaining gaps after this task

- Real benchmark PRs that are libraries still have no runtime command; runtime probes remain `UNVERIFIED` unless a service config is supplied.
- Java/Spring Maven runtime still uses the legacy auto-launch path rather than a user-configured process command; its runtime evidence is enriched where available but not every lifecycle stage is separately recorded.
- Multi-module Maven dependency discovery is manifest/property-based when the Maven reactor cannot resolve; bytecode linkage remains best-effort in that case.
- External services (databases, Testcontainers) need explicit project fixture/setup support; Relink never invents credentials or silently mutates project files.
- Docker is still a trusted local daemon boundary; no gVisor/microVM isolation.

## Rerun results after fixes (same 16 PRs, same base/head SHAs)

Setup changes recorded:
- `aiohttp-pydiscovery` and `aiohttp-platformdirs`: added `commands.env.AIOHTTP_NO_EXTENSIONS=1` so the editable aiohttp install uses its pure-Python path after submodules were initialized. No source/refs changed.
- No other config ref or repository SHA was changed. Docker sandbox images were rebuilt with `netcat-openbsd`, `build-essential`, and `/tmp` mounted with `exec` for Maven/Jansi.

| PR | Result | Dependency changes | Build/test result | Runtime probes executed | Classifications |
| --- | --- | ---: | --- | ---: | --- |
| `aiohttp-pydiscovery` | VERIFIED | 3 | PASS/PASS (347 tests) | 0 | — |
| `aiohttp-platformdirs` | VERIFIED | 3 | PASS/PASS (345 tests) | 0 | — |
| `fastapi-users-email` | VERIFIED | 1 | PASS/PASS (588 tests) | 0 | — |
| `fastapi-users-redis` | VERIFIED | 1 | PASS/PASS (588 tests) | 0 | — |
| `httpx-crypto` | INCONCLUSIVE | 1 | FAIL/FAIL same 4/1418 tests | 0 | PRE_EXISTING_FAILURE |
| `httpx-group` | INCONCLUSIVE | 9 | FAIL/FAIL same 4/1418 tests | 0 | PRE_EXISTING_FAILURE |
| `koa-accepts` | VERIFIED | 3 | PASS/PASS (643 tests) | 0 | — |
| `nest-ws` | VERIFIED | 40 | PASS/PASS (8,291 tests) | 0 | — |
| `nest-qs` | VERIFIED | 38 | PASS/PASS (8,291 tests) | 0 | — |
| `node-fetch-tsd` | INCONCLUSIVE | 1 | FAIL/FAIL same 1/1 test | 0 | PRE_EXISTING_FAILURE |
| `care-backend` | INCONCLUSIVE | 1 | UNVERIFIED/UNVERIFIED; build/setup/runtime environment failures | 0 | ENVIRONMENT_FAILURE, PRE_EXISTING_FAILURE |
| `api-diff-springdoc` | INCONCLUSIVE | 9 | FAIL/FAIL same 7/21 tests | 0 | PRE_EXISTING_FAILURE |
| `api-diff-boot` | REGRESSION | 60 | baseline PASS tests/7 pre-existing fails; candidate build FAIL | 0 | CANDIDATE_REGRESSION, PRE_EXISTING_FAILURE |
| `math-equalsverifier` | INCONCLUSIVE | 2 | FAIL/FAIL same 1/71 test | 0 | PRE_EXISTING_FAILURE |
| `logdispatch-boot` | REGRESSION | 2 | baseline PASS (95 tests); candidate build FAIL | 0 | CANDIDATE_REGRESSION |
| `digital-banking-aws` | INCONCLUSIVE | 44 | FAIL/FAIL same 19/24 tests | 0 | PRE_EXISTING_FAILURE |

Aggregate:
- **7 VERIFIED, 2 REGRESSION, 7 INCONCLUSIVE, 0 tool errors** (previous: 5 VERIFIED, 1 REGRESSION, 9 INCONCLUSIVE, 1 tool error).
- Dependency changes detected: **16/16** (previous 10/15 completed runs).
- Candidate-only regressions detected: **2** (`api-diff-boot`, `logdispatch-boot`), both candidate build failures with distinct baseline evidence; pre-existing baseline failures were not promoted to candidate regressions.
- Successful real runtime probe executions on these 16 PRs: **0**. These benchmark configs target libraries or repositories with broken/fixture-dependent services; runtime probes are correctly recorded as `UNVERIFIED`. Controlled fixtures (Docker Flask, Docker Node, Java Maven/Gradle demo, local lifecycle) do execute live HTTP requests against baseline and candidate; `test/pipeline.test.ts` asserts request/assertion/timing evidence and dependency lifecycle stages.
- Runtime: 1,661s sequential across 16 PRs (avg 103.8s, median 68.5s, max 363s). Full rerun was executed with bounded parallel batches; no Docker/container cleanup failures were reported.

### Fixed in this task

- Recursive Node workspace/nested manifest and lockfile dependency discovery.
- Python PEP 621/optional groups/Poetry/constraints/nested requirements discovery.
- Multi-module Maven POM/property dependency discovery and graceful fallback when `mvn dependency:tree` cannot resolve a reactor.
- Git submodule initialization in temporary worktrees with diagnostics.
- Docker Maven/Jansi `/tmp` execution, home/cache environment variables, and shell-safe temp paths.
- Docker preflight diagnostics for daemon/image availability.
- Staged runtime lifecycle, HTTP/TCP readiness, runtime dependencies, request/assertion/timing evidence, and guaranteed service cleanup.
- Structured setup diagnostics and seven-category failure classification.
- Preflight verification plan with blockers/missing configuration.

### Still unresolved

- Real benchmark PRs do not supply runtime service commands; library PRs remain build/test verification or `UNVERIFIED` runtime coverage.
- Java/Spring Maven runtime still uses the legacy automatic JVM boot path; it does not yet consume `runtime.command` or record the full prepare/start/readiness/probes/stop stage model. Gradle/Node/Python use the generic lifecycle.
- Multi-module Maven dependency discovery is manifest/property-based when dependency resolution fails; bytecode linkage coverage is unavailable in that case.
- External services (DB/Testcontainers) require explicit project fixture/setup commands; Relink does not invent credentials or mutate project files.
- Docker sandbox remains a host-trusted Docker daemon boundary; no microVM/gVisor isolation.
