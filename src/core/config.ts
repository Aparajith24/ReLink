import fs from "node:fs";
import path from "node:path";
import { sha256 } from "./artifacts.js";
import { parseJsonPath } from "./assertions.js";
import {
  isForbiddenEnvKey,
  validateCommandArgv,
} from "./executor.js";
import { referencedSecretNames } from "./redaction.js";
import type {
  CommandConfig,
  ConfiguredEcosystem,
  DockerNetworkMode,
  EcosystemId,
  ExecutionConfigSnapshot,
  ExecutorMode,
  HttpMethod,
  JavaConfigSnapshot,
  NodeConfigSnapshot,
  AssertionValueType,
  AuthFixtureConfig,
  ExternalServiceConfig,
  NormalizedConfig,
  OutputsConfigSnapshot,
  ProbeAssertion,
  ProbeNormalize,
  ProbeNormalizeRegex,
  ProbeSpec,
  PythonConfigSnapshot,
  ReadinessConfig,
  RuntimeConfigSnapshot,
  RuntimeDataConfig,
  RuntimeDependencyConfig,
  SecretReference,
  VerificationConfig,
} from "./types.js";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface CliOptions {
  configPath?: string;
  /** Load --config from this git ref instead of the working tree (e.g. origin/main). */
  configRef?: string;
  repo?: string;
  project?: string;
  ecosystem?: ConfiguredEcosystem;
  base?: string;
  candidate?: string;
  remediated?: string;
  out?: string;
  json?: string;
  evidence?: string;
  artifacts?: string;
  module?: string;
  testFilter?: string;
  noLinkage?: boolean;
  remediate?: boolean;
  failOnRegression?: boolean;
  failOnUnverified?: boolean;
  executor?: ExecutorMode;
  network?: DockerNetworkMode;
  historyDir?: string;
  demo?: boolean;
  discover?: boolean;
  autoConfig?: boolean;
  configOut?: string;
  ignoreDiscoveryBlockers?: boolean;
  smoke?: boolean;
  aiConfig?: boolean;
  aiEndpoint?: string;
  aiModel?: string;
  aiLog?: string;
  noiseBaseline?: boolean;
  ingest?: string;
  input?: string;
  findingsOut?: string;
  findings?: string;
  githubRepo?: string;
  githubTokenEnv?: string;
  webhookEvent?: string;
  webhookPayload?: string;
  webhookSignature?: string;
  webhookSecretEnv?: string;
  webhookOut?: string;
  help?: boolean;
}

const VALUE_FLAGS: Record<string, keyof CliOptions> = {
  "--config": "configPath",
  "--config-ref": "configRef",
  "--repo": "repo",
  "--project": "project",
  "--ecosystem": "ecosystem",
  "--base": "base",
  "--candidate": "candidate",
  "--remediated": "remediated",
  "--out": "out",
  "--json": "json",
  "--evidence": "evidence",
  "--artifacts": "artifacts",
  "--module": "module",
  "--test-filter": "testFilter",
  "--executor": "executor",
  "--network": "network",
  "--history-dir": "historyDir",
  "--config-out": "configOut",
  "--ai-endpoint": "aiEndpoint",
  "--ai-model": "aiModel",
  "--ai-log": "aiLog",
  "--ingest": "ingest",
  "--input": "input",
  "--findings-out": "findingsOut",
  "--findings": "findings",
  "--github-repo": "githubRepo",
  "--github-token-env": "githubTokenEnv",
  "--webhook-event": "webhookEvent",
  "--webhook-payload": "webhookPayload",
  "--webhook-signature": "webhookSignature",
  "--webhook-secret-env": "webhookSecretEnv",
  "--webhook-out": "webhookOut",
};

const BOOLEAN_FLAGS: Record<string, keyof CliOptions> = {
  "--no-linkage": "noLinkage",
  "--remediate": "remediate",
  "--fail-on-regression": "failOnRegression",
  "--fail-on-unverified": "failOnUnverified",
  "--demo": "demo",
  "--discover": "discover",
  "--auto-config": "autoConfig",
  "--ignore-discovery-blockers": "ignoreDiscoveryBlockers",
  "--smoke": "smoke",
  "--noise-baseline": "noiseBaseline",
  "--ai-config": "aiConfig",
  "--help": "help",
  "-h": "help",
};

export function parseCliArgs(argv: string[]): CliOptions {
  const options: CliOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (!raw.startsWith("-")) {
      throw new ConfigError(`unexpected positional argument: ${raw}`);
    }
    let flag = raw;
    let inlineValue: string | undefined;
    const eq = raw.indexOf("=");
    if (eq !== -1) {
      flag = raw.slice(0, eq);
      inlineValue = raw.slice(eq + 1);
    }
    if (BOOLEAN_FLAGS[flag]) {
      if (inlineValue !== undefined) {
        throw new ConfigError(`flag ${flag} does not take a value`);
      }
      (options[BOOLEAN_FLAGS[flag]] as boolean) = true;
      continue;
    }
    const key = VALUE_FLAGS[flag];
    if (!key) {
      throw new ConfigError(`unknown option: ${flag}`);
    }
    const value = inlineValue ?? argv[++i];
    if (value === undefined || (value.startsWith("-") && value !== "-")) {
      throw new ConfigError(`option ${flag} requires a value`);
    }
    (options[key] as string) = value;
  }
  return options;
}

function fail(message: string): never {
  throw new ConfigError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectObject(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) fail(`${field} must be an object`);
  return value;
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: string[], field: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) fail(`unknown ${field} field: ${key}`);
  }
}

function expectString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    fail(`${field} must be a non-empty string`);
  }
  if (/[\0\r\n]/.test(value)) fail(`${field} contains control characters`);
  return value.trim();
}

function expectBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") fail(`${field} must be a boolean`);
  return value;
}

function expectStringArray(value: unknown, field: string, allowEmpty = false): string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    fail(`${field} must be ${allowEmpty ? "an" : "a non-empty"} array of strings`);
  }
  for (const [index, item] of value.entries()) {
    if (typeof item !== "string") fail(`${field}[${index}] must be a string`);
    if (/[\0\r\n]/.test(item)) fail(`${field}[${index}] contains control characters`);
  }
  return [...value];
}

function validateCommandList(value: unknown, field: string): string[][] {
  if (!Array.isArray(value)) fail(`${field} must be an array of commands`);
  if (value.length > 10) fail(`${field} supports at most 10 commands`);
  return value.map((item, index) => validateCommand(item, `${field}[${index}]`));
}

function validateCommand(value: unknown, field: string, allowEmpty = false): string[] {
  const argv = expectStringArray(value, field, allowEmpty);
  if (argv.length === 0) return [];
  const [command, ...args] = argv;
  validateCommandArgv(command, args);
  const basename = path.basename(command).toLowerCase();
  if (["sh", "bash", "zsh", "dash", "ksh", "fish", "cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh"].includes(basename)) {
    fail(`${field} must invoke a program directly; shell interpreters are not allowed`);
  }
  if (command.includes("/") && command.split(/[\\/]/).includes("..")) {
    fail(`${field} executable path must not contain '..'`);
  }
  return argv;
}

const RESERVED_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "CI",
  "FORCE_COLOR",
  "NO_COLOR",
]);

function validateEnv(value: unknown, field: string): Record<string, string> {
  const obj = expectObject(value, field);
  const env: Record<string, string> = {};
  for (const [key, raw] of Object.entries(obj)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) fail(`${field}.${key} is not a valid env var name`);
    if (isForbiddenEnvKey(key)) fail(`${field}.${key} is a forbidden environment variable`);
    if (RESERVED_ENV_KEYS.has(key)) {
      fail(`${field}.${key} is reserved by the executor`);
    }
    if (typeof raw !== "string" || /[\0\r\n]/.test(raw)) {
      fail(`${field}.${key} must be a single-line string`);
    }
    env[key] = raw;
  }
  return env;
}

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const;
const ASSERTION_VALUE_TYPES: AssertionValueType[] = [
  "string",
  "number",
  "boolean",
  "object",
  "array",
  "null",
];

function validateJsonValue(value: unknown, field: string, depth = 0): void {
  if (depth > 20) fail(`${field} is nested too deeply`);
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail(`${field} must be a finite JSON number`);
    return;
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) validateJsonValue(item, `${field}[${index}]`, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item !== undefined) validateJsonValue(item, `${field}.${key}`, depth + 1);
    }
    return;
  }
  fail(`${field} must be a JSON-compatible value`);
}

function validateAssertion(value: unknown, field: string): ProbeAssertion {
  const item = expectObject(value, field);
  const type = expectString(item.type, `${field}.type`);
  if (type === "status") {
    rejectUnknownKeys(item, ["type", "equals"], field);
    if (
      typeof item.equals !== "number" ||
      !Number.isInteger(item.equals) ||
      item.equals < 100 ||
      item.equals > 599
    ) {
      fail(`${field}.equals must be an HTTP status integer`);
    }
    return { type: "status", equals: item.equals };
  }
  if (type === "json-path") {
    rejectUnknownKeys(item, ["type", "path", "equals", "notEquals", "valueType", "exists"], field);
    const pathValue = expectString(item.path, `${field}.path`);
    try {
      parseJsonPath(pathValue);
    } catch (err) {
      fail(`${field}.path is invalid: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (
      item.equals === undefined &&
      item.notEquals === undefined &&
      item.valueType === undefined &&
      item.exists === undefined
    ) {
      fail(`${field} requires one of equals, notEquals, valueType or exists`);
    }
    if (item.equals !== undefined) validateJsonValue(item.equals, `${field}.equals`);
    if (item.notEquals !== undefined) validateJsonValue(item.notEquals, `${field}.notEquals`);
    if (item.valueType !== undefined) {
      if (
        typeof item.valueType !== "string" ||
        !(ASSERTION_VALUE_TYPES as string[]).includes(item.valueType)
      ) {
        fail(`${field}.valueType must be one of ${ASSERTION_VALUE_TYPES.join(", ")}`);
      }
    }
    if (item.exists !== undefined) expectBoolean(item.exists, `${field}.exists`);
    return {
      type: "json-path",
      path: pathValue,
      ...(item.equals !== undefined ? { equals: item.equals } : {}),
      ...(item.notEquals !== undefined ? { notEquals: item.notEquals } : {}),
      ...(item.valueType !== undefined ? { valueType: item.valueType as AssertionValueType } : {}),
      ...(item.exists !== undefined ? { exists: item.exists as boolean } : {}),
    };
  }
  fail(`${field}.type must be status or json-path`);
}

function validateAssertions(value: unknown, field: string): ProbeAssertion[] {
  if (!Array.isArray(value)) fail(`${field} must be an array`);
  if (value.length > 50) fail(`${field} supports at most 50 assertions`);
  return value.map((item, index) => validateAssertion(item, `${field}[${index}]`));
}

function validateProbeNormalize(value: unknown, field: string): ProbeNormalize {
  const item = expectObject(value, field);
  rejectUnknownKeys(item, ["jsonPaths", "regex"], field);
  const normalize: ProbeNormalize = {};
  if (item.jsonPaths !== undefined) {
    if (!Array.isArray(item.jsonPaths)) fail(`${field}.jsonPaths must be an array`);
    if (item.jsonPaths.length > 50) fail(`${field}.jsonPaths supports at most 50 paths`);
    normalize.jsonPaths = item.jsonPaths.map((rawPath, index) => {
      const pathValue = expectString(rawPath, `${field}.jsonPaths[${index}]`);
      try {
        parseJsonPath(pathValue);
      } catch (err) {
        fail(`${field}.jsonPaths[${index}] is invalid: ${err instanceof Error ? err.message : String(err)}`);
      }
      return pathValue;
    });
  }
  if (item.regex !== undefined) {
    if (!Array.isArray(item.regex)) fail(`${field}.regex must be an array`);
    if (item.regex.length > 20) fail(`${field}.regex supports at most 20 rules`);
    normalize.regex = item.regex.map((rawRule, index) => {
      const ruleField = `${field}.regex[${index}]`;
      const rule = expectObject(rawRule, ruleField);
      rejectUnknownKeys(rule, ["pattern", "replacement", "flags"], ruleField);
      const pattern = expectString(rule.pattern, `${ruleField}.pattern`);
      if (pattern.length > 500) fail(`${ruleField}.pattern is too long`);
      let replacement: string | undefined;
      if (rule.replacement !== undefined) {
        if (typeof rule.replacement !== "string" || /[\0\r\n]/.test(rule.replacement)) {
          fail(`${ruleField}.replacement must be a single-line string`);
        }
        if (rule.replacement.length > 500) fail(`${ruleField}.replacement is too long`);
        replacement = rule.replacement;
      }
      let flags = "";
      if (rule.flags !== undefined) {
        flags = expectString(rule.flags, `${ruleField}.flags`);
        if (!/^[ims]*$/.test(flags)) fail(`${ruleField}.flags may contain only i, m and s`);
      }
      try {
        new RegExp(pattern, flags);
      } catch (err) {
        fail(`${ruleField}.pattern is not a valid regular expression: ${err instanceof Error ? err.message : String(err)}`);
      }
      const parsed: ProbeNormalizeRegex = { pattern, ...(replacement !== undefined ? { replacement } : {}), ...(flags ? { flags } : {}) };
      return parsed;
    });
  }
  return normalize;
}

function validateProbes(value: unknown, field: string): ProbeSpec[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(`${field} must be an array`);
  const probes: ProbeSpec[] = [];
  const names = new Set<string>();
  for (const [index, raw] of value.entries()) {
    const item = expectObject(raw, `${field}[${index}]`);
    rejectUnknownKeys(
      item,
      [
        "name",
        "method",
        "path",
        "headers",
        "body",
        "expectedStatus",
        "compareBody",
        "assertions",
        "repeat",
        "normalize",
        "maxLatencyDeltaMs",
        "auth",
        "source",
      ],
      `${field}[${index}]`
    );
    const methodRaw =
      item.method === undefined ? "GET" : expectString(item.method, `${field}[${index}].method`).toUpperCase();
    if (!(HTTP_METHODS as readonly string[]).includes(methodRaw)) {
      fail(`${field}[${index}].method must be one of ${HTTP_METHODS.join(", ")}`);
    }
    const probePath = expectString(item.path, `${field}[${index}].path`);
    if (!probePath.startsWith("/") || /\s/.test(probePath) || probePath.length > 2048) {
      fail(`${field}[${index}].path must be an absolute URL path without whitespace`);
    }
    let name = item.name === undefined ? `probe-${index + 1}` : expectString(item.name, `${field}[${index}].name`);
    if (names.has(name)) {
      let suffix = 2;
      while (names.has(`${name}-${suffix}`)) suffix++;
      name = `${name}-${suffix}`;
    }
    names.add(name);
    let headers: Record<string, string> | undefined;
    if (item.headers !== undefined) {
      const rawHeaders = expectObject(item.headers, `${field}[${index}].headers`);
      headers = {};
      for (const [key, headerValue] of Object.entries(rawHeaders)) {
        if (!/^[A-Za-z0-9-]+$/.test(key)) fail(`${field}[${index}].headers has an invalid name: ${key}`);
        if (typeof headerValue !== "string" || /[\0\r\n]/.test(headerValue)) {
          fail(`${field}[${index}].headers.${key} must be a single-line string`);
        }
        headers[key] = headerValue;
      }
    }
    let body: string | undefined;
    if (item.body !== undefined) {
      if (typeof item.body !== "string") fail(`${field}[${index}].body must be a string`);
      if (Buffer.byteLength(item.body) > 64 * 1024) fail(`${field}[${index}].body is too large`);
      body = item.body;
    }
    let expectedStatus: number | undefined;
    if (item.expectedStatus !== undefined) {
      if (
        typeof item.expectedStatus !== "number" ||
        !Number.isInteger(item.expectedStatus) ||
        item.expectedStatus < 100 ||
        item.expectedStatus > 599
      ) {
        fail(`${field}[${index}].expectedStatus must be an HTTP status integer`);
      }
      expectedStatus = item.expectedStatus;
    }
    const compareBody = item.compareBody === undefined ? false : expectBoolean(item.compareBody, `${field}[${index}].compareBody`);
    const assertions =
      item.assertions === undefined
        ? undefined
        : validateAssertions(item.assertions, `${field}[${index}].assertions`);
    let repeatValue: number | undefined;
    if (item.repeat !== undefined) {
      if (
        typeof item.repeat !== "number" ||
        !Number.isInteger(item.repeat) ||
        item.repeat < 1 ||
        item.repeat > 20
      ) {
        fail(`${field}[${index}].repeat must be an integer between 1 and 20`);
      }
      repeatValue = item.repeat;
    }
    const normalize =
      item.normalize === undefined
        ? undefined
        : validateProbeNormalize(item.normalize, `${field}[${index}].normalize`);
    let maxLatencyDeltaMs: number | undefined;
    if (item.maxLatencyDeltaMs !== undefined) {
      if (
        typeof item.maxLatencyDeltaMs !== "number" ||
        !Number.isFinite(item.maxLatencyDeltaMs) ||
        item.maxLatencyDeltaMs < 0 ||
        item.maxLatencyDeltaMs > 600_000
      ) {
        fail(`${field}[${index}].maxLatencyDeltaMs must be between 0 and 600000`);
      }
      maxLatencyDeltaMs = item.maxLatencyDeltaMs;
    }
    let auth: string | undefined;
    if (item.auth !== undefined) {
      auth = expectString(item.auth, `${field}[${index}].auth`);
      if (!/^[A-Za-z0-9._-]+$/.test(auth)) {
        fail(`${field}[${index}].auth contains unsupported characters`);
      }
    }
    const source = item.source === undefined ? "config" : expectString(item.source, `${field}[${index}].source`);
    probes.push({
      name,
      method: methodRaw as HttpMethod,
      path: probePath,
      headers,
      body,
      expectedStatus,
      compareBody,
      ...(assertions !== undefined ? { assertions } : {}),
      ...(repeatValue !== undefined ? { repeat: repeatValue } : {}),
      ...(normalize !== undefined ? { normalize } : {}),
      ...(maxLatencyDeltaMs !== undefined ? { maxLatencyDeltaMs } : {}),
      ...(auth !== undefined ? { auth } : {}),
      source,
    });
  }
  return probes;
}

function validateAuthHeaders(value: unknown, field: string): Record<string, string> {
  const rawHeaders = expectObject(value, field);
  const headers: Record<string, string> = {};
  for (const [key, headerValue] of Object.entries(rawHeaders)) {
    if (!/^[A-Za-z0-9-]+$/.test(key)) fail(`${field} has an invalid name: ${key}`);
    if (typeof headerValue !== "string" || /[\0\r\n]/.test(headerValue)) {
      fail(`${field}.${key} must be a single-line string`);
    }
    headers[key] = headerValue;
  }
  return headers;
}

function validateAuth(value: unknown, field: string): Record<string, AuthFixtureConfig> {
  const obj = expectObject(value, field);
  const names = Object.keys(obj);
  if (names.length > 20) fail(`${field} supports at most 20 fixtures`);
  const fixtures: Record<string, AuthFixtureConfig> = {};
  for (const [name, rawFixture] of Object.entries(obj)) {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) fail(`${field}.${name} contains unsupported characters`);
    const fixture = expectObject(rawFixture, `${field}.${name}`);
    rejectUnknownKeys(fixture, ["login"], `${field}.${name}`);
    if (fixture.login === undefined) fail(`${field}.${name}.login is required`);
    const loginObj = expectObject(fixture.login, `${field}.${name}.login`);
    rejectUnknownKeys(
      loginObj,
      ["method", "path", "headers", "body", "expectedStatus", "tokenPath", "header", "scheme"],
      `${field}.${name}.login`
    );
    const methodRaw =
      loginObj.method === undefined
        ? "POST"
        : expectString(loginObj.method, `${field}.${name}.login.method`).toUpperCase();
    if (!(HTTP_METHODS as readonly string[]).includes(methodRaw)) {
      fail(`${field}.${name}.login.method must be one of ${HTTP_METHODS.join(", ")}`);
    }
    const loginPath = expectString(loginObj.path, `${field}.${name}.login.path`);
    if (!loginPath.startsWith("/") || /\s/.test(loginPath) || loginPath.length > 2048) {
      fail(`${field}.${name}.login.path must be an absolute URL path without whitespace`);
    }
    let headers: Record<string, string> | undefined;
    if (loginObj.headers !== undefined) {
      headers = validateAuthHeaders(loginObj.headers, `${field}.${name}.login.headers`);
    }
    let body: string | undefined;
    if (loginObj.body !== undefined) {
      if (typeof loginObj.body !== "string") fail(`${field}.${name}.login.body must be a string`);
      if (Buffer.byteLength(loginObj.body) > 64 * 1024) fail(`${field}.${name}.login.body is too large`);
      if (loginObj.body.includes("\0")) fail(`${field}.${name}.login.body contains control characters`);
      body = loginObj.body;
    }
    let expectedStatus: number | undefined;
    if (loginObj.expectedStatus !== undefined) {
      if (
        typeof loginObj.expectedStatus !== "number" ||
        !Number.isInteger(loginObj.expectedStatus) ||
        loginObj.expectedStatus < 100 ||
        loginObj.expectedStatus > 599
      ) {
        fail(`${field}.${name}.login.expectedStatus must be an HTTP status integer`);
      }
      expectedStatus = loginObj.expectedStatus;
    }
    const tokenPath = expectString(loginObj.tokenPath, `${field}.${name}.login.tokenPath`);
    try {
      parseJsonPath(tokenPath);
    } catch (err) {
      fail(`${field}.${name}.login.tokenPath is invalid: ${err instanceof Error ? err.message : String(err)}`);
    }
    const header =
      loginObj.header === undefined
        ? "Authorization"
        : expectString(loginObj.header, `${field}.${name}.login.header`);
    if (!/^[A-Za-z0-9-]+$/.test(header)) fail(`${field}.${name}.login.header is invalid`);
    const scheme =
      loginObj.scheme === undefined
        ? "Bearer"
        : expectString(loginObj.scheme, `${field}.${name}.login.scheme`);
    if (!/^[A-Za-z0-9._~-]+$/.test(scheme)) fail(`${field}.${name}.login.scheme contains unsupported characters`);
    fixtures[name] = {
      login: {
        method: methodRaw as HttpMethod,
        path: loginPath,
        ...(headers !== undefined ? { headers } : {}),
        ...(body !== undefined ? { body } : {}),
        ...(expectedStatus !== undefined ? { expectedStatus } : {}),
        tokenPath,
        header,
        scheme,
      },
    };
  }
  return fixtures;
}

function validateExternalServices(value: unknown, field: string): ExternalServiceConfig[] {
  if (!Array.isArray(value)) fail(`${field} must be an array`);
  if (value.length > 20) fail(`${field} supports at most 20 entries`);
  const services: ExternalServiceConfig[] = [];
  const names = new Set<string>();
  for (const [index, raw] of value.entries()) {
    const item = expectObject(raw, `${field}[${index}]`);
    rejectUnknownKeys(item, ["name", "requiredEnv", "mode"], `${field}[${index}]`);
    const name = expectString(item.name, `${field}[${index}].name`);
    if (!/^[A-Za-z0-9._-]+$/.test(name)) fail(`${field}[${index}].name contains unsupported characters`);
    if (names.has(name)) fail(`duplicate external service name: ${name}`);
    names.add(name);
    let requiredEnv: string[] | undefined;
    if (item.requiredEnv !== undefined) {
      requiredEnv = expectStringArray(item.requiredEnv, `${field}[${index}].requiredEnv`, true);
      for (const key of requiredEnv) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || isForbiddenEnvKey(key) || RESERVED_ENV_KEYS.has(key)) {
          fail(`${field}[${index}].requiredEnv contains an unsafe environment variable name: ${key}`);
        }
      }
    }
    const modeRaw =
      item.mode === undefined
        ? "user-required"
        : expectString(item.mode, `${field}[${index}].mode`);
    if (!["user-required", "mock", "disabled"].includes(modeRaw)) {
      fail(`${field}[${index}].mode must be user-required, mock or disabled`);
    }
    services.push({
      name,
      ...(requiredEnv !== undefined ? { requiredEnv } : {}),
      mode: modeRaw as ExternalServiceConfig["mode"],
    });
  }
  return services;
}

function validateReadiness(value: unknown, field: string): ReadinessConfig {
  const obj = expectObject(value, field);
  rejectUnknownKeys(obj, ["type", "path", "expectedStatus"], field);
  const typeRaw = obj.type === undefined ? "http" : expectString(obj.type, `${field}.type`);
  if (typeRaw !== "http" && typeRaw !== "tcp") fail(`${field}.type must be http or tcp`);
  const readiness: ReadinessConfig = { type: typeRaw };
  if (obj.path !== undefined) {
    const readinessPath = expectString(obj.path, `${field}.path`);
    if (!readinessPath.startsWith("/") || /\s/.test(readinessPath)) {
      fail(`${field}.path must be an absolute URL path without whitespace`);
    }
    readiness.path = readinessPath;
  }
  if (obj.expectedStatus !== undefined) {
    if (
      typeof obj.expectedStatus !== "number" ||
      !Number.isInteger(obj.expectedStatus) ||
      obj.expectedStatus < 100 ||
      obj.expectedStatus > 599
    ) {
      fail(`${field}.expectedStatus must be an HTTP status integer`);
    }
    readiness.expectedStatus = obj.expectedStatus;
  }
  return readiness;
}

function validateRuntimeDependencies(value: unknown, field: string): RuntimeDependencyConfig[] {
  if (!Array.isArray(value)) fail(`${field} must be an array`);
  if (value.length > 10) fail(`${field} supports at most 10 dependency services`);
  const deps: RuntimeDependencyConfig[] = [];
  const names = new Set<string>();
  for (const [index, raw] of value.entries()) {
    const item = expectObject(raw, `${field}[${index}]`);
    rejectUnknownKeys(
      item,
      ["name", "command", "env", "port", "portEnv", "readiness", "startupTimeoutMs"],
      `${field}[${index}]`
    );
    const name = expectString(item.name, `${field}[${index}].name`);
    if (!/^[A-Za-z0-9_-]+$/.test(name)) fail(`${field}[${index}].name contains unsupported characters`);
    if (names.has(name)) fail(`duplicate runtime dependency name: ${name}`);
    names.add(name);
    if (item.command === undefined) fail(`${field}[${index}].command is required`);
    const command = validateCommand(item.command, `${field}[${index}].command`);
    const dep: RuntimeDependencyConfig = { name, command };
    if (item.env !== undefined) dep.env = validateEnv(item.env, `${field}[${index}].env`);
    if (item.port !== undefined) {
      if (typeof item.port !== "number" || !Number.isInteger(item.port) || item.port < 1 || item.port > 65535) {
        fail(`${field}[${index}].port must be an integer between 1 and 65535`);
      }
      dep.port = item.port;
    }
    if (item.portEnv !== undefined) {
      const key = expectString(item.portEnv, `${field}[${index}].portEnv`);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || isForbiddenEnvKey(key) || RESERVED_ENV_KEYS.has(key)) {
        fail(`${field}[${index}].portEnv must be a safe environment variable name`);
      }
      dep.portEnv = key;
    }
    if (item.readiness !== undefined) {
      dep.readiness = validateReadiness(item.readiness, `${field}[${index}].readiness`);
    }
    if (item.startupTimeoutMs !== undefined) {
      if (
        typeof item.startupTimeoutMs !== "number" ||
        item.startupTimeoutMs < 100 ||
        item.startupTimeoutMs > 600_000
      ) {
        fail(`${field}[${index}].startupTimeoutMs must be between 100 and 600000`);
      }
      dep.startupTimeoutMs = item.startupTimeoutMs;
    }
    deps.push(dep);
  }
  return deps;
}

export function validateRefSyntax(value: unknown, field: string): string {
  const ref = expectString(value, field);
  if (ref.startsWith("-")) fail(`${field} must not start with '-'`);
  if (!/^[A-Za-z0-9._/-]+$/.test(ref) || ref.includes("..") || ref.includes("@{") || ref.endsWith("/") || ref.endsWith(".lock")) {
    fail(`${field} is not a safe git ref: ${ref}`);
  }
  if (ref.length > 256) fail(`${field} is too long`);
  return ref;
}

function normalizeProjectSubpath(value: unknown, field: string): string {
  const project = expectString(value, field);
  if (path.isAbsolute(project)) fail(`${field} must be relative to the repository`);
  const segments = project.replace(/\\/g, "/").split("/").filter((part) => part !== "" && part !== ".");
  if (segments.includes("..")) fail(`${field} must not contain '..'`);
  return segments.length > 0 ? segments.join("/") : ".";
}

function detectEcosystemAt(projectDir: string): EcosystemId {
  if (
    fs.existsSync(path.join(projectDir, "pom.xml")) ||
    fs.existsSync(path.join(projectDir, "build.gradle")) ||
    fs.existsSync(path.join(projectDir, "build.gradle.kts"))
  ) {
    return "java-spring";
  }
  if (fs.existsSync(path.join(projectDir, "package.json"))) return "node";
  const pythonMarkers = [
    "pyproject.toml",
    "requirements.txt",
    "setup.py",
    "setup.cfg",
    "Pipfile",
    "manage.py",
  ];
  if (pythonMarkers.some((marker) => fs.existsSync(path.join(projectDir, marker)))) {
    return "python";
  }
  fail(
    `could not detect ecosystem at ${projectDir} (looked for pom.xml/build.gradle, package.json, pyproject.toml/requirements.txt/setup.py/Pipfile/manage.py)`
  );
}

interface RawConfig {
  version: number;
  repo?: string;
  project?: string;
  ecosystem?: ConfiguredEcosystem;
  base?: string;
  candidate?: string;
  remediated?: string;
  commands?: CommandConfig;
  runtime?: Record<string, unknown>;
  probes?: ProbeSpec[];
  java?: Record<string, unknown>;
  node?: Record<string, unknown>;
  python?: Record<string, unknown>;
  verification?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
  execution?: Record<string, unknown>;
  secrets?: Record<string, SecretReference>;
  auth?: Record<string, AuthFixtureConfig>;
  externalServices?: ExternalServiceConfig[];
  timeoutMs?: number;
  historyDir?: string;
}

function loadRawConfig(filePath: string): { raw: RawConfig; configDir: string } {
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    fail(`cannot read config ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    fail(`invalid JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { raw: parseRawConfigValue(parsed), configDir: path.dirname(path.resolve(filePath)) };
}

function parseRawConfigValue(parsed: unknown): RawConfig {
  const obj = expectObject(parsed, "config");
  rejectUnknownKeys(
    obj,
    [
      "version",
      "repo",
      "project",
      "ecosystem",
      "base",
      "candidate",
      "remediated",
      "commands",
      "runtime",
      "probes",
      "java",
      "node",
      "python",
      "verification",
      "outputs",
      "execution",
      "secrets",
      "auth",
      "externalServices",
      "timeoutMs",
      "historyDir",
    ],
    "config"
  );
  if (obj.version === undefined) fail("config.version is required (expected 1)");
  if (obj.version !== 1) fail("config.version must be 1");
  const raw: RawConfig = { version: 1 };
  if (obj.repo !== undefined) raw.repo = expectString(obj.repo, "repo");
  if (obj.project !== undefined) raw.project = expectString(obj.project, "project");
  if (obj.ecosystem !== undefined) {
    const eco = expectString(obj.ecosystem, "ecosystem");
    if (!["auto", "java-spring", "node", "python"].includes(eco)) {
      fail("ecosystem must be auto, java-spring, node or python");
    }
    raw.ecosystem = eco as ConfiguredEcosystem;
  }
  if (obj.base !== undefined) raw.base = validateRefSyntax(obj.base, "base");
  if (obj.candidate !== undefined) raw.candidate = validateRefSyntax(obj.candidate, "candidate");
  if (obj.remediated !== undefined) raw.remediated = validateRefSyntax(obj.remediated, "remediated");
  if (obj.commands !== undefined) {
    const commands = expectObject(obj.commands, "commands");
    rejectUnknownKeys(commands, ["setup", "install", "build", "test", "env"], "commands");
    raw.commands = {};
    for (const key of ["setup", "install", "build", "test"] as const) {
      if (commands[key] !== undefined) {
        raw.commands[key] = validateCommand(commands[key], `commands.${key}`, true);
      }
    }
    if (commands.env !== undefined) {
      raw.commands.env = validateEnv(commands.env, "commands.env");
    }
  }
  if (obj.runtime !== undefined) raw.runtime = expectObject(obj.runtime, "runtime");
  if (obj.probes !== undefined) raw.probes = validateProbes(obj.probes, "probes");
  if (obj.java !== undefined) raw.java = expectObject(obj.java, "java");
  if (obj.node !== undefined) raw.node = expectObject(obj.node, "node");
  if (obj.python !== undefined) raw.python = expectObject(obj.python, "python");
  if (obj.verification !== undefined) raw.verification = expectObject(obj.verification, "verification");
  if (obj.outputs !== undefined) raw.outputs = expectObject(obj.outputs, "outputs");
  if (obj.execution !== undefined) raw.execution = expectObject(obj.execution, "execution");
  if (obj.secrets !== undefined) raw.secrets = parseRawSecrets(obj.secrets);
  if (obj.auth !== undefined) raw.auth = validateAuth(obj.auth, "auth");
  if (obj.externalServices !== undefined) {
    raw.externalServices = validateExternalServices(obj.externalServices, "externalServices");
  }
  if (obj.timeoutMs !== undefined) {
    if (typeof obj.timeoutMs !== "number" || !Number.isFinite(obj.timeoutMs) || obj.timeoutMs < 1000) {
      fail("timeoutMs must be a number >= 1000");
    }
    raw.timeoutMs = obj.timeoutMs;
  }
  if (obj.historyDir !== undefined) raw.historyDir = expectString(obj.historyDir, "historyDir");
  return raw;
}

function validateRuntimeData(value: unknown, field: string): RuntimeDataConfig {
  const obj = expectObject(value, field);
  rejectUnknownKeys(obj, ["reset", "migrate", "seed"], field);
  const resetRaw = obj.reset === undefined ? "per-ref" : expectString(obj.reset, `${field}.reset`);
  if (resetRaw !== "per-ref" && resetRaw !== "shared") {
    fail(`${field}.reset must be "per-ref" or "shared"`);
  }
  const data: RuntimeDataConfig = { reset: resetRaw };
  if (obj.migrate !== undefined) data.migrate = validateCommandList(obj.migrate, `${field}.migrate`);
  if (obj.seed !== undefined) data.seed = validateCommandList(obj.seed, `${field}.seed`);
  if ((data.migrate?.length ?? 0) === 0 && (data.seed?.length ?? 0) === 0) {
    fail(`${field} must define at least one migrate or seed command`);
  }
  return data;
}

function parseRawRuntime(raw: Record<string, unknown> | undefined): {
  command?: string[];
  port?: number;
  portEnv: string;
  readyPath: string;
  readiness?: ReadinessConfig;
  startupTimeoutMs: number;
  probeTimeoutMs: number;
  env: Record<string, string>;
  dependencies?: RuntimeDependencyConfig[];
  data?: RuntimeDataConfig;
  preStart?: string[][];
} {
  const runtime: {
    command?: string[];
    port?: number;
    portEnv: string;
    readyPath: string;
    readiness?: ReadinessConfig;
    startupTimeoutMs: number;
    probeTimeoutMs: number;
    env: Record<string, string>;
    dependencies?: RuntimeDependencyConfig[];
    data?: RuntimeDataConfig;
    preStart?: string[][];
  } = {
    portEnv: "PORT",
    readyPath: "/",
    startupTimeoutMs: 30_000,
    probeTimeoutMs: 10_000,
    env: {},
  };
  if (!raw) return runtime;
  rejectUnknownKeys(
    raw,
    ["command", "port", "portEnv", "readyPath", "readiness", "startupTimeoutMs", "probeTimeoutMs", "env", "dependencies", "data", "preStart"],
    "runtime"
  );
  if (raw.command !== undefined) runtime.command = validateCommand(raw.command, "runtime.command");
  if (raw.port !== undefined) {
    if (typeof raw.port !== "number" || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
      fail("runtime.port must be an integer between 1 and 65535");
    }
    runtime.port = raw.port;
  }
  if (raw.portEnv !== undefined) {
    const key = expectString(raw.portEnv, "runtime.portEnv");
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || isForbiddenEnvKey(key) || RESERVED_ENV_KEYS.has(key)) {
      fail("runtime.portEnv must be a safe environment variable name");
    }
    runtime.portEnv = key;
  }
  if (raw.readyPath !== undefined) {
    const readyPath = expectString(raw.readyPath, "runtime.readyPath");
    if (!readyPath.startsWith("/") || /\s/.test(readyPath)) fail("runtime.readyPath must start with '/' and contain no whitespace");
    runtime.readyPath = readyPath;
  }
  if (raw.startupTimeoutMs !== undefined) {
    if (typeof raw.startupTimeoutMs !== "number" || raw.startupTimeoutMs < 100 || raw.startupTimeoutMs > 600_000) {
      fail("runtime.startupTimeoutMs must be between 100 and 600000");
    }
    runtime.startupTimeoutMs = raw.startupTimeoutMs;
  }
  if (raw.probeTimeoutMs !== undefined) {
    if (typeof raw.probeTimeoutMs !== "number" || raw.probeTimeoutMs < 100 || raw.probeTimeoutMs > 600_000) {
      fail("runtime.probeTimeoutMs must be between 100 and 600000");
    }
    runtime.probeTimeoutMs = raw.probeTimeoutMs;
  }
  if (raw.readiness !== undefined) {
    runtime.readiness = validateReadiness(raw.readiness, "runtime.readiness");
  }
  if (raw.dependencies !== undefined) {
    runtime.dependencies = validateRuntimeDependencies(raw.dependencies, "runtime.dependencies");
  }
  if (raw.data !== undefined) runtime.data = validateRuntimeData(raw.data, "runtime.data");
  if (raw.preStart !== undefined) runtime.preStart = validateCommandList(raw.preStart, "runtime.preStart");
  if (raw.env !== undefined) runtime.env = validateEnv(raw.env, "runtime.env");
  return runtime;
}

function parseRawJava(
  raw: Record<string, unknown> | undefined,
  cli: CliOptions
): JavaConfigSnapshot {
  const java: JavaConfigSnapshot = {
    modules: [],
    skipLinkage: cli.noLinkage ?? false,
    remediate: cli.remediate ?? false,
  };
  if (raw) {
    rejectUnknownKeys(raw, ["modules", "testFilter", "skipLinkage", "remediate"], "java");
    if (raw.modules !== undefined) {
      java.modules = expectStringArray(raw.modules, "java.modules", true).map((m) => m.trim()).filter(Boolean);
    }
    if (raw.testFilter !== undefined) java.testFilter = expectString(raw.testFilter, "java.testFilter");
    if (raw.skipLinkage !== undefined) java.skipLinkage = expectBoolean(raw.skipLinkage, "java.skipLinkage");
    if (raw.remediate !== undefined) java.remediate = expectBoolean(raw.remediate, "java.remediate");
  }
  if (cli.module !== undefined) {
    java.modules = cli.module.split(",").map((entry) => entry.trim()).filter(Boolean);
  }
  if (cli.testFilter !== undefined) java.testFilter = cli.testFilter;
  if (cli.noLinkage !== undefined) java.skipLinkage = cli.noLinkage;
  if (cli.remediate !== undefined) java.remediate = cli.remediate;
  return java;
}

function parseRawNode(raw: Record<string, unknown> | undefined): NodeConfigSnapshot {
  const node: NodeConfigSnapshot = {};
  if (!raw) return node;
  rejectUnknownKeys(raw, ["packageManager"], "node");
  if (raw.packageManager !== undefined) {
    const pm = expectString(raw.packageManager, "node.packageManager");
    if (!["npm", "pnpm", "yarn", "bun"].includes(pm)) fail("node.packageManager must be npm, pnpm, yarn or bun");
    node.packageManager = pm as NodeConfigSnapshot["packageManager"];
  }
  return node;
}

function parseRawPython(raw: Record<string, unknown> | undefined): PythonConfigSnapshot {
  const python: PythonConfigSnapshot = { executable: "python3", testRunner: "auto" };
  if (!raw) return python;
  rejectUnknownKeys(raw, ["executable", "testRunner"], "python");
  if (raw.executable !== undefined) python.executable = expectString(raw.executable, "python.executable");
  if (raw.testRunner !== undefined) {
    const runner = expectString(raw.testRunner, "python.testRunner");
    if (!["auto", "pytest", "unittest"].includes(runner)) fail("python.testRunner must be auto, pytest or unittest");
    python.testRunner = runner as PythonConfigSnapshot["testRunner"];
  }
  return python;
}

const DEFAULT_IMAGES: Record<EcosystemId, string> = {
  "java-spring": "relink-sandbox-java:0.1.0",
  node: "relink-sandbox-node:0.1.0",
  python: "relink-sandbox-python:0.1.0",
};

function parseRawSecrets(raw: unknown): Record<string, SecretReference> {
  const obj = expectObject(raw, "secrets");
  const secrets: Record<string, SecretReference> = {};
  for (const [name, value] of Object.entries(obj)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail(`secrets.${name} must be a valid environment variable name`);
    if (isForbiddenEnvKey(name)) fail(`secrets.${name} is a forbidden environment variable`);
    if (RESERVED_ENV_KEYS.has(name)) fail(`secrets.${name} is reserved by the executor`);
    const item = expectObject(value, `secrets.${name}`);
    rejectUnknownKeys(item, ["fromEnv"], `secrets.${name}`);
    const fromEnvRaw = item.fromEnv;
    if (typeof fromEnvRaw !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(fromEnvRaw)) {
      fail(`secrets.${name}.fromEnv must be a valid environment variable name`);
    }
    secrets[name] = { fromEnv: fromEnvRaw };
  }
  return secrets;
}

function parseRawExecution(
  raw: Record<string, unknown> | undefined,
  ecosystem: EcosystemId,
  cli: CliOptions
): ExecutionConfigSnapshot {
  let mode: ExecutorMode = "docker";
  if (raw?.mode !== undefined) {
    const value = expectString(raw.mode, "execution.mode");
    if (value !== "local" && value !== "docker") fail("execution.mode must be local or docker");
    mode = value;
  }
  if (cli.executor !== undefined) {
    if (cli.executor !== "local" && cli.executor !== "docker") {
      fail("--executor must be local or docker");
    }
    mode = cli.executor;
  }
  let cliNetwork: DockerNetworkMode | undefined;
  if (cli.network !== undefined) {
    if (cli.network !== "none" && cli.network !== "registry") {
      fail("--network must be none or registry");
    }
    cliNetwork = cli.network;
  }
  const defaults: ExecutionConfigSnapshot = {
    mode,
    image: DEFAULT_IMAGES[ecosystem],
    network: cliNetwork ?? "none",
    cpus: 2,
    memoryMb: 2048,
    pidsLimit: 256,
    tmpfsSizeMb: 256,
    readOnlyRootfs: true,
  };
  if (!raw) return defaults;
  rejectUnknownKeys(
    raw,
    ["mode", "image", "network", "cpus", "memoryMb", "pidsLimit", "tmpfsSizeMb", "readOnlyRootfs"],
    "execution"
  );
  const execution = { ...defaults };
  if (raw.image !== undefined) {
    const image = expectString(raw.image, "execution.image");
    if (!/^[A-Za-z0-9._\/:@-]+$/.test(image)) fail("execution.image is not a valid Docker image reference");
    execution.image = image;
  }
  if (raw.network !== undefined) {
    const network = expectString(raw.network, "execution.network");
    if (network !== "none" && network !== "registry") fail("execution.network must be none or registry");
    execution.network = network as DockerNetworkMode;
  }
  if (cliNetwork !== undefined) execution.network = cliNetwork;
  if (raw.cpus !== undefined) {
    if (typeof raw.cpus !== "number" || !Number.isFinite(raw.cpus) || raw.cpus <= 0 || raw.cpus > 64) {
      fail("execution.cpus must be a number > 0 and <= 64");
    }
    execution.cpus = raw.cpus;
  }
  if (raw.memoryMb !== undefined) {
    if (typeof raw.memoryMb !== "number" || !Number.isInteger(raw.memoryMb) || raw.memoryMb < 128 || raw.memoryMb > 65536) {
      fail("execution.memoryMb must be an integer between 128 and 65536");
    }
    execution.memoryMb = raw.memoryMb;
  }
  if (raw.pidsLimit !== undefined) {
    if (typeof raw.pidsLimit !== "number" || !Number.isInteger(raw.pidsLimit) || raw.pidsLimit < 16 || raw.pidsLimit > 100000) {
      fail("execution.pidsLimit must be an integer between 16 and 100000");
    }
    execution.pidsLimit = raw.pidsLimit;
  }
  if (raw.tmpfsSizeMb !== undefined) {
    if (typeof raw.tmpfsSizeMb !== "number" || !Number.isInteger(raw.tmpfsSizeMb) || raw.tmpfsSizeMb < 16 || raw.tmpfsSizeMb > 8192) {
      fail("execution.tmpfsSizeMb must be an integer between 16 and 8192");
    }
    execution.tmpfsSizeMb = raw.tmpfsSizeMb;
  }
  if (raw.readOnlyRootfs !== undefined) {
    execution.readOnlyRootfs = expectBoolean(raw.readOnlyRootfs, "execution.readOnlyRootfs");
  }
  return execution;
}

function parseRawVerification(raw: Record<string, unknown> | undefined, cli: CliOptions): VerificationConfig {
  const verification: VerificationConfig = {
    requireBuild: true,
    requireTests: true,
    requireRuntimeProbes: true,
    failOnRegression: cli.failOnRegression ?? false,
    failOnUnverified: cli.failOnUnverified ?? false,
    noiseBaseline: cli.noiseBaseline ?? false,
  };
  if (raw) {
    rejectUnknownKeys(
      raw,
      ["requireBuild", "requireTests", "requireRuntimeProbes", "failOnRegression", "failOnUnverified", "noiseBaseline"],
      "verification"
    );
    if (raw.requireBuild !== undefined) verification.requireBuild = expectBoolean(raw.requireBuild, "verification.requireBuild");
    if (raw.requireTests !== undefined) verification.requireTests = expectBoolean(raw.requireTests, "verification.requireTests");
    if (raw.requireRuntimeProbes !== undefined) {
      verification.requireRuntimeProbes = expectBoolean(raw.requireRuntimeProbes, "verification.requireRuntimeProbes");
    }
    if (raw.failOnRegression !== undefined) verification.failOnRegression = expectBoolean(raw.failOnRegression, "verification.failOnRegression");
    if (raw.failOnUnverified !== undefined) verification.failOnUnverified = expectBoolean(raw.failOnUnverified, "verification.failOnUnverified");
    if (raw.noiseBaseline !== undefined) verification.noiseBaseline = expectBoolean(raw.noiseBaseline, "verification.noiseBaseline");
  }
  if (cli.failOnRegression !== undefined) verification.failOnRegression = cli.failOnRegression;
  if (cli.failOnUnverified !== undefined) verification.failOnUnverified = cli.failOnUnverified;
  if (cli.noiseBaseline !== undefined) verification.noiseBaseline = cli.noiseBaseline;
  return verification;
}

export interface LoadConfigOptions {
  cli: CliOptions;
  cwd?: string;
  demoDefaults?: {
    repo: string;
    project: string;
    base: string;
    candidate: string;
    remediated?: string;
  };
  /** In-memory config object (used by multi-service expansion and tests). */
  configObject?: unknown;
  /** Directory used to resolve relative repo/output paths for configObject. */
  configDir?: string;
}

export function loadConfig(options: LoadConfigOptions): NormalizedConfig {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const cli = options.cli;
  if (cli.demo && cli.configPath) fail("--demo cannot be combined with --config");
  if (cli.demo && !options.demoDefaults) fail("demo defaults are unavailable");

  let raw: RawConfig = { version: 1 };
  let configDir = options.configDir ? path.resolve(options.configDir) : cwd;
  if (options.configObject !== undefined) {
    raw = parseRawConfigValue(options.configObject);
  } else if (cli.configPath) {
    const resolved = path.resolve(cwd, cli.configPath);
    const loaded = loadRawConfig(resolved);
    raw = loaded.raw;
    configDir = loaded.configDir;
  }

  const sources: string[] = [];
  if (cli.configPath && cli.configRef) sources.push(`git:${cli.configRef}:${cli.configPath}`);
  else if (cli.configPath) sources.push(`file:${path.resolve(cwd, cli.configPath)}`);
  else if (options.configObject !== undefined) sources.push("config:inline");

  const defaults = options.demoDefaults;
  const repoRaw = cli.repo ?? raw.repo ?? defaults?.repo;
  if (!repoRaw) fail("repo is required (use --repo or config.repo)");
  const repoSource = cli.repo ? cwd : raw.repo ? configDir : cwd;
  const repo = path.resolve(repoSource, repoRaw);
  if (!fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) fail(`repository directory does not exist: ${repo}`);
  if (cli.repo) sources.push("cli:--repo");
  else if (raw.repo) sources.push("config:repo");
  else sources.push("demo-default:repo");

  const projectRaw = cli.project ?? raw.project ?? defaults?.project;
  if (!projectRaw) fail("project is required (use --project or config.project)");
  const project = normalizeProjectSubpath(projectRaw, "project");
  const projectDir = path.resolve(repo, project);
  const repoWithSep = repo.endsWith(path.sep) ? repo : repo + path.sep;
  if (projectDir !== repo && !projectDir.startsWith(repoWithSep)) fail("project path escapes repository");
  if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) {
    fail(`project path does not exist in repository checkout: ${project}`);
  }
  if (cli.project) sources.push("cli:--project");
  else if (raw.project) sources.push("config:project");
  else sources.push("demo-default:project");

  const ecosystemRaw = cli.ecosystem ?? raw.ecosystem ?? "auto";
  if (!["auto", "java-spring", "node", "python"].includes(ecosystemRaw)) fail("invalid ecosystem");
  const ecosystem: EcosystemId =
    ecosystemRaw === "auto" ? detectEcosystemAt(projectDir) : (ecosystemRaw as EcosystemId);
  if (cli.ecosystem) sources.push("cli:--ecosystem");
  else if (raw.ecosystem) sources.push("config:ecosystem");
  else sources.push("auto-detected-ecosystem");

  const baseRaw = cli.base ?? raw.base ?? defaults?.base;
  if (!baseRaw) fail("base ref is required (use --base or config.base)");
  const base = validateRefSyntax(baseRaw, "base");
  const candidateRaw = cli.candidate ?? raw.candidate ?? defaults?.candidate;
  if (!candidateRaw) fail("candidate ref is required (use --candidate or config.candidate)");
  const candidate = validateRefSyntax(candidateRaw, "candidate");
  const remediatedRaw = cli.remediated ?? raw.remediated ?? defaults?.remediated;
  const remediated = remediatedRaw ? validateRefSyntax(remediatedRaw, "remediated") : undefined;
  if (cli.base) sources.push("cli:--base");
  if (cli.candidate) sources.push("cli:--candidate");
  if (cli.remediated) sources.push("cli:--remediated");

  const commands: CommandConfig = {};
  if (raw.commands) {
    for (const key of ["setup", "install", "build", "test"] as const) {
      if (raw.commands[key] !== undefined) commands[key] = raw.commands[key];
    }
    if (raw.commands.env !== undefined) commands.env = raw.commands.env;
  }
  const runtime = parseRawRuntime(raw.runtime);
  const runtimeSnapshot: RuntimeConfigSnapshot = {
    ...runtime,
    env: { ...runtime.env },
  };
  const probes = raw.probes ? [...raw.probes] : [];
  const auth = raw.auth ?? {};
  const externalServices = raw.externalServices ?? [];
  for (const probe of probes) {
    if (probe.auth && !(probe.auth in auth)) {
      fail(`probe ${probe.name}.auth references undefined auth fixture ${probe.auth}`);
    }
  }
  const secrets = raw.secrets ?? {};
  const execution = parseRawExecution(raw.execution, ecosystem, cli);
  const runtimeSecretEnv: Record<string, string> = { ...runtime.env };
  for (const [key, value] of Object.entries(commands.env ?? {})) {
    runtimeSecretEnv[`commands.env.${key}`] = value;
  }
  for (const dep of runtime.dependencies ?? []) {
    for (const [key, value] of Object.entries(dep.env ?? {})) {
      runtimeSecretEnv[`dependency.${dep.name}.${key}`] = value;
    }
  }
  for (const name of referencedSecretNames({ runtimeEnv: runtimeSecretEnv, probes, auth })) {
    if (!(name in secrets)) {
      fail(`configuration references undefined secret ${name}; define it under secrets`);
    }
  }
  const java = parseRawJava(raw.java, cli);
  const node = parseRawNode(raw.node);
  const python = parseRawPython(raw.python);
  const verification = parseRawVerification(raw.verification, cli);

  const timeoutMs = raw.timeoutMs ?? 120_000;
  const historyRaw = cli.historyDir ?? raw.historyDir;
  let historyDir: string | undefined;
  if (historyRaw !== undefined) {
    historyDir = cli.historyDir
      ? path.resolve(cwd, historyRaw)
      : path.resolve(configDir, historyRaw);
    if (fs.existsSync(historyDir) && !fs.statSync(historyDir).isDirectory()) {
      fail(`historyDir must be a directory: ${historyDir}`);
    }
    sources.push(cli.historyDir ? "cli:--history-dir" : "config:historyDir");
  }

  const outputBaseDir = cli.configPath ? configDir : cwd;
  const reportOverride = cli.out;
  const reportFromConfig = raw.outputs?.report;
  const reportPath = reportOverride
    ? path.resolve(cwd, reportOverride)
    : typeof reportFromConfig === "string"
      ? path.resolve(outputBaseDir, reportFromConfig)
      : path.resolve(cwd, "relink-report.md");
  if (reportOverride) sources.push("cli:--out");
  else if (reportFromConfig !== undefined) {
    if (typeof reportFromConfig !== "string" || reportFromConfig.trim() === "") fail("outputs.report must be a non-empty string");
    sources.push("config:outputs.report");
  }

  const summaryOverride = cli.json;
  const summaryFromConfig = raw.outputs?.summary;
  let summaryPath: string | null;
  if (summaryOverride) {
    summaryPath = path.resolve(cwd, summaryOverride);
    sources.push("cli:--json");
  } else if (summaryFromConfig !== undefined && summaryFromConfig !== null) {
    if (typeof summaryFromConfig !== "string" || summaryFromConfig.trim() === "") {
      fail("outputs.summary must be a non-empty string or null");
    }
    summaryPath = path.resolve(outputBaseDir, summaryFromConfig);
    sources.push("config:outputs.summary");
  } else {
    summaryPath = null;
  }

  const evidenceOverride = cli.evidence;
  const evidenceFromConfig = raw.outputs?.evidence;
  let evidencePath: string;
  if (evidenceOverride) {
    evidencePath = path.resolve(cwd, evidenceOverride);
    sources.push("cli:--evidence");
  } else if (evidenceFromConfig !== undefined) {
    if (typeof evidenceFromConfig !== "string" || evidenceFromConfig.trim() === "") {
      fail("outputs.evidence must be a non-empty string");
    }
    evidencePath = path.resolve(outputBaseDir, evidenceFromConfig);
    sources.push("config:outputs.evidence");
  } else {
    evidencePath = path.join(path.dirname(reportPath), "relink-evidence.json");
    sources.push("default:evidence");
  }

  const artifactsOverride = cli.artifacts;
  const artifactsFromConfig = raw.outputs?.artifactsDir;
  let artifactsDir: string;
  if (artifactsOverride) {
    artifactsDir = path.resolve(cwd, artifactsOverride);
    sources.push("cli:--artifacts");
  } else if (artifactsFromConfig !== undefined) {
    if (typeof artifactsFromConfig !== "string" || artifactsFromConfig.trim() === "") {
      fail("outputs.artifactsDir must be a non-empty string");
    }
    artifactsDir = path.resolve(outputBaseDir, artifactsFromConfig);
    sources.push("config:outputs.artifactsDir");
  } else {
    artifactsDir = path.join(path.dirname(evidencePath), "relink-artifacts");
    sources.push("default:artifactsDir");
  }

  if (raw.outputs) {
    rejectUnknownKeys(raw.outputs, ["report", "summary", "evidence", "artifactsDir"], "outputs");
  }

  const outputs: OutputsConfigSnapshot = {
    report: reportPath,
    summary: summaryPath,
    evidence: evidencePath,
    artifactsDir,
  };

  const canonical = {
    version: 1,
    repo,
    project,
    ecosystem,
    base,
    candidate,
    remediated: remediated ?? null,
    commands,
    runtime: runtimeSnapshot,
    probes,
    java,
    node,
    python,
    verification,
    outputs,
    execution,
    secrets,
    ...(Object.keys(auth).length > 0 ? { auth } : {}),
    ...(externalServices.length > 0 ? { externalServices } : {}),
    timeoutMs,
    historyDir: historyDir ?? null,
  };

  return {
    version: 1,
    repo,
    project,
    ecosystem,
    base,
    candidate,
    remediated,
    commands,
    runtime: runtimeSnapshot,
    probes,
    java,
    node,
    python,
    verification,
    outputs,
    execution,
    secrets,
    ...(Object.keys(auth).length > 0 ? { auth } : {}),
    ...(externalServices.length > 0 ? { externalServices } : {}),
    timeoutMs,
    ...(historyDir ? { historyDir } : {}),
    configFile: cli.configPath ? path.resolve(cwd, cli.configPath) : undefined,
    configSha256: sha256(JSON.stringify(canonical)),
    configSources: sources,
  };
}


function suffixFileName(file: string, suffix: string): string {
  const ext = path.extname(file);
  return `${file.slice(0, ext.length ? -ext.length : undefined)}.${suffix}${ext}`;
}

/**
 * Loads either one NormalizedConfig or a multi-service config expanded into
 * per-service NormalizedConfigs. A multi-service config has top-level repo/
 * refs/execution/outputs and a `services` array where each entry has name,
 * project and service-specific commands/runtime/probes/settings. Per-service
 * output files are suffixed with the service name.
 */
export function loadConfigs(options: LoadConfigOptions): NormalizedConfig[] {
  if (!options.cli.configPath) {
    return [loadConfig(options)];
  }
  const resolved = path.resolve(options.cwd ?? process.cwd(), options.cli.configPath);
  let parsed: unknown;
  if (options.configObject !== undefined) {
    parsed = options.configObject;
  } else {
    try {
      parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
    } catch (err) {
      // Defer detailed error handling/messages to loadConfig.
      return [loadConfig(options)];
    }
  }
  if (!isRecord(parsed) || parsed.services === undefined) {
    return [loadConfig(options)];
  }
  if (!Array.isArray(parsed.services) || parsed.services.length === 0) {
    fail("services must be a non-empty array");
  }
  if (options.cli.demo) fail("--demo cannot be combined with a multi-service config");
  for (const forbidden of ["project", "ecosystem", "commands", "runtime", "probes", "java", "node", "python", "auth", "externalServices", "verification"] as const) {
    if (parsed[forbidden] !== undefined) {
      fail(`top-level ${forbidden} cannot be combined with services; configure it per service`);
    }
  }
  for (const flag of ["project", "ecosystem", "out", "json", "evidence", "artifacts"] as const) {
    if (options.cli[flag] !== undefined) {
      fail(`--${flag} cannot be overridden on the CLI with a multi-service config; configure it in the config`);
    }
  }
  const rootKeys = ["version", "repo", "base", "candidate", "remediated", "outputs", "execution", "secrets", "timeoutMs", "historyDir"];
  const serviceKeys = [
    "name",
    "project",
    "ecosystem",
    "commands",
    "runtime",
    "probes",
    "java",
    "node",
    "python",
    "auth",
    "externalServices",
    "verification",
  ];
  const names = new Set<string>();
  const configs: NormalizedConfig[] = [];
  const rootOutputs = isRecord(parsed.outputs) ? parsed.outputs : undefined;
  for (const [index, rawService] of parsed.services.entries()) {
    const service = expectObject(rawService, `services[${index}]`);
    rejectUnknownKeys(service, serviceKeys, `services[${index}]`);
    const name = expectString(service.name, `services[${index}].name`);
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name === "." || name === "..") {
      fail(`services[${index}].name must contain only letters, digits, '.', '_' or '-'`);
    }
    if (names.has(name)) fail(`duplicate service name: ${name}`);
    names.add(name);
    if (service.project === undefined) fail(`services[${index}] (${name}) requires project`);
    const combined: Record<string, unknown> = {};
    for (const key of rootKeys) {
      if (key === "version") combined.version = parsed.version ?? 1;
      else if (parsed[key] !== undefined) combined[key] = parsed[key];
    }
    for (const [key, value] of Object.entries(service)) {
      if (key === "name") continue;
      combined[key] = value;
    }
    const outputs: Record<string, unknown> = rootOutputs ? { ...rootOutputs } : {};
    outputs.report = suffixFileName(
      typeof outputs.report === "string" ? outputs.report : "relink-report.md",
      name
    );
    if (typeof outputs.summary === "string") outputs.summary = suffixFileName(outputs.summary, name);
    else if (outputs.summary === undefined) outputs.summary = `relink-summary.${name}.json`;
    else if (outputs.summary !== null) fail("outputs.summary must be a string or null");
    outputs.evidence = suffixFileName(
      typeof outputs.evidence === "string" ? outputs.evidence : "relink-evidence.json",
      name
    );
    if (typeof outputs.artifactsDir === "string") {
      outputs.artifactsDir = path.join(outputs.artifactsDir, name);
    } else {
      outputs.artifactsDir = path.join("relink-artifacts", name);
    }
    combined.outputs = outputs;
    const config = loadConfig({
      cli: options.cli,
      cwd: options.cwd,
      configObject: combined,
      configDir: options.configDir ?? path.dirname(resolved),
    });
    configs.push({
      ...config,
      serviceName: name,
      configSources: [...config.configSources, `service:${name}`],
    });
  }
  if (configs.length === 0) fail("services must contain at least one service");
  return configs;
}
