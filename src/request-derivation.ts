import fs from "node:fs";
import path from "node:path";

export type HttpVerb = "GET" | "POST" | "PUT" | "DELETE" | "PATCH";

export interface ProbeRequest {
  httpMethod: HttpVerb;
  /** concrete path, query string included */
  path: string;
  formParams?: Record<string, string>;
  jsonBody?: string;
  contentType?: string;
}

export interface DerivedRequest extends ProbeRequest {
  source: string;
}

const VERBS = ["get", "post", "put", "delete", "patch"] as const;

function walkJavaFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...walkJavaFiles(full));
    else if (entry.name.endsWith(".java")) out.push(full);
  }
  return out;
}

function unescapeJavaString(literal: string): string {
  return literal
    .replace(/\\"/g, '"')
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t")
    .replace(/\\\\/g, "\\");
}

function pathnameOf(target: string): string {
  const queryIndex = target.indexOf("?");
  const withoutQuery = queryIndex === -1 ? target : target.slice(0, queryIndex);
  return withoutQuery || "/";
}

function templateRegex(template: string): RegExp {
  let source = "^";
  let cursor = 0;
  const placeholder = /\{[^}]+\}/g;
  let match: RegExpExecArray | null;
  while ((match = placeholder.exec(template)) !== null) {
    source += template.slice(cursor, match.index).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    source += "[^/]+";
    cursor = match.index + match[0].length;
  }
  source += template.slice(cursor).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`${source}$`);
}

function substitutePathVariables(target: string): string {
  return target.replace(/\{[^}]+\}/g, "1");
}

/** Replaces URI-template placeholders while preserving the query string. */
function concretize(target: string): string {
  const queryIndex = target.indexOf("?");
  const pathPart = queryIndex === -1 ? target : target.slice(0, queryIndex);
  const queryPart = queryIndex === -1 ? "" : target.slice(queryIndex);
  return substitutePathVariables(pathPart) + queryPart;
}

function score(request: DerivedRequest): number {
  if (request.jsonBody) return 3;
  if (request.formParams && Object.keys(request.formParams).length > 0) return 2;
  return 1;
}

/**
 * Extracts HTTP requests already exercised by the project's own tests
 * (MockMvc `perform(get|post|...)` and `RequestEntity` calls).
 * These are real, project-authored inputs — nothing is invented.
 */
export function deriveRequestsFromTests(projectDir: string): DerivedRequest[] {
  const files = walkJavaFiles(path.join(projectDir, "src", "test", "java"));
  const requests: DerivedRequest[] = [];

  for (const file of files) {
    const source = fs.readFileSync(file, "utf8");
    const callRegex = /(?:^|[^\w.])(get|post|put|delete|patch)\s*\(\s*"((?:[^"\\]|\\.)+)"\s*(?:,\s*[^)]*)?\)/g;
    let match: RegExpExecArray | null;

    while ((match = callRegex.exec(source)) !== null) {
      const verb = match[1].toUpperCase() as HttpVerb;
      if (!VERBS.includes(match[1] as (typeof VERBS)[number])) continue;

      let target = unescapeJavaString(match[2]);
      if (target.startsWith("http")) {
        try {
          const url = new URL(target);
          target = `${url.pathname}${url.search}`;
        } catch {
          continue;
        }
      }
      if (!target.startsWith("/")) continue;

      const statementEnd = source.indexOf(";", match.index);
      const segment = source.slice(
        match.index,
        statementEnd === -1 ? match.index + 1200 : statementEnd
      );

      const formParams: Record<string, string> = {};
      const paramRegex = /\.param\(\s*"([^"]+)"\s*,\s*"((?:[^"\\]|\\.)*)"\s*\)/g;
      let paramMatch: RegExpExecArray | null;
      while ((paramMatch = paramRegex.exec(segment)) !== null) {
        formParams[paramMatch[1]] = unescapeJavaString(paramMatch[2]);
      }

      let jsonBody: string | undefined;
      const contentMatch = /\.content\(\s*"((?:[^"\\]|\\.)*)"\s*\)/.exec(segment);
      if (contentMatch) jsonBody = unescapeJavaString(contentMatch[1]);

      const contentTypeMatch = /contentType\(\s*(?:MediaType\.)?([A-Z_]+|"[^"]+")/.exec(segment);
      let contentType: string | undefined;
      if (contentTypeMatch) {
        const raw = contentTypeMatch[1].replace(/"/g, "");
        contentType = raw === "APPLICATION_JSON"
          ? "application/json"
          : raw === "APPLICATION_FORM_URLENCODED"
            ? "application/x-www-form-urlencoded"
            : undefined;
      }

      requests.push({
        httpMethod: verb,
        path: concretize(target),
        formParams: Object.keys(formParams).length > 0 ? formParams : undefined,
        jsonBody,
        contentType,
        source: path.relative(projectDir, file),
      });
    }
  }

  // Keep the most informative request per method+path.
  const best = new Map<string, DerivedRequest>();
  for (const request of requests) {
    const key = `${request.httpMethod} ${request.path}`;
    const existing = best.get(key);
    if (!existing || score(request) > score(existing)) best.set(key, request);
  }

  return Array.from(best.values());
}

/**
 * Finds a project-authored request that exercises a declared route.
 * Template paths are matched against concrete test paths (and vice versa);
 * path variables are substituted with a concrete value only when needed.
 */
export function matchRequest(
  route: { httpMethod: HttpVerb; path: string },
  requests: DerivedRequest[],
  literalRoutePaths: Set<string> = new Set()
): ProbeRequest | undefined {
  const routeIsTemplate = route.path.includes("{");
  const routeRegex = routeIsTemplate ? templateRegex(route.path) : null;
  const candidates: DerivedRequest[] = [];

  for (const request of requests) {
    if (request.httpMethod !== route.httpMethod) continue;
    const requestPath = pathnameOf(request.path);
    // A concrete path that is its own literal route must not satisfy a template route.
    if (literalRoutePaths.has(requestPath) && requestPath !== route.path) continue;

    if (routeIsTemplate && routeRegex) {
      if (routeRegex.test(requestPath)) candidates.push(request);
      else if (requestPath === route.path) candidates.push(request);
    } else if (requestPath === route.path) {
      candidates.push(request);
    }
  }

  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) => score(b) - score(a));
  const chosen = candidates[0];

  return {
    httpMethod: chosen.httpMethod,
    path: substitutePathVariables(chosen.path),
    formParams: chosen.formParams,
    jsonBody: chosen.jsonBody,
    contentType: chosen.contentType,
  };
}
