import crypto from "node:crypto";
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  createGitHubAppJwt,
  detectDependencyUpdateSources,
  GitHubAppError,
  GitHubRestClient,
  handleGitHubWebhook,
  parseGitHubWebhookEvent,
  readGitHubAppCredentialsFromEnv,
  requestGitHubInstallationToken,
  resolveGitHubTokenFromEnv,
  signGitHubWebhookPayload,
  verifyGitHubWebhookSignature,
} from "../src/core/github-app.js";
import { makeTempDir, removeDir } from "./helpers.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) removeDir(tempDirs.pop()!);
});

const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function mockFetch(
  handler: (call: FetchCall) => Response | Promise<Response>
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const call: FetchCall = {
      url,
      method: (init?.method ?? "GET").toUpperCase(),
      headers: (init?.headers ?? {}) as Record<string, string>,
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    };
    return handler(call);
  }) as unknown as typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function prPayload(overrides: {
  headRef?: string;
  title?: string;
  body?: string;
  labels?: string[];
} = {}): Record<string, unknown> {
  return {
    action: "opened",
    number: 7,
    installation: { id: 12345 },
    repository: {
      full_name: "octo/app",
      clone_url: "https://github.com/octo/app.git",
    },
    pull_request: {
      number: 7,
      title: overrides.title ?? "Fix a typo",
      body: overrides.body ?? "Small docs fix",
      state: "open",
      draft: false,
      user: { login: "dev" },
      labels: (overrides.labels ?? []).map((name) => ({ name })),
      head: {
        sha: "headsha123",
        ref: overrides.headRef ?? "feature/typo",
        repo: { full_name: "octo/app" },
      },
      base: {
        sha: "basesha456",
        ref: "main",
        repo: { full_name: "octo/app" },
      },
    },
  };
}

function dependabotAlert(): Record<string, unknown> {
  return {
    dependency: {
      package: { ecosystem: "npm", name: "lodash" },
      manifest_path: "package-lock.json",
    },
    security_advisory: {
      ghsa_id: "GHSA-1111-2222-3333",
      cve_id: "CVE-2024-4444",
      summary: "Prototype pollution in lodash",
      severity: "high",
    },
    security_vulnerability: {
      package: { ecosystem: "npm", name: "lodash" },
      vulnerable_version_range: "< 4.17.21",
      first_patched_version: { identifier: "4.17.21" },
    },
  };
}

describe("GitHub App JWT and signatures", () => {
  test("creates a verifiable RS256 App JWT with expected claims", () => {
    const now = 1_800_000_000;
    const jwt = createGitHubAppJwt({
      appId: "98765",
      privateKeyPem: privateKey,
      nowSeconds: now,
    });
    const [headerPart, payloadPart, signaturePart] = jwt.split(".");
    expect(headerPart && payloadPart && signaturePart).toBeTruthy();
    const header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
    expect(header).toEqual({ alg: "RS256", typ: "JWT" });
    expect(payload).toEqual({ iat: now - 60, exp: now + 540, iss: "98765" });
    const valid = crypto
      .createVerify("RSA-SHA256")
      .update(`${headerPart}.${payloadPart}`)
      .verify(publicKey, Buffer.from(signaturePart, "base64url"));
    expect(valid).toBe(true);
  });

  test("rejects invalid private keys", () => {
    expect(() => createGitHubAppJwt({ appId: "1", privateKeyPem: "not-a-pem" })).toThrow(
      GitHubAppError
    );
  });

  test("verifies and rejects GitHub webhook signatures", () => {
    const payload = JSON.stringify({ hello: "world" });
    const secret = "webhook-secret";
    const signature = signGitHubWebhookPayload(secret, payload);
    expect(verifyGitHubWebhookSignature({ secret, payload, signature })).toBe(true);
    expect(
      verifyGitHubWebhookSignature({ secret: "other", payload, signature })
    ).toBe(false);
    expect(
      verifyGitHubWebhookSignature({
        secret,
        payload: payload + " ",
        signature,
      })
    ).toBe(false);
    expect(
      verifyGitHubWebhookSignature({ secret, payload, signature: "sha256=nothex" })
    ).toBe(false);
    expect(
      verifyGitHubWebhookSignature({ secret, payload, signature: undefined })
    ).toBe(false);
  });
});

describe("GitHub App credentials and tokens", () => {
  test("requests an installation token with the App JWT", async () => {
    const calls: FetchCall[] = [];
    const token = await requestGitHubInstallationToken({
      appId: "98765",
      privateKeyPem: privateKey,
      installationId: 12345,
      fetchImpl: mockFetch((call) => {
        calls.push(call);
        return jsonResponse(
          { token: "ghs_test_token", expires_at: "2030-01-01T00:00:00Z" },
          201
        );
      }),
    });
    expect(token).toEqual({
      token: "ghs_test_token",
      expiresAt: "2030-01-01T00:00:00Z",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: "https://api.github.com/app/installations/12345/access_tokens",
      method: "POST",
      body: "{}",
    });
    expect(calls[0].headers.Authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  });

  test("throws on token request failure without leaking the jwt", async () => {
    await expect(
      requestGitHubInstallationToken({
        appId: "98765",
        privateKeyPem: privateKey,
        installationId: 12345,
        fetchImpl: mockFetch(() => new Response("forbidden", { status: 403 })),
      })
    ).rejects.toThrow(/HTTP 403/);
  });

  test("reads credentials from env, including a key file", () => {
    const root = makeTempDir("relink-gh-app-");
    tempDirs.push(root);
    const keyPath = path.join(root, "app.pem");
    fs.writeFileSync(keyPath, privateKey, "utf8");
    expect(
      readGitHubAppCredentialsFromEnv({
        GITHUB_APP_ID: "1",
        GITHUB_APP_PRIVATE_KEY_PATH: keyPath,
        GITHUB_APP_INSTALLATION_ID: "42",
      })
    ).toMatchObject({ appId: "1", installationId: 42 });
    expect(() => readGitHubAppCredentialsFromEnv({ GITHUB_APP_ID: "1" })).toThrow(
      /PRIVATE_KEY/
    );
    expect(() =>
      readGitHubAppCredentialsFromEnv({
        GITHUB_APP_ID: "1",
        GITHUB_APP_PRIVATE_KEY: privateKey,
        GITHUB_APP_INSTALLATION_ID: "abc",
      })
    ).toThrow(/INSTALLATION_ID/);
    expect(readGitHubAppCredentialsFromEnv({})).toBeUndefined();
  });

  test("resolves direct tokens or exchanges App credentials", async () => {
    expect(await resolveGitHubTokenFromEnv({ GITHUB_TOKEN: "ghp_direct" })).toEqual({
      token: "ghp_direct",
      source: "env",
    });
    const appAuth = await resolveGitHubTokenFromEnv(
      {
        GITHUB_APP_ID: "1",
        GITHUB_APP_PRIVATE_KEY: privateKey,
        GITHUB_APP_INSTALLATION_ID: "2",
      },
      {
        fetchImpl: mockFetch(() => jsonResponse({ token: "ghs_app", expires_at: "2030" }, 201)),
      }
    );
    expect(appAuth).toEqual({ token: "ghs_app", source: "github-app" });
    await expect(resolveGitHubTokenFromEnv({})).rejects.toThrow(/no GitHub credentials/);
  });
});

describe("GitHub REST client", () => {
  test("lists and normalizes Dependabot alerts", async () => {
    let seenUrl = "";
    const client = new GitHubRestClient({
      token: "tok",
      fetchImpl: mockFetch((call) => {
        seenUrl = call.url;
        return jsonResponse([dependabotAlert()]);
      }),
    });
    const findings = await client.listDependabotAlerts("octo/app", { state: "open", perPage: 50 });
    expect(seenUrl).toBe(
      "https://api.github.com/repos/octo/app/dependabot/alerts?state=open&per_page=50"
    );
    expect(findings[0]).toMatchObject({
      source: "dependabot",
      packageName: "lodash",
      fixedVersion: "4.17.21",
    });
  });

  test("rejects invalid repo names before calling the API", async () => {
    let called = false;
    const client = new GitHubRestClient({
      token: "tok",
      fetchImpl: mockFetch(() => {
        called = true;
        return jsonResponse([]);
      }),
    });
    await expect(client.listDependabotAlerts("../etc/passwd")).rejects.toThrow(/invalid GitHub repository/);
    expect(called).toBe(false);
  });

  test("creates and updates check runs", async () => {
    const calls: FetchCall[] = [];
    const client = new GitHubRestClient({
      token: "tok",
      fetchImpl: mockFetch((call) => {
        calls.push(call);
        if (call.method === "POST") return jsonResponse({ id: 42, html_url: "https://gh/check/42" }, 201);
        return jsonResponse({ id: 42 });
      }),
    });
    const created = await client.createCheckRun("octo/app", {
      name: "relink",
      headSha: "abc123",
      status: "completed",
      conclusion: "failure",
      title: "Regression detected",
      summary: "POST /x returned 500",
    });
    expect(created).toEqual({ id: 42, htmlUrl: "https://gh/check/42" });
    const postBody = JSON.parse(calls[0].body ?? "{}");
    expect(postBody).toMatchObject({
      name: "relink",
      head_sha: "abc123",
      conclusion: "failure",
      output: { title: "Regression detected", summary: "POST /x returned 500" },
    });
    await client.updateCheckRun("octo/app", 42, {
      status: "completed",
      conclusion: "success",
      title: "Verified",
      summary: "ok",
    });
    expect(calls[1].method).toBe("PATCH");
    expect(calls[1].url).toBe("https://api.github.com/repos/octo/app/check-runs/42");
  });

  test("updates an existing marker comment or creates a new one", async () => {
    const updatedCalls: FetchCall[] = [];
    const updater = new GitHubRestClient({
      token: "tok",
      fetchImpl: mockFetch((call) => {
        updatedCalls.push(call);
        if (call.method === "GET") {
          return jsonResponse([
            { id: 99, body: "<!-- relink-report -->\nold" },
            { id: 100, body: "unrelated" },
          ]);
        }
        return jsonResponse({ id: 99, body: "new" });
      }),
    });
    const updated = await updater.upsertPullRequestComment("octo/app", 7, "new");
    expect(updated).toEqual({ id: 99, action: "updated" });
    expect(updatedCalls[1]).toMatchObject({
      method: "PATCH",
      url: "https://api.github.com/repos/octo/app/issues/comments/99",
    });

    const newCalls: FetchCall[] = [];
    const creator = new GitHubRestClient({
      token: "tok",
      fetchImpl: mockFetch((call) => {
        newCalls.push(call);
        if (call.method === "GET") return jsonResponse([]);
        return jsonResponse({ id: 123 }, 201);
      }),
    });
    const created = await creator.upsertPullRequestComment("octo/app", 7, "brand new");
    expect(created).toEqual({ id: 123, action: "created" });
    expect(newCalls[1].method).toBe("POST");
    expect(newCalls[1].url).toBe("https://api.github.com/repos/octo/app/issues/7/comments");
  });
});

describe("GitHub webhook events", () => {
  test("identifies dependency-upgrade PRs and update sources", () => {
    expect(
      detectDependencyUpdateSources({
        headRef: "dependabot/npm_and_yarn/lodash-4.17.21",
        title: "Bump lodash from 4.17.20 to 4.17.21",
      })
    ).toEqual(["dependabot", "dependency-pr"]);
    expect(
      detectDependencyUpdateSources({
        headRef: "renovate/express-4.x",
        title: "chore(deps): update dependency express to v4.19.2",
      })
    ).toEqual(["renovate", "dependency-pr"]);
    expect(
      detectDependencyUpdateSources({ headRef: "feature/typo", title: "Fix a typo" })
    ).toEqual([]);
  });

  test("normalizes pull_request webhook payloads", () => {
    const event = parseGitHubWebhookEvent({
      event: "pull_request",
      payload: prPayload({
        headRef: "dependabot/npm_and_yarn/lodash-4.17.21",
        title: "Bump lodash from 4.17.20 to 4.17.21",
      }),
    });
    expect(event).toMatchObject({
      kind: "pull_request",
      action: "opened",
      repository: "octo/app",
      cloneUrl: "https://github.com/octo/app.git",
      installationId: 12345,
      pullRequest: {
        number: 7,
        headSha: "headsha123",
        baseSha: "basesha456",
        headRef: "dependabot/npm_and_yarn/lodash-4.17.21",
        baseRef: "main",
        author: "dev",
        isDependencyUpgrade: true,
      },
    });
    if (event.kind === "pull_request") {
      expect(event.pullRequest.updateSources).toContain("dependabot");
    }
  });

  test("normalizes dependabot_alert and legacy vulnerability alert events", () => {
    const alertEvent = parseGitHubWebhookEvent({
      event: "dependabot_alert",
      payload: {
        action: "created",
        repository: { full_name: "octo/app" },
        installation: { id: 9 },
        alert: dependabotAlert(),
      },
    });
    expect(alertEvent).toMatchObject({
      kind: "dependabot_alert",
      action: "created",
      repository: "octo/app",
      installationId: 9,
    });
    if (alertEvent.kind === "dependabot_alert") {
      expect(alertEvent.findings[0]).toMatchObject({
        packageName: "lodash",
        advisoryIds: ["GHSA-1111-2222-3333", "CVE-2024-4444"],
      });
    }

    const legacy = parseGitHubWebhookEvent({
      event: "repository_vulnerability_alert",
      payload: {
        action: "create",
        repository: { full_name: "octo/app" },
        alert: {
          affected_package_name: "openssl",
          affected_range: "<1.1.1",
          fixed_in: "1.1.1",
          external_identifier: "GHSA-legacy",
          severity: "moderate",
          summary: "Legacy advisory",
        },
      },
    });
    expect(legacy).toMatchObject({
      kind: "dependabot_alert",
      repository: "octo/app",
      findings: [
        {
          source: "dependabot",
          packageName: "openssl",
          fixedVersion: "1.1.1",
          severity: "medium",
          advisoryIds: ["GHSA-legacy"],
        },
      ],
    });
  });

  test("ignores ping and unknown events", () => {
    expect(parseGitHubWebhookEvent({ event: "ping", payload: {} })).toEqual({
      kind: "ignored",
      event: "ping",
      reason: "ping",
    });
    expect(
      parseGitHubWebhookEvent({ event: "push", payload: { ref: "refs/heads/main" } })
    ).toEqual({ kind: "ignored", event: "push", reason: "unsupported event" });
  });

  test("verifies webhook signatures before parsing", () => {
    const payloadRaw = JSON.stringify(prPayload());
    const secret = "s3cr3t";
    const signature = signGitHubWebhookPayload(secret, payloadRaw);
    const event = handleGitHubWebhook({
      event: "pull_request",
      payloadRaw,
      signature,
      secret,
    });
    expect(event.kind).toBe("pull_request");
    expect(() =>
      handleGitHubWebhook({ event: "pull_request", payloadRaw, signature, secret: "wrong" })
    ).toThrow(/invalid or missing GitHub webhook signature/);
    expect(() =>
      handleGitHubWebhook({ event: "pull_request", payloadRaw, signature, secret: "" })
    ).toThrow(/secret is required/);
    expect(() =>
      handleGitHubWebhook({ event: "pull_request", payloadRaw: "{bad", signature: "sha256=0", secret })
    ).toThrow(/invalid or missing/);
  });
});
