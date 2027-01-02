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

## GitHub App helpers and webhook verification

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

## Hosted GitHub App webhook service (`relink-webhook`)

`relink-webhook` is a long-running HTTP service that receives GitHub App webhooks, verifies the
HMAC signature, clones the pull request commits, runs ReLink verification, and reports the result
as a GitHub check run and pull request comment. It is the automated, self-hosted counterpart to
the composite Action.

For each dependency-upgrade `pull_request` webhook (`opened`, `synchronize`, `reopened`,
`ready_for_review`) it:

1. Verifies `X-Hub-Signature-256` against the webhook secret before parsing JSON.
2. Exchanges the GitHub App private key for an installation token (cached until near expiry), or
   uses `GITHUB_TOKEN` when no App credentials are configured.
3. Creates an in-progress `ReLink verification` check run on the pull request head commit.
4. Clones the base and head commits into a per-job workspace (shallow fetch by SHA with ref
   fallbacks), checks out the base commit, and removes the workspace after the job.
5. Runs the ReLink CLI: if `relink.config.json` exists at the base commit it is loaded from that
   commit (`--config-ref`), otherwise deterministic auto-configuration is used. The executor and
   network mode are forced from service settings.
6. Persists report, summary, evidence and command logs under `RELINK_ARTIFACTS_DIR`, posts or
   updates a pull request comment containing the report, and completes the check run.

Check run conclusions: `VERIFIED` -> `success`, `REGRESSION` -> `failure`, `INCONCLUSIVE` and
`UNVERIFIED` -> `neutral`, job failure -> `failure`. The service never merges a pull request.

### Run it

```bash
# Build the sandbox images once on the host (Docker daemon required).
bun run docker:build

export RELINK_WEBHOOK_SECRET="$(openssl rand -hex 32)"   # same value configured in GitHub
export GITHUB_APP_ID=123456
export GITHUB_APP_PRIVATE_KEY_PATH=/etc/relink/app.pem
export RELINK_HOST=0.0.0.0
export RELINK_PORT=3000

bun run webhook
# from the built package:
# relink-webhook
```

Expose `POST /webhook` through a TLS-terminating reverse proxy and set the GitHub App webhook URL
to `https://<host>/webhook`. `GET /healthz` returns queue counters and readiness; `GET /` lists
the endpoints.

GitHub App permissions: **Contents: read** (clone), **Checks: write** (check runs),
**Pull requests: write** and **Issues: write** (pull request comments), **Metadata: read**.
Subscribe to the **Pull request** event. Installation IDs come from each webhook payload.

### Behavior and limits

- By default only pull requests detected as dependency upgrades (Dependabot, Renovate, or
  dependency bump heuristics) are verified; drafts and other actions are acknowledged and ignored.
  Set `RELINK_VERIFY_ALL_PRS=1` to verify every pull request and `RELINK_VERIFY_DRAFTS=1` to
  include drafts.
- Duplicate deliveries for the same `repo#pr@headSha` while a job is queued or running return
  `200` with `duplicate: true` and do not enqueue another run.
- Jobs are bounded by `RELINK_MAX_CONCURRENCY` (default 1), `RELINK_MAX_QUEUE` (default 100) and
  `RELINK_JOB_TIMEOUT_MS` (default 30 minutes). Timed-out child process groups are terminated.
- `RELINK_EXECUTOR` defaults to `docker`; `RELINK_NETWORK` defaults to `registry` because package
  installs normally need registry access. Set `RELINK_NETWORK=none` with a pre-warmed cache for
  offline runs. `RELINK_EXECUTOR=local` is for local testing only and is not sandboxed.
- Clone URLs must use `https://` on `RELINK_GIT_HOST` (default `github.com`); credentials in
  clone URLs are rejected and tokens are passed to `git` through an ephemeral environment header,
  not written to the URL or disk. `RELINK_ALLOW_LOCAL_CLONES=1` permits `file://` clones for local
  testing only.
- The verification child process receives only a minimal environment (`PATH`, `HOME`, `TMPDIR`,
  `LANG`, Docker client variables) plus names listed in `RELINK_CHILD_ENV_ALLOWLIST`
  (comma-separated, for project secrets referenced by `relink.config.json`). GitHub App
  credentials and the webhook secret are never forwarded to project commands.
- `dependabot_alert` webhooks are acknowledged but not verified because they carry no pull
  request refs.
- Artifacts are kept per job under `RELINK_ARTIFACTS_DIR`; cloned workspaces are deleted after
  each job. The service has no database, artifact UI or multi-tenant sandboxing. See
  `docs/SECURITY.md`.

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `RELINK_WEBHOOK_SECRET` (or `GITHUB_WEBHOOK_SECRET`) | required | HMAC secret configured on the GitHub webhook |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` or `GITHUB_APP_PRIVATE_KEY_PATH` | none | GitHub App credentials for installation tokens |
| `GITHUB_APP_INSTALLATION_ID` | none | Optional fallback installation ID for CLI commands; webhooks carry their own |
| `GITHUB_TOKEN` / `GH_TOKEN` | none | Static token fallback and CLI credential used when App credentials are absent |
| `RELINK_HOST` (or `HOST`) | `127.0.0.1` | Bind address (`0.0.0.0` in containers) |
| `RELINK_PORT` (or `PORT`) | `3000` | Bind port |
| `RELINK_WORK_DIR` | `<tmpdir>/relink-webhook` | Base directory for per-job workspaces |
| `RELINK_ARTIFACTS_DIR` | `<workDir>/artifacts` | Persistent report/summary/evidence/log storage |
| `RELINK_EXECUTOR` | `docker` | `docker` or `local` (local is unsandboxed, dev only) |
| `RELINK_NETWORK` | `registry` | `registry` or `none` passed to the CLI |
| `RELINK_MAX_CONCURRENCY` | `1` | Maximum parallel verification jobs |
| `RELINK_MAX_QUEUE` | `100` | Maximum queued jobs before `503` |
| `RELINK_JOB_TIMEOUT_MS` | `1800000` | Per-job timeout in milliseconds |
| `RELINK_VERIFY_ALL_PRS` | `false` | Verify non-dependency pull requests too |
| `RELINK_VERIFY_DRAFTS` | `false` | Verify draft pull requests |
| `RELINK_CHECK_NAME` | `ReLink verification` | Check run name |
| `RELINK_GITHUB_API_BASE` | `https://api.github.com` | GitHub API base URL (GitHub Enterprise Server) |
| `RELINK_GIT_HOST` | `github.com` | Allowed clone URL host |
| `RELINK_ALLOW_LOCAL_CLONES` | `false` | Permit `file://` clone URLs (tests only) |
| `RELINK_MAX_BODY_BYTES` | `10485760` | Maximum webhook body size |
| `RELINK_CHILD_ENV_ALLOWLIST` | empty | Comma-separated environment variable names forwarded to verification |
| `RELINK_CLI_ENTRY` | auto-detected | Path to the CLI script (`dist/cli.js` or `src/cli.ts`) |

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
