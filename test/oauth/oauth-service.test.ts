import { beforeEach, describe, expect, it } from "vitest";

import { OAuthError, OAuthService } from "../../src/oauth/service.js";
import { challengeFromVerifier } from "../../src/oauth/pkce.js";
import { hashToken } from "../../src/oauth/tokens.js";
import { FakeIdentityVerifier, FakeOAuthStore } from "../helpers/fake-oauth.js";

const BASE = "https://notedude.example.com";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "v".repeat(64);
const CHALLENGE = challengeFromVerifier(VERIFIER);

interface Harness {
  service: OAuthService;
  store: FakeOAuthStore;
  identity: FakeIdentityVerifier;
  clock: { now: number };
}

function harness(): Harness {
  const store = new FakeOAuthStore();
  const identity = new FakeIdentityVerifier();
  const clock = { now: 1_700_000_000_000 };
  const service = new OAuthService({
    baseUrl: BASE,
    store,
    identity,
    now: () => clock.now,
  });
  identity.identities.set("id-token-alice", {
    uid: "alice",
    authTime: clock.now / 1000,
  });
  identity.identities.set("id-token-bob", {
    uid: "bob",
    authTime: clock.now / 1000,
  });
  return { service, store, identity, clock };
}

async function register(h: Harness, redirectUris = [REDIRECT]) {
  return h.service.registerClient({
    client_name: "Claude",
    redirect_uris: redirectUris,
  });
}

function authorizeParams(clientId: string, extra: Record<string, string> = {}) {
  return {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    state: "xyz",
    ...extra,
  };
}

async function authorizeCode(
  h: Harness,
  clientId: string,
  idToken = "id-token-alice",
) {
  const { redirectTo } = await h.service.completeAuthorization(
    authorizeParams(clientId),
    idToken,
  );
  const url = new URL(redirectTo);
  expect(url.searchParams.get("state")).toBe("xyz");
  return url.searchParams.get("code") as string;
}

function exchange(h: Harness, clientId: string, code: string) {
  return h.service.exchangeToken({
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    redirect_uri: REDIRECT,
    code_verifier: VERIFIER,
  });
}

async function rejection(promise: Promise<unknown>): Promise<OAuthError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(OAuthError);
    return error as OAuthError;
  }
  throw new Error("expected the call to be rejected");
}

describe("discovery metadata", () => {
  it("is derived from the configured base URL", () => {
    const { service } = harness();
    expect(service.protectedResourceMetadata()).toEqual({
      resource: `${BASE}/mcp`,
      authorization_servers: [BASE],
      bearer_methods_supported: ["header"],
      scopes_supported: ["notes"],
    });
    expect(service.authorizationServerMetadata()).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/oauth/authorize`,
      token_endpoint: `${BASE}/oauth/token`,
      registration_endpoint: `${BASE}/oauth/register`,
      revocation_endpoint: `${BASE}/oauth/revoke`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
    expect(service.resourceMetadataUrl()).toBe(
      `${BASE}/.well-known/oauth-protected-resource`,
    );
  });

  it("rejects a base URL that is not https", () => {
    expect(
      () =>
        new OAuthService({
          baseUrl: "http://notedude.example.com",
          store: new FakeOAuthStore(),
          identity: new FakeIdentityVerifier(),
        }),
    ).toThrow(/https/);
  });
});

describe("client registration", () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it("registers a public client", async () => {
    const client = await register(h);
    expect(client.client_id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(client).toMatchObject({
      client_name: "Claude",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
    expect(client).not.toHaveProperty("client_secret");
    expect(h.store.clients.get(client.client_id)?.redirectUris).toEqual([
      REDIRECT,
    ]);
  });

  it.each([
    ["no redirect uris", { client_name: "x", redirect_uris: [] }],
    ["missing redirect uris", { client_name: "x" }],
    [
      "an insecure redirect uri",
      { client_name: "x", redirect_uris: ["http://evil.com/cb"] },
    ],
    [
      "too many redirect uris",
      {
        client_name: "x",
        redirect_uris: Array.from(
          { length: 11 },
          (_, index) => `https://a.com/${index}`,
        ),
      },
    ],
    [
      "an over-long name",
      { client_name: "n".repeat(201), redirect_uris: [REDIRECT] },
    ],
  ])("rejects %s", async (_name, body) => {
    const error = await rejection(h.service.registerClient(body));
    expect(error.status).toBe(400);
    expect(["invalid_redirect_uri", "invalid_client_metadata"]).toContain(
      error.code,
    );
  });
});

describe("authorization request validation", () => {
  let h: Harness;
  let clientId: string;
  beforeEach(async () => {
    h = harness();
    clientId = (await register(h)).client_id;
  });

  it("accepts a valid request and returns the client", async () => {
    const result = await h.service.validateAuthorizeRequest(
      authorizeParams(clientId),
    );
    expect(result.client.clientName).toBe("Claude");
  });

  it("never allows redirecting to an unregistered redirect_uri", async () => {
    const error = await rejection(
      h.service.validateAuthorizeRequest(
        authorizeParams(clientId, { redirect_uri: "https://evil.com/cb" }),
      ),
    );
    expect(error).toMatchObject({
      code: "invalid_request",
      redirectable: false,
    });
  });

  it("never redirects for an unknown client", async () => {
    const error = await rejection(
      h.service.validateAuthorizeRequest(authorizeParams("nope")),
    );
    expect(error).toMatchObject({
      code: "invalid_request",
      redirectable: false,
    });
  });

  it.each([
    ["plain challenge method", { code_challenge_method: "plain" }],
    ["missing challenge", { code_challenge: "" }],
    ["malformed challenge", { code_challenge: "short" }],
    ["unsupported response type", { response_type: "token" }],
    ["a foreign resource", { resource: "https://other.example.com/mcp" }],
  ])("rejects %s with a redirectable error", async (_name, extra) => {
    const error = await rejection(
      h.service.validateAuthorizeRequest(authorizeParams(clientId, extra)),
    );
    expect(error.redirectable).toBe(true);
  });

  it("accepts the correct resource indicator", async () => {
    await expect(
      h.service.validateAuthorizeRequest(
        authorizeParams(clientId, { resource: `${BASE}/mcp` }),
      ),
    ).resolves.toBeDefined();
  });
});

describe("authorization completion", () => {
  let h: Harness;
  let clientId: string;
  beforeEach(async () => {
    h = harness();
    clientId = (await register(h)).client_id;
  });

  it("issues a code bound to the verified uid and stores only its hash", async () => {
    const code = await authorizeCode(h, clientId);
    expect(h.store.codes.has(code)).toBe(false);
    const stored = h.store.codes.get(hashToken(code));
    expect(stored).toMatchObject({
      uid: "alice",
      clientId,
      redirectUri: REDIRECT,
      codeChallenge: CHALLENGE,
    });
    expect(stored?.expiresAt).toBe(h.clock.now + 60_000);
    expect(h.store.grants.get(stored?.grantId ?? "")?.uid).toBe("alice");
  });

  it("rejects an invalid Firebase ID token", async () => {
    const error = await rejection(
      h.service.completeAuthorization(authorizeParams(clientId), "forged"),
    );
    expect(error).toMatchObject({ code: "access_denied", status: 401 });
    expect(h.store.codes.size).toBe(0);
  });

  it("requires a recent sign-in", async () => {
    h.identity.identities.set("stale", {
      uid: "alice",
      authTime: h.clock.now / 1000 - 301,
    });
    const error = await rejection(
      h.service.completeAuthorization(authorizeParams(clientId), "stale"),
    );
    expect(error).toMatchObject({ code: "access_denied", status: 401 });
  });

  it("revalidates the authorize parameters", async () => {
    const error = await rejection(
      h.service.completeAuthorization(
        authorizeParams(clientId, { redirect_uri: "https://evil.com/cb" }),
        "id-token-alice",
      ),
    );
    expect(error.redirectable).toBe(false);
    expect(h.store.codes.size).toBe(0);
  });

  it("appends the code to a redirect URI that already has a query", async () => {
    const other = await h.service.registerClient({
      client_name: "q",
      redirect_uris: ["https://claude.ai/cb?x=1"],
    });
    const { redirectTo } = await h.service.completeAuthorization(
      authorizeParams(other.client_id, {
        redirect_uri: "https://claude.ai/cb?x=1",
      }),
      "id-token-alice",
    );
    const url = new URL(redirectTo);
    expect(url.searchParams.get("x")).toBe("1");
    expect(url.searchParams.get("code")).toBeTruthy();
  });
});

describe("the phone app's return addresses (#83)", () => {
  it.each(["app.notedude.mobile:/oauth", "exp://192.168.1.5:8081/--/oauth"])(
    "registers %s, returns the code there and exchanges it with PKCE",
    async (uri) => {
      const h = harness();
      const client = await h.service.registerClient({
        client_name: "notedude phone",
        redirect_uris: [uri],
      });
      const validated = await h.service.validateAuthorizeRequest(
        authorizeParams(client.client_id, { redirect_uri: uri }),
      );
      expect(validated.trusted).toBe(false);

      const { redirectTo } = await h.service.completeAuthorization(
        authorizeParams(client.client_id, { redirect_uri: uri }),
        "id-token-alice",
      );
      expect(redirectTo.startsWith(`${uri}?`)).toBe(true);
      const url = new URL(redirectTo);
      expect(url.searchParams.get("state")).toBe("xyz");
      const code = url.searchParams.get("code") ?? "";

      const tokens = await h.service.exchangeToken({
        grant_type: "authorization_code",
        client_id: client.client_id,
        code,
        redirect_uri: uri,
        code_verifier: VERIFIER,
      });
      expect(tokens.access_token).toBeTruthy();
    },
  );
});

describe("token exchange", () => {
  let h: Harness;
  let clientId: string;
  beforeEach(async () => {
    h = harness();
    clientId = (await register(h)).client_id;
  });

  it("exchanges a code for hashed access and refresh tokens", async () => {
    const code = await authorizeCode(h, clientId);
    const tokens = await exchange(h, clientId, code);
    expect(tokens).toMatchObject({
      token_type: "Bearer",
      expires_in: 14_400,
      scope: "notes",
    });
    expect(h.store.tokens.has(tokens.access_token)).toBe(false);
    expect(h.store.tokens.has(tokens.refresh_token)).toBe(false);
    expect(h.store.tokens.get(hashToken(tokens.access_token))).toMatchObject({
      kind: "access",
      uid: "alice",
      clientId,
      expiresAt: h.clock.now + 14_400_000,
    });
    expect(h.store.tokens.get(hashToken(tokens.refresh_token))).toMatchObject({
      kind: "refresh",
      uid: "alice",
      expiresAt: h.clock.now + 30 * 86_400_000,
    });
  });

  it("rejects the wrong PKCE verifier", async () => {
    const code = await authorizeCode(h, clientId);
    const error = await rejection(
      h.service.exchangeToken({
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        redirect_uri: REDIRECT,
        code_verifier: "w".repeat(64),
      }),
    );
    expect(error.code).toBe("invalid_grant");
  });

  it("rejects an expired code", async () => {
    const code = await authorizeCode(h, clientId);
    h.clock.now += 61_000;
    expect((await rejection(exchange(h, clientId, code))).code).toBe(
      "invalid_grant",
    );
  });

  it("rejects a code presented by a different client", async () => {
    const code = await authorizeCode(h, clientId);
    const other = (await register(h)).client_id;
    expect((await rejection(exchange(h, other, code))).code).toBe(
      "invalid_grant",
    );
  });

  it("rejects a different redirect_uri", async () => {
    const code = await authorizeCode(h, clientId);
    const error = await rejection(
      h.service.exchangeToken({
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        redirect_uri: "https://claude.ai/other",
        code_verifier: VERIFIER,
      }),
    );
    expect(error.code).toBe("invalid_grant");
  });

  it("rejects an unknown code", async () => {
    expect((await rejection(exchange(h, clientId, "unknown"))).code).toBe(
      "invalid_grant",
    );
  });

  it("revokes the grant when a code is replayed", async () => {
    const code = await authorizeCode(h, clientId);
    const tokens = await exchange(h, clientId, code);
    expect((await rejection(exchange(h, clientId, code))).code).toBe(
      "invalid_grant",
    );
    await expect(
      h.service.verifyAccessToken(tokens.access_token),
    ).resolves.toBeUndefined();
  });

  it("rejects unsupported grant types and missing parameters", async () => {
    expect(
      (
        await rejection(
          h.service.exchangeToken({
            grant_type: "client_credentials",
            client_id: clientId,
          }),
        )
      ).code,
    ).toBe("unsupported_grant_type");
    expect(
      (
        await rejection(
          h.service.exchangeToken({
            grant_type: "authorization_code",
            client_id: clientId,
          }),
        )
      ).code,
    ).toBe("invalid_request");
    expect(
      (
        await rejection(
          h.service.exchangeToken({
            grant_type: "authorization_code",
            client_id: "unknown",
            code: "c",
            redirect_uri: REDIRECT,
            code_verifier: VERIFIER,
          }),
        )
      ).code,
    ).toBe("invalid_client");
  });
});

describe("refresh tokens", () => {
  let h: Harness;
  let clientId: string;
  beforeEach(async () => {
    h = harness();
    clientId = (await register(h)).client_id;
  });

  function refresh(token: string, client = clientId) {
    return h.service.exchangeToken({
      grant_type: "refresh_token",
      client_id: client,
      refresh_token: token,
    });
  }

  it("rotates the refresh token and keeps the same user", async () => {
    const first = await exchange(h, clientId, await authorizeCode(h, clientId));
    const second = await refresh(first.refresh_token);
    expect(second.refresh_token).not.toBe(first.refresh_token);
    await expect(
      h.service.verifyAccessToken(second.access_token),
    ).resolves.toEqual({ uid: "alice", clientId });
  });

  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;

  function signIn() {
    return authorizeCode(h, clientId).then((code) =>
      exchange(h, clientId, code),
    );
  }

  async function works(tokens: { access_token: string }) {
    return (
      (await h.service.verifyAccessToken(tokens.access_token)) !== undefined
    );
  }

  it("renews again with the old token, hours after the answer was lost", async () => {
    const first = await signIn();
    h.clock.now += 6 * HOUR;
    await refresh(first.refresh_token); // the client never sees this answer
    h.clock.now += 17 * HOUR;

    const retried = await refresh(first.refresh_token);

    expect(await works(retried)).toBe(true);
    const next = await refresh(retried.refresh_token);
    expect(await works(next)).toBe(true);
  });

  it("renews with the old token as often as the answer is lost", async () => {
    const first = await signIn();
    for (let day = 0; day < 20; day += 1) {
      h.clock.now += DAY;
      expect(await works(await refresh(first.refresh_token))).toBe(true);
    }
  });

  it("does not extend the old token's 30 days by repeating it", async () => {
    const first = await signIn();
    h.clock.now += 29 * DAY;
    const retried = await refresh(first.refresh_token);
    h.clock.now += 2 * DAY;

    expect((await rejection(refresh(first.refresh_token))).code).toBe(
      "invalid_grant",
    );
    expect(await works(await refresh(retried.refresh_token))).toBe(true);
  });

  it("keeps the old token working after the new access token was used", async () => {
    const first = await signIn();
    const second = await refresh(first.refresh_token);
    expect(await works(second)).toBe(true); // used from memory, never saved

    expect(await works(await refresh(first.refresh_token))).toBe(true);
  });

  it("revokes the whole grant when a token is reused after its replacement", async () => {
    const first = await signIn();
    const second = await refresh(first.refresh_token);
    const third = await refresh(second.refresh_token);

    expect((await rejection(refresh(first.refresh_token))).code).toBe(
      "invalid_grant",
    );

    expect(await works(third)).toBe(false);
    expect((await rejection(refresh(third.refresh_token))).code).toBe(
      "invalid_grant",
    );
  });

  it("keeps a chain of renewals working, each one retiring the token before", async () => {
    let tokens = await signIn();
    for (let renewal = 0; renewal < 20; renewal += 1) {
      h.clock.now += 4 * HOUR;
      tokens = await refresh(tokens.refresh_token);
      expect(await works(tokens)).toBe(true);
    }
  });

  it("revokes the grant when a second replacement is used, so a stolen token is found out", async () => {
    const stolen = await signIn();
    const client = await refresh(stolen.refresh_token);
    const thief = await refresh(stolen.refresh_token);
    const clientNext = await refresh(client.refresh_token);

    expect((await rejection(refresh(thief.refresh_token))).code).toBe(
      "invalid_grant",
    );
    expect(await works(thief)).toBe(false);
    expect(await works(clientNext)).toBe(false);
  });

  it("finds the thief out too when the thief renews first", async () => {
    const stolen = await signIn();
    const client = await refresh(stolen.refresh_token);
    const thief = await refresh(stolen.refresh_token);
    const thiefNext = await refresh(thief.refresh_token);

    expect((await rejection(refresh(client.refresh_token))).code).toBe(
      "invalid_grant",
    );
    expect(await works(thiefNext)).toBe(false);
  });

  it("gives two sessions that renew at the same moment a working pair each", async () => {
    const shared = await signIn();
    const pairs = await Promise.all([
      refresh(shared.refresh_token),
      refresh(shared.refresh_token),
    ]);

    expect(await works(pairs[0])).toBe(true);
    expect(await works(pairs[1])).toBe(true);
    // They save to the same place, so only the last one saved is used from here on.
    const next = await refresh(pairs[1].refresh_token);
    expect(await works(await refresh(next.refresh_token))).toBe(true);
  });

  it("lets the replacement be repeated in turn when its own answer is lost", async () => {
    const first = await signIn();
    const second = await refresh(first.refresh_token);
    await refresh(second.refresh_token); // lost
    const retried = await refresh(second.refresh_token);

    expect(await works(await refresh(retried.refresh_token))).toBe(true);
  });

  it("rejects a repeat once the grant was revoked", async () => {
    const first = await signIn();
    await refresh(first.refresh_token);
    await h.service.revoke(first.refresh_token);

    expect((await rejection(refresh(first.refresh_token))).code).toBe(
      "invalid_grant",
    );
  });

  it("rejects a repeat by another client without cutting off the real one", async () => {
    const first = await signIn();
    await refresh(first.refresh_token);
    const other = (await register(h)).client_id;

    expect((await rejection(refresh(first.refresh_token, other))).code).toBe(
      "invalid_grant",
    );
    expect(await works(await refresh(first.refresh_token))).toBe(true);
  });

  it("renews a token from before the rule, then lets its replacement retire it", async () => {
    const old = await signIn();
    expect(h.store.tokens.get(hashToken(old.refresh_token))).not.toHaveProperty(
      "replaces",
    );
    const second = await refresh(old.refresh_token);
    await refresh(second.refresh_token);

    expect((await rejection(refresh(old.refresh_token))).code).toBe(
      "invalid_grant",
    );
  });

  it("still treats a token the old rule had retired as reuse", async () => {
    const old = await signIn();
    const record = h.store.tokens.get(hashToken(old.refresh_token));
    if (record) record.rotatedAt = h.clock.now;

    expect((await rejection(refresh(old.refresh_token))).code).toBe(
      "invalid_grant",
    );
    expect(await works(old)).toBe(false);
  });

  it("rejects an expired refresh token", async () => {
    const first = await exchange(h, clientId, await authorizeCode(h, clientId));
    h.clock.now += 31 * 86_400_000;
    expect((await rejection(refresh(first.refresh_token))).code).toBe(
      "invalid_grant",
    );
  });

  it("rejects a refresh token presented by another client", async () => {
    const first = await exchange(h, clientId, await authorizeCode(h, clientId));
    const other = (await register(h)).client_id;
    expect((await rejection(refresh(first.refresh_token, other))).code).toBe(
      "invalid_grant",
    );
  });

  it("rejects an access token used as a refresh token", async () => {
    const first = await exchange(h, clientId, await authorizeCode(h, clientId));
    expect((await rejection(refresh(first.access_token))).code).toBe(
      "invalid_grant",
    );
  });

  it("rejects a refresh token whose grant was revoked", async () => {
    const first = await exchange(h, clientId, await authorizeCode(h, clientId));
    await h.service.revokeAllForUser("alice");
    expect((await rejection(refresh(first.refresh_token))).code).toBe(
      "invalid_grant",
    );
  });
});

describe("access token verification and revocation", () => {
  let h: Harness;
  let clientId: string;
  beforeEach(async () => {
    h = harness();
    clientId = (await register(h)).client_id;
  });

  it("maps a token to the user who authorized it, never another", async () => {
    const alice = await exchange(h, clientId, await authorizeCode(h, clientId));
    const bob = await exchange(
      h,
      clientId,
      await authorizeCode(h, clientId, "id-token-bob"),
    );
    await expect(
      h.service.verifyAccessToken(alice.access_token),
    ).resolves.toMatchObject({ uid: "alice" });
    await expect(
      h.service.verifyAccessToken(bob.access_token),
    ).resolves.toMatchObject({ uid: "bob" });
  });

  it.each([undefined, "", "garbage"])(
    "rejects an unknown token %s",
    async (token) => {
      await expect(h.service.verifyAccessToken(token)).resolves.toBeUndefined();
    },
  );

  it("rejects an expired access token", async () => {
    const tokens = await exchange(
      h,
      clientId,
      await authorizeCode(h, clientId),
    );
    h.clock.now += 14_400_001;
    await expect(
      h.service.verifyAccessToken(tokens.access_token),
    ).resolves.toBeUndefined();
  });

  it("does not accept a refresh token as an access token", async () => {
    const tokens = await exchange(
      h,
      clientId,
      await authorizeCode(h, clientId),
    );
    await expect(
      h.service.verifyAccessToken(tokens.refresh_token),
    ).resolves.toBeUndefined();
  });

  it("revokes a grant through either token", async () => {
    const tokens = await exchange(
      h,
      clientId,
      await authorizeCode(h, clientId),
    );
    await h.service.revoke(tokens.refresh_token);
    await expect(
      h.service.verifyAccessToken(tokens.access_token),
    ).resolves.toBeUndefined();
  });

  it("ignores revocation of an unknown token", async () => {
    await expect(h.service.revoke("unknown")).resolves.toBeUndefined();
  });

  it("revokes every grant for one user without touching others", async () => {
    const alice = await exchange(h, clientId, await authorizeCode(h, clientId));
    const bob = await exchange(
      h,
      clientId,
      await authorizeCode(h, clientId, "id-token-bob"),
    );
    await h.service.revokeAllForUser("alice");
    await expect(
      h.service.verifyAccessToken(alice.access_token),
    ).resolves.toBeUndefined();
    await expect(
      h.service.verifyAccessToken(bob.access_token),
    ).resolves.toMatchObject({ uid: "bob" });
  });
});
