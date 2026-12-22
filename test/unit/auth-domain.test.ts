import { describe, expect, it, vi } from "vitest";
import { chooseAuthDomain, handlerUri } from "../../src/auth-domain.js";

// Which domain the sign-in page hands to Firebase (#81). See "Configuration" in
// docs/specs/002-per-user-oauth.md.

const HOST = "mcp.example.test";
const SETTINGS = {
  environment: "production",
  publicBaseUrl: `https://${HOST}`,
  projectId: "demo",
  apiKey: "web-api-key",
  override: "",
};
const AUTH_URI = "https://accounts.google.com/o/oauth2/auth?client_id=demo";
const ACCEPTED =
  "https://accounts.google.com/v3/signin/identifier?client_id=demo";
const MISMATCH = `https://accounts.google.com/signin/oauth/error/v2?authError=${Buffer.from(
  "\n\u0015redirect_uri_mismatch\u0012 You can't sign in",
  "latin1",
).toString("base64url")}`;

type Answer = () => Response;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });
const redirect = (location: string) =>
  new Response(null, { status: 302, headers: { location } });

function fakeFetch(answers: { firebase?: Answer; google?: Answer }) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "identitytoolkit.googleapis.com") {
      return (answers.firebase ?? (() => json({ authUri: AUTH_URI })))();
    }
    return (answers.google ?? (() => redirect(ACCEPTED)))();
  });
}

const choose = (
  settings: Partial<typeof SETTINGS>,
  fetchFn: ReturnType<typeof fakeFetch>,
) =>
  chooseAuthDomain({ ...SETTINGS, ...settings }, fetchFn as typeof fetch, {
    retryDelayMs: 0,
  });

describe("chooseAuthDomain", () => {
  it("uses the server's own host when Google accepts it", async () => {
    const fetchFn = fakeFetch({});

    const choice = await choose({}, fetchFn);

    expect(choice).toEqual({ authDomain: HOST });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toContain("accounts:createAuthUri?key=web-api-key");
    expect(JSON.parse(init.body as string)).toEqual({
      providerId: "google.com",
      continueUri: `https://${HOST}/__/auth/handler`,
    });
    expect(fetchFn.mock.calls[1]).toEqual([AUTH_URI, { redirect: "manual" }]);
  });

  it("does not count the project's default domain as a choice", async () => {
    const choice = await choose(
      { override: "demo.firebaseapp.com" },
      fakeFetch({}),
    );

    expect(choice.authDomain).toBe(HOST);
  });

  it("lets any other configured value win without asking Google", async () => {
    const fetchFn = fakeFetch({});

    const choice = await choose(
      { override: "data-project.firebaseapp.com" },
      fetchFn,
    );

    expect(choice).toEqual({ authDomain: "data-project.firebaseapp.com" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("stops a production deploy when Google refuses the host", async () => {
    const choice = await choose(
      {},
      fakeFetch({ google: () => redirect(MISMATCH) }),
    );

    expect(choice.authDomain).toBeUndefined();
    expect(choice.error).toContain(handlerUri(HOST));
    expect(choice.error).toMatch(/redirect URI/i);
  });

  it("stops a production deploy when Firebase refuses the host", async () => {
    const choice = await choose(
      {},
      fakeFetch({
        firebase: () =>
          json(
            { error: { message: "UNAUTHORIZED_DOMAIN : not allowed" } },
            400,
          ),
      }),
    );

    expect(choice.authDomain).toBeUndefined();
    expect(choice.error).toMatch(/authorized domains/i);
    expect(choice.error).toContain(HOST);
  });

  it("falls back to the pop-up's domain on dev, with a warning", async () => {
    const choice = await choose(
      { environment: "dev" },
      fakeFetch({ google: () => redirect(MISMATCH) }),
    );

    expect(choice.authDomain).toBe("demo.firebaseapp.com");
    expect(choice.error).toBeUndefined();
    expect(choice.warning).toContain(handlerUri(HOST));
  });

  it.each([
    ["an outage", { firebase: () => json({ error: {} }, 503) }],
    ["a page Google adds later", { google: () => json({}, 200) }],
    [
      "another Google error",
      { google: () => redirect("https://accounts.google.com/other") },
    ],
  ])("is not blocked by %s, and says so", async (_name, answers) => {
    const choice = await choose({}, fakeFetch(answers));

    expect(choice.authDomain).toBe(HOST);
    expect(choice.warning).toMatch(/could not check/i);
  });

  it("asks again after a network error", async () => {
    let calls = 0;
    const fetchFn = fakeFetch({
      firebase: () => {
        calls += 1;
        if (calls < 3) throw new TypeError("fetch failed");
        return json({ authUri: AUTH_URI });
      },
      google: () => redirect(MISMATCH),
    });

    const choice = await choose({}, fetchFn);

    expect(calls).toBe(3);
    expect(choice.error).toContain(handlerUri(HOST));
  });
});
