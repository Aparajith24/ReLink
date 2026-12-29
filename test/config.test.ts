import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { ConfigError, loadConfig, loadConfigs, parseCliArgs } from "../src/core/config.js";
import { makeTempDir, removeDir, writeConfig, writeFiles } from "./helpers.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) removeDir(tempDirs.pop()!);
});

function fixture(): string {
  const root = makeTempDir("relink-config-");
  tempDirs.push(root);
  writeFiles(path.join(root, "repo"), {
    "package.json": JSON.stringify({ name: "config-fixture", version: "1.0.0" }),
  });
  return root;
}

function baseConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    repo: "repo",
    project: ".",
    ecosystem: "node",
    base: "main",
    candidate: "upgrade",
    commands: {
      install: [],
      build: ["node", "--check", "server.js"],
      test: ["node", "--test"],
    },
    runtime: {
      command: ["node", "server.js"],
      readyPath: "/health",
      startupTimeoutMs: 5000,
      probeTimeoutMs: 2000,
      env: { FEATURE_FLAG: "1" },
    },
    probes: [{ name: "health", method: "get", path: "/health" }],
    verification: { requireRuntimeProbes: true },
    outputs: {
      report: "out/report.md",
      summary: "out/summary.json",
      evidence: "out/evidence.json",
      artifactsDir: "artifacts",
    },
    ...overrides,
  };
}

describe("CLI argument parsing", () => {
  test("parses known value and boolean flags", () => {
    const cli = parseCliArgs([
      "--repo",
      "/tmp/repo",
      "--project",
      ".",
      "--base",
      "main",
      "--candidate",
      "HEAD",
      "--fail-on-regression",
      "--no-linkage",
      "--module",
      "a,b",
    ]);
    expect(cli.repo).toBe("/tmp/repo");
    expect(cli.base).toBe("main");
    expect(cli.candidate).toBe("HEAD");
    expect(cli.failOnRegression).toBe(true);
    expect(cli.noLinkage).toBe(true);
    expect(cli.module).toBe("a,b");
  });

  test("rejects unknown flags and missing values", () => {
    expect(() => parseCliArgs(["--unknown"])).toThrow(ConfigError);
    expect(() => parseCliArgs(["--base"])).toThrow(/requires a value/);
    expect(() => parseCliArgs(["--demo=yes"])).toThrow(/does not take a value/);
    expect(() => parseCliArgs(["positional"])).toThrow(/positional argument/);
  });
});

describe("explicit configuration validation", () => {
  test("loads and normalizes a config file", () => {
    const root = fixture();
    const configPath = writeConfig(path.join(root, "relink.config.json"), baseConfig());
    const config = loadConfig({ cli: { configPath } });
    expect(config.repo).toBe(path.join(root, "repo"));
    expect(config.project).toBe(".");
    expect(config.ecosystem).toBe("node");
    expect(config.base).toBe("main");
    expect(config.candidate).toBe("upgrade");
    expect(config.runtime.readyPath).toBe("/health");
    expect(config.runtime.portEnv).toBe("PORT");
    expect(config.probes[0].method).toBe("GET");
    expect(config.probes[0].source).toBe("config");
    expect(config.outputs.report).toBe(path.join(root, "out/report.md"));
    expect(config.outputs.summary).toBe(path.join(root, "out/summary.json"));
    expect(config.outputs.evidence).toBe(path.join(root, "out/evidence.json"));
    expect(config.outputs.artifactsDir).toBe(path.join(root, "artifacts"));
    expect(config.configSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(config.configSources).toContain(`file:${configPath}`);
  });

  test("requires repo, project, base and candidate unless supplied by config", () => {
    const root = fixture();
    expect(() => loadConfig({ cli: { repo: path.join(root, "repo"), project: "." }, cwd: root })).toThrow(
      /base ref is required/
    );
    expect(() =>
      loadConfig({
        cli: { repo: path.join(root, "repo"), project: ".", base: "main" },
        cwd: root,
      })
    ).toThrow(/candidate ref is required/);
  });

  test("rejects unknown fields, bad references, project traversal, shell commands and unsafe probes/env", () => {
    const root = fixture();
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ ...baseConfig(), unexpected: true }, /unknown config field/],
      [{ ...baseConfig(), base: "--evil" }, /base must not start with '-'/],
      [{ ...baseConfig(), project: "../outside" }, /must not contain '\.\.'/],
      [{ ...baseConfig(), commands: { test: ["bash", "-lc", "npm test"] } }, /shell interpreters are not allowed/],
      [{ ...baseConfig(), runtime: { command: ["node", "server.js"], env: { NODE_OPTIONS: "--require evil" } } }, /forbidden environment variable/],
      [{ ...baseConfig(), probes: [{ method: "GET", path: "health" }] }, /path must be an absolute URL path/],
      [{ ...baseConfig(), probes: [{ method: "TRACE", path: "/health" }] }, /method must be one of/],
      [{ ...baseConfig(), ecosystem: "unknown-runtime" }, /ecosystem must be/],
    ];
    for (const [index, [value, pattern]] of cases.entries()) {
      const configPath = writeConfig(path.join(root, `bad-${index}.json`), value);
      expect(() => loadConfig({ cli: { configPath } })).toThrow(pattern);
    }
  });

  test("validates semantic assertions, normalization, repeat and latency limits", () => {
    const root = fixture();
    const valid = writeConfig(path.join(root, "semantic.json"), baseConfig({
      historyDir: "history",
      probes: [
        {
          name: "account",
          method: "GET",
          path: "/api/account",
          compareBody: true,
          repeat: 3,
          maxLatencyDeltaMs: 250,
          normalize: {
            jsonPaths: ["$.requestId"],
            regex: [{ pattern: "generated-[0-9]+", replacement: "generated-X", flags: "i" }],
          },
          assertions: [
            { type: "status", equals: 200 },
            { type: "json-path", path: "$.status", equals: "ACTIVE" },
            { type: "json-path", path: "$.balance", valueType: "number" },
            { type: "json-path", path: "$['meta-data'].requestId", exists: true },
          ],
        },
      ],
    }));
    const config = loadConfig({ cli: { configPath: valid } });
    expect(config.probes[0].assertions).toHaveLength(4);
    expect(config.probes[0].repeat).toBe(3);
    expect(config.probes[0].normalize?.jsonPaths).toEqual(["$.requestId"]);
    expect(config.probes[0].maxLatencyDeltaMs).toBe(250);
    expect(config.historyDir).toBe(path.join(root, "history"));

    const invalidCases: Array<[Record<string, unknown>, RegExp]> = [
      [{ assertions: [{ type: "status", equals: 999 }] }, /equals must be an HTTP status integer/],
      [{ assertions: [{ type: "status", equals: 200, extra: true }] }, /unknown probes\[0\]\.assertions\[0\] field/],
      [{ assertions: [{ type: "json-path", path: "status", equals: "ACTIVE" }] }, /path is invalid/],
      [{ assertions: [{ type: "json-path", path: "$.status" }] }, /requires one of equals/],
      [{ assertions: [{ type: "json-path", path: "$.status", valueType: "date" }] }, /valueType must be one of/],
      [{ repeat: 0 }, /repeat must be an integer between 1 and 20/],
      [{ repeat: 21 }, /repeat must be an integer between 1 and 20/],
      [{ maxLatencyDeltaMs: -1 }, /maxLatencyDeltaMs must be between 0 and 600000/],
      [{ normalize: { jsonPaths: ["$.__proto__.x"] } }, /jsonPaths\[0\] is invalid/],
      [{ normalize: { regex: [{ pattern: "[", replacement: "" }] } }, /not a valid regular expression/],
      [{ normalize: { regex: [{ pattern: "x", flags: "g" }] } }, /flags may contain only/],
      [{ normalize: { extra: true } }, /unknown probes\[0\]\.normalize field/],
    ];
    for (const [index, [probeOverride, pattern]] of invalidCases.entries()) {
      const configPath = writeConfig(
        path.join(root, `bad-semantic-${index}.json`),
        baseConfig({ probes: [{ name: "bad", method: "GET", path: "/bad", ...probeOverride }] })
      );
      expect(() => loadConfig({ cli: { configPath } })).toThrow(pattern);
    }
  });

  test("rejects missing config version and malformed JSON with clear errors", () => {
    const root = fixture();
    const noVersion = { ...baseConfig() } as Record<string, unknown>;
    delete noVersion.version;
    const p1 = writeConfig(path.join(root, "no-version.json"), noVersion);
    expect(() => loadConfig({ cli: { configPath: p1 } })).toThrow(/config\.version is required/);
    const p2 = path.join(root, "broken.json");
    fs.writeFileSync(p2, "{ not json", "utf8");
    expect(() => loadConfig({ cli: { configPath: p2 } })).toThrow(/invalid JSON/);
  });

  test("execution defaults to Docker and allows explicit local opt-in", () => {
    const root = fixture();
    const defaultPath = writeConfig(path.join(root, "default.json"), baseConfig());
    const defaultConfig = loadConfig({ cli: { configPath: defaultPath } });
    expect(defaultConfig.execution.mode).toBe("docker");
    expect(defaultConfig.execution.image).toBe("relink-sandbox-node:0.1.0");
    expect(defaultConfig.execution.network).toBe("none");
    expect(defaultConfig.execution.readOnlyRootfs).toBe(true);

    const localConfig = loadConfig({
      cli: { configPath: defaultPath, executor: "local" },
    });
    expect(localConfig.execution.mode).toBe("local");

    const configured = loadConfig({
      cli: {
        configPath: writeConfig(path.join(root, "custom.json"), baseConfig({
          execution: {
            mode: "docker",
            network: "registry",
            cpus: 4,
            memoryMb: 4096,
            pidsLimit: 512,
            tmpfsSizeMb: 512,
            readOnlyRootfs: false,
          },
        })),
      },
    });
    expect(configured.execution).toMatchObject({
      mode: "docker",
      network: "registry",
      cpus: 4,
      memoryMb: 4096,
      pidsLimit: 512,
      tmpfsSizeMb: 512,
      readOnlyRootfs: false,
    });
  });

  test("applies CLI executor and network overrides when config omits execution", () => {
    const root = fixture();
    const configPath = writeConfig(path.join(root, "no-execution.json"), baseConfig());
    const config = loadConfig({
      cli: { configPath, executor: "docker", network: "registry" },
    });
    expect(config.execution.mode).toBe("docker");
    expect(config.execution.network).toBe("registry");
  });

  test("rejects unsafe execution settings and malformed limits", () => {
    const root = fixture();
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ execution: { mode: "host" } }, /execution\.mode must be local or docker/],
      [{ execution: { image: "node image; rm -rf /" } }, /not a valid Docker image/],
      [{ execution: { network: "host" } }, /execution\.network must be none or registry/],
      [{ execution: { cpus: 0 } }, /execution\.cpus/],
      [{ execution: { memoryMb: 64 } }, /execution\.memoryMb/],
      [{ execution: { pidsLimit: 4 } }, /execution\.pidsLimit/],
      [{ execution: { tmpfsSizeMb: 9000 } }, /execution\.tmpfsSizeMb/],
      [{ execution: { readOnlyRootfs: "yes" } }, /readOnlyRootfs.*boolean/],
      [{ execution: { mounts: ["/:/host"] } }, /unknown execution field: mounts/],
    ];
    for (const [index, [override, pattern]] of cases.entries()) {
      const configPath = writeConfig(path.join(root, `bad-exec-${index}.json`), baseConfig(override));
      expect(() => loadConfig({ cli: { configPath } })).toThrow(pattern);
    }
  });

  test("supports secret references without storing resolved values", () => {
    const root = fixture();
    const configPath = writeConfig(path.join(root, "secrets.json"), baseConfig({
      secrets: {
        API_TOKEN: { fromEnv: "HOST_API_TOKEN" },
      },
      runtime: {
        command: ["node", "server.js"],
        readyPath: "/health",
        startupTimeoutMs: 5000,
        probeTimeoutMs: 2000,
        env: { API_TOKEN: "${secret:API_TOKEN}", FLAG: "1" },
      },
      probes: [
        {
          name: "auth",
          method: "GET",
          path: "/api/me",
          headers: { Authorization: "Bearer ${secret:API_TOKEN}" },
        },
      ],
    }));
    const config = loadConfig({ cli: { configPath } });
    expect(config.secrets).toEqual({ API_TOKEN: { fromEnv: "HOST_API_TOKEN" } });
    expect(config.runtime.env.API_TOKEN).toBe("${secret:API_TOKEN}");
    expect(config.probes[0].headers?.Authorization).toBe("Bearer ${secret:API_TOKEN}");
    expect(config.configSha256).toMatch(/^[0-9a-f]{64}$/);

    const badPath = writeConfig(path.join(root, "bad-secret.json"), baseConfig({
      runtime: {
        command: ["node", "server.js"],
        env: { API_TOKEN: "${secret:MISSING}" },
      },
    }));
    expect(() => loadConfig({ cli: { configPath: badPath } })).toThrow(/undefined secret MISSING/);

    const badMap = writeConfig(path.join(root, "bad-secret-map.json"), baseConfig({
      secrets: { API_TOKEN: { fromEnv: "bad name" } },
    }));
    expect(() => loadConfig({ cli: { configPath: badMap } })).toThrow(/fromEnv must be a valid environment variable/);
  });

  test("expands multi-service configs with per-service outputs and settings", () => {
    const root = fixture();
    fs.mkdirSync(path.join(root, "repo", "api"));
    fs.writeFileSync(path.join(root, "repo", "api", "requirements.txt"), "requests==2.32.0\n");
    fs.mkdirSync(path.join(root, "repo", "web"));
    fs.writeFileSync(path.join(root, "repo", "web", "package.json"), JSON.stringify({ name: "web" }));
    const configPath = writeConfig(path.join(root, "mono.json"), {
      version: 1,
      repo: "repo",
      base: "main",
      candidate: "upgrade",
      execution: { mode: "local" },
      outputs: { report: "out/report.md", summary: "out/summary.json", evidence: "out/evidence.json", artifactsDir: "out/artifacts" },
      services: [
        {
          name: "api",
          project: "api",
          ecosystem: "python",
          commands: { install: [], test: ["python3", "-m", "unittest", "discover"] },
          runtime: { command: ["python3", "app.py"], readyPath: "/health" },
          probes: [{ name: "health", method: "GET", path: "/health" }],
        },
        {
          name: "web",
          project: "web",
          ecosystem: "node",
          commands: { install: [], test: ["node", "--test"] },
          runtime: { command: ["node", "server.js"], readyPath: "/health", port: 4100 },
        },
      ],
    });
    const configs = loadConfigs({ cli: { configPath }, cwd: root });
    expect(configs).toHaveLength(2);
    expect(configs.map((c) => c.serviceName)).toEqual(["api", "web"]);
    expect(configs[0].ecosystem).toBe("python");
    expect(configs[1].runtime.port).toBe(4100);
    expect(configs[0].outputs.report).toBe(path.join(root, "out", "report.api.md"));
    expect(configs[1].outputs.evidence).toBe(path.join(root, "out", "evidence.web.json"));
    expect(configs[0].outputs.artifactsDir).toBe(path.join(root, "out", "artifacts", "api"));
    expect(configs[0].execution.mode).toBe("local");
    expect(() =>
      loadConfigs({ cli: { configPath, project: "api" }, cwd: root })
    ).toThrow(/--project cannot be overridden/);
  });

  test("validates typed runtime.data migration and seed commands", () => {
    const root = fixture();
    const configPath = writeConfig(path.join(root, "runtime-data.json"), baseConfig({
      runtime: {
        command: ["node", "server.js"],
        readyPath: "/health",
        data: {
          reset: "per-ref",
          migrate: [["node", "scripts/migrate.js"]],
          seed: [["node", "scripts/seed.js"]],
        },
      },
    }));
    const config = loadConfig({ cli: { configPath }, cwd: root });
    expect(config.runtime.data).toEqual({
      reset: "per-ref",
      migrate: [["node", "scripts/migrate.js"]],
      seed: [["node", "scripts/seed.js"]],
    });

    const defaultReset = writeConfig(path.join(root, "runtime-data-default-reset.json"), baseConfig({
      runtime: {
        command: ["node", "server.js"],
        readyPath: "/health",
        data: { migrate: [["node", "scripts/migrate.js"]] },
      },
    }));
    expect(loadConfig({ cli: { configPath: defaultReset }, cwd: root }).runtime.data).toEqual({
      reset: "per-ref",
      migrate: [["node", "scripts/migrate.js"]],
    });

    const sharedReset = writeConfig(path.join(root, "runtime-data-shared.json"), baseConfig({
      runtime: {
        command: ["node", "server.js"],
        readyPath: "/health",
        data: { reset: "shared", migrate: [["node", "scripts/migrate.js"]], seed: [["node", "scripts/seed.js"]] },
      },
    }));
    expect(loadConfig({ cli: { configPath: sharedReset }, cwd: root }).runtime.data).toEqual({
      reset: "shared",
      migrate: [["node", "scripts/migrate.js"]],
      seed: [["node", "scripts/seed.js"]],
    });

    const emptyData = writeConfig(path.join(root, "runtime-data-empty.json"), baseConfig({
      runtime: {
        command: ["node", "server.js"],
        readyPath: "/health",
        data: { reset: "per-ref" },
      },
    }));
    expect(() => loadConfig({ cli: { configPath: emptyData }, cwd: root })).toThrow(/at least one migrate or seed command/);

    const shellData = writeConfig(path.join(root, "runtime-data-shell.json"), baseConfig({
      runtime: {
        command: ["node", "server.js"],
        readyPath: "/health",
        data: { migrate: [["sh", "-c", "echo migrate"]] },
      },
    }));
    expect(() => loadConfig({ cli: { configPath: shellData }, cwd: root })).toThrow(/shell interpreters are not allowed/);
  });

  test("validates auth fixtures, probe auth references and external services", () => {
    const root = fixture();
    const configPath = writeConfig(path.join(root, "auth-config.json"), baseConfig({
      auth: {
        default: {
          login: {
            path: "/api/login",
            headers: { "content-type": "application/json" },
            body: '{"email":"test@example.com","password":"${secret:TEST_USER_PASSWORD}"}',
            tokenPath: "$.token",
          },
        },
      },
      secrets: { TEST_USER_PASSWORD: { fromEnv: "RELINK_TEST_PASSWORD" } },
      probes: [{ name: "me", method: "GET", path: "/api/me", auth: "default" }],
      externalServices: [
        { name: "stripe", requiredEnv: ["STRIPE_API_KEY"], mode: "user-required" },
      ],
    }));
    const config = loadConfig({ cli: { configPath }, cwd: root });
    expect(config.auth?.default.login).toEqual({
      method: "POST",
      path: "/api/login",
      headers: { "content-type": "application/json" },
      body: '{"email":"test@example.com","password":"${secret:TEST_USER_PASSWORD}"}',
      tokenPath: "$.token",
      header: "Authorization",
      scheme: "Bearer",
    });
    expect(config.probes[0].auth).toBe("default");
    expect(config.externalServices).toEqual([
      { name: "stripe", requiredEnv: ["STRIPE_API_KEY"], mode: "user-required" },
    ]);

    const missingFixture = writeConfig(path.join(root, "auth-missing.json"), baseConfig({
      probes: [{ name: "me", method: "GET", path: "/api/me", auth: "missing" }],
    }));
    expect(() => loadConfig({ cli: { configPath: missingFixture }, cwd: root })).toThrow(
      /references undefined auth fixture missing/
    );

    const missingSecret = writeConfig(path.join(root, "auth-missing-secret.json"), baseConfig({
      auth: { default: { login: { path: "/api/login", body: "${secret:NOT_DEFINED}", tokenPath: "$.token" } } },
      probes: [{ name: "me", method: "GET", path: "/api/me", auth: "default" }],
    }));
    expect(() => loadConfig({ cli: { configPath: missingSecret }, cwd: root })).toThrow(
      /references undefined secret NOT_DEFINED/
    );

    const badTokenPath = writeConfig(path.join(root, "auth-bad-token.json"), baseConfig({
      auth: { default: { login: { path: "/api/login", tokenPath: "token" } } },
    }));
    expect(() => loadConfig({ cli: { configPath: badTokenPath }, cwd: root })).toThrow(/tokenPath is invalid/);

    const badExternal = writeConfig(path.join(root, "external-bad-mode.json"), baseConfig({
      externalServices: [{ name: "stripe", requiredEnv: ["STRIPE_API_KEY"], mode: "auto" }],
    }));
    expect(() => loadConfig({ cli: { configPath: badExternal }, cwd: root })).toThrow(
      /mode must be user-required, mock or disabled/
    );
  });

  test("validates runtime.preStart migration and seed commands", () => {
    const root = fixture();
    const configPath = writeConfig(path.join(root, "runtime-pre-start.json"), baseConfig({
      runtime: {
        command: ["node", "server.js"],
        readyPath: "/health",
        preStart: [
          ["node", "scripts/migrate.js"],
          ["node", "scripts/seed.js"],
        ],
      },
    }));
    const config = loadConfig({ cli: { configPath }, cwd: root });
    expect(config.runtime.preStart).toEqual([
      ["node", "scripts/migrate.js"],
      ["node", "scripts/seed.js"],
    ]);

    const shellPath = writeConfig(path.join(root, "runtime-pre-start-shell.json"), baseConfig({
      runtime: {
        command: ["node", "server.js"],
        readyPath: "/health",
        preStart: [["sh", "-c", "echo migrate"]],
      },
    }));
    expect(() => loadConfig({ cli: { configPath: shellPath }, cwd: root })).toThrow(/shell interpreters are not allowed/);
  });

  test("CLI flags override config values", () => {
    const root = fixture();
    const configPath = writeConfig(path.join(root, "relink.config.json"), baseConfig());
    const config = loadConfig({
      cli: {
        configPath,
        candidate: "another",
        out: "custom.md",
        json: "custom.json",
        evidence: "custom-evidence.json",
      },
      cwd: root,
    });
    expect(config.candidate).toBe("another");
    expect(config.outputs.report).toBe(path.join(root, "custom.md"));
    expect(config.outputs.summary).toBe(path.join(root, "custom.json"));
    expect(config.outputs.evidence).toBe(path.join(root, "custom-evidence.json"));
  });
});
