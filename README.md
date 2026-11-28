# NoteDude MCP

A Firebase Functions-hosted Model Context Protocol service. Each caller signs in as their own
NoteDude user through OAuth 2.1, and every request is served only from that user's data.
It preserves original audio in Cloud Storage, derives a transcript and summary with OpenAI,
and exposes nine stateless Streamable HTTP tools:

- `create_audio_note` (text transcribed on the device is accepted for free; audio sent alone
  is transcribed by the server, a paid-plan feature, see below)
- `attach_file` (paid plan): stores any file up to 20 MB at `users/{uid}/attachments/{id}`, where
  the web app reads it, and appends its `[name](attach:id)` / `![name](attach:id)` reference to
  a note, or creates a note holding just the reference. See "Attachments" in the NoteDude web
  app's spec
- `create_note`
- `archive_note`: adds the `#archived` tag (or removes it with `archived: false`), which
  hides the note from the list tools unless `include_archived` is set
- `get_note` and `update_note`: read one note, then replace its text and/or pin it. Pass the
  `updated_at` you read as `expected_updated_at` and an edit made in the app in between is
  refused ("changed since you read it") instead of overwritten. A note cannot be emptied or
  deleted through the service
- `list_notes`
- `list_notes_by_tag`
- `list_tasks_due_today`

**Plans.** Server-side transcription needs `users/{uid}.plan` to be exactly `"paid"` in
Firestore. Anything else, including a missing document, is the free plan, whose clients send
the transcript from the phone's on-device model in `transcript`. Set it with the Admin SDK or
the console (NoteDude's security rules do not let clients write that document).

**Spoken tags.** End a voice note with "pound pound" and some words, for example "call Sam
about the contract, pound pound tasks today", and the words become the note's tag: an existing
tag with the same words is reused, otherwise a new `#word1-word2` tag is created. See "Spoken
tags" in the spec.

The durable behavior and data contract is in
[`docs/specs/001-notedude-mcp-service.md`](docs/specs/001-notedude-mcp-service.md).

## Architecture

The service keeps existing NoteDude note documents compatible:

- `users/{uid}/notes/{noteId}` contains the visible summary and inline tags.
- `users/{uid}/audioNotes/{noteId}` contains transcript, summary, source metadata, models,
  and processing state.
- `users/{uid}/audio-notes/{noteId}/source.<extension>` in Cloud Storage contains the
  immutable original bytes.

The source object is uploaded with a create-only generation precondition before either AI
call. A later failure retains the object and records a sanitized failed state. The endpoint
uses the recommended remote-server Streamable HTTP transport in stateless JSON response mode.

`list_tasks_due_today` follows NoteDude's existing task model: an active note carrying the
exact `#tasks-today` tag is due today. Exact matching prevents `#work` from matching
`#workshop`.

## Authentication

The service is both an MCP resource server and an OAuth 2.1 authorization server, with Firebase
Authentication (Google sign-in) as the identity provider. MCP clients such as claude.ai discover
it automatically, register themselves, and send the user through a Firebase sign-in page. The
user id comes only from the verified token. There is no shared secret and no user id in
configuration or tool arguments. See
[`docs/specs/002-per-user-oauth.md`](docs/specs/002-per-user-oauth.md).

| Endpoint                                  | Purpose                                            |
| ----------------------------------------- | -------------------------------------------------- |
| `/.well-known/oauth-protected-resource`   | RFC 9728 resource metadata                         |
| `/.well-known/oauth-authorization-server` | RFC 8414 server metadata                           |
| `POST /oauth/register`                    | RFC 7591 dynamic client registration               |
| `GET /oauth/authorize`                    | Firebase sign-in and approval page                 |
| `POST /oauth/token`                       | Code, refresh-token and Firebase ID token exchange |
| `POST /oauth/revoke`                      | RFC 7009 revocation                                |
| `/mcp`                                    | The MCP endpoint (bearer token required)           |
| `DELETE /account/audio-data`              | Delete the caller's audio-derived data             |

Native apps that already sign the user in with Firebase can skip the browser: register once at
`/oauth/register`, then `POST /oauth/token` with `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`,
`client_id`, `subject_token=<Firebase ID token>` and
`subject_token_type=urn:ietf:params:oauth:token-type:id_token`. The response is the same access and
refresh token pair, and the refresh token rotates like any other. The user comes only from the
verified ID token. The consent page's five-minute sign-in freshness rule does not apply, because a
persisted mobile session authenticated long ago; Firebase still enforces the token's own lifetime
and revocation.

Limits: 600 MCP requests per hour and 30 audio notes per day per user (plus a service-wide cap of
2000 per day), 20 MiB per audio file, at most 10 function instances with concurrency 4. The
sign-in page labels any client that is not on the trusted redirect allowlist as unverified.
Set a spend limit on the OpenAI project as a backstop. Privacy details are in [`docs/privacy.md`](docs/privacy.md).

## Requirements

- Node.js 22
- A Firebase project with Authentication (Google provider), Firestore, Cloud Storage, Hosting
  and Functions enabled
- An OpenAI project API key and enabled transcription/text models
- Firebase CLI authentication with permission to deploy Functions and Hosting and bind secrets

No project id, bucket, model selection, or credentials are checked into this repository.

## Local validation

```sh
npm ci
npm run check
```

`npm run check` runs formatting, linting, strict type checks, unit tests, MCP/HTTP integration
tests (including cross-user isolation), enforced coverage thresholds, the production build, and
a high-severity production dependency audit. There is no browser UI beyond the sign-in page, and
that page's behavior depends on Firebase's hosted sign-in, so it is verified manually during QA.

For local emulation copy `.env.example` to `.env.local` and `.secret.local.example` to
`.secret.local`, replace every placeholder, then run
`npx firebase-tools emulators:start --only functions,firestore,storage,hosting`.

## Current state of Firebase projects

| Project                      | Role                                                                                                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client-david-website-agent` | Host project: runs this service (Cloud Functions, Hosting, secrets, billing).                                                                                                         |
| `notedude2`                  | Data project: the users, notes and attachments this service serves, and the production NoteDude web app. See [Serving data from another project](#serving-data-from-another-project). |

Neither repository has a separate dev or staging Firebase project. Locally, use the emulators
(see "Local validation").

## Firebase configuration and deployment

1. Create a dedicated Hosting site and map the `mcp` target to it, so deploying never replaces
   another site in the project:

   ```sh
   npx firebase-tools hosting:sites:create <site-id>
   npx firebase-tools target:apply hosting mcp <site-id>
   ```

2. Set the secret:

   ```sh
   npx firebase-tools functions:secrets:set OPENAI_API_KEY
   ```

3. Provide these parameters when the CLI prompts, or in the environment file for the project:

   ```text
   PUBLIC_BASE_URL=https://<site-id>.web.app            # the origin that serves /mcp and /oauth
   AUTH_WEB_API_KEY=<the project's web API key>     # public value used by the sign-in page
   AUTH_DOMAIN=<project-id>.firebaseapp.com
   OPENAI_TRANSCRIPTION_MODEL=gpt-transcribe
   OPENAI_SUMMARY_MODEL=<enabled OpenAI text model chosen by the deployment owner>
   ```

4. Add `<site-id>.web.app` (and any custom domain) to Firebase Authentication's authorized
   domains.
5. Create Firestore TTL policies on the `purgeAt` field for the collection groups `oauthCodes`,
   `oauthTokens` and `rateLimits`:

   ```sh
   gcloud firestore fields ttls update purgeAt --collection-group=oauthCodes --enable-ttl
   gcloud firestore fields ttls update purgeAt --collection-group=oauthTokens --enable-ttl
   gcloud firestore fields ttls update purgeAt --collection-group=rateLimits --enable-ttl
   ```

6. Confirm Firestore security rules deny client access to `oauthClients`, `oauthGrants`,
   `oauthCodes`, `oauthTokens`, `rateLimits` and `users/{uid}/audioNotes`. NoteDude's existing
   rules do (they allow only `users/{uid}/notes`). This repository ships no rules file on purpose.
7. Deploy from an up-to-date `main` only. A checkout cut from a stale branch ships old code
   over newer fixes (this reintroduced a broken sign-in page once, see #23):

   ```sh
   git fetch origin && git switch --detach origin/main
   npx firebase-tools deploy --only functions:notedude-mcp,hosting:mcp
   ```

8. Smoke-test the live deployment after every deploy. It checks the discovery metadata, the
   `/mcp` challenge, and that the sign-in page's Content-Security-Policy lets the Firebase Auth
   popup load:

   ```sh
   npm run smoke -- https://<site-id>.web.app
   ```

### Automatic deployment

`.github/workflows/deploy.yml` deploys `functions:notedude-mcp` and `hosting:mcp` on every push to
`main` (after the same checks as CI run on the PR) and then smoke-tests the discovery and
`/mcp` endpoints. It skips with a warning until configured. Create a GitHub environment named
`firebase`, then set:

| Kind     | Name                       | Value                                             |
| -------- | -------------------------- | ------------------------------------------------- |
| Secret   | `FIREBASE_SERVICE_ACCOUNT` | JSON key of a deploy-only service account (below) |
| Variable | `FIREBASE_PROJECT_ID`      | The Firebase project id                           |
| Variable | `FIREBASE_HOSTING_SITE`    | The dedicated Hosting site id                     |
| Variable | `PUBLIC_BASE_URL`          | `https://<site-id>.web.app` (or custom domain)    |
| Variable | `AUTH_WEB_API_KEY`         | The project's web API key                         |
| Variable | `AUTH_DOMAIN`              | `<project-id>.firebaseapp.com`                    |
| Variable | `OPENAI_SUMMARY_MODEL`     | Enabled OpenAI text model                         |
| Variable | `NOTEDUDE_DATA_PROJECT_ID` | Optional: project whose data is served (below)    |
| Variable | `NOTEDUDE_STORAGE_BUCKET`  | Optional: that project's Storage bucket           |

The service account needs the roles Cloud Functions Admin, Firebase Hosting Admin, Service
Account User, Artifact Registry Writer and Cloud Build Editor, and no more. Protect the
`firebase` environment (required reviewers or a `main`-only branch rule) so only reviewed code
reaches it. Prefer Workload Identity Federation over a long-lived key when you can. The
`OPENAI_API_KEY` secret stays in Firebase Secret Manager and is not touched by CI.

After the first deployment, check that per-address limits see the caller's address (the
`TRUST_PROXY_HOPS` constant in `src/firebase.ts`), and that
`https://<site-id>.web.app/.well-known/oauth-protected-resource` returns the expected metadata.

This repository intentionally does not provide a `.firebaserc`: the testing and production
project aliases must be supplied by the deployment owner. Deploy the reviewed commit to the
testing project, record the exact commit and evidence on the pull request using the QA
template, and obtain separate QA and production approvals before release.

### Serving data from another project

The service can run in one Firebase project and serve the users, notes and attachments of
another, for example running in `notedude-mcp` while serving `notedude2`. Set
`NOTEDUDE_DATA_PROJECT_ID` and `NOTEDUDE_STORAGE_BUCKET` (both or neither); everything the
service stores, including OAuth records and rate limits, then lives in that project. See
[`docs/specs/003-cross-project-data.md`](docs/specs/003-cross-project-data.md). In the data
project:

- Grant the host project's function runtime service account Cloud Datastore User, Storage
  Object Admin on the bucket, Firebase Authentication Viewer and Service Usage Consumer.
- Add the host project's Hosting domain to Authentication's authorized domains.
- Use the data project's web API key and auth domain for `AUTH_WEB_API_KEY` and `AUTH_DOMAIN`.
- Create the `purgeAt` TTL policies (step 5 above) in the data project.

## AI API contract

The production adapter follows OpenAI's official JavaScript patterns for
[file transcription](https://developers.openai.com/api/docs/guides/speech-to-text) and
[Responses API text generation](https://developers.openai.com/api/docs/guides/text). Model
identifiers are parameters so deployment owners control model access, cost, and quality.

## MCP client contract

Add `https://<site-id>.web.app/mcp` as a custom connector (for example in claude.ai). The client
runs the OAuth flow, and the user signs in with Google. The service is stateless: every request
is independent and no `Mcp-Session-Id` is issued. Tool results include both JSON text content
and validated structured content.

A Claude artifact reaches the service through the artifact `mcp` capability, which calls the
viewer's own connector with the viewer's credentials, so the page never holds a token.

## MCP invitation email

An administrator can call `invite_user` through the same MCP connector used for
notes. In the admin artifact, show the recipient and ask for explicit confirmation
before calling with `{ "email": "person@example.com", "confirmed": true }`.
An optional `first_name` personalizes the greeting. The response is `queued` or
`already_invited`. The queue status reflects the Firestore commit. Check the
extension's delivery status to confirm SMTP delivery. This tool sends onboarding
instructions and does not grant access to another user's notes.

1. Verify the data project for the deployment. The service uses
   `NOTEDUDE_DATA_PROJECT_ID` when set and the host project otherwise. In that
   project, verify that Firestore rules prohibit client reads and writes to `mcpInviteMail` and `mcpInvites`. Check
   for overlapping wildcard rules that grant access.
2. Install the [Firebase Trigger Email extension](https://firebase.google.com/docs/extensions/official/firestore-send-email)
   in that project. Select its default Firestore database and set the email
   documents collection to `mcpInviteMail`. Configure SMTP and a verified default
   sender. The Functions runtime service account needs write access to these
   collections in the data project.
3. Set the host deployment's `MCP_INVITE_ADMIN_UIDS` variable to the comma-separated
   Firebase Auth UIDs from the **data project**, then deploy. An empty value
   disables the tool. The email uses the deployed `PUBLIC_BASE_URL` through the
   same resource URL used for OAuth discovery.
4. Verify that a regular user cannot list or invoke the tool. From an admin
   connector, invite a test address you control, check
   [delivery status](https://firebase.google.com/docs/extensions/official/firestore-send-email/delivery-status),
   and follow the setup steps in the received message.

The service accepts at most ten invite attempts per admin per UTC day. An
audit record in `mcpInvites` prevents duplicate queue entries for a normalized
address. It shares its document ID with the delivery document in `mcpInviteMail`.
For delivery errors, use the extension's delivery controls on the original mail
document.
