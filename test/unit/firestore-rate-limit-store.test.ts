import type { Timestamp } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";

import { FirestoreRateLimitStore } from "../../src/adapters/firestore-rate-limit-store.js";
import { FakeFirestore } from "../helpers/fake-firestore.js";

describe("FirestoreRateLimitStore", () => {
  it("counts per key and sets a purge time after the window", async () => {
    const db = new FakeFirestore();
    const store = new FirestoreRateLimitStore(db.asFirestore());
    expect(await store.increment("k:0", 60_000)).toBe(1);
    expect(await store.increment("k:0", 60_000)).toBe(2);
    expect(await store.increment("other:0", 60_000)).toBe(1);
    const doc = db.docs.get("rateLimits/k:0") as Record<string, unknown>;
    expect(doc.count).toBe(2);
    expect((doc.purgeAt as Timestamp).toMillis()).toBeGreaterThanOrEqual(
      60_000,
    );
  });
});
