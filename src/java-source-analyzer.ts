import fs from "node:fs";
import path from "node:path";
import { NamespaceIndex } from "./jar-namespaces.js";

export interface MethodParam {
  type: string;
  name: string;
}

export interface CallSite {
  className: string;
  simpleClassName: string;
  methodName: string;
  returnType: string;
  isStatic: boolean;
  isPublic: boolean;
  params: MethodParam[];
  filePath: string;
  jsonInput: string | null;
  matchedSymbols: string[];
  generatable: boolean;
  coveredByExistingTests: boolean;
}

export interface DiscoveredRoute {
  path: string;
  httpMethod: "GET" | "POST";
  handlerMethod: string | null;
  inputJson: string | null;
  filePath: string;
}

export interface SourceAnalysis {
  mainClass: string | null;
  callSites: CallSite[];
  uncoveredCallSites: CallSite[];
  routes: DiscoveredRoute[];
  uncoveredRoutes: DiscoveredRoute[];
}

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

function findMatchingBrace(text: string, openIndex: number): number {
  let depth = 0;
  let i = openIndex;
  let inString = false;
  let inChar = false;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (inString) {
      if (c === "\\") i += 2;
      else {
        if (c === '"') inString = false;
        i++;
      }
      continue;
    }
    if (inChar) {
      if (c === "\\") i += 2;
      else {
        if (c === "'") inChar = false;
        i++;
      }
      continue;
    }
    if (c === "/" && next === "/") {
      const nl = text.indexOf("\n", i);
      i = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    if (c === '"') {
      inString = true;
      i++;
      continue;
    }
    if (c === "'") {
      inChar = true;
      i++;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function parsePackage(source: string): string | null {
  const match = /^\s*package\s+([\w.]+)\s*;/m.exec(source);
  return match ? match[1] : null;
}

const METHOD_DECL =
  /(?:^|\n)[ \t]*(public|protected|private)[ \t]+(?:static[ \t]+)?(?:final[ \t]+)?([\w$.<>\[\], ?]+?)[ \t]+(\w+)[ \t]*\(([^)]*)\)[ \t]*(?:throws[ \t]+[\w$., \t]+)?[ \t]*\{/g;

interface ParsedMethod {
  name: string;
  returnType: string;
  isStatic: boolean;
  isPublic: boolean;
  params: MethodParam[];
  body: string;
}

function parseMethods(source: string): ParsedMethod[] {
  const methods: ParsedMethod[] = [];
  METHOD_DECL.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = METHOD_DECL.exec(source)) !== null) {
    const openBrace = match.index + match[0].length - 1;
    const closeBrace = findMatchingBrace(source, openBrace);
    if (closeBrace === -1) continue;

    const paramsRaw = match[4].trim();
    const params: MethodParam[] = paramsRaw
      ? paramsRaw.split(",").map((raw) => {
          const tokens = raw.trim().split(/\s+/);
          const name = tokens.pop() ?? "";
          return { type: tokens.join(" "), name };
        })
      : [];

    methods.push({
      name: match[3],
      returnType: match[2].trim(),
      isStatic: /static/.test(match[0].slice(0, match[0].indexOf(match[3]))),
      isPublic: match[1] === "public",
      params,
      body: source.slice(openBrace, closeBrace + 1),
    });
  }

  return methods;
}

function synthesizeJsonInput(body: string): string | null {
  const fields: Record<string, string | number | boolean> = {};
  const fieldRegex =
    /\.path\(\s*"([^"]+)"\s*\)\s*\.as(Text|Int|Long|Boolean|Double)\(/g;
  let match: RegExpExecArray | null;

  while ((match = fieldRegex.exec(body)) !== null) {
    const key = match[1];
    if (key in fields) continue;
    switch (match[2]) {
      case "Text":
        fields[key] = "Sample Value";
        break;
      case "Boolean":
        fields[key] = false;
        break;
      default:
        fields[key] = 1000;
        break;
    }
  }

  return Object.keys(fields).length > 0 ? JSON.stringify(fields) : null;
}

function findMatchingParen(text: string, openIndex: number): number {
  let depth = 0;
  let i = openIndex;
  let inString = false;
  let inChar = false;
  while (i < text.length) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i += 2;
      else {
        if (c === '"') inString = false;
        i++;
      }
      continue;
    }
    if (inChar) {
      if (c === "\\") i += 2;
      else {
        if (c === "'") inChar = false;
        i++;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
      i++;
      continue;
    }
    if (c === "'") {
      inChar = true;
      i++;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function routeFromJavaServer(
  source: string,
  methodNames: Set<string>
): Array<{ path: string; httpMethod: "GET" | "POST"; handlerMethod: string | null }> {
  const routes: Array<{ path: string; httpMethod: "GET" | "POST"; handlerMethod: string | null }> = [];
  const ctxRegex = /\.createContext\s*\(/g;
  let match: RegExpExecArray | null;

  while ((match = ctxRegex.exec(source)) !== null) {
    const openParen = match.index + match[0].length - 1;
    const closeParen = findMatchingParen(source, openParen);
    if (closeParen === -1) continue;

    const argsText = source.slice(openParen + 1, closeParen);
    const pathMatch = /^\s*"([^"]+)"/.exec(argsText);
    if (!pathMatch) continue;

    const handlerText = argsText.slice(pathMatch[0].length);
    const handlerMethod =
      Array.from(methodNames).find((name) =>
        new RegExp(`\\b${name}\\s*\\(`).test(handlerText)
      ) ?? null;

    routes.push({
      path: pathMatch[1],
      httpMethod: handlerText.includes("getRequestBody") ? "POST" : "GET",
      handlerMethod,
    });
  }

  const springRegex =
    /@(Get|Post)Mapping\s*\(\s*(?:value\s*=\s*|path\s*=\s*)?"([^"]+)"/g;
  while ((match = springRegex.exec(source)) !== null) {
    routes.push({
      path: match[2],
      httpMethod: match[1] === "Post" ? "POST" : "GET",
      handlerMethod: null,
    });
  }

  return routes;
}

/**
 * Discovers which application methods touch the changed dependency namespaces, which HTTP
 * routes expose them, and which of those paths have zero existing test references.
 */
export function analyzeJavaSources(
  projectDir: string,
  namespaces: NamespaceIndex
): SourceAnalysis {
  const mainFiles = walkJavaFiles(path.join(projectDir, "src", "main", "java"));
  const testFiles = walkJavaFiles(path.join(projectDir, "src", "test", "java"));
  const testSource = testFiles.map((f) => fs.readFileSync(f, "utf8")).join("\n");

  const symbolSet = new Set(namespaces.simpleClassNames);
  const callSites: CallSite[] = [];
  let mainClass: string | null = null;

  for (const file of mainFiles) {
    const source = fs.readFileSync(file, "utf8");
    const pkg = parsePackage(source);
    const classMatch = /\bclass\s+(\w+)/.exec(source);
    if (!classMatch) continue;

    const simpleClassName = classMatch[1];
    const className = pkg ? `${pkg}.${simpleClassName}` : simpleClassName;

    if (/\bpublic\s+static\s+void\s+main\s*\(/.test(source)) {
      mainClass = className;
    }

    for (const method of parseMethods(source)) {
      const matchedSymbols = Array.from(symbolSet).filter((symbol) =>
        new RegExp(`\\b${symbol}\\b`).test(method.body)
      );
      if (matchedSymbols.length === 0) continue;

      const jsonInput = synthesizeJsonInput(method.body);
      const coveredByExistingTests = new RegExp(
        `\\b${method.name}\\s*\\(`
      ).test(testSource);

      callSites.push({
        className,
        simpleClassName,
        methodName: method.name,
        returnType: method.returnType,
        isStatic: method.isStatic,
        isPublic: method.isPublic,
        params: method.params,
        filePath: path.relative(projectDir, file),
        jsonInput,
        matchedSymbols,
        coveredByExistingTests,
        generatable:
          method.isPublic &&
          method.isStatic &&
          method.returnType !== "void" &&
          method.params.length === 1 &&
          method.params[0].type === "String" &&
          jsonInput !== null,
      });
    }
  }

  const uncoveredCallSites = callSites.filter((site) => !site.coveredByExistingTests);

  const allMethodNames = new Set(callSites.map((site) => site.methodName));
  const routes: DiscoveredRoute[] = [];
  for (const file of mainFiles) {
    const source = fs.readFileSync(file, "utf8");
    for (const route of routeFromJavaServer(source, allMethodNames)) {
      const site = callSites.find((s) => s.methodName === route.handlerMethod);
      routes.push({
        ...route,
        inputJson: site?.jsonInput ?? null,
        filePath: path.relative(projectDir, file),
      });
    }
  }

  const uncoveredMethodNames = new Set(uncoveredCallSites.map((s) => s.methodName));
  const uncoveredRoutes = routes.filter(
    (route) => route.handlerMethod !== null && uncoveredMethodNames.has(route.handlerMethod)
  );

  return {
    mainClass,
    callSites,
    uncoveredCallSites,
    routes,
    uncoveredRoutes,
  };
}
