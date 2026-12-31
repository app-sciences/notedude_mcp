import { createHash } from "node:crypto";

import { request, serve } from "../helpers/http.js";
import { describe, expect, it, vi } from "vitest";

import { createApp } from "../../src/app.js";
import { runSmoke } from "../../src/smoke.js";
import { AccountDataService } from "../../src/application/account-data-service.js";
import { NoteDeletionService } from "../../src/application/note-deletion.js";
import { FirestoreNoteDeletionStore } from "../../src/adapters/firestore-note-deletion.js";
import { FakeFirestore } from "../helpers/fake-firestore.js";
import { NoteDudeService } from "../../src/application/notedude-service.js";
import { OAuthService } from "../../src/oauth/service.js";
import { RateLimiter } from "../../src/rate-limit.js";
import { createNoteDudeMcpServer } from "../../src/mcp/server.js";
import {
  FakeAccountDataStore,
  FakeIdentityVerifier,
  FakeOAuthStore,
  FakeRateLimitStore,
} from "../helpers/fake-oauth.js";
import {
  FakeAiProcessor,
  FakeEntitlements,
  FakeAudioSourceStore,
  FakeNoteRepository,
} from "../helpers/fakes.js";

const BASE = "https://notedude.example.com";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "v".repeat(64);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

function field<T = string>(response: { body: unknown }, name: string): T {
  return (response.body as Record<string, unknown>)[name] as T;
}

const ACCEPT = "application/json, text/event-stream";

async function build(
  options: {
    limits?: {
      mcpPerHour?: number;
      registerGlobalPerHour?: number;
      tokenPerClientPerMinute?: number;
    };
  } = {},
) {
  const store = new FakeOAuthStore();
  const identity = new FakeIdentityVerifier();
  const now = () => 1_700_000_000_000;
  identity.identities.set("token-alice", {
    uid: "alice",
    authTime: now() / 1000,
  });
  identity.identities.set("token-bob", { uid: "bob", authTime: now() / 1000 });
  const oauth = new OAuthService({ baseUrl: BASE, store, identity, now });

  const repositories = new Map<string, FakeNoteRepository>();
  const constructed: string[] = [];
  const repositoryFor = (uid: string) => {
    let repository = repositories.get(uid);
    if (!repository) {
      repository = new FakeNoteRepository();
      repositories.set(uid, repository);
    }
    return repository;
  };
  const createServer = vi.fn((uid: string) => {
    constructed.push(uid);
    return createNoteDudeMcpServer(
      new NoteDudeService({
        userId: uid,
        repository: repositoryFor(uid),
        storage: new FakeAudioSourceStore(),
        ai: new FakeAiProcessor(),
        entitlements: new FakeEntitlements(),
      }),
    );
  });
  const accountStore = new FakeAccountDataStore();
  const db = new FakeFirestore();
  const bucket = {
    file: () => ({ setMetadata: async () => undefined }),
    getFiles: async (): Promise<[never[]]> => [[]],
  };
  const app = createApp({
    oauth,
    limiter: new RateLimiter(new FakeRateLimitStore(), now),
    createServer,
    accountData: new AccountDataService({ store: accountStore, oauth }),
    noteDeletion: new NoteDeletionService({
      store: new FirestoreNoteDeletionStore(db.asFirestore(), bucket),
    }),
    firebaseWebConfig: {
      apiKey: "web-api-key",
      authDomain: "demo.firebaseapp.com",
      projectId: "demo",
    },
    limits: {
      mcpPerHour: options.limits?.mcpPerHour ?? 600,
      registerGlobalPerHour: options.limits?.registerGlobalPerHour ?? 200,
      tokenPerClientPerMinute: options.limits?.tokenPerClientPerMinute ?? 300,
    },
    trustProxyHops: 1,
  });
  await serve(app);
  return {
    app,
    createServer,
    constructed,
    repositoryFor,
    accountStore,
    store,
    db,
  };
}

async function connect(
  app: Awaited<ReturnType<typeof build>>["app"],
  idToken: string,
): Promise<{ accessToken: string; refreshToken: string; clientId: string }> {
  const registered = await request(app)
    .post("/oauth/register")
    .send({ client_name: "Claude", redirect_uris: [REDIRECT] });
  expect(registered.status).toBe(201);
  const clientId = field(registered, "client_id");

  const completed = await request(app)
    .post("/oauth/authorize/complete")
    .set("Origin", BASE)
    .send({
      id_token: idToken,
      params: {
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_challenge: CHALLENGE,
        code_challenge_method: "S256",
        state: "s1",
      },
    });
  expect(completed.status).toBe(200);
  const code = new URL(field(completed, "redirect_to")).searchParams.get(
    "code",
  );

  const token = await request(app).post("/oauth/token").type("form").send({
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    redirect_uri: REDIRECT,
    code_verifier: VERIFIER,
  });
  expect(token.status).toBe(200);
  expect(token.headers["cache-control"]).toBe("no-store");
  return {
    accessToken: field(token, "access_token"),
    refreshToken: field(token, "refresh_token"),
    clientId,
  };
}

function callTool(
  app: Awaited<ReturnType<typeof build>>["app"],
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {},
) {
  return request(app)
    .post("/mcp")
    .set("Authorization", `Bearer ${accessToken}`)
    .set("Accept", ACCEPT)
    .send({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name, arguments: args },
    });
}

describe("discovery", () => {
  it("serves protected resource and authorization server metadata", async () => {
    const { app } = await build();
    const resource = await request(app).get(
      "/.well-known/oauth-protected-resource",
    );
    expect(resource.status).toBe(200);
    expect(field(resource, "resource")).toBe(`${BASE}/mcp`);
    const server = await request(app).get(
      "/.well-known/oauth-authorization-server",
    );
    expect(field(server, "issuer")).toBe(BASE);
    expect(field(server, "code_challenge_methods_supported")).toEqual(["S256"]);
  });
});

describe("MCP bearer authentication", () => {
  it.each([
    ["a missing token", undefined],
    ["a malformed header", "Basic abc"],
    ["an unknown token", "Bearer nope"],
  ])(
    "rejects %s with a resource_metadata challenge before building a server",
    async (_name, authorization) => {
      const { app, createServer } = await build();
      const operation = request(app).post("/mcp").set("Accept", ACCEPT);
      if (authorization) operation.set("Authorization", authorization);

      const response = await operation.send({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      });

      expect(response.status).toBe(401);
      expect(response.headers["www-authenticate"]).toBe(
        `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource"`,
      );
      expect(createServer).not.toHaveBeenCalled();
    },
  );

  it("rejects the static shared secret scheme of the previous version", async () => {
    const { app, createServer } = await build();
    const response = await request(app)
      .post("/mcp")
      .set("Authorization", "Bearer correct-token")
      .send({});
    expect(response.status).toBe(401);
    expect(createServer).not.toHaveBeenCalled();
  });

  it("rate limits per user with Retry-After and builds no server", async () => {
    const { app, createServer } = await build({ limits: { mcpPerHour: 1 } });
    const { accessToken } = await connect(app, "token-alice");
    const first = await callTool(app, accessToken, "list_notes");
    expect(first.status).toBe(200);
    createServer.mockClear();

    const second = await callTool(app, accessToken, "list_notes");

    expect(second.status).toBe(429);
    expect(Number(second.headers["retry-after"])).toBeGreaterThan(0);
    expect(createServer).not.toHaveBeenCalled();
  });
});

describe("tenant isolation", () => {
  it("serves each user only their own notes through the HTTP boundary", async () => {
    const { app, repositoryFor, constructed } = await build();
    repositoryFor("alice").notes = [
      {
        id: "a1",
        content: "alice secret",
        pinned: false,
        tagPinned: false,
        createdAt: 1,
        updatedAt: 1,
        hasAudio: false,
      },
    ];
    repositoryFor("bob").notes = [
      {
        id: "b1",
        content: "bob secret",
        pinned: false,
        tagPinned: false,
        createdAt: 1,
        updatedAt: 1,
        hasAudio: false,
      },
    ];
    const alice = await connect(app, "token-alice");
    const bob = await connect(app, "token-bob");

    const aliceNotes = await callTool(app, alice.accessToken, "list_notes");
    const bobNotes = await callTool(app, bob.accessToken, "list_notes");

    expect(JSON.stringify(aliceNotes.body)).toContain("alice secret");
    expect(JSON.stringify(aliceNotes.body)).not.toContain("bob secret");
    expect(JSON.stringify(bobNotes.body)).toContain("bob secret");
    expect(JSON.stringify(bobNotes.body)).not.toContain("alice secret");
    expect(constructed).toEqual(["alice", "bob"]);
  });

  it("ignores a uid supplied as a tool argument", async () => {
    const { app, repositoryFor, constructed } = await build();
    repositoryFor("bob").notes = [
      {
        id: "b1",
        content: "bob secret",
        pinned: false,
        tagPinned: false,
        createdAt: 1,
        updatedAt: 1,
        hasAudio: false,
      },
    ];
    const alice = await connect(app, "token-alice");

    const response = await callTool(app, alice.accessToken, "list_notes", {
      uid: "bob",
      user_id: "bob",
    });

    expect(JSON.stringify(response.body)).not.toContain("bob secret");
    expect(constructed).toEqual(["alice"]);
  });

  it("lets a client that lost a renewal's answer renew again and keep working", async () => {
    const { app } = await build();
    const alice = await connect(app, "token-alice");
    const renew = (token: string) =>
      request(app).post("/oauth/token").type("form").send({
        grant_type: "refresh_token",
        client_id: alice.clientId,
        refresh_token: token,
      });
    expect((await renew(alice.refreshToken)).status).toBe(200); // lost

    const retried = await renew(alice.refreshToken);

    expect(retried.status).toBe(200);
    const accessToken = field(retried, "access_token");
    expect((await callTool(app, accessToken, "list_notes")).status).toBe(200);

    // Once the new refresh token is used, the old one ends the connection.
    const next = await renew(field(retried, "refresh_token"));
    expect(next.status).toBe(200);
    const reused = await renew(alice.refreshToken);
    expect(reused.status).toBe(400);
    expect(field(reused, "error")).toBe("invalid_grant");
    const refused = await callTool(
      app,
      field(next, "access_token"),
      "list_notes",
    );
    expect(refused.status).toBe(401);
  });

  it("stops serving a user whose grants were revoked", async () => {
    const { app } = await build();
    const alice = await connect(app, "token-alice");
    const revoke = await request(app)
      .post("/oauth/revoke")
      .type("form")
      .send({ token: alice.refreshToken });
    expect(revoke.status).toBe(200);

    const response = await callTool(app, alice.accessToken, "list_notes");

    expect(response.status).toBe(401);
  });
});

describe("authorization endpoint", () => {
  async function client(app: Awaited<ReturnType<typeof build>>["app"]) {
    const registered = await request(app)
      .post("/oauth/register")
      .send({ client_name: "<b>Evil</b>", redirect_uris: [REDIRECT] });
    return field(registered, "client_id");
  }

  const query = (clientId: string, extra: Record<string, string> = {}) => ({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    state: "s",
    ...extra,
  });

  it("renders a hardened sign-in page and escapes the client name", async () => {
    const { app } = await build();
    const response = await request(app)
      .get("/oauth/authorize")
      .query(query(await client(app)));

    expect(response.status).toBe(200);
    expect(response.text).not.toContain("<b>Evil</b>");
    expect(response.text).toContain("&lt;b&gt;Evil&lt;/b&gt;");
    expect(response.headers["x-frame-options"]).toBe("DENY");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
    const csp = response.headers["content-security-policy"] as string;
    expect(csp).toContain("frame-ancestors 'none'");
    const nonce = /nonce-([A-Za-z0-9_-]+)/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    expect(response.text).toContain(`nonce="${nonce}"`);
    expect(response.text).not.toContain("'unsafe-inline'");
  });

  it("shows an error page and never redirects for an unregistered redirect_uri", async () => {
    const { app } = await build();
    const response = await request(app)
      .get("/oauth/authorize")
      .query(query(await client(app), { redirect_uri: "https://evil.com/cb" }));
    expect(response.status).toBe(400);
    expect(response.headers.location).toBeUndefined();
  });

  it("redirects other errors to the registered redirect_uri with state", async () => {
    const { app } = await build();
    const response = await request(app)
      .get("/oauth/authorize")
      .query(query(await client(app), { code_challenge_method: "plain" }));
    expect(response.status).toBe(302);
    const location = new URL(response.headers.location as string);
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);
    expect(location.searchParams.get("error")).toBe("invalid_request");
    expect(location.searchParams.get("state")).toBe("s");
  });

  it("rejects completion from a foreign origin", async () => {
    const { app } = await build();
    const clientId = await client(app);
    const response = await request(app)
      .post("/oauth/authorize/complete")
      .set("Origin", "https://evil.example.com")
      .send({ id_token: "token-alice", params: query(clientId) });
    expect(response.status).toBe(403);
  });

  it("rejects completion with a forged ID token", async () => {
    const { app } = await build();
    const clientId = await client(app);
    const response = await request(app)
      .post("/oauth/authorize/complete")
      .set("Origin", BASE)
      .send({ id_token: "forged", params: query(clientId) });
    expect(response.status).toBe(401);
    expect(field(response, "error")).toBe("access_denied");
  });
});

describe("token and registration endpoints", () => {
  it("returns RFC 6749 errors", async () => {
    const { app } = await build();
    const response = await request(app)
      .post("/oauth/token")
      .type("form")
      .send({ grant_type: "password" });
    expect(response.status).toBe(400);
    expect(field(response, "error")).toBe("unsupported_grant_type");
  });

  it("returns invalid_redirect_uri for an insecure redirect", async () => {
    const { app } = await build();
    const response = await request(app)
      .post("/oauth/register")
      .send({ redirect_uris: ["http://evil.com/cb"] });
    expect(response.status).toBe(400);
    expect(field(response, "error")).toBe("invalid_redirect_uri");
  });

  it("rate limits registration per source address", async () => {
    const { app } = await build();
    let last = 201;
    for (let index = 0; index < 25; index += 1) {
      last = (
        await request(app)
          .post("/oauth/register")
          .send({ redirect_uris: [REDIRECT] })
      ).status;
    }
    expect(last).toBe(429);
  });
});

describe("DELETE /account/audio-data", () => {
  it("requires authentication", async () => {
    const { app, accountStore } = await build();
    const response = await request(app)
      .delete("/account/audio-data")
      .send({ confirm: "delete-my-audio-data" });
    expect(response.status).toBe(401);
    expect(accountStore.deleted).toEqual([]);
  });

  it("requires the confirmation body", async () => {
    const { app, accountStore } = await build();
    const alice = await connect(app, "token-alice");
    const response = await request(app)
      .delete("/account/audio-data")
      .set("Authorization", `Bearer ${alice.accessToken}`)
      .send({});
    expect(response.status).toBe(400);
    expect(accountStore.deleted).toEqual([]);
  });

  it("deletes only the caller's audio data and revokes their grants", async () => {
    const { app, accountStore } = await build();
    const alice = await connect(app, "token-alice");
    const bob = await connect(app, "token-bob");

    const response = await request(app)
      .delete("/account/audio-data")
      .set("Authorization", `Bearer ${alice.accessToken}`)
      .send({ confirm: "delete-my-audio-data" });

    expect(response.status).toBe(200);
    expect(accountStore.deleted).toEqual(["alice"]);
    expect((await callTool(app, alice.accessToken, "list_notes")).status).toBe(
      401,
    );
    expect((await callTool(app, bob.accessToken, "list_notes")).status).toBe(
      200,
    );
  });
});

describe("DELETE /notes/{id}", () => {
  const READ_AT = 1_700_000_000_000;
  const body = { expected_updated_at: new Date(READ_AT).toISOString() };

  async function withNotes() {
    const built = await build();
    for (const uid of ["alice", "bob"]) {
      built.db.docs.set(`users/${uid}/notes/n1`, {
        content: `${uid}'s note`,
        updatedAt: READ_AT,
      });
    }
    return built;
  }

  it("requires authentication", async () => {
    const { app, db } = await withNotes();
    const response = await request(app).delete("/notes/n1").send(body);
    expect(response.status).toBe(401);
    expect(db.docs.size).toBe(2);
  });

  it("deletes only the caller's note, and then has no such note", async () => {
    const { app, db } = await withNotes();
    const alice = await connect(app, "token-alice");
    const send = () =>
      request(app)
        .delete("/notes/n1")
        .set("Authorization", `Bearer ${alice.accessToken}`)
        .send(body);
    const response = await send();
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ deleted: true });
    expect([...db.docs.keys()]).toEqual(["users/bob/notes/n1"]);
    const again = await send();
    expect(again.status).toBe(404);
    expect(again.body).toEqual({ error: "note_not_found" });
  });

  it("keeps a note that changed since it was read", async () => {
    const { app, db } = await withNotes();
    const alice = await connect(app, "token-alice");
    const response = await request(app)
      .delete("/notes/n1")
      .set("Authorization", `Bearer ${alice.accessToken}`)
      .send({ expected_updated_at: new Date(READ_AT - 1).toISOString() });
    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      error: "note_changed",
      updated_at: new Date(READ_AT).toISOString(),
    });
    expect(db.docs.size).toBe(2);
  });

  it("refuses a request without the time it was read, or with a path for an id", async () => {
    const { app, db } = await withNotes();
    const alice = await connect(app, "token-alice");
    const auth = `Bearer ${alice.accessToken}`;
    const bare = await request(app)
      .delete("/notes/n1")
      .set("Authorization", auth)
      .send({});
    expect(bare.status).toBe(400);
    const path = await request(app)
      .delete("/notes/..%2F..%2Fbob%2Fnotes%2Fn1")
      .set("Authorization", auth)
      .send(body);
    expect(path.status).toBe(400);
    expect(db.docs.size).toBe(2);
  });

  it("counts against the caller's hourly limit", async () => {
    const { app } = await build({ limits: { mcpPerHour: 2 } });
    const alice = await connect(app, "token-alice");
    const statuses = [];
    for (let index = 0; index < 3; index += 1) {
      const response = await request(app)
        .delete("/notes/nope")
        .set("Authorization", `Bearer ${alice.accessToken}`)
        .send(body);
      statuses.push(response.status);
    }
    expect(statuses).toEqual([404, 404, 429]);
  });

  it("is not offered to assistants as a tool", async () => {
    const { app } = await build();
    const alice = await connect(app, "token-alice");
    const response = await callTool(app, alice.accessToken, "delete_note");
    expect(JSON.stringify(response.body)).toMatch(/not found/i);
  });
});

describe("hardening", () => {
  const untrusted = "https://example.com/cb";

  async function untrustedClient(
    app: Awaited<ReturnType<typeof build>>["app"],
  ) {
    const registered = await request(app)
      .post("/oauth/register")
      .send({ client_name: "Claude", redirect_uris: [untrusted] });
    return field(registered, "client_id");
  }

  const query = (clientId: string, redirect: string, extra = {}) => ({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirect,
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    ...extra,
  });

  it("labels an untrusted client and shows where approval will send the user", async () => {
    const { app } = await build();
    const response = await request(app)
      .get("/oauth/authorize")
      .query(query(await untrustedClient(app), untrusted));
    expect(response.text).toContain("Unverified application");
    expect(response.text).toContain("example.com");
  });

  it("does not label the allowlisted claude.ai callback as unverified", async () => {
    const { app } = await build();
    const registered = await request(app)
      .post("/oauth/register")
      .send({ client_name: "Claude", redirect_uris: [REDIRECT] });
    const response = await request(app)
      .get("/oauth/authorize")
      .query(query(field(registered, "client_id"), REDIRECT));
    expect(response.text).not.toContain("Unverified application");
    expect(response.text).toContain("claude.ai");
  });

  it("never redirects an untrusted client, even for a parameter error", async () => {
    const { app } = await build();
    const response = await request(app)
      .get("/oauth/authorize")
      .query(
        query(await untrustedClient(app), untrusted, {
          response_type: "token",
        }),
      );
    expect(response.status).toBe(400);
    expect(response.headers.location).toBeUndefined();
  });

  it("pins the script source to the Firebase SDK path", async () => {
    const { app } = await build();
    const response = await request(app)
      .get("/oauth/authorize")
      .query(query(await untrustedClient(app), untrusted));
    const csp = response.headers["content-security-policy"] as string;
    expect(csp).toContain("https://www.gstatic.com/firebasejs/11.10.0/");
    expect(csp).not.toMatch(/script-src[^;]*https:\/\/www\.gstatic\.com(?!\/)/);
  });

  it("allows the Google API script the Firebase sign-in popup loads, and nothing broader", async () => {
    const { app } = await build();
    const response = await request(app)
      .get("/oauth/authorize")
      .query(query(await untrustedClient(app), untrusted));
    const csp = response.headers["content-security-policy"] as string;
    const scriptSrc =
      csp
        .split(";")
        .map((directive) => directive.trim())
        .find((directive) => directive.startsWith("script-src")) ?? "";
    expect(scriptSrc).toContain("https://apis.google.com");
    expect(scriptSrc).not.toMatch(/unsafe-|\*|\bdata:|https:(\s|$)/);
    expect(csp).toContain("default-src 'none'");
  });

  it("caps registrations globally, whatever the source address", async () => {
    const { app } = await build({ limits: { registerGlobalPerHour: 3 } });
    const statuses: number[] = [];
    for (let index = 0; index < 5; index += 1) {
      statuses.push(
        (
          await request(app)
            .post("/oauth/register")
            .set("X-Forwarded-For", `198.51.100.${index}`)
            .send({ redirect_uris: [REDIRECT] })
        ).status,
      );
    }
    expect(statuses).toEqual([201, 201, 201, 429, 429]);
  });

  it("rate limits the token endpoint per client", async () => {
    const { app } = await build({ limits: { tokenPerClientPerMinute: 2 } });
    const statuses: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      statuses.push(
        (
          await request(app)
            .post("/oauth/token")
            .set("X-Forwarded-For", `198.51.100.${index}`)
            .type("form")
            .send({
              grant_type: "refresh_token",
              client_id: "c".repeat(43),
              refresh_token: "x",
            })
        ).status,
      );
    }
    expect(statuses.slice(2)).toEqual([429, 429]);
  });

  it("rate limits the authorization page per address", async () => {
    const { app } = await build();
    let last = 0;
    for (let index = 0; index < 70; index += 1) {
      last = (await request(app).get("/oauth/authorize")).status;
    }
    expect(last).toBe(429);
  });

  it("rate limits unauthenticated MCP requests per address before any lookup", async () => {
    const { app } = await build();
    let last = 0;
    for (let index = 0; index < 320; index += 1) {
      last = (
        await request(app)
          .post("/mcp")
          .set("Authorization", "Bearer junk")
          .send({})
      ).status;
    }
    expect(last).toBe(429);
  });

  it("returns a generic JSON error for malformed bodies, with no stack trace", async () => {
    const { app } = await build();
    const response = await request(app)
      .post("/oauth/register")
      .set("Content-Type", "application/json")
      .send("{not json");
    expect(response.status).toBe(400);
    expect(response.text).not.toContain("at ");
    expect(response.body).toEqual({ error: "invalid_request" });
  });
});

describe("mobile sign-in by Firebase ID token exchange", () => {
  async function exchangeForTokens(
    app: Awaited<ReturnType<typeof build>>["app"],
    idToken: string,
  ) {
    const registered = await request(app)
      .post("/oauth/register")
      .send({
        client_name: "NoteDude Mobile",
        redirect_uris: ["http://127.0.0.1/notedude-mobile"],
      });
    expect(registered.status).toBe(201);
    const clientId = field(registered, "client_id");
    const response = await request(app).post("/oauth/token").type("form").send({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      client_id: clientId,
      subject_token: idToken,
      subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
    });
    return { response, clientId };
  }

  it("lets a signed-in phone create a free on-device note end to end", async () => {
    const { app, repositoryFor } = await build();
    const { response } = await exchangeForTokens(app, "token-alice");
    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");

    const created = await callTool(
      app,
      field(response, "access_token"),
      "create_audio_note",
      { transcript: "Buy coffee beans", tags: ["task-today"] },
    );

    expect(created.status).toBe(200);
    expect(JSON.stringify(created.body)).toContain("Buy coffee beans");
    expect(repositoryFor("bob")).toBeDefined();
  });

  it("does not let one user's ID token reach another user's data", async () => {
    const { app, constructed } = await build();
    const { response } = await exchangeForTokens(app, "token-bob");

    await callTool(app, field(response, "access_token"), "list_notes");

    expect(constructed).toEqual(["bob"]);
  });

  it("answers a bad ID token with invalid_grant", async () => {
    const { app } = await build();
    const { response } = await exchangeForTokens(app, "forged");

    expect(response.status).toBe(400);
    expect(field(response, "error")).toBe("invalid_grant");
    expect(JSON.stringify(response.body)).not.toContain("forged");
  });

  it("accepts a real-sized ID token within the token endpoint body limit", async () => {
    const { app } = await build();
    const big = "t".repeat(2_000);
    const { response } = await exchangeForTokens(app, big);

    // Unknown token, but it must be judged, not rejected as too large.
    expect(response.status).toBe(400);
    expect(field(response, "error")).toBe("invalid_grant");
  });
});

describe("deploy smoke test against the real app", () => {
  /** A fetch that answers from the app in this process, for addresses under BASE. */
  function viaApp(app: Awaited<ReturnType<typeof build>>["app"]): typeof fetch {
    return async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" || input instanceof URL ? input : input.url,
      );
      const method = (init?.method ?? "GET").toUpperCase();
      let pending =
        method === "POST"
          ? request(app).post(url.pathname + url.search)
          : request(app).get(url.pathname + url.search);
      for (const [name, value] of Object.entries(
        (init?.headers ?? {}) as Record<string, string>,
      )) {
        pending = pending.set(name, value);
      }
      const response = await (init?.body === undefined
        ? pending
        : pending.send(init.body as string));
      const headers = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        if (typeof value === "string") headers.set(name, value);
      }
      return new Response(response.text, { status: response.status, headers });
    };
  }

  it("passes every check, the phone app's return addresses included (#83)", async () => {
    const { app } = await build();
    const results = await runSmoke(BASE, viaApp(app));
    expect(results).toEqual([
      { name: "discovery metadata", ok: true },
      { name: "unauthenticated /mcp is challenged", ok: true },
      { name: "sign-in page is served with a usable CSP", ok: true },
      { name: "the phone app's return addresses are accepted", ok: true },
    ]);
  });
});
