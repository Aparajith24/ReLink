import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, parseCliArgs } from "../src/core/config.js";
import { runVerification } from "../src/core/engine.js";
import { buildAutoConfig, discoverRepository, DiscoveryError } from "../src/core/repo-discovery.js";
import {
  checkout,
  commitFiles,
  createBranch,
  initGitRepo,
  makeTempDir,
  removeDir,
  writeFiles,
} from "./helpers.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) removeDir(tempDirs.pop()!);
});

function tempDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

describe("deterministic repository discovery", () => {
  test("selects the app workspace package and derives Node commands and probes", () => {
    const repo = tempDir("relink-discover-node-");
    writeFiles(repo, {
      "package.json": JSON.stringify({ private: true, workspaces: ["apps/*"] }, null, 2),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "apps/web/package.json": JSON.stringify({ name: "web", dependencies: { vite: "^6.0.0" }, scripts: { dev: "vite" } }, null, 2),
      "apps/api/package.json": JSON.stringify(
        {
          name: "api-service",
          scripts: { start: "node server.js", build: "tsc -p tsconfig.json", test: "node --test" },
          dependencies: { express: "^4.18.0" },
        },
        null,
        2
      ),
      "apps/api/server.js": `app.get("/health", handler);\napp.get("/api/items", handler);\n`,
    });
    const profile = discoverRepository({ repo });
    expect(profile.selectedProject).toBe("apps/api");
    expect(profile.projects.map((project) => project.path)).toContain("apps/web");
    const selected = profile.projects.find((project) => project.path === "apps/api")!;
    expect(selected.ecosystem).toBe("node");
    expect(selected.packageManager).toBe("pnpm");
    expect(selected.runtime.command).toEqual(["pnpm", "run", "start"]);
    expect(selected.runtime.readiness).toEqual({ type: "http", path: "/health" });
    expect(selected.runtime.probes.map((probe) => probe.path)).toContain("/api/items");
    expect(selected.commands.build).toEqual(["pnpm", "run", "build"]);
    expect(selected.commands.test).toEqual(["pnpm", "test"]);
    expect(selected.needsNetwork).toBe(true);

    const discovered = buildAutoConfig(profile, { base: "main", candidate: "upgrade", repoValue: "." });
    expect(discovered.config.execution).toEqual({ mode: "docker", network: "registry" });
    expect(discovered.config.node).toEqual({ packageManager: "pnpm" });
    const normalized = loadConfig({ cli: {}, configObject: discovered.config, configDir: repo });
    expect(normalized.ecosystem).toBe("node");
    expect(normalized.project).toBe("apps/api");
    expect(normalized.runtime.command).toEqual(["pnpm", "run", "start"]);
  });

  test("discovers FastAPI runtime, install/test commands and route probes", () => {
    const repo = tempDir("relink-discover-python-");
    writeFiles(repo, {
      "requirements.txt": "fastapi==0.115.0\nuvicorn==0.30.6\n",
      "app/main.py": `from fastapi import FastAPI\napp = FastAPI()\n@app.get("/health")\ndef health():\n    return {"ok": True}\n@app.get("/items")\ndef items():\n    return []\n`,
      "tests/test_app.py": `from fastapi.testclient import TestClient\ndef test_health():\n    assert True\n`,
    });
    const profile = discoverRepository({ repo });
    expect(profile.selectedProject).toBe(".");
    const selected = profile.projects[0];
    expect(selected.ecosystem).toBe("python");
    expect(selected.commands.install).toEqual(["python3", "-m", "pip", "install", "-r", "requirements.txt"]);
    expect(selected.commands.test).toEqual(["python3", "-m", "pytest", "-q"]);
    expect(selected.runtime.command).toEqual([
      "uvicorn",
      "app.main:app",
      "--host",
      "0.0.0.0",
      "--port",
      "8000",
    ]);
    expect(selected.runtime.port).toBe(8000);
    expect(selected.runtime.probes.map((probe) => probe.path)).toEqual(
      expect.arrayContaining(["/health", "/items"])
    );
    const discovered = buildAutoConfig(profile, { base: "main", candidate: "upgrade", repoValue: "." });
    expect(discovered.config.python).toEqual({ executable: "python3", testRunner: "pytest" });
    expect(discovered.config.execution).toEqual({ mode: "docker", network: "registry" });
    const normalized = loadConfig({ cli: {}, configObject: discovered.config, configDir: repo });
    expect(normalized.ecosystem).toBe("python");
    expect(normalized.runtime.port).toBe(8000);
  });

  test("discovers Spring Boot Maven runtime and actuator health probe", () => {
    const repo = tempDir("relink-discover-java-");
    writeFiles(repo, {
      "pom.xml": `<project><modelVersion>4.0.0</modelVersion><artifactId>demo</artifactId>
<dependencies>
  <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>
  <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-actuator</artifactId></dependency>
</dependencies></project>\n`,
      "src/main/java/com/acme/DemoController.java": `package com.acme;
import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping("/api")
class DemoController {
  @GetMapping("/hello")
  public String hello() { return "ok"; }
}\n`,
    });
    const profile = discoverRepository({ repo });
    const selected = profile.projects[0];
    expect(selected.ecosystem).toBe("java-spring");
    expect(selected.runtime.command).toEqual([
      "mvn",
      "-q",
      "spring-boot:run",
      "-Dspring-boot.run.arguments=--server.port=8080",
    ]);
    expect(selected.runtime.port).toBe(8080);
    expect(selected.runtime.readiness).toEqual({
      type: "http",
      path: "/actuator/health",
      expectedStatus: 200,
    });
    expect(selected.runtime.probes.map((probe) => probe.path)).toContain("/actuator/health");
    expect(selected.verification).toEqual({
      requireBuild: true,
      requireTests: false,
      requireRuntimeProbes: true,
    });
    const discovered = buildAutoConfig(profile, { base: "main", candidate: "upgrade", repoValue: "." });
    const normalized = loadConfig({ cli: {}, configObject: discovered.config, configDir: repo });
    expect(normalized.ecosystem).toBe("java-spring");
    expect(normalized.runtime.command?.[0]).toBe("mvn");
  });

  test("reports honest blockers for missing runtime/probes and external services", () => {
    const missing = tempDir("relink-discover-blockers-");
    writeFiles(missing, {
      "package.json": JSON.stringify({ name: "empty-node" }, null, 2),
    });
    const profile = discoverRepository({ repo: missing });
    const selected = profile.projects[0];
    expect(selected.blockers.some((entry) => entry.startsWith("NO_RUNTIME_COMMAND"))).toBe(true);
    expect(selected.blockers.some((entry) => entry.startsWith("NO_PROBES"))).toBe(true);
    expect(selected.verification.requireRuntimeProbes).toBe(true);

    const services = tempDir("relink-discover-services-");
    writeFiles(services, {
      "package.json": JSON.stringify(
        { name: "service-app", scripts: { start: "node server.js" }, dependencies: { express: "^4.0.0" } },
        null,
        2
      ),
      "server.js": `app.get("/health", handler);\n`,
      ".env.example": "DATABASE_URL=postgres://localhost/app\nJWT_SECRET=replace-me\n",
      "docker-compose.yml": "services:\n  db:\n    image: postgres:16\n  cache:\n    image: redis:7\n",
    });
    const serviceProfile = discoverRepository({ repo: services });
    expect(serviceProfile.requiredServices).toEqual(expect.arrayContaining(["database", "postgres", "redis"]));
    expect(serviceProfile.blockers.some((entry) => entry.startsWith("EXTERNAL_SERVICE_REQUIRED"))).toBe(true);
    expect(serviceProfile.blockers.some((entry) => entry.startsWith("ENV_CONFIGURATION_REQUIRED"))).toBe(true);
    const config = buildAutoConfig(serviceProfile, { base: "main", candidate: "upgrade", repoValue: "." });
    expect(config.blockers.length).toBeGreaterThan(0);
    expect(() => loadConfig({ cli: {}, configObject: config.config, configDir: services })).not.toThrow();
  });

  test("rejects missing projects and parses discovery CLI flags", () => {
    const empty = tempDir("relink-discover-empty-");
    expect(() => discoverRepository({ repo: empty })).toThrow(DiscoveryError);
    const opts = parseCliArgs(["--discover", "--base", "main", "--candidate", "feature", "--config-out", "cfg.json"]);
    expect(opts.discover).toBe(true);
    expect(opts.configOut).toBe("cfg.json");
    const auto = parseCliArgs(["--auto-config", "--repo", ".", "--base", "main", "--candidate", "feature"]);
    expect(auto.autoConfig).toBe(true);
  });
});

describe("auto-config integration", () => {
  test(
    "generated Node config runs live baseline/candidate probes and catches a runtime regression",
    async () => {
      const root = tempDir("relink-auto-node-");
      const repo = path.join(root, "service");
      initGitRepo(
        repo,
        {
          "package.json": JSON.stringify(
            {
              name: "auto-node-service",
              version: "1.0.0",
              main: "server.js",
              scripts: { start: "node server.js" },
            },
            null,
            2
          ),
          "server.js": `const http = require("node:http");
const app = { get() {} };
app.get("/health", () => {});
app.get("/api/status", () => {});
const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }
  if (req.url === "/api/status") { res.writeHead(200); res.end('{"status":"up"}'); return; }
  res.writeHead(404); res.end("missing");
}).listen(port, "127.0.0.1");
`,
        },
        "baseline auto node service"
      );
      createBranch(repo, "upgrade");
      commitFiles(
        repo,
        {
          "server.js": `const http = require("node:http");
const app = { get() {} };
app.get("/health", () => {});
app.get("/api/status", () => {});
const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }
  if (req.url === "/api/status") { res.writeHead(500); res.end('{"error":"broken"}'); return; }
  res.writeHead(404); res.end("missing");
}).listen(port, "127.0.0.1");
`,
        },
        "upgrade breaks status route while health remains green"
      );
      checkout(repo, "main");
      const profile = discoverRepository({ repo });
      const discovered = buildAutoConfig(profile, {
        base: "main",
        candidate: "upgrade",
        repoValue: repo,
      });
      expect(profile.selectedProject).toBe(".");
      expect(discovered.config.repo).toBe(repo);
      expect(discovered.blockers).toEqual([]);
      (discovered.config as Record<string, unknown>).execution = { mode: "local" };
      (discovered.config as Record<string, unknown>).outputs = {
        report: path.join(root, "report.md"),
        summary: path.join(root, "summary.json"),
        evidence: path.join(root, "evidence.json"),
        artifactsDir: path.join(root, "artifacts"),
      };
      const config = loadConfig({
        cli: {},
        configObject: discovered.config,
        configDir: repo,
        cwd: root,
      });
      const result = await runVerification({ config, mode: "real" });
      expect(result.evidence.policy.decision).toBe("REGRESSION");
      expect(result.evidence.regressions.length).toBeGreaterThan(0);
      expect(result.evidence.regressions.some((regression) => regression.kind === "runtime-probe")).toBe(true);
      const statusComparison = result.evidence.probeComparisons.find(
        (comparison) => comparison.probe.path === "/api/status"
      );
      expect(statusComparison?.classification).toBe("candidate_regression");
      expect(statusComparison?.baseline?.status).toBe("PASS");
      expect(statusComparison?.candidate?.status).toBe("FAIL");
    }
  );
});
