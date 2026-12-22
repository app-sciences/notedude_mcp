import type {
  AuthCodeRecord,
  ConsumeCodeResult,
  GrantRecord,
  IdentityVerifier,
  OAuthClient,
  OAuthStore,
  RotateRefreshResult,
  TokenRecord,
  VerifiedIdentity,
} from "../../src/oauth/ports.js";

export class FakeOAuthStore implements OAuthStore {
  clients = new Map<string, OAuthClient>();
  grants = new Map<string, GrantRecord & { revokedAt?: number }>();
  codes = new Map<string, AuthCodeRecord & { usedAt?: number }>();
  tokens = new Map<
    string,
    TokenRecord & { rotatedAt?: number; replacedBy?: string }
  >();

  async saveClient(client: OAuthClient): Promise<void> {
    this.clients.set(client.clientId, client);
  }
  async getClient(clientId: string): Promise<OAuthClient | undefined> {
    return this.clients.get(clientId);
  }
  async saveGrant(grant: GrantRecord): Promise<void> {
    this.grants.set(grant.grantId, { ...grant });
  }
  async isGrantActive(grantId: string): Promise<boolean> {
    const grant = this.grants.get(grantId);
    return grant !== undefined && grant.revokedAt === undefined;
  }
  async revokeGrant(grantId: string, now: number): Promise<void> {
    const grant = this.grants.get(grantId);
    if (grant && grant.revokedAt === undefined) grant.revokedAt = now;
  }
  async revokeGrantsForUser(uid: string, now: number): Promise<void> {
    for (const grant of this.grants.values()) {
      if (grant.uid === uid && grant.revokedAt === undefined)
        grant.revokedAt = now;
    }
  }
  async saveCode(hash: string, code: AuthCodeRecord): Promise<void> {
    this.codes.set(hash, { ...code });
  }
  async consumeCode(hash: string, now: number): Promise<ConsumeCodeResult> {
    const code = this.codes.get(hash);
    if (!code) return { status: "missing" };
    if (code.usedAt !== undefined)
      return { status: "reused", grantId: code.grantId };
    code.usedAt = now;
    return { status: "ok", code };
  }
  async saveToken(hash: string, token: TokenRecord): Promise<void> {
    this.tokens.set(hash, { ...token });
  }
  async getToken(hash: string): Promise<TokenRecord | undefined> {
    return this.tokens.get(hash);
  }
  async rotateRefreshToken(
    hash: string,
    now: number,
  ): Promise<RotateRefreshResult> {
    const token = this.tokens.get(hash);
    if (token?.kind !== "refresh") return { status: "missing" };
    const reused = { status: "reused", grantId: token.grantId } as const;
    if (token.rotatedAt !== undefined) return reused;
    if (token.replaces !== undefined) {
      const previous = this.tokens.get(token.replaces);
      if (!previous) return { status: "missing" };
      if (previous.rotatedAt === undefined) {
        previous.rotatedAt = now;
        previous.replacedBy = hash;
      } else if (previous.replacedBy !== hash) {
        return reused;
      }
    }
    return { status: "ok", token };
  }
}

export class FakeIdentityVerifier implements IdentityVerifier {
  readonly identities = new Map<string, VerifiedIdentity>();
  async verifyIdToken(idToken: string): Promise<VerifiedIdentity> {
    const identity = this.identities.get(idToken);
    if (!identity) throw new Error("invalid id token");
    return identity;
  }
}

import type { RateLimitStore } from "../../src/rate-limit.js";
import type { AccountDataStore } from "../../src/application/account-data-service.js";

export class FakeRateLimitStore implements RateLimitStore {
  readonly counts = new Map<string, number>();
  async increment(key: string): Promise<number> {
    const next = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, next);
    return next;
  }
}

export class FakeAccountDataStore implements AccountDataStore {
  readonly deleted: string[] = [];
  async deleteAudioData(uid: string) {
    this.deleted.push(uid);
    return { audioNotes: 1, notes: 1, objects: 1 };
  }
}
