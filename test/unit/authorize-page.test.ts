import { describe, expect, it, vi } from "vitest";
import {
  contentSecurityPolicy,
  renderAuthorizePage,
} from "../../src/oauth/authorize-page.js";

// Runs the sign-in page's own script against a fake Firebase and a fake browser (#81).
// See "Google sign-in" in docs/specs/002-per-user-oauth.md.

const HOST = "mcp.example.test";
const PARAMS = {
  response_type: "code",
  client_id: "client-a",
  redirect_uri: "https://claude.ai/api/mcp/auth_callback",
  state: "s1",
};
const BACK_TO_APP = "https://claude.ai/api/mcp/auth_callback?code=c&state=s1";

type Listener = (event?: unknown) => unknown;

class FakeElement {
  textContent = "";
  disabled = false;
  dataset: Record<string, string> = {};
  readonly listeners = new Map<string, Listener>();
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, listener);
  }
  async click() {
    if (!this.disabled) await this.listeners.get("click")?.();
  }
}

const unescape = (value: string) =>
  value
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

/** One tab: its session storage outlives each page load, as in a browser. */
function openTab() {
  const stored = new Map<string, string>();
  const sessionStorage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  };

  async function load(
    options: {
      params?: Record<string, string>;
      authDomain?: string;
      redirectResult?: unknown;
      complete?: { status: number; body: unknown };
    } = {},
  ) {
    const html = renderAuthorizePage({
      clientName: "Claude",
      redirectHost: "claude.ai",
      trusted: true,
      params: options.params ?? PARAMS,
      config: {
        apiKey: "web-api-key",
        authDomain: options.authDomain ?? HOST,
        projectId: "demo",
      },
      nonce: "n",
    });

    const elements = new Map<string, FakeElement>();
    for (const [, id] of html.matchAll(/ id="([^"]+)"/g)) {
      elements.set(id as string, new FakeElement());
    }
    const element = (id: string) => {
      const found = elements.get(id);
      if (!found) throw new Error(`The page has no #${id}.`);
      return found;
    };
    const data = (name: string) =>
      unescape(
        new RegExp(`data-${name}="([^"]*)"`).exec(html)?.[1] ?? "missing",
      );
    element("app").dataset = { params: data("params"), config: data("config") };

    const user = { getIdToken: async () => "id-token" };
    const firebase = {
      initializeApp: vi.fn((config: unknown) => config),
      getAuth: vi.fn(() => "auth"),
      GoogleAuthProvider: vi.fn(function GoogleAuthProvider() {}),
      signInWithPopup: vi.fn(async () => ({ user })),
      signInWithRedirect: vi.fn(async () => undefined),
      getRedirectResult: vi.fn(async () => {
        if (options.redirectResult instanceof Error)
          throw options.redirectResult;
        return options.redirectResult === undefined ? { user } : null;
      }),
    };
    const assign = vi.fn();
    const windowListeners = new Map<string, Listener>();
    const answer = options.complete ?? {
      status: 200,
      body: { redirect_to: BACK_TO_APP },
    };
    const fetchFn = vi.fn(
      async (_url: string, _init: { body: string }) =>
        new Response(JSON.stringify(answer.body), { status: answer.status }),
    );
    const globals = {
      ...firebase,
      document: { getElementById: element },
      window: {
        location: { host: HOST, assign },
        addEventListener: (type: string, listener: Listener) =>
          windowListeners.set(type, listener),
      },
      sessionStorage,
      fetch: fetchFn,
    };

    const script = /<script type="module"[^>]*>([\s\S]*?)<\/script>/.exec(
      html,
    )?.[1];
    if (!script) throw new Error("The page has no script.");
    const AsyncFunction = (async () => undefined).constructor as new (
      ...args: string[]
    ) => (...values: unknown[]) => Promise<void>;
    const run = new AsyncFunction(
      ...Object.keys(globals),
      `"use strict";${script.replace(/^import .*$/gm, "")}`,
    );
    await run(...Object.values(globals));

    return { element, firebase, assign, fetchFn, windowListeners };
  }
  return { load, stored };
}

const sentTo = (page: { fetchFn: { mock: { calls: unknown[][] } } }) =>
  page.fetchFn.mock.calls.map(([url, init]) => ({
    url,
    body: JSON.parse((init as { body: string }).body) as unknown,
  }));

describe("sign-in page on its own auth domain", () => {
  it("waits for the user, then goes to Google in the same tab", async () => {
    const page = await openTab().load();
    expect(page.firebase.getAuth).not.toHaveBeenCalled();

    await page.element("approve").click();

    expect(page.firebase.signInWithRedirect).toHaveBeenCalledTimes(1);
    expect(page.firebase.signInWithPopup).not.toHaveBeenCalled();
    expect(page.fetchFn).not.toHaveBeenCalled();
  });

  it("finishes the approved request when Google sends the user back", async () => {
    const tab = openTab();
    await (await tab.load()).element("approve").click();

    const back = await tab.load();

    expect(sentTo(back)).toEqual([
      {
        url: "/oauth/authorize/complete",
        body: { id_token: "id-token", params: PARAMS },
      },
    ]);
    expect(back.assign).toHaveBeenCalledExactlyOnceWith(BACK_TO_APP);
  });

  it("offers a Return to the app link when the address is an app's (#83)", async () => {
    const appUri = "exp://192.168.1.5:8081/--/oauth";
    const appBack = `${appUri}?code=c&state=s1`;
    const tab = openTab();
    const params = { ...PARAMS, redirect_uri: appUri };
    await (await tab.load({ params })).element("approve").click();

    const back = await tab.load({
      params,
      complete: { status: 200, body: { redirect_to: appBack } },
    });

    expect(back.assign).toHaveBeenCalledExactlyOnceWith(appBack);
    expect(back.element("return-link")).toMatchObject({ href: appBack });
    expect(back.element("return")).toMatchObject({ hidden: false });
  });

  it("shows no Return link for a web address", async () => {
    const tab = openTab();
    await (await tab.load()).element("approve").click();
    const back = await tab.load();
    expect(back.element("return")).not.toMatchObject({ hidden: false });
  });

  it("finishes an approval only once", async () => {
    const tab = openTab();
    await (await tab.load()).element("approve").click();
    await tab.load();

    const reloaded = await tab.load();

    expect(reloaded.firebase.getRedirectResult).not.toHaveBeenCalled();
    expect(reloaded.fetchFn).not.toHaveBeenCalled();
  });

  it("never finishes a request the user did not approve", async () => {
    const tab = openTab();
    await (await tab.load()).element("approve").click();

    const other = await tab.load({
      params: { ...PARAMS, client_id: "client-b" },
    });

    expect(other.firebase.getRedirectResult).not.toHaveBeenCalled();
    expect(other.fetchFn).not.toHaveBeenCalled();
    expect(tab.stored.size).toBe(0);
  });

  it.each([
    ["came back without signing in", null],
    ["could not be signed in", new Error("auth/internal-error")],
  ])("can be used again when the user %s", async (_name, redirectResult) => {
    const tab = openTab();
    await (await tab.load()).element("approve").click();

    const back = await tab.load({ redirectResult });

    expect(back.fetchFn).not.toHaveBeenCalled();
    expect(back.element("error").textContent).toMatch(/did not complete/i);
    await back.element("approve").click();
    expect(back.firebase.signInWithRedirect).toHaveBeenCalledTimes(1);
  });

  it("can be used again when the browser's Back button restores it", async () => {
    const page = await openTab().load();
    await page.element("approve").click();
    expect(page.element("approve").disabled).toBe(true);

    page.windowListeners.get("pageshow")?.({ persisted: true });

    expect(page.element("approve").disabled).toBe(false);
  });

  it("shows why the server refused", async () => {
    const tab = openTab();
    await (await tab.load()).element("approve").click();

    const back = await tab.load({
      complete: { status: 400, body: { error_description: "Too late." } },
    });

    expect(back.element("error").textContent).toBe("Too late.");
    expect(back.assign).not.toHaveBeenCalled();
  });

  it("tells the app when the user cancels", async () => {
    const page = await openTab().load();

    await page.element("deny").click();

    expect(page.assign).toHaveBeenCalledExactlyOnceWith(
      `${PARAMS.redirect_uri}?error=access_denied&state=s1`,
    );
  });
});

describe("sign-in page on another auth domain", () => {
  it("uses the pop-up, because a redirect could not return a result", async () => {
    const page = await openTab().load({ authDomain: "demo.firebaseapp.com" });

    await page.element("approve").click();

    expect(page.firebase.signInWithPopup).toHaveBeenCalledTimes(1);
    expect(page.firebase.signInWithRedirect).not.toHaveBeenCalled();
    expect(sentTo(page)).toHaveLength(1);
    expect(page.assign).toHaveBeenCalledExactlyOnceWith(BACK_TO_APP);
  });
});

describe("contentSecurityPolicy", () => {
  it("lets Firebase frame the auth domain in use", () => {
    const policy = contentSecurityPolicy("n", {
      apiKey: "k",
      authDomain: HOST,
      projectId: "demo",
    });

    expect(policy).toContain(`frame-src https://${HOST} `);
  });
});
