import type {
  AssertionValueType,
  JsonPathAssertion,
  LatencyStats,
  ProbeAssertion,
  ProbeAssertionResult,
  ProbeNormalize,
  ProbeSpec,
} from "./types.js";

export type JsonPathSegment = string | number;

const FORBIDDEN_PATH_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export function parseJsonPath(input: string): JsonPathSegment[] {
  if (typeof input !== "string" || !input.startsWith("$")) {
    throw new Error("JSON path must start with '$'");
  }
  if (input.length > 512) throw new Error("JSON path is too long");
  const segments: JsonPathSegment[] = [];
  let index = 1;
  while (index < input.length) {
    const char = input[index];
    if (char === ".") {
      index += 1;
      const start = index;
      while (index < input.length && /[A-Za-z0-9_-]/.test(input[index])) index += 1;
      if (index === start) throw new Error(`JSON path has an empty property near index ${start}`);
      const key = input.slice(start, index);
      if (FORBIDDEN_PATH_KEYS.has(key)) throw new Error(`JSON path contains forbidden property ${key}`);
      segments.push(key);
      continue;
    }
    if (char === "[") {
      index += 1;
      if (index >= input.length) throw new Error("JSON path has an unterminated bracket");
      const quote = input[index];
      if (quote === "'" || quote === '"') {
        index += 1;
        let key = "";
        let closed = false;
        while (index < input.length) {
          const current = input[index];
          if (current === "\\") {
            index += 1;
            if (index >= input.length) throw new Error("JSON path has an incomplete escape");
            key += input[index];
            index += 1;
            continue;
          }
          if (current === quote) {
            closed = true;
            index += 1;
            break;
          }
          key += current;
          index += 1;
        }
        if (!closed) throw new Error("JSON path has an unterminated quoted key");
        if (FORBIDDEN_PATH_KEYS.has(key)) throw new Error(`JSON path contains forbidden property ${key}`);
        segments.push(key);
      } else {
        const start = index;
        while (index < input.length && /[0-9]/.test(input[index])) index += 1;
        if (index === start) throw new Error("JSON path bracket must contain an index or quoted key");
        segments.push(Number(input.slice(start, index)));
      }
      if (input[index] !== "]") throw new Error("JSON path is missing a closing bracket");
      index += 1;
      continue;
    }
    throw new Error(`unexpected character '${char}' at index ${index} in JSON path`);
  }
  return segments;
}

function ownProperty(value: unknown, key: string): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.prototype.hasOwnProperty.call(value, key)
  );
}

function getJsonPath(
  root: unknown,
  segments: JsonPathSegment[]
): { found: boolean; value?: unknown } {
  let current: unknown = root;
  for (const segment of segments) {
    if (typeof segment === "number") {
      if (!Array.isArray(current) || segment < 0 || segment >= current.length) {
        return { found: false };
      }
      current = current[segment];
    } else {
      if (!ownProperty(current, segment)) return { found: false };
      current = current[segment];
    }
  }
  return { found: true, value: current };
}

export function extractJsonPathValue(
  body: string,
  path: string
): { found: boolean; value?: unknown; error?: string } {
  let root: unknown;
  try {
    root = JSON.parse(body);
  } catch (err) {
    return { found: false, error: `response body is not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  let segments: JsonPathSegment[];
  try {
    segments = parseJsonPath(path);
  } catch (err) {
    return { found: false, error: `invalid JSON path: ${err instanceof Error ? err.message : String(err)}` };
  }
  return getJsonPath(root, segments);
}

function deleteJsonPath(value: unknown, segments: JsonPathSegment[]): unknown {
  if (segments.length === 0) return null;
  let current: unknown = value;
  for (let index = 0; index < segments.length - 1; index++) {
    const segment = segments[index];
    if (typeof segment === "number") {
      if (!Array.isArray(current) || segment < 0 || segment >= current.length) return value;
      current = current[segment];
    } else {
      if (!ownProperty(current, segment)) return value;
      current = current[segment];
    }
  }
  const last = segments[segments.length - 1];
  if (typeof last === "number") {
    if (Array.isArray(current) && last >= 0 && last < current.length) current[last] = null;
  } else if (ownProperty(current, last)) {
    delete current[last];
  }
  return value;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : stableStringify(item))).join(",")}]`;
  }
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .sort()
    .filter((key) => object[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`)
    .join(",")}}`;
}

export function typeOfJsonValue(value: unknown): AssertionValueType | undefined {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "string") return "string";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "object") return "object";
  return undefined;
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (typeof left === "object" && typeof right === "object") {
    const leftObject = left as Record<string, unknown>;
    const rightObject = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftObject);
    const rightKeys = Object.keys(rightObject);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(
      (key) => Object.prototype.hasOwnProperty.call(rightObject, key) && deepEqual(leftObject[key], rightObject[key])
    );
  }
  return false;
}

function compactValue(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    if (text === undefined) return String(value);
    return text.length > 300 ? `${text.slice(0, 300)}…` : text;
  } catch {
    return String(value);
  }
}

function describeJsonPathAssertion(assertion: JsonPathAssertion): string {
  const conditions: string[] = [];
  if (assertion.exists !== undefined) conditions.push(assertion.exists ? "exists" : "does not exist");
  if (assertion.equals !== undefined) conditions.push(`equals ${compactValue(assertion.equals)}`);
  if (assertion.notEquals !== undefined) conditions.push(`not equals ${compactValue(assertion.notEquals)}`);
  if (assertion.valueType !== undefined) conditions.push(`is ${assertion.valueType}`);
  return `${assertion.path} ${conditions.join(" and ") || "is present"}`;
}

export function describeAssertion(assertion: ProbeAssertion): string {
  if (assertion.type === "status") return `HTTP status equals ${assertion.equals}`;
  return describeJsonPathAssertion(assertion);
}

export function assertionDescriptions(probe: ProbeSpec, bodyCompared: boolean): string[] {
  const descriptions: string[] = [];
  const configured = probe.assertions ?? [];
  if (!configured.some((assertion) => assertion.type === "status")) {
    descriptions.push(
      probe.expectedStatus !== undefined
        ? `HTTP status equals ${probe.expectedStatus}`
        : "HTTP status < 400"
    );
  }
  for (const assertion of configured) descriptions.push(describeAssertion(assertion));
  if (probe.compareBody) {
    descriptions.push(
      bodyCompared
        ? "response body SHA-256 matches baseline"
        : "response body SHA-256 comparison enabled"
    );
  }
  if (probe.maxLatencyDeltaMs !== undefined) {
    descriptions.push(`median latency increase <= ${probe.maxLatencyDeltaMs}ms`);
  }
  return descriptions;
}

function evaluateJsonPathAssertion(
  assertion: JsonPathAssertion,
  body: string
): ProbeAssertionResult {
  let root: unknown;
  try {
    root = JSON.parse(body);
  } catch (err) {
    return {
      type: "json-path",
      path: assertion.path,
      passed: false,
      message: `${describeJsonPathAssertion(assertion)}: response body is not valid JSON (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  let segments: JsonPathSegment[];
  try {
    segments = parseJsonPath(assertion.path);
  } catch (err) {
    return {
      type: "json-path",
      path: assertion.path,
      passed: false,
      message: `${assertion.path}: invalid JSON path (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  const result = getJsonPath(root, segments);
  const actual = result.value;
  const actualType = result.found ? typeOfJsonValue(actual) : undefined;
  const checks: Array<{ passed: boolean; failure: string }> = [];
  if (assertion.exists !== undefined) {
    checks.push({
      passed: result.found === assertion.exists,
      failure: assertion.exists ? "value is missing" : "value exists but was expected to be absent",
    });
  }
  if (assertion.equals !== undefined) {
    checks.push({
      passed: result.found && deepEqual(actual, assertion.equals),
      failure: `expected ${compactValue(assertion.equals)}, received ${
        result.found ? compactValue(actual) : "missing"
      }`,
    });
  }
  if (assertion.notEquals !== undefined) {
    checks.push({
      passed: result.found && !deepEqual(actual, assertion.notEquals),
      failure: `value equals forbidden ${compactValue(assertion.notEquals)}`,
    });
  }
  if (assertion.valueType !== undefined) {
    checks.push({
      passed: result.found && actualType === assertion.valueType,
      failure: `expected type ${assertion.valueType}, received ${actualType ?? "missing"}`,
    });
  }
  if (checks.length === 0) {
    checks.push({
      passed: result.found,
      failure: "value is missing",
    });
  }
  const failed = checks.find((check) => !check.passed);
  return {
    type: "json-path",
    path: assertion.path,
    passed: !failed,
    message: failed
      ? `${describeJsonPathAssertion(assertion)}: ${failed.failure}`
      : `${describeJsonPathAssertion(assertion)}${result.found ? ` (actual: ${compactValue(actual)})` : ""}`,
    ...(result.found ? { actual, actualType } : {}),
    ...(typeof assertion.equals !== "undefined" ? { expected: assertion.equals } : {}),
  };
}

/**
 * Evaluates configured semantic assertions. If no status assertion is declared,
 * the legacy rule still applies: expectedStatus when present, otherwise HTTP < 400.
 */
export function evaluateProbeAssertions(
  probe: ProbeSpec,
  httpStatus: number,
  body: string
): { passed: boolean; results: ProbeAssertionResult[]; failureReason?: string } {
  const results: ProbeAssertionResult[] = [];
  const configured = probe.assertions ?? [];
  if (!configured.some((assertion) => assertion.type === "status")) {
    const expected = probe.expectedStatus;
    const passed = expected !== undefined ? httpStatus === expected : httpStatus < 400;
    results.push({
      type: "status",
      passed,
      message:
        expected !== undefined
          ? `HTTP status equals ${expected} (actual: ${httpStatus})`
          : `HTTP status < 400 (actual: ${httpStatus})`,
      expected: expected ?? "<400",
      actual: httpStatus,
    });
  }
  for (const assertion of configured) {
    if (assertion.type === "status") {
      const passed = httpStatus === assertion.equals;
      results.push({
        type: "status",
        passed,
        message: `HTTP status equals ${assertion.equals} (actual: ${httpStatus})`,
        expected: assertion.equals,
        actual: httpStatus,
      });
    } else {
      results.push(evaluateJsonPathAssertion(assertion, body));
    }
  }
  const failed = results.find((result) => !result.passed);
  return {
    passed: !failed,
    results,
    ...(failed ? { failureReason: failed.message } : {}),
  };
}

export function normalizeResponseBody(body: string, normalize: ProbeNormalize | undefined): string {
  if (!normalize) return body;
  let output = body;
  if (normalize.jsonPaths && normalize.jsonPaths.length > 0) {
    try {
      let parsed: unknown = JSON.parse(output);
      for (const jsonPath of normalize.jsonPaths) {
        parsed = deleteJsonPath(parsed, parseJsonPath(jsonPath));
      }
      output = stableStringify(parsed);
    } catch {
      // Leave non-JSON bodies untouched; regex rules still apply.
    }
  }
  for (const rule of normalize.regex ?? []) {
    try {
      output = output.replace(new RegExp(rule.pattern, rule.flags ?? ""), rule.replacement ?? "");
    } catch {
      // Validation catches invalid expressions; keep execution resilient.
    }
  }
  return output;
}

export function summarizeLatency(durations: number[]): LatencyStats {
  const values = durations.length > 0 ? [...durations].sort((a, b) => a - b) : [0];
  const total = values.reduce((sum, value) => sum + value, 0);
  const middle = Math.floor(values.length / 2);
  const median =
    values.length % 2 === 0 ? (values[middle - 1] + values[middle]) / 2 : values[middle];
  const p95Index = Math.min(values.length - 1, Math.max(0, Math.ceil(values.length * 0.95) - 1));
  const round = (value: number) => Math.round(value * 100) / 100;
  return {
    samples: durations.length,
    minMs: round(values[0]),
    maxMs: round(values[values.length - 1]),
    meanMs: round(total / values.length),
    medianMs: round(median),
    p95Ms: round(values[p95Index]),
  };
}
