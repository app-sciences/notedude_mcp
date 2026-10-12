import type { Firestore } from "firebase-admin/firestore";

import type { EntitlementReader } from "../application/ports.js";

/**
 * Reads the plan from `users/{uid}.plan`. Only the exact string "paid" is a paid plan; a
 * missing document or any other value is the free plan. NoteDude's security rules do not
 * match this document, so a client cannot write its own plan; only the Admin SDK can.
 */
export class FirestoreEntitlementReader implements EntitlementReader {
  constructor(private readonly firestore: Firestore) {}

  async isPaid(userId: string): Promise<boolean> {
    if (userId === "" || userId.includes("/")) {
      throw new Error("A valid NoteDude user id is required.");
    }
    const snapshot = await this.firestore.doc(`users/${userId}`).get();
    if (!snapshot.exists) return false;
    return snapshot.data()?.plan === "paid";
  }
}
