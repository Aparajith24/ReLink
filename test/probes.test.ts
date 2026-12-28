import { afterEach, describe, expect, test } from "bun:test";
import { makeTempDir, removeDir, writeFiles } from "./helpers.js";
import { deriveNodeProbes, derivePythonProbes } from "../src/adapters/probes.js";
import {
  evaluateProbeAssertions,
  normalizeResponseBody,
  parseJsonPath,
  summarizeLatency,
} from "../src/core/assertions.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) removeDir(tempDirs.pop()!);
});

describe("deterministic probe derivation", () => {
  test("Node derivation keeps configured probes, only derives safe GET/HEAD, and skips templates", () => {
    const root = makeTempDir("relink-node-probes-");
    tempDirs.push(root);
    writeFiles(root, {
      "src/server.ts": `app.get("/api/items", handler);
app.post("/api/submit", handler);
app.get("/api/items/:id", handler);
`,
      "test/service.test.ts": `request(app).get("/api/from-test");
fetch("/api/health");
axios.post("/api/ignored-post");
`,
    });
    const configured = [
      {
        name: "health",
        method: "GET" as const,
        path: "/api/health",
        compareBody: false,
        source: "config",
      },
    ];
    const probes = deriveNodeProbes(root, configured);
    const keys = probes.map((probe) => `${probe.method} ${probe.path}`);
    expect(keys).toContain("GET /api/health");
    expect(keys).toContain("GET /api/items");
    expect(keys).toContain("GET /api/from-test");
    expect(keys).not.toContain("POST /api/submit");
    expect(keys).not.toContain("POST /api/ignored-post");
    expect(probes.some((probe) => probe.path.includes(":id"))).toBe(false);
    expect(probes.find((probe) => probe.path === "/api/health")?.source).toBe("config");
    expect(probes.find((probe) => probe.path === "/api/items")?.source).toBe(
      "derived:source:src/server.ts"
    );
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("Python derivation extracts GET routes/tests and skips POST-only declarations", () => {
    const root = makeTempDir("relink-python-probes-");
    tempDirs.push(root);
    writeFiles(root, {
      "app.py": `@app.get("/api/items")
def items(): ...
@app.post("/api/submit")
def submit(): ...
@app.route("/api/templated/<id>")
def templated(id): ...
`,
      "tests/test_api.py": `client.get("/api/from-test")
client.post("/api/ignored-post")
`,
    });
    const probes = derivePythonProbes(root, []);
    const keys = probes.map((probe) => `${probe.method} ${probe.path}`);
    expect(keys).toContain("GET /api/items");
    expect(keys).toContain("GET /api/from-test");
    expect(probes.some((probe) => probe.path.includes("<"))).toBe(false);
    expect(keys).not.toContain("POST /api/submit");
    expect(keys).not.toContain("POST /api/ignored-post");
    expect(keys.every((key) => key.startsWith("GET ") || key.startsWith("HEAD "))).toBe(true);
    expect(probes.find((probe) => probe.path === "/api/from-test")?.source).toContain(
      "derived:test:tests/test_api.py"
    );
  });
});

describe("semantic probe assertions", () => {
  const baseProbe = {
    name: "account",
    method: "GET" as const,
    path: "/account",
    compareBody: false,
    source: "config",
  };

  test("evaluates status and JSON-path assertions", () => {
    const probe = {
      ...baseProbe,
      assertions: [
        { type: "status" as const, equals: 200 },
        { type: "json-path" as const, path: "$.status", equals: "ACTIVE" },
        { type: "json-path" as const, path: "$.balance", valueType: "number" as const },
        { type: "json-path" as const, path: "$.items[0].id", exists: true },
      ],
    };
    const body = JSON.stringify({
      status: "ACTIVE",
      balance: 42.5,
      items: [{ id: "acct-1" }],
    });
    const passed = evaluateProbeAssertions(probe, 200, body);
    expect(passed.passed).toBe(true);
    expect(passed.results).toHaveLength(4);
    expect(passed.results.every((result) => result.passed)).toBe(true);

    const failed = evaluateProbeAssertions(
      probe,
      200,
      JSON.stringify({ status: "FROZEN", balance: "42", items: [] })
    );
    expect(failed.passed).toBe(false);
    expect(failed.failureReason).toContain("ACTIVE");
    expect(failed.results.filter((result) => !result.passed).length).toBe(3);
  });

  test("handles missing paths, invalid JSON, exists=false, and legacy status fallback", () => {
    const probe = {
      ...baseProbe,
      assertions: [
        { type: "json-path" as const, path: "$.missing", exists: false },
        { type: "json-path" as const, path: "$.status", equals: "ACTIVE" },
      ],
    };
    const result = evaluateProbeAssertions(probe, 200, JSON.stringify({ status: "ACTIVE" }));
    expect(result.passed).toBe(true);
    const invalid = evaluateProbeAssertions(probe, 200, "not json");
    expect(invalid.passed).toBe(false);
    expect(invalid.failureReason).toContain("not valid JSON");
    const legacy = evaluateProbeAssertions(baseProbe, 500, "");
    expect(legacy.passed).toBe(false);
    expect(legacy.results[0].message).toContain("HTTP status < 400");
  });

  test("normalizes dynamic JSON paths and regexes before body comparison", () => {
    const normalize = {
      jsonPaths: ["$.requestId", "$.nested.timestamp"],
      regex: [{ pattern: "generated-[0-9]+", replacement: "generated-X" }],
    };
    const first = JSON.stringify({
      requestId: "req-1",
      status: "ACTIVE",
      nested: { b: 2, a: 1, timestamp: 123 },
      note: "generated-99",
    });
    const second = JSON.stringify({
      status: "ACTIVE",
      nested: { a: 1, b: 2, timestamp: 999 },
      note: "generated-7",
      requestId: "req-2",
    });
    expect(normalizeResponseBody(first, normalize)).toBe(
      normalizeResponseBody(second, normalize)
    );
    expect(parseJsonPath("$['a-b'].items[0].id")).toEqual(["a-b", "items", 0, "id"]);
    expect(() => parseJsonPath("$.__proto__.x")).toThrow(/forbidden property/);
  });

  test("summarizes latency distributions", () => {
    const stats = summarizeLatency([40, 10, 30, 20, 50]);
    expect(stats.samples).toBe(5);
    expect(stats.minMs).toBe(10);
    expect(stats.maxMs).toBe(50);
    expect(stats.medianMs).toBe(30);
    expect(stats.meanMs).toBe(30);
    expect(stats.p95Ms).toBe(50);
  });
});

describe("framework and OpenAPI probe derivation", () => {
  test("derives Node probes from OpenAPI, Nest decorators and Next route handlers", () => {
    const root = makeTempDir("relink-node-framework-probes-");
    tempDirs.push(root);
    writeFiles(root, {
      "openapi.json": JSON.stringify({
        openapi: "3.0.0",
        paths: {
          "/api/items": { get: {}, post: {} },
          "/api/orders/{id}": { get: {} },
        },
      }),
      "src/orders.controller.ts": `@Controller("orders")\nclass Orders { @Get("/api/orders") list() {} @Head("/api/orders-head") head() {} }`,
      "app/api/status/route.ts": `export async function GET() { return new Response("ok"); }`,
      "openapi.yaml": `openapi: 3.0.0\npaths:\n  /api/yaml-items:\n    get:\n      responses: {}\n`,
    });
    const probes = deriveNodeProbes(root, []);
    const keys = probes.map((probe) => `${probe.method} ${probe.path}`);
    expect(keys).toContain("GET /api/items");
    expect(keys).toContain("GET /api/orders");
    expect(keys).toContain("HEAD /api/orders-head");
    expect(keys).toContain("GET /api/status");
    expect(keys).toContain("GET /api/yaml-items");
    expect(keys).not.toContain("POST /api/items");
    expect(probes.some((probe) => probe.path.includes("{"))).toBe(false);
  });

  test("derives FastAPI router prefixes and skips Flask routes requiring authentication", () => {
    const root = makeTempDir("relink-python-prefix-probes-");
    tempDirs.push(root);
    writeFiles(root, {
      "app/api/ping.py": `from fastapi import APIRouter\nrouter = APIRouter()\n@router.get("/ping")\ndef ping(): return {"ok": True}\n`,
      "app/api/notes.py": `from fastapi import APIRouter\nrouter = APIRouter()\n@router.get("/")\ndef notes(): return []\n`,
      "app/main.py": `from fastapi import FastAPI\nfrom app.api import ping, notes\napp = FastAPI()\napp.include_router(ping.router)\napp.include_router(notes.router, prefix="/notes")\n`,
      "app/auth/__init__.py": `from flask import Blueprint\nbp = Blueprint("auth", __name__)\n`,
      "app/auth/routes.py": `from app.auth import bp\n@bp.route("/login")\ndef login(): return "ok"\n@bp.route("/private")\n@login_required\ndef private(): return "secret"\n`,
      "app/__init__.py": `def create_app():\n    from app.auth import bp as auth_bp\n    app.register_blueprint(auth_bp, url_prefix="/auth")\n`,
    });
    const probes = derivePythonProbes(root, []);
    const keys = probes.map((probe) => `${probe.method} ${probe.path}`);
    expect(keys).toContain("GET /ping");
    expect(keys).toContain("GET /notes/");
    expect(keys).not.toContain("GET /notes/ping");
    expect(keys).toContain("GET /auth/login");
    expect(keys).not.toContain("GET /auth/private");
  });

  test("derives Python probes from Flask methods, Django paths and OpenAPI", () => {
    const root = makeTempDir("relink-python-framework-probes-");
    tempDirs.push(root);
    writeFiles(root, {
      "app.py": `from flask import Flask\napp = Flask(__name__)\n@app.route("/flask-get", methods=["GET"])\ndef a(): pass\n@app.route("/flask-post", methods=["POST"])\ndef b(): pass\n`,
      "urls.py": `urlpatterns = [path("django/items/", views.items), re_path(r"^django/<id>/$", views.item)]\n`,
      "openapi.json": JSON.stringify({ openapi: "3.0.0", paths: { "/py-openapi": { head: {} } } }),
    });
    const probes = derivePythonProbes(root, []);
    const keys = probes.map((probe) => `${probe.method} ${probe.path}`);
    expect(keys).toContain("GET /flask-get");
    expect(keys).toContain("GET /django/items/");
    expect(keys).toContain("HEAD /py-openapi");
    expect(keys).not.toContain("POST /flask-post");
    expect(probes.some((probe) => probe.path.includes("<"))).toBe(false);
  });

  test("composes mounted Node routers, Nest controller prefixes and Fastify route objects", () => {
    const root = makeTempDir("relink-node-mounted-probes-");
    tempDirs.push(root);
    writeFiles(root, {
      "server.js": `import itemsRouter from "./routes/items";\napp.use("/api", itemsRouter);\napp.get("/health", handler);\n`,
      "routes/items.js": `router.get("/items", handler);\nrouter.post("/items", handler);\n`,
      "orders.controller.ts": `@Controller("orders")\nclass Orders { @Get("list") list() {} @Head("/api/orders-head") head() {} }\n`,
      "fastify-server.ts": `fastify.route({ method: "GET", url: "/fastify-items" });\n`,
    });
    const probes = deriveNodeProbes(root, []);
    const keys = probes.map((probe) => `${probe.method} ${probe.path}`);
    expect(keys).toContain("GET /api/items");
    expect(keys).toContain("GET /health");
    expect(keys).toContain("GET /orders/list");
    expect(keys).toContain("HEAD /api/orders-head");
    expect(keys).toContain("GET /fastify-items");
    expect(keys).not.toContain("GET /items");
    expect(keys).not.toContain("POST /items");
  });

  test("resolves Django include prefixes for Python probes", () => {
    const root = makeTempDir("relink-django-include-probes-");
    tempDirs.push(root);
    writeFiles(root, {
      "project/urls.py": `urlpatterns = [path("api/", include("app.urls"))]\n`,
      "app/urls.py": `urlpatterns = [path("items/", views.items), path("item/<int:pk>/", views.item)]\n`,
    });
    const probes = derivePythonProbes(root, []);
    const keys = probes.map((probe) => `${probe.method} ${probe.path}`);
    expect(keys).toContain("GET /api/items/");
    expect(keys).not.toContain("GET /api/item/<int:pk>/");
  });
});

