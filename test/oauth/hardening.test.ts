import { describe, expect, it, vi } from "vitest";

import { OAuthService } from "../../src/oauth/service.js";
import { challengeFromVerifier } from "../../src/oauth/pkce.js";
import { FakeIdentityVerifier, FakeOAuthStore } from "../helpers/fake-oauth.js";

const BASE = "https://notedude.example.com";
const TRUSTED = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "v".repeat(64);

function setup(onSecurityEvent = vi.fn()) {
  const store = new FakeOAuthStore();
  const identity = new FakeIdentityVerifier();
  identity.identities.set("t", { uid: "alice", authTime: 1_700_000_000 });
  const clock = { now: 1_700_000_000_000 };
  const service = new OAuthService({
    baseUrl: BASE,
    store,
    identity,
    now: () => clock.now,
    onSecurityEvent,
  });
  return { service, store, onSecurityEvent, clock };
}

function params(clientId: string, redirectUri: string) {
  return {
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challengeFromVerifier(VERIFIER),
    code_challenge_method: "S256",
  };
}

describe("client name policy", () => {
  it.each([
    ["a control character", "Cla\u0000ude"],
    ["a right-to-left override", "Claude‮eduaL"],
    ["a zero-width joiner", "Cla‍ude"],
    ["a line break", "Claude\nTrusted"],
  ])("rejects %s", async (_name, clientName) => {
    const { service } = setup();
    await expect(
      service.registerClient({
        client_name: clientName,
        redirect_uris: [TRUSTED],
      }),
    ).rejects.toMatchObject({ code: "invalid_client_metadata" });
  });

  it("accepts ordinary unicode names", async () => {
    const { service } = setup();
    await expect(
      service.registerClient({
        client_name: "Notizen – Claude",
        redirect_uris: [TRUSTED],
      }),
    ).resolves.toBeDefined();
  });
});

describe("trusted redirect allowlist", () => {
  it("marks only exactly-allowlisted redirect URIs as trusted", async () => {
    const { service } = setup();
    const trusted = await service.registerClient({
      client_name: "Claude",
      redirect_uris: [TRUSTED],
    });
    const other = await service.registerClient({
      client_name: "Claude",
      redirect_uris: ["https://evil.example/cb"],
    });
    expect(
      (
        await service.validateAuthorizeRequest(
          params(trusted.client_id, TRUSTED),
        )
      ).trusted,
    ).toBe(true);
    expect(
      (
        await service.validateAuthorizeRequest(
          params(other.client_id, "https://evil.example/cb"),
        )
      ).trusted,
    ).toBe(false);
  });

  it("never redirects errors to an untrusted redirect URI", async () => {
    const { service } = setup();
    const other = await service.registerClient({
      client_name: "Claude",
      redirect_uris: ["https://evil.example/cb"],
    });
    const bad = {
      ...params(other.client_id, "https://evil.example/cb"),
      response_type: "token",
    };
    await expect(service.validateAuthorizeRequest(bad)).rejects.toMatchObject({
      redirectable: false,
    });
  });

  it("still redirects errors to a trusted redirect URI", async () => {
    const { service } = setup();
    const client = await service.registerClient({
      client_name: "Claude",
      redirect_uris: [TRUSTED],
    });
    const bad = {
      ...params(client.client_id, TRUSTED),
      response_type: "token",
    };
    await expect(service.validateAuthorizeRequest(bad)).rejects.toMatchObject({
      redirectable: true,
    });
  });
});

describe("client id format", () => {
  it("treats a malformed client_id as unknown without touching the store", async () => {
    const { service, store } = setup();
    const getClient = vi.spyOn(store, "getClient");
    await expect(
      service.validateAuthorizeRequest(params("../users/x", TRUSTED)),
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(getClient).not.toHaveBeenCalled();
  });
});

describe("security events", () => {
  async function connected() {
    const ctx = setup();
    const client = await ctx.service.registerClient({
      client_name: "Claude",
      redirect_uris: [TRUSTED],
    });
    const { redirectTo } = await ctx.service.completeAuthorization(
      params(client.client_id, TRUSTED),
      "t",
    );
    const code = new URL(redirectTo).searchParams.get("code") as string;
    const exchange = () =>
      ctx.service.exchangeToken({
        grant_type: "authorization_code",
        client_id: client.client_id,
        code,
        redirect_uri: TRUSTED,
        code_verifier: VERIFIER,
      });
    return { ...ctx, client, exchange };
  }

  it("reports a replayed authorization code without the code itself", async () => {
    const { exchange, onSecurityEvent } = await connected();
    await exchange();
    await expect(exchange()).rejects.toBeDefined();
    expect(onSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "authorization_code_reuse" }),
    );
    expect(JSON.stringify(onSecurityEvent.mock.calls)).not.toMatch(
      /[A-Za-z0-9_-]{43}.*[A-Za-z0-9_-]{43}.*code/,
    );
  });

  it("reports a reused refresh token", async () => {
    const { exchange, client, service, onSecurityEvent, clock } =
      await connected();
    const first = await exchange();
    const refresh = (token: string) =>
      service.exchangeToken({
        grant_type: "refresh_token",
        client_id: client.client_id,
        refresh_token: token,
      });
    await refresh(first.refresh_token);
    clock.now += 61_000;
    await expect(refresh(first.refresh_token)).rejects.toBeDefined();
    expect(onSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "refresh_token_reuse" }),
    );
  });

  it("does not raise a security event for a repeat within the grace window", async () => {
    const { exchange, client, service, onSecurityEvent, clock } =
      await connected();
    const first = await exchange();
    const refresh = (token: string) =>
      service.exchangeToken({
        grant_type: "refresh_token",
        client_id: client.client_id,
        refresh_token: token,
      });
    await refresh(first.refresh_token);
    clock.now += 59_000;
    await expect(refresh(first.refresh_token)).resolves.toBeDefined();
    expect(onSecurityEvent).not.toHaveBeenCalled();
  });

  it("still revokes the grant on authorization code reuse", async () => {
    const { exchange, service, onSecurityEvent } = await connected();
    const first = await exchange();
    await expect(exchange()).rejects.toBeDefined();
    expect(onSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "authorization_code_reuse" }),
    );
    await expect(
      service.verifyAccessToken(first.access_token),
    ).resolves.toBeUndefined();
  });

  it("reports a bulk revocation for a user", async () => {
    const { service, onSecurityEvent } = setup();
    await service.revokeAllForUser("alice");
    expect(onSecurityEvent).toHaveBeenCalledWith({
      type: "user_grants_revoked",
      uid: "alice",
    });
  });
});
