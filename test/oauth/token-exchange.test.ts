import { beforeEach, describe, expect, it } from "vitest";

import { OAuthError, OAuthService } from "../../src/oauth/service.js";
import { hashToken } from "../../src/oauth/tokens.js";
import { FakeIdentityVerifier, FakeOAuthStore } from "../helpers/fake-oauth.js";

const BASE = "https://notedude.example.com";
const GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
const ID_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:id_token";
const NOW = 1_700_000_000_000;

interface Harness {
  service: OAuthService;
  store: FakeOAuthStore;
  identity: FakeIdentityVerifier;
  clientId: string;
}

async function harness(): Promise<Harness> {
  const store = new FakeOAuthStore();
  const identity = new FakeIdentityVerifier();
  const service = new OAuthService({
    baseUrl: BASE,
    store,
    identity,
    now: () => NOW,
  });
  identity.identities.set("id-token-alice", {
    uid: "alice",
    authTime: NOW / 1000,
  });
  identity.identities.set("id-token-bob", { uid: "bob", authTime: NOW / 1000 });
  const client = await service.registerClient({
    client_name: "NoteDude Mobile",
    redirect_uris: ["http://127.0.0.1/notedude-mobile"],
  });
  return { service, store, identity, clientId: client.client_id };
}

function exchange(
  h: Harness,
  overrides: Record<string, string | undefined> = {},
) {
  return h.service.exchangeToken({
    grant_type: GRANT,
    client_id: h.clientId,
    subject_token: "id-token-alice",
    subject_token_type: ID_TOKEN_TYPE,
    ...overrides,
  });
}

describe("Firebase ID token exchange", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await harness();
  });

  it("issues MCP tokens for the user in the verified ID token", async () => {
    const tokens = await exchange(h);

    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.scope).toBe("notes");
    expect(tokens.expires_in).toBe(14_400);
    expect(tokens).toMatchObject({
      issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
    });
    await expect(
      h.service.verifyAccessToken(tokens.access_token),
    ).resolves.toEqual({ uid: "alice", clientId: h.clientId });
  });

  it("stores only hashes of the issued tokens", async () => {
    const tokens = await exchange(h);

    expect(h.store.tokens.has(tokens.access_token)).toBe(false);
    expect(h.store.tokens.get(hashToken(tokens.access_token))).toMatchObject({
      kind: "access",
      uid: "alice",
    });
    expect(h.store.tokens.get(hashToken(tokens.refresh_token))).toMatchObject({
      kind: "refresh",
      uid: "alice",
    });
  });

  it("takes the user only from the token, never from other parameters", async () => {
    const tokens = await exchange(h, {
      subject_token: "id-token-bob",
      uid: "alice",
    });

    await expect(
      h.service.verifyAccessToken(tokens.access_token),
    ).resolves.toMatchObject({ uid: "bob" });
  });

  it("gives a refresh token that rotates like any other", async () => {
    const first = await exchange(h);
    const second = await h.service.exchangeToken({
      grant_type: "refresh_token",
      client_id: h.clientId,
      refresh_token: first.refresh_token,
    });

    await expect(
      h.service.verifyAccessToken(second.access_token),
    ).resolves.toMatchObject({ uid: "alice" });
    await h.service.exchangeToken({
      grant_type: "refresh_token",
      client_id: h.clientId,
      refresh_token: second.refresh_token,
    });
    await expect(
      h.service.exchangeToken({
        grant_type: "refresh_token",
        client_id: h.clientId,
        refresh_token: first.refresh_token,
      }),
    ).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it("revoking the access token revokes the exchanged grant", async () => {
    const tokens = await exchange(h);
    await h.service.revoke(tokens.access_token);

    await expect(
      h.service.verifyAccessToken(tokens.access_token),
    ).resolves.toBeUndefined();
    await expect(
      h.service.exchangeToken({
        grant_type: "refresh_token",
        client_id: h.clientId,
        refresh_token: tokens.refresh_token,
      }),
    ).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it("is removed by revoking all of a user's grants", async () => {
    const tokens = await exchange(h);
    await h.service.revokeAllForUser("alice");

    await expect(
      h.service.verifyAccessToken(tokens.access_token),
    ).resolves.toBeUndefined();
  });

  it("accepts a long-lived sign-in: a persisted mobile session is not recent", async () => {
    h.identity.identities.set("id-token-old", {
      uid: "alice",
      authTime: NOW / 1000 - 10 * 86_400,
    });

    const tokens = await exchange(h, { subject_token: "id-token-old" });

    await expect(
      h.service.verifyAccessToken(tokens.access_token),
    ).resolves.toMatchObject({ uid: "alice" });
  });

  it("rejects an ID token that does not verify, creating nothing", async () => {
    const before = h.store.tokens.size;

    await expect(
      exchange(h, { subject_token: "forged" }),
    ).rejects.toMatchObject({ code: "invalid_grant" });

    expect(h.store.tokens.size).toBe(before);
  });

  it("does not leak why verification failed", async () => {
    const error = await exchange(h, { subject_token: "forged" }).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(OAuthError);
    expect((error as OAuthError).message).toBe(
      "The subject token could not be verified.",
    );
  });

  it("rejects an unregistered client", async () => {
    await expect(
      exchange(h, { client_id: "a".repeat(43) }),
    ).rejects.toMatchObject({ code: "invalid_client", status: 401 });
  });

  it("rejects a malformed client_id", async () => {
    await expect(exchange(h, { client_id: "nope" })).rejects.toMatchObject({
      code: "invalid_client",
    });
  });

  it("requires the subject token type to be an ID token", async () => {
    await expect(
      exchange(h, {
        subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      exchange(h, { subject_token_type: undefined }),
    ).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("requires client_id and subject_token", async () => {
    await expect(exchange(h, { client_id: undefined })).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(
      exchange(h, { subject_token: undefined }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(exchange(h, { subject_token: "" })).rejects.toMatchObject({
      code: "invalid_request",
    });
  });

  it("is advertised in the authorization server metadata", () => {
    expect(
      h.service.authorizationServerMetadata().grant_types_supported,
    ).toEqual(["authorization_code", "refresh_token", GRANT]);
  });
});
