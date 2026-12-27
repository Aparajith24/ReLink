import fs from "node:fs";
import path from "node:path";

export type ExternalRequirementKind =
  | "database"
  | "cache"
  | "auth"
  | "smtp"
  | "storage"
  | "http-api"
  | "payment"
  | "unknown";

export type ExternalProvisioning =
  | "auto-provisioned"
  | "safe-local-default"
  | "user-required"
  | "unsupported";

export interface ExternalRequirement {
  name: string;
  kind: ExternalRequirementKind;
  envKeys: string[];
  evidence: string[];
  provisioning: ExternalProvisioning;
  reason: string;
}

export interface ExternalDependencyOptions {
  repo: string;
  projectPath: string;
  /** Project-relative POSIX paths. */
  files: string[];
  envKeys: string[];
  requiredEnvKeys: string[];
  services: string[];
}

const AUTOMATIC_SERVICES = new Set([
  "postgres",
  "postgresql",
  "mysql",
  "mariadb",
  "mongodb",
  "mongo",
  "redis",
]);

const SAFE_LOCAL_ENV_RE =
  /^(?:SECRET_KEY|SECRET|JWT_SECRET|APP_SECRET|SESSION_SECRET|CSRF_SECRET|COOKIE_SECRET|CONDUIT_SECRET|NODE_ENV|FLASK_ENV|APP_ENV|ENV|ENVIRONMENT|DEBUG|PORT)$/i;

function readText(file: string, maxBytes = 256 * 1024): string | null {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function collectEvidence(
  repo: string,
  projectPath: string,
  files: string[],
  keys: string[]
): Map<string, string[]> {
  const evidence = new Map<string, string[]>();
  if (keys.length === 0) return evidence;
  const patterns = new Map<string, RegExp>();
  for (const key of keys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    patterns.set(key, new RegExp(`(?:^|[^A-Za-z0-9_])${escaped}(?:$|[^A-Za-z0-9_])`));
  }
  const projectDir = path.resolve(repo, projectPath);
  for (const relative of files.slice(0, 300)) {
    const text = readText(path.join(projectDir, relative));
    if (!text) continue;
    for (const [key, pattern] of patterns) {
      if (!pattern.test(text)) continue;
      const existing = evidence.get(key) ?? [];
      existing.push(relative);
      evidence.set(key, existing.slice(0, 5));
    }
  }
  return evidence;
}

function databaseKind(key: string): ExternalRequirementKind | undefined {
  if (/POSTGRES|PG_?URL|PG_?HOST|PG_?PORT|PG_?USER|PG_?PASSWORD|PG_?DATABASE/i.test(key)) return "database";
  if (/MYSQL|MARIADB|DB_(?:HOST|PORT|USER|PASSWORD|NAME|URL)/i.test(key)) return "database";
  if (/MONGO/i.test(key)) return "database";
  if (/REDIS/i.test(key)) return "cache";
  if (/^(?:DATABASE_URL|DB_URL)$/i.test(key)) return "database";
  return undefined;
}

function classifyKey(key: string, services: string[]): Omit<ExternalRequirement, "evidence"> {
  if (SAFE_LOCAL_ENV_RE.test(key)) {
    return {
      name: key,
      kind: /JWT|SESSION|SECRET|CSRF|COOKIE|AUTH/i.test(key) ? "auth" : "unknown",
      envKeys: [key],
      provisioning: "safe-local-default",
      reason: "safe non-production local value is available for this setting",
    };
  }

  const database = databaseKind(key);
  if (database) {
    const hasAutomaticService = services.some((service) => AUTOMATIC_SERVICES.has(service));
    return {
      name: key,
      kind: database,
      envKeys: [key],
      provisioning: hasAutomaticService ? "auto-provisioned" : "user-required",
      reason: hasAutomaticService
        ? "detected database/cache service can be provisioned in the sandbox"
        : "no supported local database/cache provider was detected",
    };
  }

  if (/^(?:STRIPE|PAYPAL|RAZORPAY|BRAINTREE|SQUARE)/i.test(key)) {
    return {
      name: key,
      kind: "payment",
      envKeys: [key],
      provisioning: "user-required",
      reason: "payment provider credentials are external and must be supplied by the user",
    };
  }

  if (/SMTP|SENDGRID|MAILGUN|POSTMARK|MAIL_/i.test(key)) {
    return {
      name: key,
      kind: "smtp",
      envKeys: [key],
      provisioning: "user-required",
      reason: "email provider credentials are external and must be supplied by the user",
    };
  }

  if (/^(?:AWS_|S3_|GCS_|AZURE_STORAGE|MINIO_|BUCKET)/i.test(key)) {
    return {
      name: key,
      kind: "storage",
      envKeys: [key],
      provisioning: "user-required",
      reason: "object storage credentials are external and must be supplied by the user",
    };
  }

  if (/OAUTH|OIDC|AUTH0|OKTA|COGNITO|CLIENT_SECRET|CLIENT_ID|ISSUER|GOOGLE_.*CLIENT|GITHUB_.*CLIENT/i.test(key)) {
    return {
      name: key,
      kind: "auth",
      envKeys: [key],
      provisioning: "user-required",
      reason: "external identity provider configuration must be supplied by the user",
    };
  }

  if (/JWT|SESSION|SECRET|CSRF|COOKIE|AUTH/i.test(key)) {
    return {
      name: key,
      kind: "auth",
      envKeys: [key],
      provisioning: "user-required",
      reason: "authentication secret is required and no safe local default was generated",
    };
  }

  if (/API_KEY|API_TOKEN|ACCESS_KEY|PRIVATE|PASSWORD|TOKEN|CREDENTIAL|WEBHOOK/i.test(key)) {
    return {
      name: key,
      kind: "http-api",
      envKeys: [key],
      provisioning: "user-required",
      reason: "credential-like setting is required and must be supplied by the user",
    };
  }

  return {
    name: key,
    kind: "unknown",
    envKeys: [key],
    provisioning: "user-required",
    reason: "required environment setting has no safe local default",
  };
}

/**
 * Builds a deterministic inventory of required environment settings and
 * external services. It only reads project files supplied by discovery; it
 * never reads real `.env` files or secret values.
 */
export function discoverExternalRequirements(options: ExternalDependencyOptions): ExternalRequirement[] {
  const required = new Set(options.requiredEnvKeys);
  const keys = Array.from(new Set([...options.envKeys, ...options.requiredEnvKeys])).sort();
  const evidenceByKey = collectEvidence(options.repo, options.projectPath, options.files, keys);
  const requirements: ExternalRequirement[] = [];
  const seen = new Set<string>();

  for (const key of keys) {
    const classified = classifyKey(key, options.services);
    // Do not clutter the inventory with optional env settings that are not
    // required and are not clearly external credentials.
    if (!required.has(key) && classified.provisioning === "user-required" && classified.kind === "unknown") {
      continue;
    }
    const evidence = evidenceByKey.get(key) ?? [];
    requirements.push({ ...classified, evidence });
    seen.add(key);
  }

  for (const service of options.services) {
    if (AUTOMATIC_SERVICES.has(service)) continue;
    const name = `service:${service}`;
    if (seen.has(name)) continue;
    requirements.push({
      name,
      kind: "unknown",
      envKeys: [],
      evidence: [`service:${service}`],
      provisioning: "unsupported",
      reason: `service ${service} is detected but has no automatic sandbox provider`,
    });
  }

  return requirements;
}
