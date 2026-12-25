import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ArtifactStore } from "../src/core/artifacts.js";
import { loadConfig } from "../src/core/config.js";
import { createEphemeralDemoGitRepo } from "../src/core/demo.js";
import { runVerification } from "../src/core/engine.js";
import { DockerExecutionEnvironment } from "../src/core/executor.js";
import {
  checkout,
  commitFiles,
  createBranch,
  initGitRepo,
  makeTempDir,
  readJson,
  removeDir,
  writeConfig,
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

function dockerImagesReady(): boolean {
  const info = spawnSync("docker", ["info"], { stdio: "ignore", timeout: 5000 });
  if (info.status !== 0) return false;
  for (const image of [
    "relink-sandbox-node:0.1.0",
    "relink-sandbox-python:0.1.0",
    "relink-sandbox-java:0.1.0",
  ]) {
    const result = spawnSync("docker", ["image", "inspect", image], { stdio: "ignore" });
    if (result.status !== 0) return false;
  }
  return true;
}

const DOCKER_READY = dockerImagesReady();

function dockerContainerNames(prefix: string): string[] {
  const result = spawnSync(
    "docker",
    ["ps", "-a", "--filter", `name=${prefix}`, "--format", "{{.Names}}"],
    { encoding: "utf8" }
  );
  return (result.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

const nodeServer = (formatStatus: number, formatBody: string, hostSentinelPath: string) => `import fs from "node:fs";
import http from "node:http";
const port = Number(process.env.PORT ?? "0");
const hostSentinelPath = ${JSON.stringify(hostSentinelPath)};
console.log("api-token=" + (process.env.API_TOKEN ?? ""));
const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.url === "/api/env-check") {
    const hostSecretVisible = Boolean(process.env.HOST_ONLY_SECRET);
    const hostFileVisible = fs.existsSync(hostSentinelPath);
    const ok = Boolean(process.env.API_TOKEN) && !hostSecretVisible && !hostFileVisible;
    res.writeHead(ok ? 200 : 500, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok, hostSecretVisible, hostFileVisible }));
    return;
  }
  if (req.url === "/api/format") {
    res.writeHead(${formatStatus}, { "content-type": "application/json" });
    res.end('${formatBody}');
    return;
  }
  res.writeHead(404);
  res.end("not found");
});
server.listen(port, "127.0.0.1");
`;

const nodeTestFiles = {
  "test/service.test.mjs": `import test from "node:test";
import assert from "node:assert/strict";
test("arithmetic smoke", () => { assert.equal(1 + 1, 2); });
`,
  "test/network.test.mjs": `import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";

test("outbound network is blocked by default", async () => {
  await new Promise((resolve, reject) => {
    const socket = net.connect({ host: "1.1.1.1", port: 443 });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("outbound network attempt timed out"));
    }, 1000);
    socket.on("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      reject(new Error("outbound network was allowed"));
    });
    socket.on("error", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
  });
});
`,
};

describe("Docker sandbox execution", () => {
  test.skipIf(!DOCKER_READY)(
    "runs Node verification in a hardened network-none container, blocks host secrets and redacts secrets",
    async () => {
      const root = tempDir("relink-docker-node-");
      const hostSentinel = path.join(root, "host-sentinel.txt");
      fs.writeFileSync(hostSentinel, "host-only-file");
      const repo = path.join(root, "node-service");
      initGitRepo(
        repo,
        {
          "package.json": JSON.stringify({
            name: "node-service",
            version: "1.0.0",
            type: "module",
            dependencies: { "invoice-format": "1.0.0" },
          }),
          "server.js": nodeServer(200, '{"formatted":"invoice"}', hostSentinel),
          ...nodeTestFiles,
        },
        "baseline node service"
      );
      createBranch(repo, "upgrade");
      commitFiles(
        repo,
        {
          "package.json": JSON.stringify({
            name: "node-service",
            version: "1.0.0",
            type: "module",
            dependencies: { "invoice-format": "2.0.0" },
          }),
          "server.js": nodeServer(500, '{"error":"broken formatter"}', hostSentinel),
        },
        "upgrade invoice-format to 2.0.0"
      );
      checkout(repo, "main");

      const token = "relink-secret-token-9f8e7d6c5b4a";
      const hostOnlySecret = "host-only-secret-do-not-leak-12345";
      const configPath = writeConfig(path.join(root, "relink.config.json"), {
        version: 1,
        repo: "node-service",
        project: ".",
        ecosystem: "node",
        base: "main",
        candidate: "upgrade",
        execution: {
          mode: "docker",
          network: "none",
          cpus: 1,
          memoryMb: 512,
          pidsLimit: 128,
          tmpfsSizeMb: 128,
          readOnlyRootfs: true,
        },
        secrets: { API_TOKEN: { fromEnv: "RELINK_TEST_API_TOKEN" } },
        commands: {
          install: [],
          build: ["node", "--check", "server.js"],
          test: ["node", "--test", "test/service.test.mjs", "test/network.test.mjs"],
        },
        runtime: {
          command: ["node", "server.js"],
          readyPath: "/health",
          startupTimeoutMs: 10000,
          probeTimeoutMs: 4000,
          env: { API_TOKEN: "${secret:API_TOKEN}" },
        },
        probes: [
          { name: "health", method: "GET", path: "/health" },
          { name: "env-check", method: "GET", path: "/api/env-check" },
          { name: "format", method: "GET", path: "/api/format" },
        ],
        verification: { requireRuntimeProbes: true },
        outputs: {
          report: "out/report.md",
          summary: "out/summary.json",
          evidence: "out/evidence.json",
          artifactsDir: "out/artifacts",
        },
        timeoutMs: 60000,
      });
      const config = loadConfig({ cli: { configPath }, cwd: root });
      const result = await runVerification({
        config,
        mode: "real",
        hostEnv: {
          ...process.env,
          RELINK_TEST_API_TOKEN: token,
          HOST_ONLY_SECRET: hostOnlySecret,
        },
      });

      expect(result.evidence.environment.executor).toBe("docker");
      expect(result.evidence.environment.sandbox).toBe("docker");
      expect(result.evidence.environment.network).toBe("none");
      expect(result.evidence.environment.image).toBe("relink-sandbox-node:0.1.0");
      expect(result.evidence.policy.decision).toBe("REGRESSION");
      expect(result.evidence.regressions).toHaveLength(1);
      expect(result.evidence.regressions[0].kind).toBe("runtime-probe");
      expect(result.evidence.regressions[0].probe).toBe("format");
      expect(result.evidence.dependencyChanges.some((c) => c.name === "invoice-format")).toBe(true);

      const envCheckBaseline = result.evidence.probes.find(
        (probe) => probe.ref === "baseline" && probe.probe.name === "env-check"
      );
      const envCheckCandidate = result.evidence.probes.find(
        (probe) => probe.ref === "candidate" && probe.probe.name === "env-check"
      );
      expect(envCheckBaseline?.httpStatus).toBe(200);
      expect(envCheckCandidate?.httpStatus).toBe(200);
      expect(result.evidence.probes.find((probe) => probe.probe.name === "format" && probe.ref === "candidate")?.httpStatus).toBe(500);

      const baselineTests = result.evidence.tests.find((entry) => entry.ref === "baseline");
      const candidateTests = result.evidence.tests.find((entry) => entry.ref === "candidate");
      expect(baselineTests?.status).toBe("PASS");
      expect(candidateTests?.status).toBe("PASS");

      expect(result.evidence.config.runtime.env.API_TOKEN).toBe("${secret:API_TOKEN}");
      expect(result.evidence.config.secrets).toEqual({ API_TOKEN: { fromEnv: "RELINK_TEST_API_TOKEN" } });
      const serialized = JSON.stringify(result.evidence);
      expect(serialized).not.toContain(token);
      expect(serialized).not.toContain(hostOnlySecret);
      for (const command of result.evidence.commands) {
        if (!command.logArtifact) continue;
        const log = fs.readFileSync(command.logArtifact, "utf8");
        expect(log).not.toContain(token);
        expect(log).not.toContain(hostOnlySecret);
      }
      expect(result.reportMarkdown).not.toContain(token);
      expect(dockerContainerNames(`relink-${process.pid}-`)).toHaveLength(0);
    },
    120_000
  );

  test.skipIf(!DOCKER_READY)(
    "runs Python verification inside Docker with network none",
    async () => {
      const root = tempDir("relink-docker-python-");
      const repo = path.join(root, "python-service");
      const server = (status: number, body: string) => `import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/health":
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"ok":true}')
            return
        if self.path == "/api/format":
            self.send_response(${status})
            self.end_headers()
            self.wfile.write(b'${body}')
            return
        self.send_response(404)
        self.end_headers()
        self.wfile.write(b"not found")

    def log_message(self, *args):
        pass

if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8000"))
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
`;
      initGitRepo(
        repo,
        {
          "requirements.txt": "invoice-format==1.0.0\n",
          "app.py": server(200, '{"formatted":"invoice"}'),
          "tests/test_smoke.py": `import unittest

class SmokeTest(unittest.TestCase):
    def test_arithmetic(self):
        self.assertEqual(2 + 2, 4)

if __name__ == "__main__":
    unittest.main()
`,
        },
        "baseline python service"
      );
      createBranch(repo, "upgrade");
      commitFiles(
        repo,
        {
          "requirements.txt": "invoice-format==2.0.0\n",
          "app.py": server(500, '{"error":"broken formatter"}'),
        },
        "upgrade invoice-format to 2.0.0"
      );
      checkout(repo, "main");

      const configPath = writeConfig(path.join(root, "relink.config.json"), {
        version: 1,
        repo: "python-service",
        project: ".",
        ecosystem: "python",
        base: "main",
        candidate: "upgrade",
        execution: { mode: "docker", network: "none", cpus: 1, memoryMb: 512, pidsLimit: 128, tmpfsSizeMb: 128 },
        commands: {
          install: [],
          test: ["python3", "-m", "unittest", "discover", "-s", "tests", "-v"],
        },
        runtime: {
          command: ["python3", "app.py"],
          readyPath: "/health",
          startupTimeoutMs: 10000,
          probeTimeoutMs: 4000,
        },
        probes: [
          { name: "health", method: "GET", path: "/health" },
          { name: "format", method: "GET", path: "/api/format" },
        ],
        verification: { requireRuntimeProbes: true },
        outputs: {
          report: "out/report.md",
          summary: "out/summary.json",
          evidence: "out/evidence.json",
          artifactsDir: "out/artifacts",
        },
        timeoutMs: 60000,
      });
      const config = loadConfig({ cli: { configPath }, cwd: root });
      const result = await runVerification({ config, mode: "real" });
      expect(result.evidence.environment.executor).toBe("docker");
      expect(result.evidence.policy.decision).toBe("REGRESSION");
      expect(result.evidence.regressions[0]?.probe).toBe("format");
      expect(result.evidence.probes.find((probe) => probe.ref === "baseline" && probe.probe.name === "format")?.httpStatus).toBe(200);
      expect(result.evidence.probes.find((probe) => probe.ref === "candidate" && probe.probe.name === "format")?.httpStatus).toBe(500);
      expect(result.evidence.tests.find((entry) => entry.ref === "candidate")?.status).toBe("PASS");
      expect(dockerContainerNames(`relink-${process.pid}-`)).toHaveLength(0);
    },
    120_000
  );

  test.skipIf(!DOCKER_READY)(
    "kills timed-out containers and leaves no running containers",
    async () => {
      const root = tempDir("relink-docker-timeout-");
      const artifactStore = new ArtifactStore(path.join(root, "artifacts"), "timeout-test");
      const env = new DockerExecutionEnvironment({
        artifactStore,
        image: "relink-sandbox-node:0.1.0",
        network: "none",
        cpus: 1,
        memoryMb: 256,
        pidsLimit: 64,
        tmpfsSizeMb: 64,
        readOnlyRootfs: true,
        defaultTimeoutMs: 1500,
      });
      env.registerWorkspace(root);
      const run = await env.run("node", ["-e", "setInterval(() => {}, 1000)"], {
        cwd: root,
        label: "timeout-test",
        timeoutMs: 1000,
      });
      expect(run.result.timedOut).toBe(true);
      expect(run.result.ok).toBe(false);
      expect(run.record.timedOut).toBe(true);
      expect(dockerContainerNames(`relink-${process.pid}-`)).toHaveLength(0);
      await env.cleanup();
    },
    60_000
  );


  test.skipIf(!DOCKER_READY)(
    "runs a Flask runtime regression inside Docker using decorator-derived probes",
    async () => {
      const root = tempDir("relink-docker-flask-");
      const repo = path.join(root, "flask-service");
      const app = (status: number, body: string) => `import os
from flask import Flask, jsonify

app = Flask(__name__)

@app.get("/health")
def health():
    return jsonify(ok=True)

@app.get("/api/format")
def format_invoice():
    return jsonify(${body}), ${status}

if __name__ == "__main__":
    app.run(host="127.0.0.1", port=int(os.environ.get("PORT", "5000")))
`;
      initGitRepo(
        repo,
        {
          "requirements.txt": "flask==3.0.0\n",
          "app.py": app(200, "{'formatted': 'invoice'}"),
          "tests/test_smoke.py": `def test_smoke():\n    assert 1 + 1 == 2\n`,
        },
        "baseline flask service"
      );
      createBranch(repo, "upgrade");
      commitFiles(
        repo,
        {
          "requirements.txt": "flask==3.1.0\n",
          "app.py": app(500, "{'error': 'broken formatter'}"),
        },
        "upgrade flask"
      );
      checkout(repo, "main");
      const configPath = writeConfig(path.join(root, "relink.config.json"), {
        version: 1,
        repo: "flask-service",
        project: ".",
        ecosystem: "python",
        base: "main",
        candidate: "upgrade",
        execution: { mode: "docker", network: "none", cpus: 1, memoryMb: 512, pidsLimit: 128, tmpfsSizeMb: 128 },
        commands: {
          install: [],
          build: ["python3", "-m", "compileall", "-q", "."],
          test: ["python3", "-m", "pytest", "-q"],
        },
        runtime: {
          command: ["python3", "app.py"],
          readyPath: "/health",
          startupTimeoutMs: 10000,
          probeTimeoutMs: 4000,
        },
        verification: { requireRuntimeProbes: true },
        outputs: { report: "out/report.md", summary: "out/summary.json", evidence: "out/evidence.json", artifactsDir: "out/artifacts" },
        timeoutMs: 60000,
      });
      const config = loadConfig({ cli: { configPath }, cwd: root });
      const result = await runVerification({ config, mode: "real" });
      expect(result.evidence.environment.executor).toBe("docker");
      expect(result.evidence.policy.decision).toBe("REGRESSION");
      expect(result.evidence.regressions[0]?.probe).toContain("api-format");
      expect(result.evidence.probeComparisons.some((comparison) => comparison.probe.path === "/api/format" && comparison.baseline?.httpStatus === 200 && comparison.candidate?.httpStatus === 500)).toBe(true);
      expect(result.evidence.dependencyChanges.some((change) => change.name === "flask" && change.to === "3.1.0")).toBe(true);
      expect(result.evidence.probeComparisons.some((comparison) => comparison.probe.path === "/health" && comparison.probe.source.includes("source"))).toBe(true);
      expect(result.evidence.tests.find((entry) => entry.ref === "candidate")?.status).toBe("PASS");
      expect(dockerContainerNames(`relink-${process.pid}-`)).toHaveLength(0);
    },
    120_000
  );


  test.skipIf(!DOCKER_READY)(
    "runs a Gradle Java runtime regression fixture in Docker with source-derived probes",
    async () => {
      const root = tempDir("relink-docker-gradle-");
      const repo = path.join(root, "gradle-service");
      const appSource = `package com.example.gradle;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.dataformat.yaml.YAMLFactory;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;

public class App {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final ObjectMapper YAML = new ObjectMapper(new YAMLFactory());

    public static void main(String[] args) throws IOException {
        int port = Integer.parseInt(System.getenv().getOrDefault("PORT", "18080"));
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        server.createContext("/health", exchange -> send(exchange, 200, "application/json", "{\\"status\\":\\"UP\\"}"));
        server.createContext("/api/export-yaml", exchange -> {
            try {
                Map<String, Object> invoice = new LinkedHashMap<>();
                invoice.put("invoiceId", "INV-1");
                invoice.put("amountCents", 250000);
                String yaml = YAML.writeValueAsString(invoice);
                if (!YAML.readTree(yaml).has("invoiceId")) throw new IllegalStateException("round-trip failed");
                send(exchange, 200, "application/x-yaml", yaml);
            } catch (Throwable t) {
                send(exchange, 500, "application/json", "{\\"error\\":\\"" + t.getClass().getName() + "\\"}");
            }
        });
        server.start();
        System.out.println("READY:" + port);
    }

    private static void send(HttpExchange exchange, int status, String contentType, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", contentType);
        exchange.sendResponseHeaders(status, bytes.length);
        try (OutputStream os = exchange.getResponseBody()) { os.write(bytes); }
    }
}
`;
      const buildGradle = (extra = "", resolution = "") => `plugins {
    id 'java'
    id 'application'
}
repositories { mavenCentral() }
dependencies {
    implementation 'com.fasterxml.jackson.core:jackson-databind:2.15.4'
    implementation 'com.fasterxml.jackson.dataformat:jackson-dataformat-yaml:2.13.4'
    testImplementation 'org.junit.jupiter:junit-jupiter:5.10.2'
${extra}
}
${resolution}
application { mainClass = 'com.example.gradle.App' }
tasks.test { useJUnitPlatform() }
`;
      initGitRepo(
        repo,
        {
          "settings.gradle": "rootProject.name = 'gradle-service'\n",
          "build.gradle": buildGradle(""),
          "src/main/java/com/example/gradle/App.java": appSource,
          "src/test/java/com/example/gradle/AppTest.java": `package com.example.gradle;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.assertEquals;
class AppTest { @Test void smoke() { assertEquals(2, 1 + 1); } }
`,
        },
        "baseline gradle service"
      );
      createBranch(repo, "upgrade");
      commitFiles(
        repo,
        {
          "build.gradle": buildGradle(
            "    implementation 'org.yaml:snakeyaml:2.2'",
            "configurations.all { resolutionStrategy.force 'com.fasterxml.jackson.dataformat:jackson-dataformat-yaml:2.13.4', 'org.yaml:snakeyaml:2.2' }"
          ),
        },
        "override snakeyaml to 2.2"
      );
      checkout(repo, "main");
      const configPath = writeConfig(path.join(root, "relink.config.json"), {
        version: 1,
        repo: "gradle-service",
        project: ".",
        ecosystem: "java-spring",
        base: "main",
        candidate: "upgrade",
        execution: { mode: "docker", network: "registry", cpus: 2, memoryMb: 4096, pidsLimit: 512, tmpfsSizeMb: 1024 },
        commands: {
          install: [],
          build: ["gradle", "--no-daemon", "--console=plain", "testClasses"],
          test: ["gradle", "--no-daemon", "--console=plain", "test"],
        },
        runtime: {
          command: ["gradle", "--no-daemon", "--console=plain", "run", "--quiet"],
          readyPath: "/health",
          startupTimeoutMs: 60000,
          probeTimeoutMs: 10000,
        },
        verification: { requireRuntimeProbes: true },
        outputs: { report: "out/report.md", summary: "out/summary.json", evidence: "out/evidence.json", artifactsDir: "out/artifacts" },
        timeoutMs: 300000,
      });
      const config = loadConfig({ cli: { configPath }, cwd: root });
      const result = await runVerification({ config, mode: "real" });
      expect(result.evidence.environment.executor).toBe("docker");
      expect(result.evidence.policy.decision).toBe("REGRESSION");
      expect(result.evidence.regressions[0]?.kind).toBe("runtime-probe");
      expect(result.evidence.probeComparisons.some((comparison) => comparison.probe.path === "/api/export-yaml" && comparison.baseline?.httpStatus === 200 && comparison.candidate?.httpStatus === 500)).toBe(true);
      expect(result.evidence.tests.find((entry) => entry.ref === "candidate")?.status).toBe("PASS");
      expect(result.evidence.dependencyChanges.some((change) => change.name === "org.yaml:snakeyaml" && change.to === "2.2")).toBe(true);
      expect(dockerContainerNames(`relink-${process.pid}-`)).toHaveLength(0);
    },
    300_000
  );

  test.skipIf(!DOCKER_READY)(
    "runs the Java SnakeYAML regression through Docker Maven/JVM containers",
    async () => {
      const root = tempDir("relink-docker-java-");
      const sourceFixture = fileURLToPath(new URL("../java-service", import.meta.url));
      const demoRepo = createEphemeralDemoGitRepo(sourceFixture);
      tempDirs.push(demoRepo);
      const configPath = writeConfig(path.join(root, "relink.config.json"), {
        version: 1,
        repo: demoRepo,
        project: "java-service",
        ecosystem: "java-spring",
        base: "main",
        candidate: "snyk/upgrade-snakeyaml-2.2",
        remediated: "fix/upgrade-jackson-yaml-2.15.4",
        execution: {
          mode: "docker",
          network: "registry",
          cpus: 2,
          memoryMb: 4096,
          pidsLimit: 512,
          tmpfsSizeMb: 1024,
          readOnlyRootfs: true,
        },
        java: { skipLinkage: true },
        outputs: {
          report: "out/report.md",
          summary: "out/summary.json",
          evidence: "out/evidence.json",
          artifactsDir: "out/artifacts",
        },
        timeoutMs: 300000,
      });
      const config = loadConfig({ cli: { configPath }, cwd: root });
      const result = await runVerification({ config, mode: "demo" });
      expect(result.evidence.environment.executor).toBe("docker");
      expect(result.evidence.environment.image).toBe("relink-sandbox-java:0.1.0");
      expect(result.evidence.policy.decision).toBe("REGRESSION");
      expect(result.evidence.regressions).toHaveLength(1);
      expect(result.evidence.regressions[0].kind).toBe("runtime-probe");
      const probe = result.evidence.probeComparisons.find(
        (comparison) => comparison.probe.path === "/api/invoices/export-yaml"
      );
      expect(probe?.baseline?.httpStatus).toBe(200);
      expect(probe?.candidate?.httpStatus).toBe(500);
      expect(probe?.remediated?.httpStatus).toBe(200);
      expect(result.evidence.commands.some((command) => command.command === "mvn" && command.exitCode === 0)).toBe(true);
      expect(result.evidence.commands.every((command) => fs.existsSync(command.logArtifact ?? ""))).toBe(true);
      expect(dockerContainerNames(`relink-${process.pid}-`)).toHaveLength(0);
    },
    300_000
  );
});
