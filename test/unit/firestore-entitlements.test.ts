import type { Firestore } from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";

import { FirestoreEntitlementReader } from "../../src/adapters/firestore-entitlements.js";

function firestoreWith(
  documents: Record<string, Record<string, unknown> | undefined>,
) {
  const paths: string[] = [];
  const fake = {
    paths,
    doc: vi.fn((path: string) => {
      paths.push(path);
      return {
        get: vi.fn(async () => {
          const data = documents[path];
          return { exists: data !== undefined, data: () => data };
        }),
      };
    }),
  };
  return { fake, firestore: fake as unknown as Firestore };
}

describe("FirestoreEntitlementReader", () => {
  it("is paid only when users/{uid}.plan is exactly 'paid'", async () => {
    const { fake, firestore } = firestoreWith({
      "users/paid-user": { plan: "paid" },
      "users/free-user": { plan: "free" },
      "users/no-plan": { displayName: "Someone" },
      "users/shouting": { plan: "PAID" },
      "users/boolean": { plan: true },
    });
    const reader = new FirestoreEntitlementReader(firestore);

    await expect(reader.isPaid("paid-user")).resolves.toBe(true);
    await expect(reader.isPaid("free-user")).resolves.toBe(false);
    await expect(reader.isPaid("no-plan")).resolves.toBe(false);
    await expect(reader.isPaid("shouting")).resolves.toBe(false);
    await expect(reader.isPaid("boolean")).resolves.toBe(false);
    expect(fake.paths[0]).toBe("users/paid-user");
  });

  it("treats a missing user document as free", async () => {
    const { firestore } = firestoreWith({});

    await expect(
      new FirestoreEntitlementReader(firestore).isPaid("nobody"),
    ).resolves.toBe(false);
  });

  it("refuses an id that could escape the users collection", async () => {
    const { firestore } = firestoreWith({});
    const reader = new FirestoreEntitlementReader(firestore);

    await expect(reader.isPaid("a/b")).rejects.toThrow(/user id/i);
    await expect(reader.isPaid("")).rejects.toThrow(/user id/i);
  });
});
