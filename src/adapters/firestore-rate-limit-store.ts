import { Timestamp, type Firestore } from "firebase-admin/firestore";

import type { RateLimitStore } from "../rate-limit.js";

export class FirestoreRateLimitStore implements RateLimitStore {
  constructor(private readonly firestore: Firestore) {}

  async increment(key: string, expiresAt: number): Promise<number> {
    const reference = this.firestore.collection("rateLimits").doc(key);
    return this.firestore.runTransaction(async (transaction) => {
      const current = (await transaction.get(reference)).data();
      const count =
        (typeof current?.count === "number" ? current.count : 0) + 1;
      transaction.set(reference, {
        count,
        purgeAt: Timestamp.fromMillis(expiresAt),
      });
      return count;
    });
  }
}
