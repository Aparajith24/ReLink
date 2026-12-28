import fs from "node:fs";
import path from "node:path";
import type {
  EcosystemId,
  NormalizedConfig,
  ReadinessConfig,
  RuntimeDependencyConfig,
  VerificationPlan,
} from "./types.js";
import {
  collectNodePackageManifests,
  discoverNodeWorkspaceProjects,
  readPackageJson,
} from "../node-adapter.js";
import {
  collectPythonDependencies,
  discoverPythonDependencyFiles,
} from "../python-dependencies.js";
import {
  collectMavenPomDeclarations,
  discoverMavenPomProjects,
} from "../maven-pom-dependencies.js";
import { deriveNodeProbes, derivePythonProbes } from "../adapters/probes.js";
import { analyzeJavaSources } from "../java-source-analyzer.js";
import { classifyBlockerMessages } from "./failure-reasons.js";
import { detectFrameworkProfile } from "./framework-profiles.js";

function nodeProjectFiles(projectDir: string): string[] {
  return collectNodePackageManifests(projectDir).map((entry) => entry.relativePath).sort();
}

function nodeDeclaredDependencies(projectDir: string): Array<{ name: string; version: string; source: string }> {
  const deps: Array<{ name: string; version: string; source: string }> = [];
  for (const { relativePath, manifest } of collectNodePackageManifests(projectDir)) {
    for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const) {
      const block = manifest[section];
      if (!block || typeof block !== "object" || Array.isArray(block)) continue;
      for (const [name, version] of Object.entries(block as Record<string, unknown>)) {
        if (typeof version !== "string") continue;
        deps.push({
          name,
          version,
          source: relativePath === "package.json" ? section : `${relativePath}:${section}`,
        });
      }
    }
  }
  return deps.sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source));
}

function javaProjects(projectDir: string): Array<{ path: string; manifest?: string; ecosystem?: EcosystemId; name?: string | null }> {
  const poms = discoverMavenPomProjects(projectDir);
  if (poms.length > 0) {
    return poms.map((relativePath) => ({
      path: relativePath,
      manifest: relativePath === "." ? "pom.xml" : path.join(relativePath, "pom.xml").replace(/\\/g, "/"),
      ecosystem: "java-spring" as const,
      name: null,
    }));
  }
  const projects: Array<{ path: string; manifest?: string; ecosystem?: EcosystemId; name?: string | null }> = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if ([".git", "node_modules", "build", "target"].includes(entry.name)) continue;
      const child = path.join(dir, entry.name);
      for (const manifest of ["build.gradle", "build.gradle.kts"]) {
        if (fs.existsSync(path.join(child, manifest))) {
          const relative = path.relative(projectDir, child).replace(/\\/g, "/") || ".";
          projects.push({ path: relative, manifest: path.join(relative, manifest).replace(/\\/g, "/"), ecosystem: "java-spring", name: null });
        }
      }
      walk(child, depth + 1);
    }
  };
  walk(projectDir, 0);
  return projects;
}

function javaDeclaredDependencies(projectDir: string): Array<{ name: string; version: string; source: string }> {
  const declarations = Array.from(collectMavenPomDeclarations(projectDir).values());
  return declarations
    .filter((decl) => decl.kind !== "property")
    .map((decl) => ({
      name: `${decl.groupId}:${decl.artifactId}`,
      version: decl.version || "(managed)",
      source: decl.relativePom,
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source));
}

function resolveReadiness(config: NormalizedConfig): ReadinessConfig {
  return (
    config.runtime.readiness ?? {
      type: "http",
      path: config.runtime.readyPath,
    }
  );
}

function resolvedCommands(config: NormalizedConfig, projectDir: string): VerificationPlan["commands"] {
  const map = (value?: string[]) => value;
  if (config.ecosystem === "node") {
    const pkg = readPackageJson(projectDir) as Record<string, unknown> | null;
    const scripts = (pkg?.scripts ?? {}) as Record<string, unknown>;
    const manager = config.node.packageManager ?? (fs.existsSync(path.join(projectDir, "pnpm-lock.yaml")) ? "pnpm" : fs.existsSync(path.join(projectDir, "yarn.lock")) ? "yarn" : "npm");
    const runScript = (script: string) => {
      if (manager === "pnpm") return ["pnpm", "run", script];
      if (manager === "yarn") return ["yarn", "run", script];
      if (manager === "bun") return ["bun", "run", script];
      return ["npm", "run", script];
    };
    return {
      setup: map(config.commands.setup),
      install: config.commands.install ?? (manager === "npm" ? ["npm", "ci"] : [manager, "install"]),
      build: config.commands.build ?? (typeof scripts.build === "string" ? runScript("build") : undefined),
      test: config.commands.test ?? (typeof scripts.test === "string" ? (manager === "npm" ? ["npm", "test"] : [manager, "test"]) : undefined),
      resolvedBuild: config.commands.build?.join(" ") ?? (typeof scripts.build === "string" ? runScript("build").join(" ") : "unresolved: no build command/script"),
      resolvedTest: config.commands.test?.join(" ") ?? (typeof scripts.test === "string" ? (manager === "npm" ? "npm test" : `${manager} test`) : "unresolved: no test command/script"),
    };
  }
  if (config.ecosystem === "python") {
    const hasTests = ["tests", "test"].some((dir) => fs.existsSync(path.join(projectDir, dir)));
    const testDefault = hasTests ? [config.python.executable, "-m", "pytest", "-q"] : undefined;
    const buildDefault = [config.python.executable, "-m", "compileall", "-q", "."];
    return {
      setup: map(config.commands.setup),
      install: config.commands.install,
      build: config.commands.build ?? buildDefault,
      test: config.commands.test ?? testDefault,
      resolvedBuild: (config.commands.build ?? buildDefault).join(" ") || "skipped (empty command)",
      resolvedTest: config.commands.test === undefined ? (testDefault ? testDefault.join(" ") : "unresolved: no test files") : config.commands.test.length === 0 ? "skipped (empty command)" : config.commands.test.join(" "),
    };
  }
  const gradle = fs.existsSync(path.join(projectDir, "build.gradle")) || fs.existsSync(path.join(projectDir, "build.gradle.kts"));
  if (gradle && !fs.existsSync(path.join(projectDir, "pom.xml"))) {
    return {
      setup: map(config.commands.setup),
      install: config.commands.install,
      build: config.commands.build ?? ["gradle", "classes", "testClasses"],
      test: config.commands.test ?? ["gradle", "test"],
      resolvedBuild: (config.commands.build ?? ["gradle", "classes", "testClasses"]).join(" ") || "skipped (empty command)",
      resolvedTest: (config.commands.test === undefined ? ["gradle", "test"] : config.commands.test).join(" ") || "skipped (empty command)",
    };
  }
  return {
    setup: map(config.commands.setup),
    install: config.commands.install,
    build: config.commands.build ?? ["mvn", "test"],
    test: config.commands.test ?? ["mvn", "test"],
    resolvedBuild: (config.commands.build ?? ["mvn", "test"]).join(" ") || "skipped (empty command)",
    resolvedTest: config.commands.test === undefined ? "Maven engine runs mvn test (configured custom runner preferred)" : config.commands.test.join(" ") || "skipped (empty command)",
  };
}

function availableProbes(config: NormalizedConfig, projectDir: string): Array<{ name: string; method: string; path: string; source: string }> {
  let probes = config.probes;
  try {
    if (config.ecosystem === "node") probes = deriveNodeProbes(projectDir, config.probes);
    else if (config.ecosystem === "python") probes = derivePythonProbes(projectDir, config.probes);
    else if (config.ecosystem === "java-spring") {
      const analysis = analyzeJavaSources(projectDir, { packages: [], simpleClassNames: [] });
      const existing = new Set(probes.map((probe) => `${probe.method} ${probe.path}`));
      const derived = [...probes];
      for (const route of analysis.routes) {
        if (route.httpMethod !== "GET") continue;
        if (!route.path.startsWith("/") || /[:*{<]/.test(route.path)) continue;
        if (existing.has(`${route.httpMethod} ${route.path}`)) continue;
        existing.add(`${route.httpMethod} ${route.path}`);
        derived.push({
          name: `derived-java-${route.path}`.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "derived-java",
          method: route.httpMethod,
          path: route.path,
          compareBody: false,
          source: `derived:java-source:${route.filePath ?? "src"}`,
        });
      }
      probes = derived;
    }
  } catch {
    // Planning must remain best-effort; blocker list explains gaps.
  }
  return probes.map((probe) => ({
    name: probe.name,
    method: probe.method,
    path: probe.path,
    source: probe.source,
  }));
}

export function buildVerificationPlan(config: NormalizedConfig): VerificationPlan {
  const projectDir = path.resolve(config.repo, config.project);
  let projects: VerificationPlan["projects"] = [];
  let dependencyFiles: string[] = [];
  let dependencies: VerificationPlan["dependencies"] = [];
  if (config.ecosystem === "node") {
    projects = discoverNodeWorkspaceProjects(projectDir).map((entry) => ({
      path: entry.relativePath,
      manifest: entry.relativePath === "." ? "package.json" : path.join(entry.relativePath, "package.json").replace(/\\/g, "/"),
      ecosystem: "node",
      name: entry.name,
    }));
    dependencyFiles = nodeProjectFiles(projectDir).concat(
      ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"].filter((file) =>
        fs.existsSync(path.join(projectDir, file))
      )
    );
    dependencies = nodeDeclaredDependencies(projectDir);
  } else if (config.ecosystem === "python") {
    dependencyFiles = discoverPythonDependencyFiles(projectDir);
    projects = dependencyFiles.length > 0 ? [{ path: config.project, ecosystem: "python", name: null }] : [{ path: config.project, ecosystem: "python", name: null }];
    dependencies = Array.from(collectPythonDependencies(projectDir).values())
      .map((dep) => ({ name: dep.name, version: dep.version, source: dep.source }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source));
  } else {
    projects = javaProjects(projectDir);
    if (projects.length === 0) projects = [{ path: config.project, ecosystem: "java-spring", name: null }];
    dependencyFiles = projects.filter((project) => project.manifest).map((project) => project.manifest!);
    dependencies = javaDeclaredDependencies(projectDir);
  }

  const commands = resolvedCommands(config, projectDir);
  const frameworkProfile = detectFrameworkProfile({
    ecosystem: config.ecosystem,
    projectDir,
  });
  const runtime = config.runtime;
  const readiness = resolveReadiness(config);
  const runtimeDependencies: RuntimeDependencyConfig[] = runtime.dependencies ?? [];
  const probes = availableProbes(config, projectDir);
  const missingConfiguration: string[] = [];
  const blockers: string[] = [];

  const mavenLegacyRuntime =
    config.ecosystem === "java-spring" && fs.existsSync(path.join(projectDir, "pom.xml"));
  if (config.verification.requireRuntimeProbes) {
    if (!runtime.command || runtime.command.length === 0) {
      if (mavenLegacyRuntime) {
        missingConfiguration.push(
          "runtime.command is not configured; Maven engine will attempt legacy auto-detected JVM boot"
        );
      } else {
        missingConfiguration.push("runtime.command is not configured");
        blockers.push("required runtime probe coverage has no runtime.command");
      }
    }
    if (probes.length === 0) {
      missingConfiguration.push("no probes configured or derived");
      blockers.push("required runtime probe coverage has no available probes");
    }
  }
  if (config.verification.requireTests) {
    if (!commands.test) {
      missingConfiguration.push("no test command configured or defaultable");
      blockers.push("required test coverage has no test command");
    }
    if (commands.test && commands.test.length === 0) {
      missingConfiguration.push("tests are explicitly skipped by empty commands.test");
      blockers.push("required test coverage was disabled by empty commands.test");
    }
  }
  if (config.ecosystem === "python" && dependencyFiles.length > 0 && config.commands.install === undefined) {
    missingConfiguration.push("Python dependency files found but commands.install is not configured; the adapter will not implicitly pip install");
    blockers.push("Python required coverage is blocked until commands.install is configured");
  }
  if (config.ecosystem === "node" && dependencies.length > 0 && config.commands.install === undefined) {
    const hasLock = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"].some((name) =>
      fs.existsSync(path.join(projectDir, name))
    );
    if (!hasLock) {
      missingConfiguration.push("Node dependencies found without a lockfile; auto-install will use npm install fallback");
    }
  }
  if (runtimeDependencies.length > 0 && (!runtime.command || runtime.command.length === 0)) {
    missingConfiguration.push("runtime.dependencies are configured but runtime.command is missing");
  }
  if (fs.existsSync(path.join(config.repo, "package.json"))) {
    const rootPkg = readPackageJson(config.repo) as { workspaces?: unknown } | null;
    if (rootPkg?.workspaces && projects.length <= 1) {
      missingConfiguration.push("workspace metadata exists but no nested package manifests were discovered under project path");
    }
  }
  if (fs.existsSync(path.join(config.repo, ".gitmodules"))) {
    missingConfiguration.push("repository contains Git submodules; Relink will initialize them in each temporary worktree when network is allowed");
  }

  const expectedCoverage = [
    ...(config.verification.requireBuild ? ["build"] : []),
    ...(config.verification.requireTests ? ["tests"] : []),
    ...(config.verification.requireRuntimeProbes ? ["runtime-probe"] : []),
  ];

  const runtimeSource =
    runtime.command && runtime.command.length > 0
      ? "config"
      : "missing";
  const uniqueBlockers = Array.from(new Set(blockers));

  return {
    schemaVersion: "relink.plan.v1",
    generatedAt: new Date().toISOString(),
    repo: config.repo,
    project: config.project,
    ecosystem: config.ecosystem,
    frameworkProfile,
    baseRef: config.base,
    candidateRef: config.candidate,
    projects,
    dependencyFiles: Array.from(new Set(dependencyFiles)).sort(),
    dependencies,
    commands,
    services: {
      runtimeCommand: runtime.command,
      runtimeCommandSource: runtimeSource,
      runtimeDependencies,
      ...(runtime.data ? { data: runtime.data } : {}),
      port: runtime.port,
      portEnv: runtime.portEnv,
      readiness,
      startupRequirements: [
        ...(runtime.command ? ["runtime command"] : ["missing runtime command"]),
        `readiness=${readiness.type === "http" ? `HTTP ${readiness.path ?? runtime.readyPath}` : "TCP"}${readiness.expectedStatus ? ` (status ${readiness.expectedStatus})` : ""}`,
        ...(runtime.env && Object.keys(runtime.env).length > 0
          ? [`env: ${Object.keys(runtime.env).sort().join(", ")}`]
          : []),
        ...(runtimeDependencies.length > 0
          ? [`dependencies: ${runtimeDependencies.map((dep) => dep.name).join(", ")}`]
          : []),
        ...(runtime.data
          ? [
              `data lifecycle: reset=${runtime.data.reset}`,
              ...(runtime.data.migrate && runtime.data.migrate.length > 0
                ? [`migrate commands: ${runtime.data.migrate.map((argv) => argv.join(" ")).join("; ")}`]
                : []),
              ...(runtime.data.seed && runtime.data.seed.length > 0
                ? [`seed commands: ${runtime.data.seed.map((argv) => argv.join(" ")).join("; ")}`]
                : []),
            ]
          : []),
        ...(runtime.preStart && runtime.preStart.length > 0
          ? [`preStart commands: ${runtime.preStart.map((argv) => argv.join(" ")).join("; ")}`]
          : []),
      ],
    },
    healthChecks: [
      readiness,
      ...runtimeDependencies.map((dep) => dep.readiness ?? { type: "tcp" as const }),
    ],
    availableProbes: probes,
    missingConfiguration: Array.from(new Set(missingConfiguration)),
    expectedCoverage,
    blockers: uniqueBlockers,
    failureReasons: classifyBlockerMessages(uniqueBlockers),
  };
}
