# ReLink benchmark v2

Generated: 2026-11-23T15:38:24.880Z

Scope: three external repositories, controlled local branches only. No CVE claims are made against upstream projects.

## Experiment 1 — baseline vs identical commit

| Repository | HEAD | Classes | Routes | Verifiable (test-derived request) | Unresolved methods | Surefire-executed tests | Baseline failures | Seconds | Notes |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| `TestingRepository` | `009ef1e` | 5 | 2 | 1 | 3 | 10 | 0 | 5.2 | 3 methods contain unresolved app-internal calls (framework interfaces) |
| `spring-petclinic` | `500158f` | 30 | 17 | 17 | 5 | 79 | 0 | 15.7 | 5 methods contain unresolved app-internal calls (framework interfaces) |
| `jhipster-sample-app` | `6b000b5` | 91 | 37 | 19 | 34 | 53 | 0 | 84.7 | 34 methods contain unresolved app-internal calls (framework interfaces) |

Expected: 0 changed dependencies, 0 probes, 0 false positives. Any detection here is a false positive by construction.

## Five-experiment matrix

| Repository | 1. Identical commit | 2. Ordinary upgrade | 3. Controlled regression | 4. Pre-existing failure | 5. Uncovered route |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `TestingRepository` | Done | Done | Done | Done | Done |
| `spring-petclinic` | Done | Done | Done | Done | Done |
| `jhipster-sample-app` | Done | Done | Done | Done | Done |

`java-service` fixture (positive controls for 3/4/5):

| Fixture | 3. Known failure | 4. Pre-existing failure | 5. Uncovered route |
| :--- | :---: | :---: | :---: |
| `java-service` | Done | Done | Done |

## Detection evidence (controlled regressions)

| Repo | Setup | Detected | False positives | Evidence |
| :--- | :--- | :--- | :---: | :--- |
| `TestingRepository` | mockito-core 5.14.2 -> 5.15.2 (test scope) | 1 changed dependency identified; 10/10 tests pass both refs; no regression claimed | 0 | `reports/exp2-TestingRepository.md` |
| `TestingRepository` | parent-lib 1.0 + forced child-lib 2.0 behind GET /api/invoices/format | Baseline 200, candidate 500 NoSuchMethodError, remediated 200; 10/10 tests green on all refs | 0 | `reports/exp3-TestingRepository.md` |
| `TestingRepository` | endpoint throws on baseline and candidate | Both refs 500, labelled pre-existing; 10/10 tests pass; no regression claimed | 0 | `reports/exp4-TestingRepository.md` |
| `TestingRepository` | affected route had zero test references | Route reported with Existing Tests: None before verification | 0 | `reports/exp3-TestingRepository.md` |
| `spring-petclinic` | parent-lib 1.0 -> 1.1 (brings child-lib 2.0) | Parent and child upgrades identified; 79/79 tests pass both refs; route 200/200; no regression | 0 | `reports/exp2-spring-petclinic.md` |
| `spring-petclinic` | parent-lib 1.0 + forced child-lib 2.0 behind GET /api/invoices/format | Baseline 200, candidate 500 NoSuchMethodError, remediated 200; 79/79 tests green on all refs | 0 | `reports/exp3-spring-petclinic.md` |
| `spring-petclinic` | endpoint throws on baseline and candidate | Both refs 500, labelled pre-existing; 79/79 tests pass; no regression claimed | 0 | `reports/exp4-spring-petclinic.md` |
| `spring-petclinic` | affected route had zero test references | Route reported with Existing Tests: None before verification | 0 | `reports/exp3-spring-petclinic.md` |
| `jhipster-sample-app` | parent-lib 1.0 -> 1.1 (brings child-lib 2.0) | Parent and child upgrades identified; 53/53 tests pass both refs; route 200/200; no regression | 0 | `reports/exp2-jhipster.md` |
| `jhipster-sample-app` | parent-lib 1.0 + direct child-lib 2.0 behind GET /api/eval/invoice-format | Baseline 200, candidate 500 NoSuchMethodError, remediated 200; 53/53 tests green on all refs | 0 | `reports/exp3-jhipster.md` |
| `jhipster-sample-app` | endpoint throws on baseline and candidate | Both refs 500, labelled pre-existing; 53/53 tests pass; no regression claimed | 0 | `reports/exp4-jhipster.md` |
| `jhipster-sample-app` | affected route had zero test references | Route reported with Existing Tests: None before verification | 0 | `reports/exp3-jhipster.md` |
| `java-service` | transitive snakeyaml 1.31 -> 2.2 via jackson-dataformat-yaml 2.13.4 | Generated JUnit fails and HTTP returns 500 NoSuchMethodError; baseline and remediated pass | 0 | `docs/JAVA_UPGRADE_VERIFICATION_REPORT.md` |
| `java-service` | export endpoint throws on baseline and candidate | Both refs HTTP 500; reported as pre-existing, not attributed to the upgrade | 0 | `reports/exp4-preexisting-failure.md` |
| `java-service` | export route has zero test references | 1 uncovered call site and 1 route with Existing Tests: None | 0 | `docs/JAVA_UPGRADE_VERIFICATION_REPORT.md` |

## What the benchmark proves / does not prove

Proven:

- Route discovery, handler mapping and reachability run on three unfamiliar Spring codebases with zero hardcoded endpoints.
- All five experiments completed on all three external repositories (Experiment 5 is derived from the Experiment 3 run: the affected route had no test references).
- A dependency upgrade that keeps `mvn test` green (79/79 PetClinic, 10/10 TestingRepository) is caught as a runtime regression on the affected route.
- Pre-existing failures are not attributed to the upgrade.
- Unresolvable framework calls are surfaced as `unknown`, not silently treated as safe.
- Unverifiable routes (non-GET, path variables) are reported with reasons instead of being probed with invented inputs.

Not proven:

- Regressions are controlled local fixtures; no historical Snyk/Dependabot PR was ingested.
- Experiment 5 has no separate execution: it records that the affected route was not covered by existing tests.
- Generated JUnit regression tests still only support `public static` methods with a single String argument; Spring routes rely on HTTP verification.
- Extracting a valid request body for POST/PUT routes is not implemented.
- Multi-module reactors are not analysed.
- Historical Snyk/Dependabot PRs were not ingested; upgrades are controlled local branches.

## Method

- Controlled binary incompatibility: local Maven fixture `com.example.eval:parent-lib:1.0` compiled against `child-lib:1.0` (`Greeter(String)`); the candidate forces `child-lib:2.0` which removes that constructor. Compile stays green; the endpoint throws `NoSuchMethodError` at runtime.
- Baseline and remediated refs are verified with the same probes; a candidate-only failure is a detection, an identical failure is pre-existing.
- JaCoCo is run through the plugin goals; when the project already binds JaCoCo, the agent is not attached twice.
- After the jhipster run, bodyless non-GET probing was disabled; that artifact still contains one pre-existing `400` row for a POST route, labelled pre-existing.
- "Surefire-executed tests" counts test cases executed by the Maven build. Earlier figures of 81 (PetClinic) and 214 (JHipster) came from counting `@Test` annotations in source, which over-counts; they are not used here.
- Reproduce from a fresh clone: `bun install`, `bun run fixtures:setup`, `bun run benchmark:setup`, `bun run benchmark`, `bun run benchmark:report`.
- Times include Maven resolution and JVM startup and are machine-specific.
