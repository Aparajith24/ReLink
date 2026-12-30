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
      - uses: Aparajith24/ReLink/action@v0.1.2
        with:
          config: relink.config.json   # optional; supplies project, commands, runtime, probes
          config-ref: ${{ github.event.pull_request.base.sha }}  # default; prevents a PR from editing away probes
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
- The Action reads `config` from `config-ref` (defaults to `base`) so a pull request cannot remove a probe or weaken policy by editing `relink.config.json`.
- The config file must exist at `config-ref`; create it on the base branch before enabling the check.
- The Action installs Bun (default `1.4.4`), Java 21, Node 22 and Python 3.
- With default `executor: docker`, the Action builds the sandbox images before verification; use `network: registry` (explicit opt-in) when package downloads are needed, or `executor: local` for trusted runner-only execution.
- Action examples are pinned to git tag `v0.1.2`.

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

The npm package name is `relink-cli` because `relink` is already claimed on the public registry.

## Vulnerability finding ingestion

Normalize findings from common scanners into a single JSON schema (`relink.findings.v1`):

```bash
relink --ingest osv --input osv.json --findings-out findings.json
relink --ingest snyk --input snyk.json --findings-out findings.json
relink --ingest renovate --input renovate-pr.json --findings-out findings.json
relink --ingest dependabot --input dependabot-alerts.json --findings-out findings.json
```

Accepted input shapes:

- `osv`: OSV JSON objects or arrays, `{ "vulns": [...] }`, and `{ "results": [{ "vulns": [...] }] }`.
- `snyk`: Snyk CLI JSON with `vulnerabilities`, `issues`, or `vulns`; extracts package name, version, fixed versions, identifiers, manifest file, and severity.
- `dependabot`: GitHub REST Dependabot alerts (`[{ dependency, security_advisory, security_vulnerability }]`) or GraphQL `vulnerabilityAlerts.nodes`.
- `renovate`: update records (`updates`, `findings`, `upgrades`), or a Renovate PR object with `title`, `body`, and optional `files` (parses package name, from/to versions, GHSA/CVE references, manifest path, and ecosystem).

Fetch open Dependabot alerts directly from the GitHub API:

```bash
GITHUB_TOKEN=... relink --ingest dependabot --github-repo owner/name --findings-out findings.json
```

GitHub App credentials are also supported. Set `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` or
`GITHUB_APP_PRIVATE_KEY_PATH`, and `GITHUB_APP_INSTALLATION_ID`. ReLink signs an RS256 App JWT and
exchanges it for an installation token. Use `--github-token-env NAME` to read a token from a
different environment variable.

Attach normalized findings to a verification run:

```bash
relink --config relink.config.json --findings findings.json \
  --fail-on-regression --fail-on-unverified
```

Findings appear in `relink-evidence.json` under `findings`, in `relink-summary.json`, and in the
report section "Vulnerability findings".

## GitHub App webhook handling

Verify and normalize GitHub webhook payloads from the CLI:

```bash
RELINK_WEBHOOK_SECRET="$GITHUB_WEBHOOK_SECRET" \
  relink --webhook-event pull_request \
  --webhook-payload event.json \
  --webhook-signature "sha256=..." \
  --webhook-out event-plan.json
```

The CLI verifies the `X-Hub-Signature-256` HMAC before parsing, then emits a
`relink.webhook.v1` document:

- `pull_request`: repository, clone URL, installation ID, PR number, title, author, head/base refs
  and SHAs, and dependency-upgrade detection (`updateSources` for Dependabot, Renovate, and
  dependency PR heuristics).
- `dependabot_alert` and `repository_vulnerability_alert`: parsed findings in the normalized
  schema.
- `ping` and unknown events: `{ "kind": "ignored" }`.

The exported TypeScript helpers in `src/core/github-app.ts` include:

- `createGitHubAppJwt`, `requestGitHubInstallationToken`, `resolveGitHubTokenFromEnv`
- `verifyGitHubWebhookSignature`, `signGitHubWebhookPayload`, `handleGitHubWebhook`
- `GitHubRestClient` methods: `listDependabotAlerts`, `listPullRequestFiles`, `createCheckRun`,
  `updateCheckRun`, and `upsertPullRequestComment`

A hosted service that receives webhooks, clones the repository, and triggers verification runs is
not included yet; the webhook handling and API client layer are ready to build on.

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

No local Bun/Java/Maven install is required if Docker is available:

```bash
docker run --rm -v "$PWD:/work" -w /work "$(docker build -q -f docker/demo.Dockerfile .)"
```

Without Docker:

```bash
bun install
bun run demo
```

`bun run demo` uses `--demo --executor local`, creates an ephemeral Java SnakeYAML project, runs baseline/candidate/remediated verification, and writes `relink-report.md`, `relink-summary.json` and `relink-evidence.json` in the current directory. Expected result: `REGRESSION` (`POST /api/invoices/export-yaml`: `200 → 500`, remediated `200`). The local executor is not sandboxed; use Docker for real repositories. After installing the `relink` package, `relink --demo` works from any directory using the bundled fixture.
