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
  /** On a refresh token issued by a renewal: the hash of the refresh token it replaces. */
  replaces?: string;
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
  | { status: "ok"; token: TokenRecord }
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
  /**
   * Saves a token. When it `replaces` another, that one's record is kept at least as long as this
   * one's, so it can still tell which replacement was used.
   */
  saveToken(hash: string, token: TokenRecord): Promise<void>;
  getToken(hash: string): Promise<TokenRecord | undefined>;
  /**
   * Checks a refresh token presented for renewal and atomically retires the one it replaces.
   *
   * The token itself stays usable: a client that loses the answer to a renewal has only this token
   * to try again with. It is retired when one of its replacements is presented here, and reports
   * `reused` from then on, and so does every other replacement of the same token.
   */
  rotateRefreshToken(hash: string, now: number): Promise<RotateRefreshResult>;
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
