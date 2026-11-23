# ReLink GitHub Action

Verifies that a dependency-upgrade branch still behaves like its baseline, and fails the
job when a reached route regresses.

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 0

- id: relink
  uses: <owner>/<repo>/action@main
  with:
    project: services/orders
    base: ${{ github.event.pull_request.base.sha }}
    candidate: ${{ github.event.pull_request.head.sha }}
    fail-on-regression: "true"

- uses: actions/github-script@v7
  with:
    script: |
      const fs = require('fs');
      const body = fs.readFileSync('relink-report.md', 'utf8');
      await github.rest.issues.createComment({
        ...context.repo,
        issue_number: context.issue.number,
        body: `<!-- relink-report -->\n${body}`,
      });
```

Outputs: `report` (markdown path) and `regressions` (count from `relink-summary.json`).

Requirements: JDK 21 and Maven on the runner (the action sets both up), and a full
checkout (`fetch-depth: 0`) so the baseline and candidate refs are available.
