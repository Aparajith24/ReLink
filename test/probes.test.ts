import { afterEach, describe, expect, test } from "bun:test";
import { makeTempDir, removeDir, writeFiles } from "./helpers.js";
import { deriveNodeProbes, derivePythonProbes } from "../src/adapters/probes.js";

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
});

