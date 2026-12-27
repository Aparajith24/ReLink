# CI integrations and packaging

## GitHub Action

`action/action.yml` is a composite Action that installs dependencies, runs Relink on PR refs, uploads report/summary/evidence and optionally posts/updates a PR comment.

```yaml
permissions:
  contents: read
  pull-requests: write
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with: { fetch-depth: 0 }
      - uses: Aparajith24/ReLink/action@master
        with:
          config: relink.config.json   # optional; supplies project, commands, runtime, probes
          project: .
          base: ${{ github.event.pull_request.base.sha }}
          candidate: ${{ github.event.pull_request.head.sha }}
          fail-on-regression: "true"
          fail-on-unverified: "true"
          network: none
```

`.github/workflows/relink-verify.yml` triggers on dependency manifests/lockfiles. It sets `fail-on-unverified: "false"` for the bundled fixture because that project does not declare runtime probes; set it to `"true"` in your own workflow for a strict gate.

Requirements:

- `fetch-depth: 0` so both refs are available.
- Project toolchain/credentials in the runner.
- `pull-requests: write` for PR comments (comments are skipped for fork PRs where the token is read-only).
- The Action installs Bun (default `1.4.4`), Java 21, Node 22 and Python 3.
- With default `executor: docker`, the Action builds the sandbox images before verification; use `network: registry` (explicit opt-in) when package downloads are needed, or `executor: local` for trusted runner-only execution.
- Pin examples to a version tag or full commit SHA once a new release tag is cut.

## Maven plugin

```bash
mvn -f maven-plugin/pom.xml install
mvn com.relink:relink-maven-plugin:0.1.0:verify \
  -Drelink.config=relink.config.json \
  -Drelink.executor=docker -Drelink.network=registry \
  -Drelink.failOnRegression=true
# Or direct flags: -Drelink.base=origin/main -Drelink.candidate=HEAD
```

The plugin invokes `npx --yes relink-cli` by default (override `-Drelink.command=...`) and writes `target/relink-report.md`, `target/relink-summary.json` and `target/relink-evidence.json` (or the `relink.evidence` override). Parameters include `relink.config`, `relink.base`, `relink.candidate`, `relink.project`, `relink.ecosystem`, `relink.executor`, `relink.network`, `relink.evidence`, `relink.failOnRegression` and `relink.failOnUnverified`.

The npm package name is `relink-cli` because `relink` is already claimed on the public registry; publishing has not been performed and registry availability must be rechecked before publish.

## npm packaging

```bash
bun run build:npm
npm pack
npm i -g ./relink-cli-*.tgz
relink --help
relink-docker   # build the five sandbox images from the packaged Dockerfiles
```

Node 18+ is required for the bundled CLI. The package includes Dockerfiles, the Docker build helper, the demo fixture and `docs/`.

## Demo

```bash
bun install
bun run demo
```

`bun run demo` uses `--demo --executor local`, creates an ephemeral Java SnakeYAML project, runs baseline/candidate/remediated verification, and writes `relink-report.md`, `relink-summary.json` and `relink-evidence.json` in the current directory. Expected result: `REGRESSION` (`POST /api/invoices/export-yaml`: `200 → 500`, remediated `200`). The local executor is not sandboxed; use Docker for real repositories. After installing the `relink` package, `relink --demo` works from any directory using the bundled fixture.
