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

  test("reports honest blockers for missing runtime/probes and unsupported services", () => {
    const missing = tempDir("relink-discover-blockers-");
    writeFiles(missing, {
      "package.json": JSON.stringify({ name: "empty-node" }, null, 2),
    });
    const profile = discoverRepository({ repo: missing });
    const selected = profile.projects[0];
    expect(selected.blockers.some((entry) => entry.startsWith("NO_RUNTIME_COMMAND"))).toBe(true);
    expect(selected.blockers.some((entry) => entry.startsWith("NO_PROBES"))).toBe(true);
    expect(selected.verification.requireRuntimeProbes).toBe(true);

    const unsupported = tempDir("relink-discover-unsupported-service-");
    writeFiles(unsupported, {
      "package.json": JSON.stringify(
        {
          name: "service-app",
          scripts: { start: "node server.js" },
          dependencies: { express: "^4.0.0" },
        },
        null,
        2
      ),
      "server.js": `app.get("/health", handler);\n`,
      "docker-compose.yml": "services:\n  bus:\n    image: rabbitmq:3-management\n",
    });
    const unsupportedProfile = discoverRepository({ repo: unsupported });
    expect(unsupportedProfile.requiredServices).toContain("rabbitmq");
    expect(unsupportedProfile.blockers.some((entry) => entry.startsWith("EXTERNAL_SERVICE_REQUIRED"))).toBe(true);
    const unsupportedConfig = buildAutoConfig(unsupportedProfile, {
      base: "main",
      candidate: "upgrade",
      repoValue: ".",
    });
    expect(unsupportedConfig.blockers.length).toBeGreaterThan(0);
    expect(() =>
      loadConfig({ cli: {}, configObject: unsupportedConfig.config, configDir: unsupported })
    ).not.toThrow();

    const requiredEnv = tempDir("relink-discover-required-env-");
    writeFiles(requiredEnv, {
      "requirements.txt": "Flask==3.0.0\n",
      "app.py": `import os
from flask import Flask
app = Flask(__name__)
API_KEY = os.environ["API_KEY"]
@app.get("/health")
def health():
    return "ok"
`,
    });
    const requiredProfile = discoverRepository({ repo: requiredEnv });
    expect(requiredProfile.blockers).toContain(
      "ENV_CONFIGURATION_REQUIRED: API_KEY is required but no safe local value or supported service was configured"
    );
  });

  test("auto-provisions Postgres and Redis instead of blocking on detected services", () => {
    const services = tempDir("relink-discover-auto-services-");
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
    expect(serviceProfile.requiredServices).toEqual(expect.arrayContaining(["postgres", "redis"]));
    expect(serviceProfile.blockers).toEqual([]);
    const config = buildAutoConfig(serviceProfile, { base: "main", candidate: "upgrade", repoValue: "." });
    const runtime = config.config.runtime as Record<string, unknown>;
    expect(runtime.dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "postgres", command: ["relink-postgres"] }),
        expect.objectContaining({ name: "redis" }),
      ])
    );
    expect(runtime.env).toEqual(
      expect.objectContaining({
        DATABASE_URL: "postgresql://relink:relink@127.0.0.1:5432/relink",
        REDIS_URL: "redis://127.0.0.1:6379",
      })
    );
    expect(() => loadConfig({ cli: {}, configObject: config.config, configDir: services })).not.toThrow();
  });

  test("auto-provisions MySQL and MongoDB with connection-string injection", () => {
    const repo = tempDir("relink-discover-mysql-mongo-");
    writeFiles(repo, {
      "package.json": JSON.stringify(
        {
          name: "multi-db-app",
          scripts: { start: "node server.js" },
          dependencies: { express: "^4.0.0", mongoose: "^8.0.0", mysql2: "^3.0.0" },
        },
        null,
        2
      ),
      "server.js": `app.get("/health", handler);\n`,
    });
    const profile = discoverRepository({ repo });
    expect(profile.requiredServices).toEqual(expect.arrayContaining(["mongodb", "mysql"]));
    expect(profile.blockers).toEqual([]);
    const config = buildAutoConfig(profile, { base: "main", candidate: "upgrade", repoValue: "." });
    const runtime = config.config.runtime as Record<string, unknown>;
    expect(runtime.dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "mysql", command: ["relink-mysql"] }),
        expect.objectContaining({ name: "mongodb", command: ["relink-mongod"] }),
      ])
    );
    expect(runtime.env).toEqual(
      expect.objectContaining({
        MONGODB_URL: "mongodb://127.0.0.1:27017/relink",
        MYSQL_URL: "mysql://relink:relink@127.0.0.1:3306/relink",
        DATABASE_URL: "mysql://relink:relink@127.0.0.1:3306/relink",
      })
    );
    expect(() => loadConfig({ cli: {}, configObject: config.config, configDir: repo })).not.toThrow();
  });

  test("blocks auto-provisioned sandbox services when local executor is selected", () => {
    const repo = tempDir("relink-discover-local-services-");
    writeFiles(repo, {
      "package.json": JSON.stringify(
        { name: "mongo-local-app", scripts: { start: "node server.js" }, dependencies: { express: "^4.0.0", mongoose: "^8.0.0" } },
        null,
        2
      ),
      "server.js": `app.get("/health", handler);\n`,
    });
    const profile = discoverRepository({ repo });
    const config = buildAutoConfig(profile, {
      base: "main",
      candidate: "upgrade",
      repoValue: ".",
      executor: "local",
    });
    expect(config.blockers.some((blocker) => blocker.startsWith("AUTO_SERVICE_REQUIRES_DOCKER:"))).toBe(true);
  });

  test("detects hardcoded Node ports and Flask factory/development entrypoints", () => {
    const nodeRepo = tempDir("relink-discover-node-port-");
    writeFiles(nodeRepo, {
      "package.json": JSON.stringify(
        { name: "fixed-port", scripts: { start: "node index.js" }, dependencies: { express: "^4.0.0" } },
        null,
        2
      ),
      "index.js": `const express = require("express");
const app = express();
const PORT = 8080;
app.get("/health", (req, res) => res.send("ok"));
app.listen(PORT);
`,
    });
    const nodeProfile = discoverRepository({ repo: nodeRepo });
    expect(nodeProfile.projects[0].runtime.port).toBe(8080);

    const flaskRepo = tempDir("relink-discover-flask-factory-");
    writeFiles(flaskRepo, {
      "requirements.txt": "Flask==3.0.0\n",
      "autoapp.py": `from flask.helpers import get_debug_flag
from conduit.app import create_app
CONFIG = "dev" if get_debug_flag() else "prod"
app = create_app(CONFIG)
`,
      "conduit/app.py": `from flask import Flask
def create_app(config):
    app = Flask(__name__)
    @app.get("/health")
    def health():
        return "ok"
    return app
`,
      "manage.py": `from flask_migrate import Migrate
from app import app, db
`,
    });
    const flaskProfile = discoverRepository({ repo: flaskRepo });
    const selected = flaskProfile.projects[0];
    expect(selected.runtime.command).toEqual([
      "python3",
      "-m",
      "flask",
      "--app",
      "autoapp:app",
      "run",
      "--host",
      "0.0.0.0",
      "--port",
      "8000",
    ]);
    expect(selected.runtime.env).toEqual({ FLASK_DEBUG: "1" });
    expect(selected.blockers).toEqual([]);
  });

  test("auto-configures Flask APP_SETTINGS and a local Postgres URL for required database config", () => {
    const repo = tempDir("relink-discover-flask-postgres-");
    writeFiles(repo, {
      "requirements.txt": "Flask==1.1.1\nFlask-SQLAlchemy==2.4.1\npsycopg2-binary==2.9.5\n",
      "config.py": `import os
class Config:
    SQLALCHEMY_DATABASE_URI = os.environ["DATABASE_URL"]
class DevelopmentConfig(Config):
    DEBUG = True
`,
      "app.py": `import os
from flask import Flask
from flask_sqlalchemy import SQLAlchemy
app = Flask(__name__)
app.config.from_object(os.environ["APP_SETTINGS"])
db = SQLAlchemy(app)
@app.get("/")
def index():
    return "ok"
`,
      "manage.py": `from flask_script import Manager
from flask_migrate import Migrate, MigrateCommand
from app import app, db
manager = Manager(app)
`,
    });
    const profile = discoverRepository({ repo });
    const selected = profile.projects[0];
    expect(selected.runtime.command).toEqual([
      "python3",
      "-m",
      "flask",
      "run",
      "--host",
      "0.0.0.0",
      "--port",
      "8000",
    ]);
    expect(selected.runtime.env).toEqual(
      expect.objectContaining({ FLASK_APP: "app:app" })
    );
    expect(selected.requiredServices).toContain("postgres");
    expect(selected.runtime.env).toEqual(
      expect.objectContaining({
        APP_SETTINGS: "config.DevelopmentConfig",
        DATABASE_URL: "postgresql://relink:relink@127.0.0.1:5432/relink",
      })
    );
    expect(selected.runtime.dependencies?.map((dep) => dep.name)).toEqual(["postgres"]);
    expect(selected.blockers).toEqual([]);
  });

  test("derives Spring context-path probes and selects compatible Python images", () => {
    const javaRepo = tempDir("relink-discover-context-path-");
    writeFiles(javaRepo, {
      "pom.xml": `<project><modelVersion>4.0.0</modelVersion><artifactId>demo</artifactId>
<dependencies>
  <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>
  <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-actuator</artifactId></dependency>
</dependencies></project>\n`,
      "src/main/resources/application.properties": "server.servlet.context-path=/petclinic/\n",
      "src/main/java/com/acme/DemoController.java": `package com.acme;
import org.springframework.web.bind.annotation.*;
@RestController
class DemoController {
  @GetMapping("/owners")
  public String owners() { return "ok"; }
}\n`,
    });
    const javaProfile = discoverRepository({ repo: javaRepo });
    const javaSelected = javaProfile.projects[0];
    expect(javaSelected.runtime.readiness).toEqual({
      type: "http",
      path: "/petclinic/actuator/health",
      expectedStatus: 200,
    });
    expect(javaSelected.runtime.probes.map((probe) => probe.path)).toEqual(
      expect.arrayContaining(["/petclinic/actuator/health", "/petclinic/owners"])
    );

    const legacyPython = tempDir("relink-discover-legacy-python-");
    writeFiles(legacyPython, {
      "requirements.txt": "Flask==1.1.1\nSQLAlchemy==1.4.41\n",
      "app.py": `from flask import Flask\napp = Flask(__name__)\n@app.route("/")\ndef index(): return "ok"\n`,
    });
    const legacyProfile = discoverRepository({ repo: legacyPython });
    const legacyConfig = buildAutoConfig(legacyProfile, {
      base: "main",
      candidate: "upgrade",
      repoValue: ".",
    });
    expect((legacyConfig.config.execution as Record<string, unknown>).image).toBe(
      "relink-sandbox-python39:0.1.0"
    );

    const modernPython = tempDir("relink-discover-modern-python-");
    writeFiles(modernPython, {
      "pyproject.toml": `[project]\nname = "app"\nrequires-python = ">=3.14"\ndependencies = ["fastapi"]\n`,
      "app/main.py": `from fastapi import FastAPI\napp = FastAPI()\n@app.get("/")\ndef index(): return {"ok": True}\n`,
    });
    const modernProfile = discoverRepository({ repo: modernPython });
    const modernConfig = buildAutoConfig(modernProfile, {
      base: "main",
      candidate: "upgrade",
      repoValue: ".",
    });
    expect((modernConfig.config.execution as Record<string, unknown>).image).toBe(
      "relink-sandbox-python314:0.1.0"
    );
  });

  test("discovers Node Prisma migration and seed commands", () => {
    const repo = tempDir("relink-discover-prisma-");
    writeFiles(repo, {
      "package.json": JSON.stringify(
        {
          name: "prisma-app",
          dependencies: { express: "^4.18.0", prisma: "^5.0.0", "@prisma/client": "^5.0.0" },
          scripts: { start: "node server.js", "db:migrate": "prisma migrate deploy", "db:seed": "node prisma/seed.js" },
        },
        null,
        2
      ),
      "server.js": `app.get("/health", handler);\n`,
      "prisma/schema.prisma": "datasource db { provider = \"postgresql\" url = env(\"DATABASE_URL\") }\n",
      "prisma/migrations/20260101_init/migration.sql": "CREATE TABLE items (id INT);\n",
      "prisma/seed.js": "console.log('seed');\n",
      ".env.example": "DATABASE_URL=postgres://localhost/app\n",
    });
    const profile = discoverRepository({ repo });
    const selected = profile.projects[0];
    expect(selected.ecosystem).toBe("node");
    expect(selected.runtime.data).toEqual({
      reset: "per-ref",
      migrate: [["npm", "run", "db:migrate"]],
      seed: [["npm", "run", "db:seed"]],
    });
    const discovered = buildAutoConfig(profile, { base: "main", candidate: "upgrade", repoValue: "." });
    const runtime = discovered.config.runtime as Record<string, unknown>;
    expect(runtime.data).toEqual(selected.runtime.data);
    const normalized = loadConfig({ cli: {}, configObject: discovered.config, configDir: repo });
    expect(normalized.runtime.data?.migrate).toEqual([["npm", "run", "db:migrate"]]);
  });

  test("discovers Django migrations and fixture seeding", () => {
    const repo = tempDir("relink-discover-django-");
    writeFiles(repo, {
      "requirements.txt": "Django==5.0\n",
      "manage.py": "import django\nfrom django.core.management import execute_from_command_line\n",
      "app/urls.py": "urlpatterns = []\n",
      "app/fixtures/users.json": "[{\"model\":\"auth.user\",\"pk\":1}]\n",
    });
    const profile = discoverRepository({ repo });
    const selected = profile.projects[0];
    expect(selected.ecosystem).toBe("python");
    expect(selected.runtime.command).toEqual([
      "python3",
      "manage.py",
      "runserver",
      "0.0.0.0:8000",
      "--noreload",
    ]);
    expect(selected.runtime.data).toEqual({
      reset: "per-ref",
      migrate: [["python3", "manage.py", "migrate", "--noinput"]],
      seed: [["python3", "manage.py", "loaddata", "users"]],
    });
  });

  test("records Spring Boot Flyway automatic data migration without inventing a command", () => {
    const repo = tempDir("relink-discover-flyway-");
    writeFiles(repo, {
      "pom.xml": `<project><modelVersion>4.0.0</modelVersion><artifactId>demo</artifactId>
<dependencies>
  <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>
  <dependency><groupId>org.flywaydb</groupId><artifactId>flyway-core</artifactId></dependency>
</dependencies></project>\n`,
      "src/main/resources/db/migration/V1__init.sql": "CREATE TABLE items (id INT);\n",
      "src/main/java/com/acme/DemoController.java": `package com.acme;
import org.springframework.web.bind.annotation.*;
@RestController
class DemoController { @GetMapping("/health") public String health() { return "ok"; } }\n`,
    });
    const profile = discoverRepository({ repo });
    const selected = profile.projects[0];
    expect(selected.runtime.data).toBeUndefined();
    expect(selected.warnings.some((warning) => warning.startsWith("AUTO_DATA_MIGRATION"))).toBe(true);
    expect(selected.evidence).toContain("src/main/resources/db/migration");
  });

  test("reports a blocker when Prisma seed data exists without a safe command", () => {
    const repo = tempDir("relink-discover-seed-blocker-");
    writeFiles(repo, {
      "package.json": JSON.stringify(
        {
          name: "prisma-seed-app",
          dependencies: { express: "^4.18.0", prisma: "^5.0.0" },
          scripts: { start: "node server.js" },
        },
        null,
        2
      ),
      "server.js": `app.get("/health", handler);\n`,
      "prisma/schema.prisma": "datasource db { provider = \"postgresql\" url = env(\"DATABASE_URL\") }\n",
      "prisma/seed.js": "console.log('seed');\n",
      ".env.example": "DATABASE_URL=postgres://localhost/app\n",
    });
    const profile = discoverRepository({ repo });
    expect(profile.blockers.some((entry) => entry.startsWith("SEED_REQUIRED_NOT_CONFIGURED"))).toBe(true);
    const reasons = profile.failureReasons ?? [];
    expect(reasons.some((reason) => reason.code === "SEED_REQUIRED_NOT_CONFIGURED")).toBe(true);
  });

  test("builds a structured external dependency inventory", () => {
    const repo = tempDir("relink-discover-external-");
    writeFiles(repo, {
      "package.json": JSON.stringify(
        {
          name: "external-app",
          dependencies: { express: "^4.18.0", pg: "^8.0.0" },
          scripts: { start: "node server.js" },
        },
        null,
        2
      ),
      "server.js": `app.get("/health", handler);\nconst key = process.env.API_KEY;\n`,
      ".env.example": "DATABASE_URL=postgres://localhost/app\nJWT_SECRET=change-me\nSTRIPE_API_KEY=sk_test_x\nAPI_KEY=local-key\n",
      "docker-compose.yml": "services:\n  db:\n    image: postgres:16\n",
    });
    const profile = discoverRepository({ repo });
    const requirements = profile.externalRequirements ?? [];
    expect(requirements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "DATABASE_URL",
          kind: "database",
          provisioning: "auto-provisioned",
        }),
        expect.objectContaining({
          name: "JWT_SECRET",
          kind: "auth",
          provisioning: "safe-local-default",
        }),
        expect.objectContaining({
          name: "STRIPE_API_KEY",
          kind: "payment",
          provisioning: "user-required",
        }),
        expect.objectContaining({
          name: "API_KEY",
          kind: "http-api",
          provisioning: "user-required",
        }),
      ])
    );
    const database = requirements.find((entry) => entry.name === "DATABASE_URL");
    expect(database?.evidence).toContain(".env.example");
  });

  test("discovers a FastAPI app factory and src layout without misclassifying it as Flask", () => {
    const repo = tempDir("relink-discover-fastapi-factory-");
    writeFiles(repo, {
      "requirements.txt": "fastapi==0.115.0\nuvicorn==0.30.6\n",
      "src/app/main.py": `from fastapi import FastAPI\n\ndef create_app():\n    app = FastAPI()\n    @app.get("/health")\n    def health():\n        return {"ok": True}\n    return app\n\napp = create_app()\n`,
    });
    const profile = discoverRepository({ repo });
    const selected = profile.projects[0];
    expect(selected.ecosystem).toBe("python");
    expect(selected.frameworkProfile?.primary).toBe("fastapi");
    expect(selected.frameworkProfile?.support).toBe("runtime");
    expect(selected.runtime.command).toEqual([
      "uvicorn",
      "app.main:app",
      "--host",
      "0.0.0.0",
      "--port",
      "8000",
    ]);
    expect(selected.runtime.probes.map((probe) => probe.path)).toContain("/health");
  });

  test("selects the Spring Boot module in a multi-module Maven repo and reads server settings", () => {
    const repo = tempDir("relink-discover-maven-modules-");
    writeFiles(repo, {
      "pom.xml": `<project><modelVersion>4.0.0</modelVersion><packaging>pom</packaging><modules><module>service</module></modules></project>\n`,
      "service/pom.xml": `<project><modelVersion>4.0.0</modelVersion><artifactId>service</artifactId>
<dependencies>
  <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>
  <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-actuator</artifactId></dependency>
</dependencies></project>\n`,
      "service/src/main/resources/application.properties": "server.port=9090\nserver.servlet.context-path=/svc/\n",
      "service/src/main/java/com/acme/Application.java": `package com.acme;\nimport org.springframework.boot.autoconfigure.SpringBootApplication;\n@SpringBootApplication\npublic class Application { public static void main(String[] args) {} }\n`,
      "service/src/main/java/com/acme/DemoController.java": `package com.acme;\nimport org.springframework.web.bind.annotation.*;\n@RestController\n@RequestMapping("/api")\nclass DemoController { @GetMapping("/hello") public String hello() { return "ok"; } }\n`,
    });
    const profile = discoverRepository({ repo });
    expect(profile.selectedProject).toBe("service");
    const selected = profile.projects.find((project) => project.path === "service")!;
    expect(selected.frameworkProfile?.primary).toBe("spring-boot");
    expect(selected.runtime.port).toBe(9090);
    expect(selected.runtime.command).toContain("-Dspring-boot.run.arguments=--server.port=9090");
    expect(selected.runtime.readiness).toEqual({
      type: "http",
      path: "/svc/actuator/health",
      expectedStatus: 200,
    });
    expect(selected.runtime.probes.map((probe) => probe.path)).toEqual(
      expect.arrayContaining(["/svc/actuator/health", "/svc/api/hello"])
    );
  });

  test("classifies an unsupported mobile framework explicitly", () => {
    const repo = tempDir("relink-discover-unsupported-framework-");
    writeFiles(repo, {
      "package.json": JSON.stringify(
        {
          name: "mobile-app",
          dependencies: { "react-native": "^0.74.0" },
        },
        null,
        2
      ),
    });
    const profile = discoverRepository({ repo });
    const selected = profile.projects[0];
    expect(selected.frameworkProfile?.support).toBe("unsupported");
    expect(selected.frameworkProfile?.primary).toBe("react-native");
    expect(selected.blockers.some((blocker) => blocker.startsWith("UNSUPPORTED_FRAMEWORK"))).toBe(true);
    expect(selected.blockers.some((blocker) => blocker.startsWith("NO_RUNTIME_COMMAND"))).toBe(false);
    expect(profile.failureReasons?.some((reason) => reason.code === "UNSUPPORTED_FRAMEWORK")).toBe(true);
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
