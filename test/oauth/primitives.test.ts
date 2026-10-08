import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { isAllowedRedirectUri } from "../../src/oauth/redirect-uri.js";
import { challengeFromVerifier, verifyPkce } from "../../src/oauth/pkce.js";
import { generateToken, hashToken } from "../../src/oauth/tokens.js";

describe("PKCE", () => {
  const verifier = "a".repeat(43);
  const challenge = createHash("sha256").update(verifier).digest("base64url");

  it("derives the S256 challenge", () => {
    expect(challengeFromVerifier(verifier)).toBe(challenge);
  });

  it("accepts the matching verifier", () => {
    expect(verifyPkce(verifier, challenge)).toBe(true);
  });

  it("rejects a different verifier", () => {
    expect(verifyPkce("b".repeat(43), challenge)).toBe(false);
  });

  it.each(["short", "a".repeat(129), `${"a".repeat(42)}!`])(
    "rejects a malformed verifier %#",
    (bad) => {
      expect(verifyPkce(bad, challengeFromVerifier(bad))).toBe(false);
    },
  );
});

describe("redirect URI policy", () => {
  it.each([
    "https://claude.ai/api/mcp/auth_callback",
    "https://example.com/cb?x=1",
    "http://localhost:6274/callback",
    "http://127.0.0.1:8080/cb",
    "http://[::1]:9000/cb",
  ])("allows %s", (uri) => {
    expect(isAllowedRedirectUri(uri)).toBe(true);
  });

  it.each([
    "http://example.com/cb",
    "http://localhost.evil.com/cb",
    "javascript:alert(1)",
    "ftp://example.com/cb",
    "https://example.com/cb#frag",
    "/relative",
    "https://user:pass@example.com/cb",
    "",
  ])("rejects %s", (uri) => {
    expect(isAllowedRedirectUri(uri)).toBe(false);
  });
});

describe("tokens", () => {
  it("generates distinct 256-bit url-safe secrets", () => {
    const first = generateToken();
    const second = generateToken();
    expect(first).not.toBe(second);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("hashes with SHA-256 hex and never returns the secret", () => {
    const secret = "secret-value";
    const hash = hashToken(secret);
    expect(hash).toBe(createHash("sha256").update(secret).digest("hex"));
    expect(hash).not.toContain(secret);
  });
});
