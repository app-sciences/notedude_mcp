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

  it("rotates a refresh token once and reports reuse after the grace window", async () => {
    const { store } = setup();
    const token = {
      kind: "refresh" as const,
      grantId: "g1",
      uid: "alice",
      clientId: "c1",
      expiresAt: 9_000,
    };
    await store.saveToken("rt", token);
    expect(await store.rotateRefreshToken("rt", 1_000, 60_000)).toEqual({
      status: "ok",
      token,
    });
    expect(await store.rotateRefreshToken("rt", 62_000, 60_000)).toEqual({
      status: "reused",
      grantId: "g1",
    });
    expect(await store.rotateRefreshToken("none", 2, 60_000)).toEqual({
      status: "missing",
    });
  });

  it("accepts a repeat within the grace window without moving the rotation time", async () => {
    const { store } = setup();
    const token = {
      kind: "refresh" as const,
      grantId: "g1",
      uid: "alice",
      clientId: "c1",
      expiresAt: 900_000,
    };
    await store.saveToken("rt", token);
    await store.rotateRefreshToken("rt", 1_000, 60_000);
    expect(await store.rotateRefreshToken("rt", 40_000, 60_000)).toEqual({
      status: "ok",
      token,
      replayed: true,
    });
    // The window is measured from the original rotation, not the repeat.
    expect(await store.rotateRefreshToken("rt", 61_000, 60_000)).toMatchObject({
      status: "ok",
      replayed: true,
    });
    expect(await store.rotateRefreshToken("rt", 61_001, 60_000)).toEqual({
      status: "reused",
      grantId: "g1",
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
    expect(await store.rotateRefreshToken("at", 1, 60_000)).toEqual({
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
