# Validation and benchmarks

## Automated checks

| Check | Result |
| --- | --- |
| `bun run typecheck` | Pass |
| `bun run test` | **111 pass, 6 skip, 0 fail**; 679 `expect()` calls across 12 files; ~75s (6 Docker fixture tests skipped when Docker daemon unavailable; with Docker images available, 117 tests run) |
| `bun run build:npm` | Pass; bundled `dist/cli.js` (`0.58 MB`) |
| `npm pack --dry-run` | Pass; 16 files, 155.6 kB tarball (includes Dockerfiles, build helper and demo fixture) |
| `mvn -q -f maven-plugin/pom.xml package -DskipTests` | Pass |
| Hosted GitHub CI (`.github/workflows/ci.yml`) | Pass; tests, build, npm pack and Maven plugin build on Ubuntu |
| Hosted ReLink Action workflow (`workflow_dispatch`) | Pass; tests `1/1` passed on both refs, policy `UNVERIFIED` without configured runtime probes, report/evidence artifacts uploaded |
| Maven plugin end-to-end | Pass; `relink:0.1.0:verify` ran the CLI against `java-service` and wrote reports |
| Fresh clone verification | Pass; `bun install`, `bun run demo` produced the expected `REGRESSION` (`200 → 500 → 200`) |

The test files cover config/validation, state transitions, policy/classification, evidence and behavior graph, probe derivation, semantic assertions, response normalization, repeated probes, latency comparisons, secrets/redaction, monorepo services, submodule preparation, Docker isolation/timeout/cleanup, deterministic discovery/auto-config, smoke preflight, opt-in AI config planning/repair, and controlled regression fixtures.

## Controlled regression fixtures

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
| Deterministic discovery / auto-config fixture | Node workspace, FastAPI (including `create_app` factories and `src/` layout), multi-module Spring Boot and unsupported-framework profiles are discovered; framework-specific startup/probes are derived; external services and env blockers are reported honestly; generated Node config runs live probes and catches a candidate-only `500` regression |
| Framework probe derivation fixture | Mounted Express routers, Nest controller prefixes, Fastify route objects, Django `include()` prefixes and safe route filtering are derived without dynamic routes or unsafe methods |
| Smoke preflight fixture | Candidate-only install/start/readiness and one health probe pass or fail; missing runtime/probes returns `BLOCKED`; worktree is cleaned up on all paths |
| AI config planning / repair fixture | Mock OpenAI-compatible endpoint returns proposals; forbidden assertions/expectedStatus/normalization/secret refs are rejected and retried; accepted local smoke runs a live HTTP probe; CLI writes `relink.ai-audit.v1` without API keys; repaired smoke succeeds |

## Real dependency PR validation

| Public PR | Stack | Result | Runtime evidence |
| --- | --- | --- | --- |
| `nestjs/typescript-starter#397` — Vite lockfile upgrade | Node/TS | `VERIFIED` | `GET /` `200 / 200` with body comparison; ~20.6s |
| `render-examples/render-workflows-examples-python#47` — FastAPI `0.165.0 → 0.165.2` | Python | `VERIFIED` | `GET /healthz` `200 / 200`; `GET /jobs/not-a-run` expected `404 / 404`; ~12.5s |
| `aradovanJava/thermohub-cra-demo#11` — Spring Boot parent `4.1.2 → 4.2.0` | Java/Spring | `VERIFIED` | `GET /actuator/health` `200 / 200`; authenticated `GET /api/devices` `200 / 200` with equal body SHA-256; Maven module tests `3/3` passed on both refs; ~70s |

A separate 16-PR Dependabot benchmark across Node, Python and Java produced **7 `VERIFIED`, 2 `REGRESSION`, 7 `INCONCLUSIVE` and 0 tool errors** after pipeline hardening; dependency changes were detected in **16/16** runs. That benchmark used library/broken-baseline repositories with no configured runtime service, so it produced **0 live runtime probes**; average runtime was 103.8s (median 68.5s, max 363s). The three application PRs above are the live-probe validation.

## P1 real-world application benchmark

A P1 benchmark ran **21 additional public application repositories** with generic auto-configuration (automatic project discovery, ecosystem detection, dependency install heuristics and same-commit baseline/candidate refs; no repository-specific source edits or per-repository code fixes) across Node/TypeScript, Python and Java/Spring.

| Metric | Result |
| --- | --- |
| Repositories attempted | 21 |
| Decision: `VERIFIED` | **10** |
| Decision: `INCONCLUSIVE` | 8 |
| Decision: `BLOCKED` by discovery preflight | 3 |
| Decision: `UNVERIFIED` / `TIMEOUT` | 0 |
| Build coverage achieved | 16 / 21 |
| Runtime-probe coverage achieved | 18 / 21 |
| Test coverage achieved | 11 / 21 |
| Probe records (baseline + candidate, all outcomes) | 120 |
| Same-commit false `REGRESSION` signals | 0 |
| `VERIFIED` without runtime probes | 0 |

`VERIFIED` repositories: `express-example`, `express-typescript`, `flask-by-example`, `gs-rest-service`, `gs-serving-web-content`, `gs-spring-boot`, `gs-uploading-files`, `microblog`, `spring-petclinic`, `spring-petclinic-rest`.

The rerun improved from 1 to 10 `VERIFIED` repositories after generic changes including auto-provisioning PostgreSQL, MySQL/MariaDB and MongoDB for detected services (throwaway local credentials/implicit local databases inside the sandbox), automatic connection-string/env injection, hardcoded Node port detection, Python version/image selection (3.9 / 3.12 / 3.14), Flask/FastAPI route-prefix discovery and auth-route filtering, Java Spring `server.servlet.context-path` probe prefixing, skipping the `git-commit-id` Maven plugin in Docker worktrees, and exposing user-local Python console scripts on the sandbox `PATH`.

Remaining `INCONCLUSIVE` repositories are honest application/environment failures: `fastapi-crud-sync` (pre-existing `anyio`/Starlette incompatibility), `flask-realworld-example-app` (legacy Flask-SQLAlchemy incompatible with unpinned Flask), `full-stack-fastapi-postgresql` and `full-stack-fastapi-template` (need built frontend/template env), `node-express-realworld-example-app` (pre-existing test failures), `spring-boot-realworld-example-app` (old Gradle plugin incompatible with sandbox Gradle), `nestjs-realworld-example-app` (pre-existing Yarn lockfile mismatch and missing TypeScript build), and `node-express-mongoose` (ephemeral MongoDB and live probes work, but existing tests fail on both refs).

`BLOCKED` repositories: `gs-accessing-data-jpa` and `gs-scheduling-tasks` (no safe HTTP probes), `template-nodejs` (no safe HTTP probes).

The benchmark emits structured reasons such as `TEST_FAILED`, `APPLICATION_FAILED_TO_START`, `PROBE_EXECUTION_FAILED`, `BUILD_FAILED`, `ROUTE_DISCOVERY_FAILED` and `DATABASE_UNAVAILABLE`, with developer-facing guidance instead of only opaque pass/fail categories.

Real-repository outcomes depend on the configured service command, readiness check and probes. The fixture suite is the primary source of truth; absent coverage is reported as `UNVERIFIED`, not claimed as safe.
