/**
 * Chooses the sign-in page's Firebase `authDomain` at deploy time (#81).
 *
 * Sign-in only works on an iPhone when `authDomain` is the server's own host, and Google only
 * returns people there when `https://<host>/__/auth/handler` is registered on the project's OAuth
 * client. That is a console setting, so a deploy asks first. See "Configuration" in
 * docs/specs/002-per-user-oauth.md.
 */

export const handlerUri = (host: string) => `https://${host}/__/auth/handler`;

export interface AuthDomainSettings {
  environment: string;
  publicBaseUrl: string;
  projectId: string;
  apiKey: string;
  /** `AUTH_DOMAIN` as set on the GitHub environment, or an empty string. */
  override: string;
}

export interface AuthDomainChoice {
  /** Missing when the deploy has to stop, and then `error` says why. */
  authDomain?: string;
  warning?: string;
  error?: string;
}

type Verdict = { refused: string } | { unclear: string } | "accepted";

const ATTEMPTS = 3;

/** Google's error page carries the reason in `authError`, a base64url protobuf. */
function googleError(location: URL): string {
  return Buffer.from(
    location.searchParams.get("authError") ?? "",
    "base64url",
  ).toString("latin1");
}

async function askGoogle(
  host: string,
  apiKey: string,
  fetchFn: typeof fetch,
): Promise<Verdict> {
  const response = await fetchFn(
    `https://identitytoolkit.googleapis.com/v1/accounts:createAuthUri?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        providerId: "google.com",
        continueUri: handlerUri(host),
      }),
    },
  );
  const body = (await response.json()) as {
    authUri?: string;
    error?: { message?: string };
  };
  const reason = body.error?.message ?? "";
  if (/INVALID_CONTINUE_URI|UNAUTHORIZED_DOMAIN/.test(reason)) {
    return {
      refused: `Firebase refuses sign-in on ${host}. Add ${host} in the Firebase console under Authentication > Settings > Authorized domains.`,
    };
  }
  if (!body.authUri) {
    return { unclear: `Firebase answered ${response.status} ${reason}`.trim() };
  }

  const page = await fetchFn(body.authUri, { redirect: "manual" });
  const target = page.headers.get("location");
  if (!target) return { unclear: `Google answered ${page.status}` };
  const location = new URL(target, body.authUri);
  if (googleError(location).includes("redirect_uri_mismatch")) {
    return {
      refused: `Google refuses sign-in on ${host}. Add ${handlerUri(host)} as an authorized redirect URI of "Web client (auto created by Google Service)" in the Google Cloud console under Google Auth Platform > Clients.`,
    };
  }
  return location.pathname.includes("/signin/identifier")
    ? "accepted"
    : { unclear: `Google sent the check to ${location.pathname}` };
}

async function check(
  host: string,
  apiKey: string,
  fetchFn: typeof fetch,
  retryDelayMs: number,
): Promise<Verdict> {
  let verdict: Verdict = { unclear: "no answer" };
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      verdict = await askGoogle(host, apiKey, fetchFn);
    } catch (cause) {
      verdict = {
        unclear: cause instanceof Error ? cause.message : String(cause),
      };
    }
    if (verdict === "accepted" || "refused" in verdict) return verdict;
    if (attempt < ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
  return verdict;
}

export async function chooseAuthDomain(
  settings: AuthDomainSettings,
  fetchFn: typeof fetch = fetch,
  { retryDelayMs = 2000 }: { retryDelayMs?: number } = {},
): Promise<AuthDomainChoice> {
  const projectDefault = `${settings.projectId}.firebaseapp.com`;
  if (settings.override && settings.override !== projectDefault) {
    return { authDomain: settings.override };
  }

  const { host } = new URL(settings.publicBaseUrl);
  const verdict = await check(host, settings.apiKey, fetchFn, retryDelayMs);
  if (verdict === "accepted") return { authDomain: host };
  if ("unclear" in verdict) {
    return {
      authDomain: host,
      warning: `Could not check whether Google accepts sign-in on ${host} (${verdict.unclear}). Deploying with it anyway.`,
    };
  }
  if (settings.environment === "production") return { error: verdict.refused };
  return {
    authDomain: projectDefault,
    warning: `${verdict.refused} Until then sign-in uses a pop-up, which does not work on an iPhone.`,
  };
}
