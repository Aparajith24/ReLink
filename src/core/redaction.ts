import type { AuthFixtureConfig } from "./types.js";

const SECRET_REF_RE = /\$\{secret:([A-Za-z_][A-Za-z0-9_]*)\}/g;

export class SecretReferenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretReferenceError";
  }
}

/** Replaces `${secret:NAME}` references with resolved values; throws on unknown names. */
export function resolveSecretTemplates(
  value: string,
  values: Record<string, string>,
  field = "value"
): string {
  return value.replace(SECRET_REF_RE, (_match, name: string) => {
    if (!(name in values)) {
      throw new SecretReferenceError(`${field} references undefined secret ${name}`);
    }
    return values[name];
  });
}

export function listSecretReferences(text: string): string[] {
  const names = new Set<string>();
  let match: RegExpExecArray | null;
  SECRET_REF_RE.lastIndex = 0;
  while ((match = SECRET_REF_RE.exec(text)) !== null) names.add(match[1]);
  return [...names];
}

export function referencedSecretNames(input: {
  runtimeEnv?: Record<string, string>;
  probes?: Array<{
    headers?: Record<string, string>;
    body?: string;
    path?: string;
  }>;
  auth?: Record<string, AuthFixtureConfig>;
}): string[] {
  const names = new Set<string>();
  for (const value of Object.values(input.runtimeEnv ?? {})) {
    for (const name of listSecretReferences(value)) names.add(name);
  }
  for (const probe of input.probes ?? []) {
    for (const value of Object.values(probe.headers ?? {})) {
      for (const name of listSecretReferences(value)) names.add(name);
    }
    if (probe.body) for (const name of listSecretReferences(probe.body)) names.add(name);
    if (probe.path) for (const name of listSecretReferences(probe.path)) names.add(name);
  }
  for (const fixture of Object.values(input.auth ?? {})) {
    for (const value of Object.values(fixture.login.headers ?? {})) {
      for (const name of listSecretReferences(value)) names.add(name);
    }
    if (fixture.login.body) {
      for (const name of listSecretReferences(fixture.login.body)) names.add(name);
    }
    for (const name of listSecretReferences(fixture.login.path)) names.add(name);
  }
  return [...names];
}

/** Redacts known secret values from logs/errors before they are hashed or persisted. */
export class Redactor {
  private readonly values: string[];

  constructor(values: Iterable<string>) {
    this.values = Array.from(new Set(Array.from(values).filter((value) => value.length > 0))).sort(
      (a, b) => b.length - a.length
    );
  }

  redact(text: string): string {
    let output = text;
    for (const value of this.values) {
      output = output.split(value).join("[REDACTED]");
    }
    return output;
  }
}
