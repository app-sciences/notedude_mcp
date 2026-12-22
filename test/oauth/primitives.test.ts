import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  isAllowedRedirectUri,
  redirectTarget,
} from "../../src/oauth/redirect-uri.js";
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
    // The phone app (#83): its own scheme, and Expo Go while testing.
    "app.notedude.mobile:/oauth",
    "app.notedude.mobile:/oauth?from=settings",
    "exp://192.168.1.5:8081/--/oauth",
    "exp://u.expo.dev/--/oauth",
    "exp://abc-anonymous-8081.exp.direct/--/sign-in",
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
    // Other app schemes, and the phone app's forms bent out of shape (#83).
    "otherapp:/oauth",
    "notedude:/oauth",
    "app.notedude.mobile://evil.example/oauth",
    "app.notedude.mobile:oauth",
    "app.notedude.mobile:///oauth",
    "app.notedude.mobile:/oauth#frag",
    "exp://192.168.1.5:8081/oauth",
    "exp://192.168.1.5:8081/--/oauth#frag",
    "exp://user:pass@192.168.1.5:8081/--/oauth",
    "exp:///--/oauth",
    "exps://u.expo.dev/--/oauth",
  ])("rejects %s", (uri) => {
    expect(isAllowedRedirectUri(uri)).toBe(false);
  });
});

describe("where the sign-in page says the user goes (#83)", () => {
  it.each([
    ["https://claude.ai/api/mcp/auth_callback", "claude.ai"],
    ["http://localhost:6274/callback", "localhost:6274"],
    [
      "exp://192.168.1.5:8081/--/oauth",
      "Expo Go on this device (192.168.1.5:8081)",
    ],
    [
      "app.notedude.mobile:/oauth",
      "an app on this device (app.notedude.mobile)",
    ],
  ])("%s -> %s", (uri, label) => {
    expect(redirectTarget(uri)).toBe(label);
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
