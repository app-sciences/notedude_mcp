import { Timestamp } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";

import { FirestoreOAuthStore } from "../../src/adapters/firestore-oauth-store.js";
import { FakeFirestore } from "../helpers/fake-firestore.js";

function setup() {
  const db = new FakeFirestore();
  return { db, store: new FirestoreOAuthStore(db.asFirestore()) };
}

const code = {
  uid: "alice",
  clientId: "c1",
  redirectUri: "https://claude.ai/cb",
  codeChallenge: "x".repeat(43),
  grantId: "g1",
  expiresAt: 5_000,
};

describe("FirestoreOAuthStore", () => {
  it("round-trips a client", async () => {
    const { store } = setup();
    const client = {
      clientId: "c1",
      clientName: "Claude",
      redirectUris: ["https://claude.ai/cb"],
      createdAt: 1,
    };
    await store.saveClient(client);
    expect(await store.getClient("c1")).toEqual(client);
    expect(await store.getClient("missing")).toBeUndefined();
  });

  it("tracks grant activity and revocation", async () => {
    const { store } = setup();
    await store.saveGrant({
      grantId: "g1",
      uid: "alice",
      clientId: "c",
      createdAt: 1,
    });
    expect(await store.isGrantActive("g1")).toBe(true);
    expect(await store.isGrantActive("nope")).toBe(false);
    await store.revokeGrant("g1", 2);
    expect(await store.isGrantActive("g1")).toBe(false);
  });

  it("revoking a missing grant is a no-op", async () => {
    const { store, db } = setup();
    await store.revokeGrant("nope", 1);
    expect(db.docs.size).toBe(0);
  });

  it("revokes only the given user's active grants", async () => {
    const { store } = setup();
    await store.saveGrant({
      grantId: "a1",
      uid: "alice",
      clientId: "c",
      createdAt: 1,
    });
    await store.saveGrant({
      grantId: "a2",
      uid: "alice",
      clientId: "c",
      createdAt: 1,
    });
    await store.saveGrant({
      grantId: "b1",
      uid: "bob",
      clientId: "c",
      createdAt: 1,
    });
    await store.revokeGrantsForUser("alice", 9);
    expect(await store.isGrantActive("a1")).toBe(false);
    expect(await store.isGrantActive("a2")).toBe(false);
    expect(await store.isGrantActive("b1")).toBe(true);
  });

  it("consumes a code once and reports reuse afterwards", async () => {
    const { store } = setup();
    await store.saveCode("hash", code);
    const first = await store.consumeCode("hash", 100);
    expect(first).toEqual({ status: "ok", code });
    expect(await store.consumeCode("hash", 101)).toEqual({
      status: "reused",
      grantId: "g1",
    });
    expect(await store.consumeCode("other", 101)).toEqual({
      status: "missing",
    });
  });

  it("stores expiry as a Timestamp, and keeps used records past expiry for reuse detection", async () => {
    const { store, db } = setup();
    await store.saveCode("hash", code);
    const stored = db.docs.get("oauthCodes/hash") as Record<string, unknown>;
    expect(stored.expiresAt).toBeInstanceOf(Timestamp);
    const purge = (stored.purgeAt as Timestamp).toMillis();
    expect(purge).toBeGreaterThan(code.expiresAt + 86_400_000);
  });

  describe("renewing a refresh token", () => {
    const token = {
      kind: "refresh" as const,
      grantId: "g1",
      uid: "alice",
      clientId: "c1",
      expiresAt: 9_000,
    };
    const replacement = { ...token, expiresAt: 20_000, replaces: "rt" };
    const reused = { status: "reused", grantId: "g1" };
    const purge = (db: FakeFirestore, hash: string) =>
      (db.docs.get(`oauthTokens/${hash}`)?.purgeAt as Timestamp).toMillis();

    it("allows a token until its replacement is used, then reports reuse", async () => {
      const { store } = setup();
      await store.saveToken("rt", token);
      expect(await store.rotateRefreshToken("rt", 1)).toEqual({
        status: "ok",
        token,
      });
      await store.saveToken("rt2", replacement);
      expect(await store.rotateRefreshToken("rt", 2)).toEqual({
        status: "ok",
        token,
      });

      expect(await store.rotateRefreshToken("rt2", 3)).toEqual({
        status: "ok",
        token: replacement,
      });
      expect(await store.rotateRefreshToken("rt", 4)).toEqual(reused);
    });

    it("records which replacement retired the token, and when", async () => {
      const { store, db } = setup();
      await store.saveToken("rt", token);
      await store.saveToken("rt2", replacement);
      await store.rotateRefreshToken("rt2", 3);
      await store.rotateRefreshToken("rt2", 5); // a repeat changes nothing

      expect(db.docs.get("oauthTokens/rt")).toMatchObject({
        rotatedAt: Timestamp.fromMillis(3),
        replacedBy: "rt2",
      });
      expect(db.docs.get("oauthTokens/rt2")).not.toHaveProperty("rotatedAt");
    });

    it("lets only one of two replacements win", async () => {
      const { store } = setup();
      await store.saveToken("rt", token);
      await store.saveToken("rt2", replacement);
      await store.saveToken("rt2b", replacement);

      expect((await store.rotateRefreshToken("rt2", 3)).status).toBe("ok");
      expect(await store.rotateRefreshToken("rt2b", 4)).toEqual(reused);
      expect((await store.rotateRefreshToken("rt2", 5)).status).toBe("ok");
    });

    it("keeps the old token's record as long as its replacement's", async () => {
      const { store, db } = setup();
      await store.saveToken("rt", token);
      const before = purge(db, "rt");
      await store.saveToken("rt2", replacement);

      expect(purge(db, "rt")).toBeGreaterThan(before);
      expect(purge(db, "rt")).toBe(purge(db, "rt2"));
      expect((await store.getToken("rt"))?.expiresAt).toBe(token.expiresAt);
    });

    it("reports a token retired before replacements were recorded as reused", async () => {
      const { store, db } = setup();
      await store.saveToken("rt", token);
      db.write("oauthTokens/rt", { rotatedAt: Timestamp.fromMillis(1) }, true);

      expect(await store.rotateRefreshToken("rt", 2)).toEqual(reused);
    });

    it("refuses an unknown token, and one whose predecessor's record is gone", async () => {
      const { store, db } = setup();
      expect(await store.rotateRefreshToken("none", 2)).toEqual({
        status: "missing",
      });
      await store.saveToken("rt", token);
      await store.saveToken("rt2", replacement);
      db.docs.delete("oauthTokens/rt");
      expect(await store.rotateRefreshToken("rt2", 2)).toEqual({
        status: "missing",
      });
    });
  });

  it("does not rotate an access token", async () => {
    const { store } = setup();
    await store.saveToken("at", {
      kind: "access",
      grantId: "g1",
      uid: "alice",
      clientId: "c1",
      expiresAt: 9_000,
    });
    expect(await store.rotateRefreshToken("at", 1)).toEqual({
      status: "missing",
    });
  });

  it("round-trips a token", async () => {
    const { store } = setup();
    const token = {
      kind: "access" as const,
      grantId: "g1",
      uid: "alice",
      clientId: "c1",
      expiresAt: 9_000,
    };
    await store.saveToken("at", token);
    expect(await store.getToken("at")).toEqual(token);
    expect(await store.getToken("none")).toBeUndefined();
  });
});
