import { Timestamp, type Firestore } from "firebase-admin/firestore";

import type {
  AuthCodeRecord,
  ConsumeCodeResult,
  GrantRecord,
  OAuthClient,
  OAuthStore,
  RotateRefreshResult,
  TokenRecord,
} from "../oauth/ports.js";

/**
 * Used and rotated records are kept this long past expiry so that replaying a spent code or
 * refresh token can still be detected. The TTL policy is set on `purgeAt`.
 */
const RETENTION_AFTER_EXPIRY_MS = 7 * 86_400_000;

function millis(value: unknown): number {
  return value instanceof Timestamp ? value.toMillis() : 0;
}

function purgeAt(expiresAt: number): Timestamp {
  return Timestamp.fromMillis(expiresAt + RETENTION_AFTER_EXPIRY_MS);
}

export class FirestoreOAuthStore implements OAuthStore {
  constructor(private readonly firestore: Firestore) {}

  async saveClient(client: OAuthClient): Promise<void> {
    await this.#clients()
      .doc(client.clientId)
      .set({
        clientName: client.clientName,
        redirectUris: client.redirectUris,
        createdAt: Timestamp.fromMillis(client.createdAt),
      });
  }

  async getClient(clientId: string): Promise<OAuthClient | undefined> {
    const snapshot = await this.#clients().doc(clientId).get();
    const data = snapshot.data();
    if (!data) return undefined;
    return {
      clientId,
      clientName: String(data.clientName ?? ""),
      redirectUris: Array.isArray(data.redirectUris)
        ? data.redirectUris.filter(
            (uri): uri is string => typeof uri === "string",
          )
        : [],
      createdAt: millis(data.createdAt),
    };
  }

  async saveGrant(grant: GrantRecord): Promise<void> {
    await this.#grants()
      .doc(grant.grantId)
      .set({
        uid: grant.uid,
        clientId: grant.clientId,
        createdAt: Timestamp.fromMillis(grant.createdAt),
      });
  }

  async isGrantActive(grantId: string): Promise<boolean> {
    const data = (await this.#grants().doc(grantId).get()).data();
    return data !== undefined && data.revokedAt === undefined;
  }

  async revokeGrant(grantId: string, now: number): Promise<void> {
    const reference = this.#grants().doc(grantId);
    const data = (await reference.get()).data();
    if (data && data.revokedAt === undefined) {
      await reference.update({ revokedAt: Timestamp.fromMillis(now) });
    }
  }

  async revokeGrantsForUser(uid: string, now: number): Promise<void> {
    const snapshot = await this.#grants().where("uid", "==", uid).get();
    await Promise.all(
      snapshot.docs
        .filter((document) => document.data().revokedAt === undefined)
        .map((document) =>
          document.ref.update({ revokedAt: Timestamp.fromMillis(now) }),
        ),
    );
  }

  async saveCode(hash: string, code: AuthCodeRecord): Promise<void> {
    await this.#codes()
      .doc(hash)
      .set({
        uid: code.uid,
        clientId: code.clientId,
        redirectUri: code.redirectUri,
        codeChallenge: code.codeChallenge,
        ...(code.resource !== undefined ? { resource: code.resource } : {}),
        grantId: code.grantId,
        expiresAt: Timestamp.fromMillis(code.expiresAt),
        purgeAt: purgeAt(code.expiresAt),
      });
  }

  async consumeCode(hash: string, now: number): Promise<ConsumeCodeResult> {
    const reference = this.#codes().doc(hash);
    return this.firestore.runTransaction(async (transaction) => {
      const data = (await transaction.get(reference)).data();
      if (!data) return { status: "missing" } as const;
      const grantId = String(data.grantId);
      if (data.usedAt !== undefined) {
        return { status: "reused", grantId } as const;
      }
      transaction.update(reference, { usedAt: Timestamp.fromMillis(now) });
      return {
        status: "ok",
        code: {
          uid: String(data.uid),
          clientId: String(data.clientId),
          redirectUri: String(data.redirectUri),
          codeChallenge: String(data.codeChallenge),
          ...(typeof data.resource === "string"
            ? { resource: data.resource }
            : {}),
          grantId,
          expiresAt: millis(data.expiresAt),
        },
      } as const;
    });
  }

  async saveToken(hash: string, token: TokenRecord): Promise<void> {
    const batch = this.firestore.batch();
    batch.set(this.#tokens().doc(hash), {
      kind: token.kind,
      grantId: token.grantId,
      uid: token.uid,
      clientId: token.clientId,
      expiresAt: Timestamp.fromMillis(token.expiresAt),
      ...(token.replaces !== undefined ? { replaces: token.replaces } : {}),
      purgeAt: purgeAt(token.expiresAt),
    });
    if (token.replaces !== undefined) {
      batch.update(this.#tokens().doc(token.replaces), {
        purgeAt: purgeAt(token.expiresAt),
      });
    }
    await batch.commit();
  }

  async getToken(hash: string): Promise<TokenRecord | undefined> {
    const data = (await this.#tokens().doc(hash).get()).data();
    return data ? toToken(data) : undefined;
  }

  async rotateRefreshToken(
    hash: string,
    now: number,
  ): Promise<RotateRefreshResult> {
    const reference = this.#tokens().doc(hash);
    return this.firestore.runTransaction(async (transaction) => {
      const data = (await transaction.get(reference)).data();
      if (data?.kind !== "refresh") return { status: "missing" } as const;
      const reused = {
        status: "reused",
        grantId: String(data.grantId),
      } as const;
      if (data.rotatedAt !== undefined) return reused;

      const token = toToken(data);
      if (token.replaces !== undefined) {
        const previous = this.#tokens().doc(token.replaces);
        const previousData = (await transaction.get(previous)).data();
        // Its record outlives this token's, so this only happens if someone removed it by hand.
        if (!previousData) return { status: "missing" } as const;
        if (previousData.rotatedAt === undefined) {
          transaction.update(previous, {
            rotatedAt: Timestamp.fromMillis(now),
            replacedBy: hash,
          });
        } else if (previousData.replacedBy !== hash) {
          return reused;
        }
      }
      return { status: "ok", token } as const;
    });
  }

  #clients() {
    return this.firestore.collection("oauthClients");
  }
  #grants() {
    return this.firestore.collection("oauthGrants");
  }
  #codes() {
    return this.firestore.collection("oauthCodes");
  }
  #tokens() {
    return this.firestore.collection("oauthTokens");
  }
}

function toToken(data: FirebaseFirestore.DocumentData): TokenRecord {
  return {
    kind: data.kind === "refresh" ? "refresh" : "access",
    grantId: String(data.grantId),
    uid: String(data.uid),
    clientId: String(data.clientId),
    expiresAt: millis(data.expiresAt),
    ...(typeof data.replaces === "string" ? { replaces: data.replaces } : {}),
  };
}
