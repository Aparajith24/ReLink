# DepBench candidate triage for ReLink

Source: DepBench (Nov 2026) — 4,660 dependency-update PRs mined, 203 validated
upgrade-and-repair tasks across Java, JavaScript, Go, Rust and Python.

ReLink currently supports **Java + Maven single-module** projects. Language and reactor
structure therefore decide eligibility before any PR is run.

## Eligibility

| # | PR | Build system | Reactor | Eligible today | Reason |
| --- | --- | --- | --- | --- | --- |
| 1 | harvard-lil/js-wacz #41 | npm | — | No | JavaScript |
| 2 | openai/openai-node #3418 | npm | — | No | TypeScript |
| 3 | PostHog/posthog-react-native #5244 | npm | — | No | React Native |
| 4 | ArcadeData/arcadedb #2808 | Maven | multi (engine, network, grpc, server, …) | No | multi-module; Java 21 |
| 5 | w3cj/create-typescript-app #1489 | pnpm | — | No | TypeScript |
| 6 | AxonFramework/AxonFramework #1654 | Maven | multi | No | multi-module; PR is hibernate-validator 6→7 (2020) |
| 7 | actix/actix-web #554 | Cargo | — | No | Rust |
| 8 | Graylog2/graylog2-server #21446 | Maven | multi | No | multi-module; Java 17 |
| 9 | INRIA/spoon #6087 | Maven | **single** | **Yes** | verified below |
| 10 | “renoglaab #30” | Go | — | No | Go; link is a search result, not a verifiable repo |

Net: 1 of 10 is runnable today. Three of the four Java candidates are blocked on
multi-module reactor support, not on language.

## Spoon #6087 — verified four-state result

- Base: `fa61deb93361c2a665917e3669223bba97541f4d`
- PR head (repaired): `0cd9ff5dd7c9c4acf17cacfd2326099b50caac8f`
- Upgrade: `org.eclipse.jdt:org.eclipse.jdt.core` `3.39.0 → 3.40.0`
- Repair: 3 files (`JDTTreeBuilder`, `ParentExiter`, reactivated regression test)

| State | Build | Tests | Result |
| --- | --- | --- | --- |
| Baseline (`fa61deb`) | `mvn -DskipTests test-compile` ok | not run | PASS |
| Upgrade only (base + pom bump) | **compile error** | n/a | FAIL |
| Repaired (`0cd9ff5`) | ok | `ElasticsearchStackoverflowTest` passes | PASS |

Failure evidence (upgrade only):

```
ParentExiter.java:[507,73] cannot find symbol
  symbol:   variable isExpr
  location: class org.eclipse.jdt.internal.compiler.ast.CaseStatement
```

## What this case measures for ReLink

| Metric | Result |
| --- | --- |
| Upgrade detection | yes — `org.eclipse.jdt:org.eclipse.jdt.core 3.39.0 → 3.40.0` |
| Compatibility detection | yes, as a **build failure** on the candidate |
| Runtime regression detection | not exercised — candidate dies at compile time |
| Repair success | no — required fix is source adaptation (`isExpr` → `isSwitchRule`), outside parent-bump remediation |
| Evidence quality | exact symbol and file:line from the build log |
| Human intervention | full source fix |

This is a valid compile-compatibility benchmark case, but it is **not** evidence for the
runtime-verification claim. Cases where the upgrade builds but behaviour changes remain the
important target.

## Reproduce

```bash
bash benchmark/depbench/spoon.sh
```

The script fetches the two SHAs, runs the three states, and prints PASS/FAIL for each.

## Next selection criteria

To exercise runtime verification, pick cases that satisfy all of:

1. Java + Maven, single module.
2. Upgrade-only state **builds** (`mvn -DskipTests test-compile` passes).
3. Upgrade-only state fails tests or an endpoint probe.
4. Repair is source-level, not only a version bump.

Otherwise the benchmark measures compile compatibility, which `mvn` already blocks.
