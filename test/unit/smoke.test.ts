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
  /** false: a release from before #83, which refuses the phone app's return addresses. */
  phoneRedirects?: boolean;
  /** true: a server that wrongly accepts `app.notedude.mobile://...`. */
  acceptsDoubleSlash?: boolean;
  /** false: a sign-in page without the Return to the app link. */
  returnLink?: boolean;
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
      const [redirect] = (
        JSON.parse(init?.body as string) as { redirect_uris: string[] }
      ).redirect_uris;
      const phone = !redirect!.startsWith("http");
      const doubleSlash = redirect!.startsWith("app.notedude.mobile://");
      if (doubleSlash && !server.acceptsDoubleSlash)
        return json({ error: "invalid_redirect_uri" }, 400);
      if (phone && server.phoneRedirects === false)
        return json({ error: "invalid_redirect_uri" }, 400);
      return json({ client_id: "c".repeat(43) }, 201);
    }
    if (url.pathname === "/oauth/authorize") {
      const headers: Record<string, string> = {
        "content-type": "text/html; charset=utf-8",
      };
      if (server.csp !== null) {
        headers["content-security-policy"] = server.csp ?? GOOD_CSP;
      }
      const redirect = url.searchParams.get("redirect_uri") ?? "";
      const target = redirect.startsWith("exp:")
        ? `<p>You will return to Expo Go on this device (${new URL(redirect).host}).</p>`
        : "";
      const link =
        server.returnLink === false
          ? ""
          : '<p id="return" hidden><a id="return-link">Return to the app</a></p>';
      return new Response(`<html>${target}${link}</html>`, {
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
      "the phone app's return addresses are accepted",
    ]);
  });

  it("fails on a release that refuses the phone app's return addresses (#83)", async () => {
    const results = await runSmoke(BASE, fakeFetch({ phoneRedirects: false }));

    const failed = results.filter((result) => !result.ok);
    expect(failed.map(({ name }) => name)).toEqual([
      "the phone app's return addresses are accepted",
    ]);
    expect(failed[0]?.detail).toMatch(/app\.notedude\.mobile:\/oauth/);
  });

  it("fails when the app address with two slashes is accepted", async () => {
    const results = await runSmoke(
      BASE,
      fakeFetch({ acceptsDoubleSlash: true }),
    );

    expect(
      results.find(
        (r) => r.name === "the phone app's return addresses are accepted",
      )?.detail,
    ).toMatch(/app\.notedude\.mobile:\/\/oauth/);
  });

  it("fails when the sign-in page has no Return to the app link", async () => {
    const results = await runSmoke(BASE, fakeFetch({ returnLink: false }));

    expect(
      results.find(
        (r) => r.name === "the phone app's return addresses are accepted",
      )?.detail,
    ).toMatch(/Return to the app/);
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
