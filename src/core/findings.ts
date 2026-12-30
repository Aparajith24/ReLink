export const FINDING_SOURCES = ["osv", "snyk", "dependabot", "renovate"] as const;
export type FindingSource = (typeof FINDING_SOURCES)[number];

export type FindingSeverity = "critical" | "high" | "medium" | "low" | "unknown";

export interface VulnerabilityFinding {
  source: FindingSource;
  advisoryIds: string[];
  title?: string;
  severity: FindingSeverity;
  ecosystem: string;
  packageName: string;
  installedVersion?: string;
  vulnerableRange?: string;
  fixedVersion?: string;
  manifestPath?: string;
  url?: string;
}

export interface FindingsDocument {
  schemaVersion: "relink.findings.v1";
  source: FindingSource | "mixed";
  generatedAt: string;
  count: number;
  findings: VulnerabilityFinding[];
}

export class FindingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FindingError";
  }
}

const ECOSYSTEM_ALIASES: Record<string, string> = {
  npm: "npm",
  node: "npm",
  nodejs: "npm",
  javascript: "npm",
  typescript: "npm",
  yarn: "npm",
  pnpm: "npm",
  bun: "npm",
  pip_requirements: "PyPI",
  pep621: "PyPI",
  pipenv: "PyPI",
  poetry: "PyPI",
  pypi: "PyPI",
  pip: "PyPI",
  python: "PyPI",
  maven: "Maven",
  gradle: "Maven",
  java: "Maven",
  mvnd: "Maven",
  golang: "Go",
  "go": "Go",
  go_modules: "Go",
  gomod: "Go",
  nuget: "NuGet",
  ".net": "NuGet",
  dotnet: "NuGet",
  rubygems: "RubyGems",
  ruby: "RubyGems",
  bundler: "RubyGems",
  cargo: "crates.io",
  rust: "crates.io",
  "crates.io": "crates.io",
  packagist: "Packagist",
  composer: "Packagist",
  php: "Packagist",
  pub: "Pub",
  dart: "Pub",
  flutter: "Pub",
  "github-actions": "GitHub Actions",
  github_actions: "GitHub Actions",
};

const SEVERITY_ORDER: Record<FindingSeverity, number> = {
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  unknown: 1,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function asString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  return undefined;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const text = asString(item);
    if (text) out.push(text);
  }
  return out;
}

function uniqueStrings(values: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!value) continue;
    const key = value.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

export function normalizeEcosystem(raw: string | undefined): string {
  if (!raw) return "unknown";
  const key = raw.trim().toLowerCase();
  return ECOSYSTEM_ALIASES[key] ?? raw.trim();
}

function parseSeverityValue(value: unknown): FindingSeverity {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value >= 9) return "critical";
    if (value >= 7) return "high";
    if (value >= 4) return "medium";
    if (value > 0) return "low";
    return "unknown";
  }
  if (typeof value !== "string") return "unknown";
  const text = value.trim().toLowerCase();
  if (!text) return "unknown";
  if (text in SEVERITY_ORDER && text !== "unknown") return text as FindingSeverity;
  if (text === "moderate") return "medium";
  if (text === "important") return "high";
  if (text === "info" || text === "informational") return "low";
  const numeric = Number(text);
  if (Number.isFinite(numeric)) return parseSeverityValue(numeric);
  const match = text.match(/\bcvss[: ]*(\d+(?:\.\d+)?)\b/i);
  if (match) return parseSeverityValue(Number(match[1]));
  return "unknown";
}

export function normalizeFindingSeverity(value: unknown): FindingSeverity {
  return parseSeverityValue(value);
}

function moreSevere(a: FindingSeverity, b: FindingSeverity): FindingSeverity {
  return SEVERITY_ORDER[b] > SEVERITY_ORDER[a] ? b : a;
}

function extractAdvisoryIdsFromText(...texts: Array<string | undefined>): string[] {
  const found: string[] = [];
  for (const text of texts) {
    if (!text) continue;
    const ghsa = text.match(/GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/gi) ?? [];
    const cve = text.match(/CVE-\d{4}-\d{4,}/gi) ?? [];
    found.push(...ghsa, ...cve);
  }
  return uniqueStrings(found.map((id) => id.toUpperCase()));
}

function parsePackageFromFromEntry(entry: string | undefined): {
  name?: string;
  version?: string;
} {
  if (!entry) return {};
  const trimmed = entry.trim();
  const at = trimmed.lastIndexOf("@");
  if (at <= 0) return { name: trimmed };
  return {
    name: trimmed.slice(0, at),
    version: trimmed.slice(at + 1) || undefined,
  };
}



export function parseFindingSource(raw: string): FindingSource {
  const normalized = raw.trim().toLowerCase();
  if ((FINDING_SOURCES as readonly string[]).includes(normalized)) {
    return normalized as FindingSource;
  }
  throw new FindingError(
    `unsupported finding source "${raw}"; expected one of: ${FINDING_SOURCES.join(", ")}`
  );
}

// ---------------------------------------------------------------------------
// OSV
// ---------------------------------------------------------------------------

function collectOsvVulns(raw: unknown): Record<string, unknown>[] {
  if (Array.isArray(raw)) {
    return raw.filter(isRecord);
  }
  const obj = asRecord(raw);
  if (!obj) throw new FindingError("OSV input must be a JSON object or array");
  const out: Record<string, unknown>[] = [];
  if (Array.isArray(obj.vulns)) out.push(...obj.vulns.filter(isRecord));
  if (Array.isArray(obj.results)) {
    for (const result of obj.results) {
      const record = asRecord(result);
      if (record && Array.isArray(record.vulns)) out.push(...record.vulns.filter(isRecord));
    }
  }
  if (out.length === 0 && typeof obj.id === "string" && ("affected" in obj || "aliases" in obj)) {
    out.push(obj);
  }
  if (out.length === 0 && !("vulns" in obj) && !("results" in obj)) {
    throw new FindingError("OSV input did not contain vulns or results");
  }
  return out;
}

function firstReferenceUrl(references: unknown): string | undefined {
  if (!Array.isArray(references)) return undefined;
  for (const reference of references) {
    if (typeof reference === "string") return reference;
    const record = asRecord(reference);
    const url = asString(record?.url);
    if (url) return url;
  }
  return undefined;
}

function osvSeverity(vuln: Record<string, unknown>): FindingSeverity {
  let severity = parseSeverityValue(asRecord(vuln.database_specific)?.severity);
  if (Array.isArray(vuln.severity)) {
    for (const item of vuln.severity) {
      const record = asRecord(item);
      if (!record) continue;
      severity = moreSevere(severity, parseSeverityValue(record.score));
    }
  }
  return severity;
}

export function parseOsvFindings(raw: unknown): VulnerabilityFinding[] {
  const findings: VulnerabilityFinding[] = [];
  for (const vuln of collectOsvVulns(raw)) {
    const id = asString(vuln.id);
    if (!id) continue;
    const advisoryIds = uniqueStrings([id, ...asStringArray(vuln.aliases)]);
    const title = asString(vuln.summary) ?? asString(vuln.details)?.split(/\r?\n/)[0];
    const severity = osvSeverity(vuln);
    const url = firstReferenceUrl(vuln.references);
    const affectedList = Array.isArray(vuln.affected)
      ? vuln.affected.map(asRecord).filter((item): item is Record<string, unknown> => item !== undefined)
      : [];
    for (const affected of affectedList) {
      const pkg = asRecord(affected.package);
      const packageName = asString(pkg?.name);
      if (!packageName) continue;
      const ecosystem = normalizeEcosystem(asString(pkg?.ecosystem));
      let fixedVersion: string | undefined;
      const ranges: string[] = [];
      const rangeList = Array.isArray(affected.ranges)
        ? affected.ranges.map(asRecord).filter((item): item is Record<string, unknown> => item !== undefined)
        : [];
      for (const range of rangeList) {
        const events = Array.isArray(range.events)
          ? range.events.map(asRecord).filter((item): item is Record<string, unknown> => item !== undefined)
          : [];
        let introduced: string | undefined;
        for (const event of events) {
          const intro = asString(event.introduced);
          if (intro !== undefined) introduced = intro;
          const fixed = asString(event.fixed);
          if (!fixed) continue;
          if (!fixedVersion) fixedVersion = fixed;
          if (introduced !== undefined) {
            ranges.push(introduced === "0" ? `<${fixed}` : `>=${introduced} <${fixed}`);
          } else {
            ranges.push(`<${fixed}`);
          }
        }
      }
      findings.push({
        source: "osv",
        advisoryIds,
        ...(title ? { title } : {}),
        severity,
        ecosystem,
        packageName,
        ...(ranges.length > 0 ? { vulnerableRange: ranges.join(", ") } : {}),
        ...(fixedVersion ? { fixedVersion } : {}),
        ...(url ? { url } : {}),
      });
    }
  }
  return dedupeFindings(findings);
}

// ---------------------------------------------------------------------------
// Snyk
// ---------------------------------------------------------------------------

function collectSnykIssues(raw: unknown): Record<string, unknown>[] {
  if (Array.isArray(raw)) return raw.filter(isRecord);
  const obj = asRecord(raw);
  if (!obj) throw new FindingError("Snyk input must be a JSON object or array");
  for (const key of ["vulnerabilities", "issues", "vulns"] as const) {
    if (Array.isArray(obj[key])) return (obj[key] as unknown[]).filter(isRecord);
  }
  throw new FindingError("Snyk input must contain a vulnerabilities array");
}

function snykAdvisoryIds(issue: Record<string, unknown>): string[] {
  const ids: Array<string | undefined> = [];
  const id = asString(issue.id);
  if (id) ids.push(id);
  const identifiers = asRecord(issue.identifiers);
  if (identifiers) {
    for (const value of Object.values(identifiers)) {
      for (const item of asStringArray(value)) ids.push(item);
    }
  }
  for (const key of ["cve", "cves", "ghsa", "advisoryId", "cveId"] as const) {
    for (const item of asStringArray(issue[key])) ids.push(item);
    const single = asString(issue[key]);
    if (single) ids.push(single);
  }
  return uniqueStrings(ids);
}

export function parseSnykFindings(raw: unknown): VulnerabilityFinding[] {
  const findings: VulnerabilityFinding[] = [];
  for (const issue of collectSnykIssues(raw)) {
    let packageName =
      asString(issue.packageName) ??
      asString(issue.package) ??
      asString(asRecord(issue.package)?.name);
    let installedVersion = asString(issue.version) ?? asString(issue.installedVersion);
    if (Array.isArray(issue.from) && issue.from.length > 0) {
      const entries = asStringArray(issue.from);
      const last = entries[entries.length - 1];
      const parsed = parsePackageFromFromEntry(last);
      if (!packageName && parsed.name) packageName = parsed.name;
      if (!installedVersion && parsed.version) installedVersion = parsed.version;
    }
    if (!packageName) continue;
    const fixedInRaw = issue.fixedIn;
    const fixedVersion = Array.isArray(fixedInRaw)
      ? asStringArray(fixedInRaw)[0]
      : asString(fixedInRaw);
    const ecosystem = normalizeEcosystem(
      asString(issue.packageManager) ??
        asString(issue.packageManagerName) ??
        asString(issue.ecosystem) ??
        asString(issue.type)
    );
    const manifestPath =
      asString(issue.packageFile) ??
      asString(issue.targetFile) ??
      asString(issue.manifestPath);
    const title = asString(issue.title) ?? asString(issue.issueTitle) ?? asString(issue.name);
    const advisoryIds = snykAdvisoryIds(issue);
    const url =
      asString(issue.url) ??
      asString(asRecord(issue.references)?.["url"]) ??
      firstReferenceUrl(issue.references);
    const vulnerableRange =
      asString(issue.vulnerableVersions) ??
      (Array.isArray(issue.vulnerableVersions)
        ? asStringArray(issue.vulnerableVersions).join(", ")
        : undefined) ??
      asString(asRecord(issue.semver)?.["vulnerable"]);
    findings.push({
      source: "snyk",
      advisoryIds,
      ...(title ? { title } : {}),
      severity: parseSeverityValue(issue.severity),
      ecosystem,
      packageName,
      ...(installedVersion ? { installedVersion } : {}),
      ...(vulnerableRange ? { vulnerableRange } : {}),
      ...(fixedVersion ? { fixedVersion } : {}),
      ...(manifestPath ? { manifestPath } : {}),
      ...(url ? { url } : {}),
    });
  }
  return dedupeFindings(findings);
}

// ---------------------------------------------------------------------------
// Dependabot
// ---------------------------------------------------------------------------

function collectDependabotAlerts(raw: unknown): Record<string, unknown>[] {
  if (Array.isArray(raw)) return raw.filter(isRecord);
  const obj = asRecord(raw);
  if (!obj) throw new FindingError("Dependabot input must be a JSON object or array");
  if (Array.isArray(obj.alerts)) return obj.alerts.filter(isRecord);
  const data = asRecord(obj.data);
  const repository = asRecord(data?.repository);
  const alerts = asRecord(repository?.vulnerabilityAlerts);
  if (alerts && Array.isArray(alerts.nodes)) return alerts.nodes.filter(isRecord);
  const topAlerts = asRecord(obj.vulnerabilityAlerts);
  if (topAlerts && Array.isArray(topAlerts.nodes)) return topAlerts.nodes.filter(isRecord);
  if (obj.alert) {
    const nested = asRecord(obj.alert);
    if (nested) return [nested];
  }
  if (obj.security_advisory || obj.securityAdvisory) return [obj];
  throw new FindingError("Dependabot input must contain an alerts array or vulnerabilityAlerts nodes");
}

function dependabotAdvisoryIds(advisory: Record<string, unknown> | undefined): string[] {
  if (!advisory) return [];
  const ids: Array<string | undefined> = [
    asString(advisory.ghsa_id),
    asString(advisory.ghsaId),
    asString(advisory.cve_id),
    asString(advisory.cveId),
  ];
  if (Array.isArray(advisory.identifiers)) {
    for (const identifier of advisory.identifiers) {
      const record = asRecord(identifier);
      const value = asString(record?.value) ?? asString(identifier);
      if (value) ids.push(value);
    }
  }
  return uniqueStrings(ids);
}

export function parseDependabotFindings(raw: unknown): VulnerabilityFinding[] {
  const findings: VulnerabilityFinding[] = [];
  for (const alert of collectDependabotAlerts(raw)) {
    const advisory =
      asRecord(alert.security_advisory) ?? asRecord(alert.securityAdvisory);
    const vulnerability =
      asRecord(alert.security_vulnerability) ?? asRecord(alert.securityVulnerability);
    const dependency = asRecord(alert.dependency);
    const pkg =
      asRecord(vulnerability?.package) ??
      asRecord(advisory?.package) ??
      asRecord(dependency?.package);
    const packageName = asString(pkg?.name);
    if (!packageName) continue;
    const ecosystem = normalizeEcosystem(asString(pkg?.ecosystem));
    const fixedVersion =
      asString(asRecord(vulnerability?.first_patched_version)?.identifier) ??
      asString(asRecord(vulnerability?.firstPatchedVersion)?.identifier);
    const vulnerableRange =
      asString(vulnerability?.vulnerable_version_range) ??
      asString(vulnerability?.vulnerableVersionRange);
    const manifestPath =
      asString(dependency?.manifest_path) ?? asString(dependency?.manifestPath);
    const installedVersion =
      asString(alert.installed_version) ??
      asString(alert.installedVersion) ??
      asString(dependency?.version);
    const url =
      asString(advisory?.permalink) ??
      asString(advisory?.html_url) ??
      asString(alert.html_url) ??
      firstReferenceUrl(advisory?.references);
    findings.push({
      source: "dependabot",
      advisoryIds: dependabotAdvisoryIds(advisory),
      ...(asString(advisory?.summary) ? { title: asString(advisory?.summary) } : {}),
      severity: parseSeverityValue(advisory?.severity),
      ecosystem,
      packageName,
      ...(installedVersion ? { installedVersion } : {}),
      ...(vulnerableRange ? { vulnerableRange } : {}),
      ...(fixedVersion ? { fixedVersion } : {}),
      ...(manifestPath ? { manifestPath } : {}),
      ...(url ? { url } : {}),
    });
  }
  return dedupeFindings(findings);
}

// ---------------------------------------------------------------------------
// Renovate
// ---------------------------------------------------------------------------

const MANIFEST_ECOSYSTEMS: Record<string, string> = {
  "package.json": "npm",
  "package-lock.json": "npm",
  "yarn.lock": "npm",
  "pnpm-lock.yaml": "npm",
  "bun.lock": "npm",
  "bun.lockb": "npm",
  "pyproject.toml": "PyPI",
  "poetry.lock": "PyPI",
  "pipfile": "PyPI",
  "pipfile.lock": "PyPI",
  "setup.py": "PyPI",
  "setup.cfg": "PyPI",
  "pom.xml": "Maven",
  "build.gradle": "Maven",
  "build.gradle.kts": "Maven",
  "go.mod": "Go",
  "go.sum": "Go",
  "cargo.toml": "crates.io",
  "cargo.lock": "crates.io",
  "gemfile": "RubyGems",
  "gemfile.lock": "RubyGems",
  "composer.json": "Packagist",
  "composer.lock": "Packagist",
};

function inferEcosystemFromPath(filePath: string | undefined): string {
  if (!filePath) return "unknown";
  const base = filePath.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  if (base in MANIFEST_ECOSYSTEMS) return MANIFEST_ECOSYSTEMS[base];
  if (/^requirements.*\.txt$/.test(base)) return "PyPI";
  if (base.endsWith(".csproj") || base === "packages.lock.json") return "NuGet";
  return "unknown";
}

function renovateAdvisoryIds(record: Record<string, unknown>, ...texts: Array<string | undefined>): string[] {
  const ids: Array<string | undefined> = [];
  for (const key of ["advisoryIds", "advisories", "vulnerabilities", "cves", "ghsa", "ids"] as const) {
    const value = record[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string") ids.push(item);
        else {
          const nested = asRecord(item);
          if (nested) {
            ids.push(
              asString(nested.id) ??
                asString(nested.advisoryId) ??
                asString(nested.ghsaId) ??
                asString(nested.cveId) ??
                asString(nested.url)
            );
          }
        }
      }
    } else {
      for (const item of asStringArray(value)) ids.push(item);
    }
  }
  ids.push(...extractAdvisoryIdsFromText(...texts));
  return uniqueStrings(ids);
}

function renovatePackageName(value: unknown): string | undefined {
  if (typeof value === "string") return asString(value);
  const record = asRecord(value);
  return asString(record?.name) ?? asString(record?.packageName);
}

function renovateRecordsFrom(raw: unknown): {
  records: Record<string, unknown>[];
  pullRequest?: Record<string, unknown>;
} {
  if (Array.isArray(raw)) return { records: raw.filter(isRecord) };
  const obj = asRecord(raw);
  if (!obj) throw new FindingError("Renovate input must be a JSON object or array");
  for (const key of ["updates", "findings", "upgrades"] as const) {
    if (Array.isArray(obj[key])) return { records: (obj[key] as unknown[]).filter(isRecord) };
  }
  const pr = asRecord(obj.pullRequest) ?? asRecord(obj.pull_request) ?? asRecord(obj.pr);
  if (pr) return { records: [], pullRequest: pr };
  if (typeof obj.title === "string" && !renovatePackageName(obj.packageName ?? obj.depName)) {
    return { records: [], pullRequest: obj };
  }
  if (obj.packageName ?? obj.depName ?? obj.package) {
    return { records: [obj] };
  }
  throw new FindingError(
    "Renovate input must contain updates/findings, a pull request (title/body) or dependency update records"
  );
}

function parseRenovateRecord(record: Record<string, unknown>): VulnerabilityFinding | undefined {
  const packageName = renovatePackageName(record.packageName ?? record.depName ?? record.package);
  if (!packageName) return undefined;
  const installedVersion =
    asString(record.currentVersion) ??
    asString(record.oldVersion) ??
    asString(record.from) ??
    asString(record.currentValue);
  const fixedVersion =
    asString(record.newVersion) ??
    asString(record.fixedVersion) ??
    asString(record.to) ??
    asString(record.newValue);
  const ecosystem = normalizeEcosystem(
    asString(record.packageManager) ??
      asString(record.datasource) ??
      asString(record.manager) ??
      asString(record.ecosystem) ??
      inferEcosystemFromPath(asString(record.manifestPath) ?? asString(record.packageFile))
  );
  const title = asString(record.title);
  const body = asString(record.body);
  const advisoryIds = renovateAdvisoryIds(record, title, body);
  const url = asString(record.url) ?? asString(record.advisoryUrl);
  const manifestPath = asString(record.manifestPath) ?? asString(record.packageFile);
  const vulnerableRange = asString(record.vulnerableRange) ?? asString(record.currentValue);
  return {
    source: "renovate",
    advisoryIds,
    title: title ?? `Update ${packageName}${fixedVersion ? ` to ${fixedVersion}` : ""}`,
    severity: parseSeverityValue(record.severity),
    ecosystem,
    packageName,
    ...(installedVersion ? { installedVersion } : {}),
    ...(vulnerableRange ? { vulnerableRange } : {}),
    ...(fixedVersion ? { fixedVersion } : {}),
    ...(manifestPath ? { manifestPath } : {}),
    ...(url ? { url } : {}),
  };
}

function manifestFilesFromPr(pr: Record<string, unknown>): string[] {
  const out: string[] = [];
  const files = pr.files;
  if (!Array.isArray(files)) return out;
  for (const file of files) {
    if (typeof file === "string") out.push(file);
    else {
      const record = asRecord(file);
      const pathValue = asString(record?.filename) ?? asString(record?.path) ?? asString(record?.name);
      if (pathValue) out.push(pathValue);
    }
  }
  return out;
}

function parseRenovatePullRequest(pr: Record<string, unknown>): VulnerabilityFinding[] {
  const title = asString(pr.title) ?? "";
  const body = asString(pr.body) ?? "";
  const match = title.match(
    /(?:update|upgrade|bump|pin)\s+(?:dependency\s+|requirement\s+)?((?:@[\w.-]+\/)?[\w.-]+)(?:\s+requirement)?(?:\s+from\s+(\S+))?\s+to\s+(v?[\d][^\s()]*)/i
  );
  if (!match) return [];
  const packageName = match[1];
  if (!packageName || packageName.toLowerCase() === "all") return [];
  const installedVersion = match[2] ? match[2].replace(/^v/i, "") : undefined;
  const fixedVersion = match[3] ? match[3].replace(/^v/i, "") : undefined;
  const files = manifestFilesFromPr(pr);
  const manifestPath =
    files.find((file) => inferEcosystemFromPath(file) !== "unknown") ?? files[0];
  const ecosystem = inferEcosystemFromPath(manifestPath);
  const advisoryIds = [...extractAdvisoryIdsFromText(title, body)];
  const explicitSeverity = `${title}\n${body}`.match(
    /\bseverity\s*[:=]\s*(critical|high|medium|moderate|low)\b/i
  );
  return [
    {
      source: "renovate",
      advisoryIds,
      title,
      severity: parseSeverityValue(explicitSeverity?.[1]),
      ecosystem,
      packageName,
      ...(installedVersion ? { installedVersion } : {}),
      ...(fixedVersion ? { fixedVersion } : {}),
      ...(manifestPath ? { manifestPath } : {}),
    },
  ];
}

export function parseRenovateFindings(raw: unknown): VulnerabilityFinding[] {
  const { records, pullRequest } = renovateRecordsFrom(raw);
  const findings: VulnerabilityFinding[] = [];
  for (const record of records) {
    const finding = parseRenovateRecord(record);
    if (finding) findings.push(finding);
  }
  if (pullRequest) findings.push(...parseRenovatePullRequest(pullRequest));
  return dedupeFindings(findings);
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

export function parseFindings(source: FindingSource, raw: unknown): VulnerabilityFinding[] {
  switch (source) {
    case "osv":
      return parseOsvFindings(raw);
    case "snyk":
      return parseSnykFindings(raw);
    case "dependabot":
      return parseDependabotFindings(raw);
    case "renovate":
      return parseRenovateFindings(raw);
  }
}

export function dedupeFindings(findings: VulnerabilityFinding[]): VulnerabilityFinding[] {
  const byKey = new Map<string, VulnerabilityFinding>();
  for (const finding of findings) {
    const advisoryKey =
      [...finding.advisoryIds].map((id) => id.toUpperCase()).sort().join(",") ||
      finding.title ||
      "";
    const key = [
      finding.source,
      finding.ecosystem.toLowerCase(),
      finding.packageName.toLowerCase(),
      finding.installedVersion ?? "",
      advisoryKey,
    ].join("|");
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...finding, advisoryIds: [...finding.advisoryIds] });
      continue;
    }
    byKey.set(key, {
      ...existing,
      advisoryIds: uniqueStrings([...existing.advisoryIds, ...finding.advisoryIds]),
      severity: moreSevere(existing.severity, finding.severity),
      ...(existing.title ? {} : finding.title ? { title: finding.title } : {}),
      ...(existing.installedVersion ? {} : finding.installedVersion ? { installedVersion: finding.installedVersion } : {}),
      ...(existing.vulnerableRange ? {} : finding.vulnerableRange ? { vulnerableRange: finding.vulnerableRange } : {}),
      ...(existing.fixedVersion ? {} : finding.fixedVersion ? { fixedVersion: finding.fixedVersion } : {}),
      ...(existing.manifestPath ? {} : finding.manifestPath ? { manifestPath: finding.manifestPath } : {}),
      ...(existing.url ? {} : finding.url ? { url: finding.url } : {}),
    });
  }
  return [...byKey.values()];
}

export function validateFindingsDocument(raw: unknown): VulnerabilityFinding[] {
  let list: unknown;
  if (Array.isArray(raw)) list = raw;
  else {
    const record = asRecord(raw);
    if (!record || !Array.isArray(record.findings)) {
      throw new FindingError("findings document must be an array or an object with a findings array");
    }
    list = record.findings;
  }
  const findings: VulnerabilityFinding[] = [];
  for (const [index, item] of (list as unknown[]).entries()) {
    const record = asRecord(item);
    if (!record) throw new FindingError(`findings[${index}] must be an object`);
    const sourceRaw = asString(record.source);
    if (!sourceRaw) throw new FindingError(`findings[${index}].source is required`);
    const source = parseFindingSource(sourceRaw);
    const packageName = asString(record.packageName);
    if (!packageName) throw new FindingError(`findings[${index}].packageName is required`);
    const ecosystem = asString(record.ecosystem);
    if (!ecosystem) throw new FindingError(`findings[${index}].ecosystem is required`);
    const advisoryIds = asStringArray(record.advisoryIds);
    const severity = parseSeverityValue(record.severity ?? "unknown");
    const optional = (key: string): string | undefined => {
      const value = record[key];
      if (value === undefined || value === null) return undefined;
      if (typeof value !== "string") throw new FindingError(`findings[${index}].${key} must be a string`);
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    };
    const finding: VulnerabilityFinding = {
      source,
      advisoryIds,
      severity,
      ecosystem: normalizeEcosystem(ecosystem),
      packageName,
    };
    const title = optional("title");
    const installedVersion = optional("installedVersion");
    const vulnerableRange = optional("vulnerableRange");
    const fixedVersion = optional("fixedVersion");
    const manifestPath = optional("manifestPath");
    const url = optional("url");
    if (title) finding.title = title;
    if (installedVersion) finding.installedVersion = installedVersion;
    if (vulnerableRange) finding.vulnerableRange = vulnerableRange;
    if (fixedVersion) finding.fixedVersion = fixedVersion;
    if (manifestPath) finding.manifestPath = manifestPath;
    if (url) finding.url = url;
    findings.push(finding);
  }
  return dedupeFindings(findings);
}

export function buildFindingsDocument(
  source: FindingSource | "mixed",
  findings: VulnerabilityFinding[],
  generatedAt = new Date().toISOString()
): FindingsDocument {
  const normalized = dedupeFindings(findings);
  return {
    schemaVersion: "relink.findings.v1",
    source,
    generatedAt,
    count: normalized.length,
    findings: normalized,
  };
}
