import { describe, expect, it } from "vitest";

import { runSmoke, signInCspProblems } from "../../src/smoke.js";

const BASE = "https://example.web.app";

const GOOD_CSP = [
  "default-src 'none'",
  "script-src 'nonce-abc123' https://www.gstatic.com/firebasejs/11.10.0/ https://apis.google.com",
  "style-src 'nonce-abc123'",
  "connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com",
  "frame-src https://example.firebaseapp.com https://accounts.google.com",
  "frame-ancestors 'none'",
].join("; ");

// The policy that shipped when a stale checkout was deployed (#19, #23).
const STALE_CSP = GOOD_CSP.replace(" https://apis.google.com", "");

describe("signInCspProblems", () => {
  it("accepts the policy the sign-in page needs", () => {
    expect(signInCspProblems(GOOD_CSP)).toEqual([]);
  });

  it("flags the policy that blocks the Firebase Auth popup (the stale deploy)", () => {
    const problems = signInCspProblems(STALE_CSP);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/apis\.google\.com/);
  });

  it("flags a missing header, a missing nonce, and unsafe script sources", () => {
    expect(signInCspProblems(null)).toEqual([
      expect.stringMatching(/no content-security-policy/i),
    ]);
    expect(
      signInCspProblems(
        GOOD_CSP.replace(
          "'nonce-abc123' https://www.gstatic",
          "https://www.gstatic",
        ),
      ).join(" "),
    ).toMatch(/nonce/);
    expect(
      signInCspProblems(
        GOOD_CSP.replace("script-src ", "script-src 'unsafe-inline' "),
      ).join(" "),
    ).toMatch(/unsafe/);
  });
});

interface FakeServer {
  csp?: string | null;
  protectedResource?: unknown;
  mcpStatus?: number;
  mcpChallenge?: string | null;
  authorizeStatus?: number;
}

function fakeFetch(server: FakeServer): typeof fetch {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url,
    );
    const method = init?.method ?? "GET";
    const json = (
      body: unknown,
      status = 200,
      headers: Record<string, string> = {},
    ) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...headers },
      });

    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return json(
        server.protectedResource ?? {
          resource: `${BASE}/mcp`,
          authorization_servers: [BASE],
        },
      );
    }
    if (url.pathname === "/mcp" && method === "POST") {
      const challenge =
        server.mcpChallenge === undefined
          ? `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource"`
          : server.mcpChallenge;
      return json(
        { error: "unauthorized" },
        server.mcpStatus ?? 401,
        challenge === null ? {} : { "www-authenticate": challenge },
      );
    }
    if (url.pathname === "/oauth/register" && method === "POST") {
      return json({ client_id: "c".repeat(43) }, 201);
    }
    if (url.pathname === "/oauth/authorize") {
      const headers: Record<string, string> = {
        "content-type": "text/html; charset=utf-8",
      };
      if (server.csp !== null) {
        headers["content-security-policy"] = server.csp ?? GOOD_CSP;
      }
      return new Response("<html></html>", {
        status: server.authorizeStatus ?? 200,
        headers,
      });
    }
    return new Response("not found", { status: 404 });
  };
}

describe("runSmoke", () => {
  it("passes a healthy deployment", async () => {
    const results = await runSmoke(BASE, fakeFetch({}));

    expect(results.filter((result) => !result.ok)).toEqual([]);
    expect(results.map(({ name }) => name)).toEqual([
      "discovery metadata",
      "unauthenticated /mcp is challenged",
      "sign-in page is served with a usable CSP",
    ]);
  });

  it("fails when a stale deploy brought back the CSP that blocks sign-in", async () => {
    const results = await runSmoke(BASE, fakeFetch({ csp: STALE_CSP }));

    const failed = results.filter((result) => !result.ok);
    expect(failed.map(({ name }) => name)).toEqual([
      "sign-in page is served with a usable CSP",
    ]);
    expect(failed[0]?.detail).toMatch(/apis\.google\.com/);
  });

  it("fails when discovery points at another resource", async () => {
    const results = await runSmoke(
      BASE,
      fakeFetch({
        protectedResource: { resource: "https://other.example/mcp" },
      }),
    );

    expect(results.find((r) => r.name === "discovery metadata")?.ok).toBe(
      false,
    );
  });

  it("fails when /mcp is not challenged", async () => {
    const results = await runSmoke(
      BASE,
      fakeFetch({ mcpStatus: 200, mcpChallenge: null }),
    );

    expect(
      results.find((r) => r.name === "unauthenticated /mcp is challenged")?.ok,
    ).toBe(false);
  });

  it("reports an unreachable server as failures instead of throwing", async () => {
    const offline = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;

    const results = await runSmoke(BASE, offline);

    expect(results.every((result) => !result.ok)).toBe(true);
    expect(results[0]?.detail).toMatch(/fetch failed/);
  });
});
