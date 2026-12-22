export interface FirebaseWebConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
}

const FIREBASE_SDK = "https://www.gstatic.com/firebasejs/11.10.0";

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function contentSecurityPolicy(
  nonce: string,
  config: FirebaseWebConfig,
): string {
  return [
    "default-src 'none'",
    // Firebase Auth loads Google's gapi loader to get the result of a pop-up or a redirect.
    `script-src 'nonce-${nonce}' ${FIREBASE_SDK}/ https://apis.google.com`,
    `style-src 'nonce-${nonce}'`,
    "connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com",
    `frame-src https://${config.authDomain} https://accounts.google.com`,
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export function renderErrorPage(message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>NoteDude</title></head><body><h1>Authorization failed</h1><p>${escapeHtml(message)}</p></body></html>`;
}

export function renderAuthorizePage(input: {
  clientName: string;
  redirectHost: string;
  trusted: boolean;
  params: Record<string, string>;
  config: FirebaseWebConfig;
  nonce: string;
}): string {
  const params = escapeHtml(JSON.stringify(input.params));
  const config = escapeHtml(JSON.stringify(input.config));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in to NoteDude</title>
<style nonce="${input.nonce}">
body{font-family:system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem}
button{font:inherit;padding:.6rem 1rem;margin-right:.5rem}
#error,#unverified{color:#b00020}
</style>
</head>
<body>
<main id="app" data-params="${params}" data-config="${config}">
<h1>Connect to NoteDude</h1>
<p><strong>${escapeHtml(input.clientName)}</strong> wants to read your notes and add audio notes. Only continue if you started this from an app you trust.</p>
${input.trusted ? "" : '<p id="unverified"><strong>Unverified application.</strong> Anyone can register an app under any name. Do not continue unless you recognize the address below.</p>'}
<p>After you approve, you will be sent to <strong>${escapeHtml(input.redirectHost)}</strong>.</p>
<button id="approve" type="button">Sign in with Google and allow</button>
<button id="deny" type="button">Cancel</button>
<p id="status" role="status"></p>
<p id="return" hidden><a id="return-link">Return to the app</a></p>
<p id="error" role="alert"></p>
</main>
<script type="module" nonce="${input.nonce}">
import { initializeApp } from "${FIREBASE_SDK}/firebase-app.js";
import { getAuth, getRedirectResult, GoogleAuthProvider, signInWithPopup, signInWithRedirect } from "${FIREBASE_SDK}/firebase-auth.js";
const APPROVED = "notedude-approved-request";
const app = document.getElementById("app");
const request = app.dataset.params;
const params = JSON.parse(request);
const config = JSON.parse(app.dataset.config);
const approve = document.getElementById("approve");
const deny = document.getElementById("deny");
const status = document.getElementById("status");
const error = document.getElementById("error");
const returnBox = document.getElementById("return");
const returnLink = document.getElementById("return-link");
// A redirect can only return a result through this page's own host (#81).
const redirects = config.authDomain === window.location.host;

function wait(message) {
  approve.disabled = deny.disabled = true;
  status.textContent = message;
  error.textContent = "";
}
function ready(message) {
  approve.disabled = deny.disabled = false;
  status.textContent = "";
  error.textContent = message;
}
// The approval is for one request, once: anything else needs its own click.
function takeApproval() {
  try {
    const approved = sessionStorage.getItem(APPROVED);
    sessionStorage.removeItem(APPROVED);
    return approved === request;
  } catch {
    return false;
  }
}
async function signIn(getResult) {
  try {
    const result = await getResult(getAuth(initializeApp(config)));
    if (!result) { ready("Sign-in did not complete. Please try again."); return; }
    const idToken = await result.user.getIdToken();
    const response = await fetch("/oauth/authorize/complete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id_token: idToken, params }),
    });
    const body = await response.json();
    if (!response.ok) { ready(body.error_description || "Authorization failed."); return; }
    window.location.assign(body.redirect_to);
    // Some in-app browsers open an app's address only after a tap (#83).
    if (!/^https?:/i.test(body.redirect_to)) {
      returnLink.href = body.redirect_to;
      returnBox.hidden = false;
    }
  } catch {
    ready("Sign-in did not complete. Please try again.");
  }
}

deny.addEventListener("click", () => {
  const target = new URL(params.redirect_uri);
  target.searchParams.set("error", "access_denied");
  if (params.state) target.searchParams.set("state", params.state);
  window.location.assign(target.toString());
});
approve.addEventListener("click", async () => {
  wait("Opening Google…");
  if (!redirects) { await signIn((auth) => signInWithPopup(auth, new GoogleAuthProvider())); return; }
  try {
    sessionStorage.setItem(APPROVED, request);
    await signInWithRedirect(getAuth(initializeApp(config)), new GoogleAuthProvider());
  } catch {
    takeApproval();
    ready("Sign-in did not complete. Please try again.");
  }
});
// The Back button can restore this page as it was left, with its buttons off.
window.addEventListener("pageshow", (event) => {
  if (event.persisted) { takeApproval(); ready(""); }
});
if (redirects && takeApproval()) {
  wait("Finishing sign-in…");
  await signIn((auth) => getRedirectResult(auth));
}
</script>
</body>
</html>`;
}
