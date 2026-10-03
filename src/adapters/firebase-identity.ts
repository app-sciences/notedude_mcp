import type { IdentityVerifier, VerifiedIdentity } from "../oauth/ports.js";

export interface IdTokenVerifier {
  verifyIdToken(
    idToken: string,
    checkRevoked?: boolean,
  ): Promise<{ uid: string; auth_time: number }>;
}

export class FirebaseIdentityVerifier implements IdentityVerifier {
  constructor(private readonly auth: IdTokenVerifier) {}

  async verifyIdToken(idToken: string): Promise<VerifiedIdentity> {
    const decoded = await this.auth.verifyIdToken(idToken, true);
    return { uid: decoded.uid, authTime: decoded.auth_time };
  }
}
