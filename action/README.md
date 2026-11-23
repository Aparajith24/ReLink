# ReLink GitHub Action

Runs ReLink on an existing dependency-update PR and comments the verification matrix:
which routes were reached, which were probed, and whether behaviour changed. Comment-only
by default for trials (`fail-on-regression: "false"`); flip it to `"true"` to block merges.

The tool runs inside your CI. Your source never leaves your runners.

## Copy-paste for Dependabot / Renovate PRs

See `examples/dependabot.yml`, or paste:

```yaml
permissions:
  contents: read
  pull-requests: write

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: Aparajith24/ReLink/action@main
        with:
          project: .
          base: ${{ github.event.pull_request.base.sha }}
          candidate: ${{ github.event.pull_request.head.sha }}
          fail-on-regression: "false"
```

## Inputs

| Input | Default | Meaning |
| --- | --- | --- |
| `project` | `.` | Maven project path inside the repository |
| `base` | required | Baseline ref (pre-upgrade) |
| `candidate` | `HEAD` | Upgrade ref |
| `fail-on-regression` | `true` | Exit non-zero when a probed route regresses |
| `comment` | `true` | Post/update one PR comment with the report |
| `github-token` | `${{ github.token }}` | Token for the comment (`pull-requests: write`) |
| `out` / `json` | `relink-report.md` / `relink-summary.json` | Report and summary paths |

Outputs: `report` (absolute path), `regressions` (count).

## Requirements

- `fetch-depth: 0` so both refs are available.
- JDK 21 and Maven are installed by the action; the project must build with `mvn`.
- A pull-request workflow with `pull-requests: write` for the comment.

## What it reports

- Build status of baseline and candidate.
- Existing test results (Surefire-executed test cases).
- Routes reached by the changed dependency, with `reached` / `unknown` / `not_reached`.
- Live probe results: `PASS`, `FAIL`, or `unverified` with the reason.
- The exact runtime failure (`NoSuchMethodError`, stack frame, HTTP status) when a route regresses.
