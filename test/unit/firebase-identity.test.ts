import { describe, expect, it, vi } from "vitest";

import { FirebaseIdentityVerifier } from "../../src/adapters/firebase-identity.js";

describe("FirebaseIdentityVerifier", () => {
  it("verifies with revocation checks and returns uid and auth time", async () => {
    const verifyIdToken = vi.fn(async () => ({
      uid: "alice",
      auth_time: 1234,
    }));
    const verifier = new FirebaseIdentityVerifier({ verifyIdToken });
    expect(await verifier.verifyIdToken("token")).toEqual({
      uid: "alice",
      authTime: 1234,
    });
    expect(verifyIdToken).toHaveBeenCalledWith("token", true);
  });

  it("propagates verification failures", async () => {
    const verifier = new FirebaseIdentityVerifier({
      verifyIdToken: async () => {
        throw new Error("expired");
      },
    });
    await expect(verifier.verifyIdToken("x")).rejects.toThrow("expired");
  });
});
