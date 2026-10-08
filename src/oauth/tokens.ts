import { createHash, randomBytes } from "node:crypto";

/** A 256-bit url-safe random secret. */
export function generateToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Secrets are persisted only as this hash. */
export function hashToken(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}
