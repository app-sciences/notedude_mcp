export interface OAuthClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  createdAt: number;
}

export interface AuthCodeRecord {
  uid: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource?: string;
  grantId: string;
  expiresAt: number;
}

export interface TokenRecord {
  kind: "access" | "refresh";
  grantId: string;
  uid: string;
  clientId: string;
  expiresAt: number;
}

export interface GrantRecord {
  grantId: string;
  uid: string;
  clientId: string;
  createdAt: number;
}

export type ConsumeCodeResult =
  | { status: "ok"; code: AuthCodeRecord }
  | { status: "reused"; grantId: string }
  | { status: "missing" };

export type RotateRefreshResult =
  /**
   * `replayed` is set when the token had already been rotated, but within the grace window, so
   * this is a repeat of a recent refresh (a lost response, a parallel session) and not theft.
   */
  | { status: "ok"; token: TokenRecord; replayed?: true }
  | { status: "reused"; grantId: string }
  | { status: "missing" };

/** Persistence for OAuth state. Codes and tokens are keyed by the SHA-256 of the secret. */
export interface OAuthStore {
  saveClient(client: OAuthClient): Promise<void>;
  getClient(clientId: string): Promise<OAuthClient | undefined>;
  saveGrant(grant: GrantRecord): Promise<void>;
  isGrantActive(grantId: string): Promise<boolean>;
  revokeGrant(grantId: string, now: number): Promise<void>;
  revokeGrantsForUser(uid: string, now: number): Promise<void>;
  saveCode(hash: string, code: AuthCodeRecord): Promise<void>;
  /** Atomically marks a code used. A second call reports `reused`. */
  consumeCode(hash: string, now: number): Promise<ConsumeCodeResult>;
  saveToken(hash: string, token: TokenRecord): Promise<void>;
  getToken(hash: string): Promise<TokenRecord | undefined>;
  /**
   * Atomically marks a refresh token rotated. A repeat presentation within `graceMs` of the
   * rotation reports `ok` with `replayed`, without moving the rotation time (so the window
   * never extends). A repeat after that reports `reused`.
   */
  rotateRefreshToken(
    hash: string,
    now: number,
    graceMs: number,
  ): Promise<RotateRefreshResult>;
}

export interface VerifiedIdentity {
  uid: string;
  /** Seconds since the epoch at which the user last authenticated. */
  authTime: number;
}

/** Verifies a Firebase ID token. Rejects when the token is invalid or revoked. */
export interface IdentityVerifier {
  verifyIdToken(idToken: string): Promise<VerifiedIdentity>;
}
