/**
 * Post-deploy checks against a running deployment. These look at the live service, not the
 * code in the repository, so they catch a deploy of a stale or wrong build (#19, #23).
 */

export interface SmokeResult {
  name: string;
  ok: boolean;
  detail?: string;
}

const FIREBASE_SDK_PREFIX = "https://www.gstatic.com/firebasejs/";
const GOOGLE_API_LOADER = "https://apis.google.com";

function directive(csp: string, name: string): string | undefined {
  return csp
    .split(";")
    .map((part) => part.trim())
    .find((part) => part === name || part.startsWith(`${name} `));
}

/**
 * Problems that would stop the Firebase Auth popup from working on the sign-in page.
 * Empty means the policy is usable.
 */
export function signInCspProblems(csp: string | null | undefined): string[] {
  if (!csp) return ["The sign-in page has no Content-Security-Policy header."];

  const problems: string[] = [];
  const scriptSrc = directive(csp, "script-src");
  if (!scriptSrc) {
    problems.push("script-src is missing.");
  } else {
    if (!/'nonce-[A-Za-z0-9_-]+'/.test(scriptSrc)) {
      problems.push("script-src has no nonce for the sign-in script.");
    }
    if (!scriptSrc.includes(FIREBASE_SDK_PREFIX)) {
      problems.push(`script-src does not allow ${FIREBASE_SDK_PREFIX}.`);
    }
    if (!scriptSrc.split(/\s+/).includes(GOOGLE_API_LOADER)) {
      problems.push(
        `script-src does not allow ${GOOGLE_API_LOADER}; the Firebase Auth popup loads Google's gapi loader from there and sign-in fails with auth/internal-error.`,
      );
    }
    if (
      /'unsafe-(inline|eval)'/.test(scriptSrc) ||
      /\s\*(\s|$)/.test(scriptSrc)
    ) {
      problems.push(
        "script-src allows unsafe-inline, unsafe-eval or a wildcard.",
      );
    }
  }
  if (!directive(csp, "frame-src")) {
    problems.push(
      "frame-src is missing, so the Firebase Auth handler frame is blocked.",
    );
  }
  return problems;
}

async function check(
  name: string,
  run: () => Promise<string | undefined>,
): Promise<SmokeResult> {
  try {
    const problem = await run();
    return problem === undefined
      ? { name, ok: true }
      : { name, ok: false, detail: problem };
  } catch (error) {
    return {
      name,
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function runSmoke(
  baseUrl: string,
  fetchFn: typeof fetch = fetch,
): Promise<SmokeResult[]> {
  const base = baseUrl.replace(/\/+$/, "");
  const results: SmokeResult[] = [];

  results.push(
    await check("discovery metadata", async () => {
      const response = await fetchFn(
        `${base}/.well-known/oauth-protected-resource`,
      );
      if (response.status !== 200)
        return `Expected 200, got ${response.status}.`;
      const body = (await response.json()) as { resource?: unknown };
      return body.resource === `${base}/mcp`
        ? undefined
        : `resource was ${JSON.stringify(body.resource)}, expected ${base}/mcp.`;
    }),
  );

  results.push(
    await check("unauthenticated /mcp is challenged", async () => {
      const response = await fetchFn(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      if (response.status !== 401)
        return `Expected 401, got ${response.status}.`;
      return /resource_metadata=/.test(
        response.headers.get("www-authenticate") ?? "",
      )
        ? undefined
        : "401 response has no WWW-Authenticate resource_metadata challenge.";
    }),
  );

  results.push(
    await check("sign-in page is served with a usable CSP", async () => {
      const redirect = "http://localhost:8123/callback";
      const registered = await fetchFn(`${base}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "deploy smoke test",
          redirect_uris: [redirect],
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      });
      if (registered.status !== 201) {
        return `Client registration returned ${registered.status}.`;
      }
      const { client_id: clientId } = (await registered.json()) as {
        client_id?: string;
      };
      if (!clientId) return "Client registration returned no client_id.";

      const query = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirect,
        // 43 url-safe characters; any well-formed S256 challenge is accepted.
        code_challenge: "A".repeat(43),
        code_challenge_method: "S256",
        state: "smoke",
        scope: "notes",
        resource: `${base}/mcp`,
      });
      const page = await fetchFn(`${base}/oauth/authorize?${query.toString()}`);
      if (page.status !== 200) return `Sign-in page returned ${page.status}.`;
      const problems = signInCspProblems(
        page.headers.get("content-security-policy"),
      );
      return problems.length === 0 ? undefined : problems.join(" ");
    }),
  );

  results.push(
    await check("the phone app's return addresses are accepted", async () => {
      const register = (redirect: string) =>
        fetchFn(`${base}/oauth/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "deploy smoke test (phone app)",
            redirect_uris: [redirect],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
        });

      const app = await register("app.notedude.mobile:/oauth");
      if (app.status !== 201)
        return `Registering app.notedude.mobile:/oauth returned ${app.status}.`;
      const doubleSlash = await register("app.notedude.mobile://oauth");
      if (doubleSlash.status !== 400)
        return `Registering app.notedude.mobile://oauth returned ${doubleSlash.status}, expected 400.`;

      const expoGo = "exp://smoke-test.invalid:8081/--/oauth";
      const registered = await register(expoGo);
      if (registered.status !== 201)
        return `Registering ${expoGo} returned ${registered.status}.`;
      const { client_id: clientId } = (await registered.json()) as {
        client_id?: string;
      };
      if (!clientId) return "Client registration returned no client_id.";
      const query = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: expoGo,
        code_challenge: "A".repeat(43),
        code_challenge_method: "S256",
        state: "smoke",
      });
      const page = await fetchFn(`${base}/oauth/authorize?${query.toString()}`);
      if (page.status !== 200)
        return `Sign-in page for Expo Go returned ${page.status}.`;
      const html = await page.text();
      if (!html.includes("Expo Go on this device"))
        return 'The sign-in page doesn\'t name "Expo Go on this device".';
      if (!html.includes('id="return-link"'))
        return "The sign-in page has no Return to the app link.";
      return undefined;
    }),
  );

  return results;
}
