import { BytecodeIndex, IndexedAnnotation, IndexedClass, IndexedMethod } from "./bytecode-index.js";
import { DerivedRequest, matchRequest, ProbeRequest } from "./request-derivation.js";

export type HttpVerb = "GET" | "POST" | "PUT" | "DELETE" | "PATCH";

export interface SpringRoute {
  httpMethod: HttpVerb;
  path: string;
  controller: string;
  methodName: string;
  methodDesc: string;
  methodKey: string;
}

export interface GraphMethod {
  key: string;
  className: string;
  name: string;
  desc: string;
  isStatic: boolean;
  visibility: string;
  annotations: IndexedAnnotation[];
  calls: IndexedMethod["calls"];
  fieldAccess: IndexedMethod["fieldAccess"];
}

export interface SpringGraph {
  routes: SpringRoute[];
  controllers: string[];
  classes: Map<string, IndexedClass>;
  methods: Map<string, GraphMethod>;
  /** method key -> internal method keys it invokes (app classes only) */
  edges: Map<string, string[]>;
  /** internal class names referenced by any invocation, per method key */
  externalOwners: Map<string, string[]>;
  /** calls whose owner is an app class but no method could be resolved (inherited/framework gaps) */
  unresolved: Map<string, string[]>;
}

const CONTROLLER_ANNOTATIONS = ["RestController", "Controller"];
const MAPPING_ANNOTATIONS = ["GetMapping", "PostMapping", "PutMapping", "DeleteMapping", "PatchMapping", "RequestMapping"];

function hasAnnotation(annotations: IndexedAnnotation[], simpleName: string): IndexedAnnotation | undefined {
  return annotations.find((a) => a.desc.endsWith(`/${simpleName};`));
}

function firstValue(annotation: IndexedAnnotation | undefined, keys: string[]): string {
  if (!annotation) return "";
  for (const key of keys) {
    const value = annotation.values[key];
    if (value) return value.split("|")[0];
  }
  return "";
}

function joinPath(base: string, sub: string): string {
  const raw = `${base}/${sub}`.replace(/\/+/g, "/").replace(/\/$/, "");
  return raw === "" ? "/" : raw.startsWith("/") ? raw : `/${raw}`;
}

function verbOf(annotation: IndexedAnnotation): HttpVerb {
  const desc = annotation.desc;
  if (desc.endsWith("/PostMapping;")) return "POST";
  if (desc.endsWith("/PutMapping;")) return "PUT";
  if (desc.endsWith("/DeleteMapping;")) return "DELETE";
  if (desc.endsWith("/PatchMapping;")) return "PATCH";
  if (desc.endsWith("/GetMapping;")) return "GET";
  const declared = firstValue(annotation, ["method"]);
  return (declared as HttpVerb) || "GET";
}

export function methodKey(className: string, method: { name: string; desc: string }): string {
  return `${className}#${method.name}${method.desc}`;
}

/**
 * Builds a Spring MVC shape graph from a bytecode index:
 * controller classes, HTTP routes (class base path + method mapping), and a
 * method-level call graph restricted to application-internal call targets.
 */
export function buildSpringGraph(index: BytecodeIndex): SpringGraph {
  const classes = new Map(index.classes.map((c) => [c.name, c]));
  const methods = new Map<string, GraphMethod>();
  const edges = new Map<string, string[]>();
  const externalOwners = new Map<string, string[]>();
  const unresolved = new Map<string, string[]>();
  const routes: SpringRoute[] = [];
  const controllers: string[] = [];

  for (const cls of index.classes) {
    for (const m of cls.methods) {
      const key = methodKey(cls.name, m);
      methods.set(key, {
        key,
        className: cls.name,
        name: m.name,
        desc: m.desc,
        isStatic: m.isStatic,
        visibility: m.visibility,
        annotations: m.annotations,
        calls: m.calls,
        fieldAccess: m.fieldAccess,
      });
    }
  }

  const methodsByNameAndOwner = new Map<string, string[]>();
  for (const key of methods.keys()) {
    const [ownerAndRest] = [key];
    const hash = ownerAndRest.indexOf("#");
    const owner = key.slice(0, hash);
    const rest = key.slice(hash + 1);
    const name = rest.slice(0, rest.indexOf("("));
    const bucket = `${owner}#${name}`;
    const list = methodsByNameAndOwner.get(bucket) ?? [];
    list.push(key);
    methodsByNameAndOwner.set(bucket, list);
  }

  /** Superclass + interface chain within the indexed app classes. */
  const heritageCache = new Map<string, string[]>();
  const heritageOf = (name: string, acc: string[] = [], seen = new Set<string>()): string[] => {
    if (seen.has(name)) return acc;
    seen.add(name);
    const cls = classes.get(name);
    if (!cls) return acc;
    for (const parent of [cls.superName, ...cls.interfaces]) {
      if (!parent || parent === "java/lang/Object") continue;
      acc.push(parent);
      heritageOf(parent, acc, seen);
    }
    return acc;
  };
  for (const name of classes.keys()) heritageCache.set(name, heritageOf(name));

  const resolveCallTargets = (owner: string, name: string, desc: string): string[] | null => {
    const exact = methods.has(`${owner}#${name}${desc}`);
    if (exact) return [`${owner}#${name}${desc}`];
    const own = methodsByNameAndOwner.get(`${owner}#${name}`);
    if (own && own.length > 0) return own;
    for (const ancestor of heritageCache.get(owner) ?? []) {
      const ancestorExact = methods.has(`${ancestor}#${name}${desc}`);
      if (ancestorExact) return [`${ancestor}#${name}${desc}`];
      const inherited = methodsByNameAndOwner.get(`${ancestor}#${name}`);
      if (inherited && inherited.length > 0) return inherited;
    }
    return null;
  };

  /** Parameter and return types are compile-time dependencies too (e.g. Page return types). */
  const typeOwnersOf = (desc: string): string[] => {
    const owners: string[] = [];
    const re = /L([^;]+);/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(desc)) !== null) {
      const owner = m[1];
      if (owner.startsWith("java/") || owner.startsWith("javax/") || owner.startsWith("jdk/")) continue;
      owners.push(owner);
    }
    return owners;
  };

  // Call edges: descriptor match, else overloads, else inherited from superclass/interfaces.
  for (const method of methods.values()) {
    const targets = new Set<string>();
    const external = new Set<string>();
    const unknown: string[] = [];
    for (const owner of typeOwnersOf(method.desc)) {
      if (!classes.has(owner)) external.add(owner);
    }
    for (const call of method.calls) {
      if (!classes.has(call.owner)) {
        external.add(call.owner);
        continue;
      }
      const resolved = resolveCallTargets(call.owner, call.name, call.desc);
      if (resolved) {
        for (const key of resolved) targets.add(key);
      } else {
        unknown.push(`${call.owner}#${call.name}${call.desc}`);
      }
    }
    edges.set(method.key, Array.from(targets));
    externalOwners.set(method.key, Array.from(external));
    if (unknown.length > 0) unresolved.set(method.key, unknown);
  }

  for (const cls of index.classes) {
    const controllerAnnotation = CONTROLLER_ANNOTATIONS.map((name) =>
      hasAnnotation(cls.annotations, name)
    ).find(Boolean);
    if (!controllerAnnotation) continue;

    controllers.push(cls.name);
    const basePath = firstValue(hasAnnotation(cls.annotations, "RequestMapping"), ["value", "path"]);

    for (const m of cls.methods) {
      const mapping = MAPPING_ANNOTATIONS.map((name) => hasAnnotation(m.annotations, name)).find(
        Boolean
      );
      if (!mapping) continue;

      routes.push({
        httpMethod: verbOf(mapping),
        path: joinPath(basePath, firstValue(mapping, ["value", "path"])),
        controller: cls.name,
        methodName: m.name,
        methodDesc: m.desc,
        methodKey: methodKey(cls.name, m),
      });
    }
  }

  return { routes, controllers, classes, methods, edges, externalOwners, unresolved };
}

/** Breadth-first reachability over the internal call graph. */
export function reachableMethods(
  graph: SpringGraph,
  roots: string[],
  maxDepth = 12
): Set<string> {
  const seen = new Set<string>();
  let frontier = roots.filter((k) => graph.methods.has(k));
  frontier.forEach((k) => seen.add(k));

  for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
    const next: string[] = [];
    for (const key of frontier) {
      for (const target of graph.edges.get(key) ?? []) {
        if (seen.has(target)) continue;
        seen.add(target);
        next.push(target);
      }
    }
    frontier = next;
  }

  return seen;
}

export type ReachabilityStatus = "reached" | "not_reached" | "unknown";

export interface RouteReachability {
  route: SpringRoute;
  status: ReachabilityStatus;
  /** library owners on the reachable path whose package matches a changed dependency */
  changedReferences: string[];
  /** unresolved app-internal calls on the reachable path */
  unresolvedOnPath: string[];
  reachableMethodCount: number;
  coveredMethodCount: number;
  coveredByTests: boolean;
  /** safe to execute with a project-authored request (or a parameterless GET) */
  verifiable: boolean;
  unverifiedReason: string | null;
  /** concrete request to execute, derived from the project's own tests */
  probe: ProbeRequest | null;
}

function packageOfOwner(owner: string): string {
  const slash = owner.lastIndexOf("/");
  return slash === -1 ? owner : owner.slice(0, slash).replace(/\//g, ".");
}

function matchesChangedPackage(owner: string, changedPackages: string[]): boolean {
  const pkg = packageOfOwner(owner);
  return changedPackages.some(
    (changed) => pkg === changed || pkg.startsWith(`${changed}.`) || changed.startsWith(`${pkg}.`)
  );
}

/**
 * Classifies every route against the changed dependency packages:
 * reached  = a library owner on the reachable call path matches a changed package
 * unknown  = no match, but unresolved app-internal calls could hide the reference
 * not_reached = no match and no unresolved calls on the path
 * Also intersects the reachable set with JaCoCo-covered methods.
 */
export function analyzeReachability(
  graph: SpringGraph,
  changedPackages: string[],
  coveredMethods: Set<string>,
  requests: DerivedRequest[] = []
): RouteReachability[] {
  const literalRoutePaths = new Set(
    graph.routes.filter((route) => !route.path.includes("{")).map((route) => route.path)
  );

  return graph.routes.map((route) => {
    const reachable = reachableMethods(graph, [route.methodKey]);

    const changedReferences = new Set<string>();
    const unresolvedOnPath = new Set<string>();
    let coveredMethodCount = 0;

    for (const key of reachable) {
      for (const owner of graph.externalOwners.get(key) ?? []) {
        if (matchesChangedPackage(owner, changedPackages)) changedReferences.add(owner);
      }
      for (const signature of graph.unresolved.get(key) ?? []) {
        const owner = signature.slice(0, signature.indexOf("#"));
        if (matchesChangedPackage(owner, changedPackages)) {
          changedReferences.add(owner);
        } else {
          unresolvedOnPath.add(signature);
        }
      }
      if (coveredMethods.has(key)) coveredMethodCount++;
    }

    const status: ReachabilityStatus =
      changedReferences.size > 0
        ? "reached"
        : unresolvedOnPath.size > 0
          ? "unknown"
          : "not_reached";

    const derived = matchRequest(route, requests, literalRoutePaths);
    const parameterlessGet =
      route.httpMethod === "GET" && !route.path.includes("{")
        ? { httpMethod: "GET" as const, path: route.path }
        : null;
    const probe = derived ?? parameterlessGet;
    const verifiable = probe !== null;
    const unverifiedReason = verifiable
      ? null
      : route.httpMethod !== "GET"
        ? "no project-authored request found for this mutation route"
        : "path variables with no project-authored request";

    return {
      route,
      status,
      changedReferences: Array.from(changedReferences).sort(),
      unresolvedOnPath: Array.from(unresolvedOnPath).sort(),
      reachableMethodCount: reachable.size,
      coveredMethodCount,
      coveredByTests: coveredMethodCount > 0,
      verifiable,
      unverifiedReason,
      probe,
    };
  });
}

export interface ChangedCodeCoverage {
  referencingMethods: number;
  coveredReferencingMethods: number;
  referencingClasses: number;
}

/**
 * How much of the application code that references the changed dependency is
 * actually exercised by the existing test suite (JaCoCo).
 */
export function analyzeChangedCoverage(
  graph: SpringGraph,
  changedPackages: string[],
  coveredMethods: Set<string>
): ChangedCodeCoverage {
  const classes = new Set<string>();
  let referencingMethods = 0;
  let coveredReferencingMethods = 0;

  for (const [key, owners] of graph.externalOwners) {
    if (!owners.some((owner) => matchesChangedPackage(owner, changedPackages))) continue;
    referencingMethods++;
    classes.add(key.slice(0, key.indexOf("#")));
    if (coveredMethods.has(key)) coveredReferencingMethods++;
  }

  return {
    referencingMethods,
    coveredReferencingMethods,
    referencingClasses: classes.size,
  };
}
