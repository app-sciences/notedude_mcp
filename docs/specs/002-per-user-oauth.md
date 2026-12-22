# Per-user OAuth for the NoteDude MCP service

Status: Implemented (pending security review sign-off)

Issue: [#7](https://github.com/appsciences/notedude_mcp/issues/7)
(related: appsciences/notedude2#32, appsciences/notedude2#201)

Supersedes the "MCP endpoint and security" section of
[001-notedude-mcp-service.md](001-notedude-mcp-service.md).

## Goal

Every MCP request is made as an individual NoteDude user. The user id is derived from a
credential the service issued after a Firebase sign-in. It is never read from deployment
configuration or tool arguments. This makes the service safe to offer publicly, including as a
claude.ai custom connector called from a Claude artifact through the `mcp` capability.

## Non-goals

- Replacing NoteDude's own Firebase sign-in. Firebase Authentication remains the identity
  provider; this service is the OAuth authorization server in front of the MCP resource.
- Client ID Metadata Documents. Clients register through RFC 7591 dynamic client registration.
- Scopes finer than one `notes` scope.

## Roles

| Role                 | Who                                                                 |
| -------------------- | ------------------------------------------------------------------- |
| Resource server      | `POST/GET/DELETE /mcp`                                              |
| Authorization server | `/oauth/*` and `/.well-known/oauth-authorization-server`            |
| Identity provider    | Firebase Authentication (Google sign-in), used only at `/authorize` |
| OAuth client         | claude.ai or any MCP client that registers itself                   |

All routes are served by one Firebase HTTPS Function (`notedudeMcp`). Firebase Hosting rewrites
map root-level paths to it, so the well-known URLs live at the origin root. The public origin
comes from the required `PUBLIC_BASE_URL` parameter. The service never derives its own origin
from a `Host` header.

## Endpoints

### Discovery

- `GET /.well-known/oauth-protected-resource` (RFC 9728): `resource` is `<base>/mcp`,
  `authorization_servers` is `[<base>]`, `bearer_methods_supported` is `["header"]`,
  `scopes_supported` is `["notes"]`.
- `GET /.well-known/oauth-authorization-server` (RFC 8414): `issuer` is `<base>`; advertises
  `authorization_endpoint`, `token_endpoint`, `registration_endpoint`, `revocation_endpoint`,
  `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code",
"refresh_token"]`, `code_challenge_methods_supported: ["S256"]` and
  `token_endpoint_auth_methods_supported: ["none"]`.

### `POST /oauth/register` (RFC 7591)

Public clients only. Accepts `client_name` and `redirect_uris`.

- Every redirect URI must be one of:
  - an absolute `https:` URI;
  - an `http:` URI whose host is `localhost`, `127.0.0.1` or `[::1]`;
  - the notedude phone app's private-use scheme (RFC 8252 §7.1, the reverse-DNS form of its bundle
    id): `app.notedude.mobile:/<path>`, with no host (#83);
  - Expo Go, for testing the phone app: `exp://<host>[:<port>]/--/<path>`. The host is the
    developer's computer or Expo's tunnel, so it varies (#83).

  No fragments and no user name or password. Anything else returns `invalid_redirect_uri`. The two
  app forms rely on PKCE, which every authorization request already requires: a scheme proves
  nothing about which app receives the code (RFC 8252 §8.1).

- At most 10 redirect URIs and 200 characters for `client_name`.
- Returns `client_id` (random, 256 bits), `token_endpoint_auth_method: "none"`, the registered
  redirect URIs and `grant_types`. No client secret is issued.
- Rate limited per source address.

### `GET /oauth/authorize`

Parameters: `response_type=code`, `client_id`, `redirect_uri`, `code_challenge`,
`code_challenge_method=S256`, optional `state`, `scope`, `resource`.

- `client_id` and `redirect_uri` are validated first. If either is invalid the service renders an
  error page and never redirects. The redirect URI must exactly match one registered for the client.
- Other parameter errors redirect to the validated `redirect_uri` with `error` and `state`.
- `code_challenge` is required and `code_challenge_method` must be `S256`. `plain` is rejected.
- If `resource` is present it must equal the protected resource URL.
- On success the service renders a sign-in page that signs the user in with Firebase Google
  sign-in (see [Google sign-in](#google-sign-in)). The page shows the client name and asks the
  user to approve.
  It is served with `Content-Security-Policy` (nonce-based scripts), `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer` and `Cache-Control: no-store`.

#### Google sign-in

Firebase signs the user in through a handler page and a hidden iframe on its `authDomain`. On the
default `<project>.firebaseapp.com` that iframe belongs to a third site, whose storage every
iPhone browser, Safari, Firefox and Chrome 115+ keep apart from the handler page's. The result then
never comes back, and on an iPhone sign-in stops on a blank pop-up (#81). Firebase Hosting serves
the handler on every domain of the project, so:

- **Own host.** `AUTH_DOMAIN` is the host of `PUBLIC_BASE_URL`, provided Google accepts
  `https://<host>/__/auth/handler` as a redirect address (a setting of the project's Google client).
- **Redirect.** When `AUTH_DOMAIN` is the page's own host, "Sign in with Google and allow" goes to
  Google in the same tab and comes back. There is no pop-up on any device.
- **Only what was approved.** Before leaving, the page keeps the approved request's parameters in the
  tab's session storage. When it loads again it removes them, and finishes the sign-in only if they
  are exactly the parameters of the request it now shows. Any other request waits for its own
  approval, so a sign-in meant for one app can never approve another.
- **Not finished.** If the user comes back without signing in, the page says so and can be used again.
- **Back to an app.** After sign-in the page sends the user on by itself. When the address is an
  app's (`app.notedude.mobile:` or `exp:`), it also shows a "Return to the app" link to the same
  address, because some in-app browsers open an app only after a tap (#83). The code in it is
  single-use and expires in 60 seconds, as always.
- **Fallback.** With any other `AUTH_DOMAIN` the page uses the pop-up, because a redirect through
  another site cannot return a result.

### `POST /oauth/authorize/complete`

Called by the sign-in page with the Firebase ID token and the original authorize parameters.

- The ID token is verified with the Firebase Admin SDK (`verifyIdToken`, with revocation checks
  and a maximum auth age of 5 minutes). The parameters are validated again from scratch.
- On success the service issues a single-use authorization code (256-bit random, stored hashed,
  expires in 60 seconds) bound to the uid, client, redirect URI, PKCE challenge and resource,
  and returns `{ "redirect_to": "<redirect_uri>?code=...&state=..." }`.
- Rejects requests whose `Origin` is not the service's own origin.

### `POST /oauth/token`

`application/x-www-form-urlencoded`. Public clients (`client_id`, no secret).

- `authorization_code`: requires `code`, `redirect_uri`, `code_verifier`. The code must exist,
  be unexpired, be unused, match the client and redirect URI, and `BASE64URL(SHA256(verifier))`
  must equal the stored challenge. A code is consumed atomically. **Presenting an already-used
  code revokes every token issued from it.**
- `refresh_token`: rotates. Every renewal issues a new pair. See "Renewal" below for when the old
  refresh token stops working.
- Access tokens last 4 hours. Refresh tokens last 30 days. Both are 256-bit random values and are
  stored only as SHA-256 hashes.
- Errors follow RFC 6749 (`invalid_request`, `invalid_client`, `invalid_grant`,
  `unsupported_grant_type`). Responses set `Cache-Control: no-store`.
- Rate limited per client and per source address.

#### Renewal

A client can lose the answer to a renewal: the connection drops, or the client fails to save the new
pair. It then still holds only the old refresh token, and may not try again for hours (#85).

- **The old refresh token works until its replacement is used to renew.** Presenting it again before
  that issues another new pair, however long it takes, until the token itself expires. Repeats do not
  extend its 30 days. Using the new _access_ token does not retire the old refresh token, because a
  client can use a new access token from memory and still fail to save the pair.
- **After that it is retired, and presenting it revokes the whole grant** (reuse detection).
- **Only one replacement can win.** If a refresh token was renewed more than once, the first
  replacement used to renew retires the old token. Presenting one of the others revokes the whole
  grant. So when a stolen refresh token is used next to the real client's, both have to renew sooner
  or later, and the second one to do so ends the connection for both.
- The same pair is never returned twice: only hashes are stored, so the server cannot repeat it.
- Client, expiry and active-grant checks apply to a repeat as to any renewal.
- Two sessions that share one saved refresh token can renew at the same moment. Both get a working
  pair, and whichever is saved last is the one that continues.
- A refresh token issued before this rule existed names no predecessor. It renews normally, and one
  that was already retired stays retired.

### `POST /oauth/revoke` (RFC 7009)

Revokes a given access or refresh token and its grant. Always responds 200.

### `/mcp`

- Requires `Authorization: Bearer <access token>`. A missing, unknown, expired or revoked token
  returns 401 with
  `WWW-Authenticate: Bearer resource_metadata="<base>/.well-known/oauth-protected-resource"`
  before any MCP server or tool dependency is constructed.
- The verified uid is passed to the per-request service, repository and storage adapters.
  Tool arguments never carry a uid.
- Per-user rate limits apply to all requests (600 per hour) and to `create_audio_note` (30 per
  day). Exceeding a limit returns 429 with `Retry-After`.

### `DELETE /account/audio-data`

Authenticated with the same bearer token. Requires the JSON body
`{ "confirm": "delete-my-audio-data" }`.

- Deletes the caller's Cloud Storage objects under `users/{uid}/audio-notes/`, the recordings
  their audio notes link to (`users/{uid}/attachments/{id}`, found through `source.path` in
  each `users/{uid}/audioNotes/*` document and only when that path is one of the caller's own
  attachments, #67), their `users/{uid}/audioNotes/*` documents, and the `users/{uid}/notes/*`
  documents that were created from audio. A recording already removed by the attachment sweep
  is skipped. Notes the user wrote in NoteDude, and files they attached themselves, are never
  touched.
- Revokes all of the caller's OAuth grants.
- This is an HTTP endpoint and **not** an MCP tool, so a prompt-injected model cannot trigger it.

## Data model

All OAuth state lives in top-level collections that the Admin SDK writes and clients never read.
Firestore security rules must deny all client access to them.

| Collection     | Document id       | Fields                                                                                           |
| -------------- | ----------------- | ------------------------------------------------------------------------------------------------ |
| `oauthClients` | `client_id`       | `clientName`, `redirectUris`, `createdAt`                                                        |
| `oauthCodes`   | SHA-256 of code   | `uid`, `clientId`, `redirectUri`, `codeChallenge`, `resource`, `grantId`, `expiresAt`, `usedAt?` |
| `oauthGrants`  | `grantId`         | `uid`, `clientId`, `createdAt`, `revokedAt?`                                                     |
| `oauthTokens`  | SHA-256 of token  | `kind` (`access`/`refresh`), `grantId`, `uid`, `clientId`, `expiresAt`, and the two groups below |
| `rateLimits`   | key hash + window | `count`, `expiresAt`                                                                             |

A refresh token issued by a renewal also carries `replaces`, the hash of the refresh token it replaces.
A retired refresh token carries `rotatedAt` and `replacedBy`, the hash of the replacement that was used.

Codes, tokens and rate-limit counters also carry a `purgeAt` timestamp, and a Firestore TTL
policy on `purgeAt` removes them. For codes and tokens `purgeAt` is `expiresAt` plus 7 days, so
replaying a spent authorization code or a retired refresh token is still detected after it has
expired. A renewal also moves the old refresh token's `purgeAt` to that of its replacement, so the
record that says which replacement won outlives every replacement. Firestore security rules must deny all client access to these collections. NoteDude's
existing rules already do (everything outside `users/{uid}/notes` is denied); this repository
deliberately ships no `firestore.rules`, so deploying it can never replace NoteDude's rules.

## Configuration

Removed: `MCP_AUTH_TOKEN` secret and `NOTEDUDE_USER_UID` parameter.

Added parameters: `PUBLIC_BASE_URL`, `AUTH_WEB_API_KEY`, `AUTH_DOMAIN`
(public web config for the sign-in page), `OPENAI_*` unchanged.

The deploy workflow chooses `AUTH_DOMAIN`. A value set on the GitHub environment wins, unless it is
the project's default `<project>.firebaseapp.com`, which both environments were first set up with and
which is what breaks sign-in on an iPhone. Otherwise the workflow asks Firebase and Google whether
they accept the host of `PUBLIC_BASE_URL`:

- **Accepted:** that host.
- **Refused:** a production deploy fails before anything is deployed, and says which address to add
  where. Dev warns and uses `<project>.firebaseapp.com`.
- **No clear answer** (a network error, or a page Google adds later): that host, with a warning, so
  the check cannot block a release on its own.

Redeploying a release from before this check uses `<project>.firebaseapp.com`, as it did then.

Function options: `maxInstances` is capped at 10. `cors` stays off.

Hosting: `firebase.json` declares a `mcp` Hosting target that rewrites `/mcp`, `/oauth/**`,
`/.well-known/**` and `/account/**` to the function. Point the target at a dedicated Hosting
site (`firebase target:apply hosting mcp <site-id>`) so deploying never replaces another site
in the same project.

## Privacy

`docs/privacy.md` states what is stored and what leaves the system: audio, transcript and summary
are stored under the user's uid, and audio is sent to OpenAI for transcription and the transcript
for summarization. It also states retention and how a user deletes their audio data.

## Abuse resistance

Added after the security review of this change.

- **Impersonation.** Registration is open, so a client name proves nothing. The sign-in page
  always shows where the user will be sent: the host for `https:` and `http:`, "Expo Go on this
  device (<host>)" for `exp:`, and "an app on this device (app.notedude.mobile)" for the app scheme.
  It shows an "Unverified application" warning unless the redirect URI exactly matches an entry in
  the trusted allowlist (by default `https://claude.ai/api/mcp/auth_callback`). App schemes are never
  trusted, since any app can claim one; a claimed `https:` address (universal link) can be, later. `client_name` may not contain control, format
  (zero-width or bidi override) or line-separator characters.
- **No open redirect.** Authorization errors are returned by redirect only to trusted redirect
  URIs. For every other client the service renders an error page.
- **Limits.** Besides the per-address limits: registration is capped globally (200 per hour),
  token requests are capped per client (300 per minute), the authorization page is limited per
  address, and unauthenticated `/mcp` requests are limited per address before any token lookup.
  `create_audio_note` has a global daily circuit breaker (2000) in addition to the per-user
  quota. The function runs with `concurrency: 4` to bound memory use by large audio requests.
- **Errors.** A final error handler returns generic JSON, and the app runs in production mode so
  no stack trace can reach a caller.
- **Logging.** Authorization-code reuse, refresh-token reuse and bulk revocation are logged as
  security events. Events never contain codes, tokens or note content.
- The sign-in page's `script-src` is pinned to the nonce, the Firebase SDK path and
  `https://apis.google.com` (the Google loader Firebase Auth requires for a pop-up and for a
  redirect; without it sign-in cannot finish, see #19), and `client_id` values that are not 43 url-safe characters are
  rejected before any database lookup.

### Known limitations

- Per-address limits depend on `TRUST_PROXY_HOPS`. If the function is reachable directly (it must
  be public for Hosting rewrites), a caller can vary `X-Forwarded-For`. The global ceilings above
  bound the damage. Verify the hop count after the first deployment.
- `oauthClients` and `oauthGrants` have no TTL. Grants live as long as the refresh chain, and a
  TTL would break active connections. Growth is bounded by the global registration cap.
- Any valid Firebase ID token from the project can mint a grant. The `Origin` check stops browser
  CSRF only. A stolen ID token younger than five minutes is enough.
- A stolen refresh token that has not been retired works until the real client next renews, or until
  it expires. Before #85 it stopped working as soon as the real client had renewed once. The theft is
  still detected, one renewal later.
- Two sessions that renewed the same refresh token and each kept their own replacement cannot both
  continue: this looks the same as theft. The second one to renew ends the connection.
- A client that never saves a renewed pair has to sign in again when its refresh token expires, 30
  days after it was issued.
- Revoking a user's grants can miss a grant created in the same instant by a concurrent sign-in.
- Accounts are limited by quota but not by age or verified email, so many accounts multiply the
  per-user quota. The global breaker and an OpenAI project spend limit are the backstop; set one.

## Test contract

Written before implementation:

- PKCE: S256 verifier math, `plain` rejected, wrong verifier rejected.
- Redirect URI: exact match required, unregistered URI never receives a redirect, loopback
  `http` allowed, other `http` rejected.
- Authorization codes: single use, expire, bound to client and redirect URI; replay revokes
  the grant.
- Renewal: the old refresh token works again, also hours later, until a replacement is used to renew;
  after that it revokes the grant; the second of two replacements revokes the grant; repeats do not
  extend the old token; client, expiry and active-grant checks apply to repeats; tokens from before
  the rule renew once and are then retired by their replacement.
- Tokens are stored hashed. No test or log output contains a raw token.
- Bearer verification: missing, unknown, expired and revoked tokens return 401 with the
  `resource_metadata` challenge before any server is constructed.
- **Tenant isolation:** with two users, each user's service, repository and storage adapter only
  touch their own paths; a token for user A can never produce user B's data; the uid cannot be
  supplied through tool arguments.
- Rate limiting returns 429 with `Retry-After` and does not invoke tool dependencies.
- `DELETE /account/audio-data` removes only audio-derived data and revokes grants, and requires
  the confirmation body.
- Discovery documents match the endpoints and `PUBLIC_BASE_URL`.
- Sign-in page (its script runs against a fake Firebase): it redirects on its own host and never opens
  a pop-up there; it finishes the approved request after the redirect, once; it does not finish a
  request with different parameters; it recovers when the user returns without signing in; it uses the
  pop-up with another `AUTH_DOMAIN`.
- Choosing `AUTH_DOMAIN`: accepted, refused by Google, refused by Firebase, and no clear answer, for
  production and dev.

## Acceptance criteria

- No uid is accepted from tool arguments or deployment configuration.
- Unauthenticated, expired or revoked requests are rejected with 401 before tool code runs.
- Cross-user isolation is covered by passing tests.
- Rate limits, `maxInstances`, privacy notes and the deletion endpoint are implemented and documented.
- README and this spec are updated, and `npm run check` passes.
- A dedicated security review has been completed and its findings addressed.
