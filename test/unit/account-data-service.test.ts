import { describe, expect, it } from "vitest";

import { AccountDataService } from "../../src/application/account-data-service.js";
import { OAuthService } from "../../src/oauth/service.js";
import {
  FakeAccountDataStore,
  FakeIdentityVerifier,
  FakeOAuthStore,
} from "../helpers/fake-oauth.js";

describe("AccountDataService", () => {
  it("deletes audio data then revokes only that user's grants", async () => {
    const oauthStore = new FakeOAuthStore();
    await oauthStore.saveGrant({
      grantId: "g-alice",
      uid: "alice",
      clientId: "c",
      createdAt: 0,
    });
    await oauthStore.saveGrant({
      grantId: "g-bob",
      uid: "bob",
      clientId: "c",
      createdAt: 0,
    });
    const store = new FakeAccountDataStore();
    const oauth = new OAuthService({
      baseUrl: "https://notedude.example.com",
      store: oauthStore,
      identity: new FakeIdentityVerifier(),
    });
    const service = new AccountDataService({ store, oauth });

    const result = await service.deleteAudioData("alice");

    expect(result).toEqual({ audioNotes: 1, notes: 1, objects: 1 });
    expect(store.deleted).toEqual(["alice"]);
    expect(await oauthStore.isGrantActive("g-alice")).toBe(false);
    expect(await oauthStore.isGrantActive("g-bob")).toBe(true);
  });

  it("keeps the grants if deletion fails so the user can retry", async () => {
    const oauthStore = new FakeOAuthStore();
    await oauthStore.saveGrant({
      grantId: "g",
      uid: "alice",
      clientId: "c",
      createdAt: 0,
    });
    const store = new FakeAccountDataStore();
    store.deleteAudioData = async () => {
      throw new Error("storage down");
    };
    const oauth = new OAuthService({
      baseUrl: "https://notedude.example.com",
      store: oauthStore,
      identity: new FakeIdentityVerifier(),
    });
    const service = new AccountDataService({ store, oauth });

    await expect(service.deleteAudioData("alice")).rejects.toThrow("storage");
    expect(await oauthStore.isGrantActive("g")).toBe(true);
  });
});
