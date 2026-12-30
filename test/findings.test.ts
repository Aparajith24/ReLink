import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseCliArgs } from "../src/core/config.js";
import { signGitHubWebhookPayload } from "../src/core/github-app.js";
import {
  buildFindingsDocument,
  dedupeFindings,
  FindingError,
  normalizeFindingSeverity,
  parseFindingSource,
  parseFindings,
  parseOsvFindings,
  parseSnykFindings,
  parseDependabotFindings,
  parseRenovateFindings,
  validateFindingsDocument,
} from "../src/core/findings.js";
import {
  commitFiles,
  createBranch,
  initGitRepo,
  makeTempDir,
  readJson,
  removeDir,
  writeConfig,
} from "./helpers.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) removeDir(tempDirs.pop()!);
});

describe("finding source parsing", () => {
  test("parses OSV vulns with aliases, fixed version, range and severity", () => {
    const findings = parseOsvFindings({
      vulns: [
        {
          id: "GHSA-xxxx-yyyy-zzzz",
          aliases: ["CVE-2024-12345"],
          summary: "Prototype pollution in foo",
          database_specific: { severity: "HIGH" },
          affected: [
            {
              package: { ecosystem: "npm", name: "foo" },
              ranges: [
                {
                  type: "SEMVER",
                  events: [{ introduced: "0" }, { fixed: "2.0.1" }],
                },
              ],
            },
          ],
          references: [{ type: "ADVISORY", url: "https://example.test/advisory" }],
        },
      ],
    });
    expect(findings).toEqual([
      {
        source: "osv",
        advisoryIds: ["GHSA-xxxx-yyyy-zzzz", "CVE-2024-12345"],
        title: "Prototype pollution in foo",
        severity: "high",
        ecosystem: "npm",
        packageName: "foo",
        vulnerableRange: "<2.0.1",
        fixedVersion: "2.0.1",
        url: "https://example.test/advisory",
      },
    ]);
  });

  test("parses OSV querybath results and single vuln objects", () => {
    const fromResults = parseOsvFindings({
      results: [
        {
          vulns: [
            {
              id: "OSV-2024-1",
              affected: [
                { package: { ecosystem: "PyPI", name: "django" } },
              ],
            },
          ],
        },
      ],
    });
    expect(fromResults).toHaveLength(1);
    expect(fromResults[0]).toMatchObject({
      packageName: "django",
      ecosystem: "PyPI",
      severity: "unknown",
    });
    const single = parseOsvFindings({
      id: "OSV-2024-2",
      aliases: [],
      affected: [{ package: { ecosystem: "Maven", name: "org.example:lib" } }],
    });
    expect(single[0]).toMatchObject({ packageName: "org.example:lib", ecosystem: "Maven" });
  });

  test("parses Snyk vulnerabilities with identifiers and from fallback", () => {
    const findings = parseSnykFindings({
      vulnerabilities: [
        {
          id: "SNYK-JS-FOO-123",
          title: "SQL Injection",
          severity: "moderate",
          packageName: "foo",
          version: "1.2.3",
          fixedIn: ["1.2.4"],
          packageManager: "npm",
          packageFile: "package-lock.json",
          identifiers: {
            CVE: ["CVE-2024-0001"],
            GHSA: ["GHSA-aaaa-bbbb-cccc"],
          },
          url: "https://snyk.test/SNYK-JS-FOO-123",
        },
        {
          id: "SNYK-JS-SCOPED-456",
          title: "Prototype pollution",
          severity: "high",
          from: ["app@1.0.0", "@scope/pkg@2.0.0"],
          fixedIn: "2.0.1",
          packageManager: "npm",
        },
      ],
    });
    expect(findings).toHaveLength(2);
    expect(findings[0]).toMatchObject({
      source: "snyk",
      advisoryIds: ["SNYK-JS-FOO-123", "CVE-2024-0001", "GHSA-aaaa-bbbb-cccc"],
      severity: "medium",
      ecosystem: "npm",
      packageName: "foo",
      installedVersion: "1.2.3",
      fixedVersion: "1.2.4",
      manifestPath: "package-lock.json",
    });
    expect(findings[1]).toMatchObject({
      packageName: "@scope/pkg",
      installedVersion: "2.0.0",
      fixedVersion: "2.0.1",
      severity: "high",
    });
  });

  test("parses Dependabot REST and GraphQL alert shapes", () => {
    const rest = parseDependabotFindings([
      {
        dependency: {
          package: { ecosystem: "npm", name: "lodash" },
          manifest_path: "package-lock.json",
        },
        security_advisory: {
          ghsa_id: "GHSA-1111-2222-3333",
          cve_id: "CVE-2024-4444",
          summary: "Prototype pollution in lodash",
          severity: "high",
          references: [{ url: "https://github.test/advisory" }],
        },
        security_vulnerability: {
          package: { ecosystem: "npm", name: "lodash" },
          vulnerable_version_range: "< 4.17.21",
          first_patched_version: { identifier: "4.17.21" },
        },
      },
    ]);
    expect(rest[0]).toMatchObject({
      source: "dependabot",
      advisoryIds: ["GHSA-1111-2222-3333", "CVE-2024-4444"],
      title: "Prototype pollution in lodash",
      severity: "high",
      ecosystem: "npm",
      packageName: "lodash",
      vulnerableRange: "< 4.17.21",
      fixedVersion: "4.17.21",
      manifestPath: "package-lock.json",
      url: "https://github.test/advisory",
    });

    const graphql = parseDependabotFindings({
      data: {
        repository: {
          vulnerabilityAlerts: {
            nodes: [
              {
                securityAdvisory: {
                  ghsaId: "GHSA-5555-6666-7777",
                  summary: "Django issue",
                  severity: "CRITICAL",
                  permalink: "https://github.test/ghsa",
                },
                securityVulnerability: {
                  package: { ecosystem: "PIP", name: "django" },
                  vulnerableVersionRange: "< 4.2.11",
                  firstPatchedVersion: { identifier: "4.2.11" },
                },
                dependency: { manifestPath: "requirements.txt" },
              },
            ],
          },
        },
      },
    });
    expect(graphql[0]).toMatchObject({
      packageName: "django",
      ecosystem: "PyPI",
      severity: "critical",
      manifestPath: "requirements.txt",
      fixedVersion: "4.2.11",
    });
  });

  test("parses Renovate PR titles and structured update records", () => {
    const pr = parseRenovateFindings({
      title: "chore(deps): update dependency @types/node to v22.5.0",
    });
    expect(pr[0]).toMatchObject({
      source: "renovate",
      packageName: "@types/node",
      fixedVersion: "22.5.0",
      ecosystem: "unknown",
    });

    const withFrom = parseRenovateFindings({
      title: "fix(deps): update dependency express from 4.18.2 to 4.19.2",
      body: "Fixes CVE-2024-29041 and GHSA-rv95-896h-c2vc",
      files: [{ filename: "package-lock.json" }],
    });
    expect(withFrom[0]).toMatchObject({
      packageName: "express",
      installedVersion: "4.18.2",
      fixedVersion: "4.19.2",
      ecosystem: "npm",
      manifestPath: "package-lock.json",
      advisoryIds: ["GHSA-RV95-896H-C2VC", "CVE-2024-29041"],
    });

    const structured = parseRenovateFindings({
      updates: [
        {
          packageName: "requests",
          currentVersion: "2.31.0",
          newVersion: "2.32.0",
          packageManager: "pip_requirements",
          manifestPath: "requirements.txt",
          advisoryIds: ["GHSA-aaaa-bbbb-cccc"],
        },
      ],
    });
    expect(structured[0]).toMatchObject({
      packageName: "requests",
      installedVersion: "2.31.0",
      fixedVersion: "2.32.0",
      ecosystem: "PyPI",
      advisoryIds: ["GHSA-aaaa-bbbb-cccc"],
    });
  });

  test("dispatches by source, rejects unsupported source and invalid shapes", () => {
    expect(parseFindings("snyk", { vulnerabilities: [] })).toEqual([]);
    expect(parseFindingSource("OSV")).toBe("osv");
    expect(() => parseFindingSource("nvd")).toThrow(FindingError);
    expect(() => parseOsvFindings({ hello: "world" })).toThrow(/did not contain/);
    expect(() => parseSnykFindings({ nope: true })).toThrow(/vulnerabilities array/);
    expect(() => parseDependabotFindings({ nope: true })).toThrow(/alerts array/);
    expect(() => parseRenovateFindings({ nope: true })).toThrow(/Renovate input/);
  });

  test("dedupes and merges findings", () => {
    const merged = dedupeFindings([
      {
        source: "osv",
        advisoryIds: ["GHSA-1111-2222-3333"],
        severity: "low",
        ecosystem: "npm",
        packageName: "foo",
        fixedVersion: "2.0.0",
      },
      {
        source: "osv",
        advisoryIds: ["ghsa-1111-2222-3333"],
        title: "Prototype pollution",
        severity: "high",
        ecosystem: "npm",
        packageName: "foo",
        fixedVersion: "2.0.0",
        manifestPath: "package-lock.json",
      },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      severity: "high",
      title: "Prototype pollution",
      manifestPath: "package-lock.json",
      advisoryIds: ["GHSA-1111-2222-3333"],
    });
  });

  test("validates findings documents and blocks malformed input", () => {
    const doc = buildFindingsDocument("snyk", [
      {
        source: "snyk",
        advisoryIds: ["SNYK-1"],
        title: "Test",
        severity: "high",
        ecosystem: "npm",
        packageName: "foo",
        fixedVersion: "1.0.1",
      },
    ]);
    expect(doc.schemaVersion).toBe("relink.findings.v1");
    expect(doc.count).toBe(1);
    expect(validateFindingsDocument(doc)[0]).toMatchObject({ packageName: "foo" });
    expect(validateFindingsDocument(doc.findings)).toHaveLength(1);
    expect(() => validateFindingsDocument({ findings: [{ source: "snyk" }] })).toThrow(/packageName/);
    expect(() =>
      validateFindingsDocument({ findings: [{ source: "bad", packageName: "x", ecosystem: "npm" }] })
    ).toThrow(/unsupported finding source/);
    expect(() => validateFindingsDocument({ nope: [] })).toThrow(/findings array/);
    expect(normalizeFindingSeverity("moderate")).toBe("medium");
    expect(normalizeFindingSeverity("CVSS 9.8")).toBe("critical");
  });
});

describe("CLI ingestion and webhook flags", () => {
  test("parses ingest and stdin flags", () => {
    const cli = parseCliArgs([
      "--ingest",
      "osv",
      "--input",
      "-",
      "--findings-out",
      "out.json",
    ]);
    expect(cli.ingest).toBe("osv");
    expect(cli.input).toBe("-");
    expect(cli.findingsOut).toBe("out.json");

    const webhook = parseCliArgs([
      "--webhook-event",
      "pull_request",
      "--webhook-payload",
      "event.json",
      "--webhook-signature",
      "sha256=abc",
      "--webhook-out",
      "out.json",
    ]);
    expect(webhook.webhookEvent).toBe("pull_request");
    expect(webhook.webhookPayload).toBe("event.json");
    expect(webhook.webhookSignature).toBe("sha256=abc");
    expect(webhook.webhookOut).toBe("out.json");
  });

  test("runs ingest end-to-end and outputs normalized JSON", () => {
    const root = makeTempDir("relink-ingest-");
    tempDirs.push(root);
    const input = path.join(root, "osv.json");
    const output = path.join(root, "findings.json");
    fs.writeFileSync(
      input,
      JSON.stringify({
        vulns: [
          {
            id: "GHSA-cli1-cli2-cli3",
            summary: "CLI fixture finding",
            database_specific: { severity: "HIGH" },
            affected: [
              {
                package: { ecosystem: "npm", name: "fixture-lib" },
                ranges: [{ events: [{ introduced: "0" }, { fixed: "1.2.4" }] }],
              },
            ],
          },
        ],
      }),
      "utf8"
    );
    const result = spawnSync(
      "bun",
      ["run", path.resolve("src/cli.ts"), "--ingest", "osv", "--input", input, "--findings-out", output],
      { encoding: "utf8", timeout: 30_000 }
    );
    expect(result.status).toBe(0);
    const doc = JSON.parse(fs.readFileSync(output, "utf8")) as {
      count: number;
      findings: Array<{ packageName: string; fixedVersion: string }>;
    };
    expect(doc.count).toBe(1);
    expect(doc.findings[0]).toMatchObject({
      packageName: "fixture-lib",
      fixedVersion: "1.2.4",
    });
  });

  test("verifies and normalizes a signed GitHub webhook payload end-to-end", () => {
    const root = makeTempDir("relink-webhook-");
    tempDirs.push(root);
    const payloadRaw = JSON.stringify({
      action: "opened",
      number: 7,
      installation: { id: 42 },
      repository: { full_name: "octo/app", clone_url: "https://github.com/octo/app.git" },
      pull_request: {
        number: 7,
        title: "Bump lodash from 4.17.20 to 4.17.21",
        body: "Bumps lodash",
        draft: false,
        state: "open",
        user: { login: "dependabot[bot]" },
        labels: [{ name: "dependencies" }],
        head: { sha: "headsha", ref: "dependabot/npm_and_yarn/lodash-4.17.21" },
        base: { sha: "basesha", ref: "main", repo: { full_name: "octo/app" } },
      },
    });
    const payloadPath = path.join(root, "event.json");
    fs.writeFileSync(payloadPath, payloadRaw, "utf8");
    const secret = "cli-webhook-secret";
    const result = spawnSync(
      "bun",
      [
        "run",
        path.resolve("src/cli.ts"),
        "--webhook-event",
        "pull_request",
        "--webhook-payload",
        payloadPath,
        "--webhook-signature",
        signGitHubWebhookPayload(secret, payloadRaw),
        "--webhook-secret-env",
        "RELINK_TEST_WEBHOOK_SECRET",
      ],
      {
        encoding: "utf8",
        timeout: 30_000,
        env: { ...process.env, RELINK_TEST_WEBHOOK_SECRET: secret },
      }
    );
    expect(result.status).toBe(0);
    const event = JSON.parse(result.stdout) as {
      schemaVersion: string;
      kind: string;
      repository: string;
      pullRequest: { number: number; isDependencyUpgrade: boolean; updateSources: string[] };
    };
    expect(event).toMatchObject({
      schemaVersion: "relink.webhook.v1",
      kind: "pull_request",
      repository: "octo/app",
      pullRequest: {
        number: 7,
        isDependencyUpgrade: true,
      },
    });
    expect(event.pullRequest.updateSources).toContain("dependabot");
  });

  test(
    "attaches ingested findings to verification evidence and report",
    () => {
      const root = makeTempDir("relink-findings-run-");
      tempDirs.push(root);
      const repo = path.join(root, "repo");
      initGitRepo(
        repo,
        {
          "relink.config.json": JSON.stringify(
            {
              version: 1,
              repo: ".",
              project: "app",
              ecosystem: "node",
              base: "main",
              candidate: "upgrade",
              commands: { install: [], build: [], test: [] },
              runtime: {
                command: ["node", "server.mjs"],
                readyPath: "/health",
                startupTimeoutMs: 10000,
                probeTimeoutMs: 2000,
                env: {},
              },
              probes: [
                {
                  name: "health",
                  method: "GET",
                  path: "/health",
                  expectedStatus: 200,
                },
              ],
              verification: {
                requireBuild: false,
                requireTests: false,
                requireRuntimeProbes: true,
              },
            },
            null,
            2
          ),
          "app/package.json": JSON.stringify({
            name: "findings-fixture",
            version: "1.0.0",
            type: "module",
          }),
          "app/server.mjs": `import http from "node:http";
const port = Number(process.env.PORT ?? "0");
const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, "127.0.0.1", () => console.log("LISTENING"));
`,
        },
        "baseline"
      );
      createBranch(repo, "upgrade");
      commitFiles(
        repo,
        {
          "app/package.json": JSON.stringify({
            name: "findings-fixture",
            version: "1.0.1",
            type: "module",
          }),
        },
        "upgrade dependency"
      );
      const findingsPath = path.join(root, "findings.json");
      writeConfig(findingsPath, {
        schemaVersion: "relink.findings.v1",
        source: "osv",
        generatedAt: "2026-01-01T00:00:00.000Z",
        count: 1,
        findings: [
          {
            source: "osv",
            advisoryIds: ["GHSA-find-0001"],
            title: "Test finding",
            severity: "high",
            ecosystem: "npm",
            packageName: "fixture-lib",
            installedVersion: "1.0.0",
            fixedVersion: "1.0.1",
          },
        ],
      });
      const reportPath = path.join(root, "report.md");
      const summaryPath = path.join(root, "summary.json");
      const evidencePath = path.join(root, "evidence.json");
      const result = spawnSync(
        "bun",
        [
          "run",
          path.resolve("src/cli.ts"),
          "--repo",
          repo,
          "--config",
          path.join(repo, "relink.config.json"),
          "--executor",
          "local",
          "--out",
          reportPath,
          "--json",
          summaryPath,
          "--evidence",
          evidencePath,
          "--findings",
          findingsPath,
          "--fail-on-regression",
        ],
        { cwd: repo, encoding: "utf8", timeout: 60_000 }
      );
      expect(result.status).toBe(0);
      const evidence = readJson<{
        findings: Array<{ packageName: string; fixedVersion: string }>;
      }>(evidencePath);
      expect(evidence.findings).toHaveLength(1);
      expect(evidence.findings[0]).toMatchObject({
        packageName: "fixture-lib",
        fixedVersion: "1.0.1",
      });
      const report = fs.readFileSync(reportPath, "utf8");
      expect(report).toContain("## 1d. Vulnerability findings");
      expect(report).toContain("fixture-lib");
      const summary = readJson<{ findings: Array<{ advisoryIds: string[] }> }>(summaryPath);
      expect(summary.findings[0].advisoryIds).toEqual(["GHSA-find-0001"]);
    },
    60_000
  );
});
