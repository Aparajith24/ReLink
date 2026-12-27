# Contributing

Contributions are welcome. Open an issue for substantial design changes; keep changes focused and add tests for behavior changes.

## Repository layout

- `src/cli.ts` — CLI argument parsing, demo mode and output paths.
- `src/core/` — language-neutral config validation, run lifecycle, policy, plans, evidence, reporting, redaction, local/Docker execution, runtime probes, discovery, failure reasons and AI config planning.
- `src/adapters/` — Node/TypeScript, Python, Java Maven/Spring and Java Gradle adapters.
- `src/verification-engine.ts`, `maven-adapter.ts`, `spring-graph.ts`, `java-source-analyzer.ts`, `jacoco.ts`, `request-derivation.ts`, `test-generator.ts`, `bytecode-index.ts` — deep Java/Spring static analysis and legacy Maven verification engine.
- `test/` — automated unit, integration and Docker fixtures.
- `java-service/` — controlled Maven SnakeYAML regression fixture.
- `action/`, `.github/workflows/`, `maven-plugin/` — CI wrappers.
- `tools/bytecode-indexer/` — ASM helper invoked for Java bytecode indexing.
- `docker/` — sandbox images for Node, Python (3.9/3.12/3.14) and Java, plus local database bootstrap scripts.
- `docs/` — architecture, configuration, integration, security and validation docs.

## Contributor checks

```bash
bun install
bun run typecheck       # TypeScript strict check
bun run test:unit       # fast tests (no Docker containers required)
bun run test            # full suite including Docker fixtures when available
bun run check           # typecheck + full suite
bun run build:npm       # bundled CLI in dist/cli.js
bun run docker:build    # build the five sandbox images
mvn -q -f maven-plugin/pom.xml package -DskipTests
```

Docker fixtures skip when Docker or the sandbox images are unavailable; run `bun run docker:build` first for full coverage. Add a controlled regression fixture whenever changing probe derivation, dependency parsing, execution isolation or failure classification.

## License and sign-off

Sign off commits with `git commit -s` under the Developer Certificate of Origin (https://developercertificate.org/); no CLA is required. By contributing you agree your contributions are licensed under Apache-2.0. Do not submit code copied from incompatible licenses or employer-owned work without permission.

**License:** Apache License 2.0 — see `LICENSE` and `NOTICE`.

## Third-party notices

ReLink's own source is licensed under Apache-2.0. Third-party components (not vendored) used by manifests/tools/tests include: TypeScript (Apache-2.0), `@types/node` and `undici-types` (MIT), ASM 9.7.1 (BSD-3-Clause, resolved via Maven for bytecode indexing), Jackson/SnakeYAML (Apache-2.0), JUnit Jupiter (EPL-2.0), Maven plugins/base libraries (Apache-2.0), and Docker base images (`node:22-bookworm-slim`, `python:3.12-slim`, `maven:3.9-eclipse-temurin-21`, Gradle 8.10.2) under their upstream licenses. GitHub Actions and external benchmark repositories keep their own licenses. When distributing a binary/container bundle, regenerate notices for the exact shipped versions and include upstream license texts. ReLink is an independent project and is not affiliated with or endorsed by any scanner, AI coding assistant, cloud provider or employer mentioned in its documentation.
