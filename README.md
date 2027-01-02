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
about the contract, pound pound task today", and the words become the note's tag: a task list
if they name one, otherwise an existing tag with the same words, otherwise a new
`#word1-word2` tag. See "Spoken
tags" in the spec.

The durable behavior and data contract is in
[`docs/specs/001-notedude-mcp-service.md`](docs/specs/001-notedude-mcp-service.md).

## Architecture

The service keeps existing NoteDude note documents compatible:

- `users/{uid}/notes/{noteId}` contains the visible summary, a link to the recording
  (`[Recording.<ext>](attach:<id>)`) and inline tags.
- `users/{uid}/audioNotes/{noteId}` contains transcript, summary, source metadata, models,
  and processing state.
- `users/{uid}/attachments/{id}` in Cloud Storage contains the immutable original bytes,
  stored with the web app's attachments so the note's link plays it there (#67). Recordings
  made before that are under `users/{uid}/audio-notes/{noteId}/source.<extension>`.

The source object is uploaded with a create-only generation precondition before either AI
call. A later failure retains the object and records a sanitized failed state. The endpoint
uses the recommended remote-server Streamable HTTP transport in stateless JSON response mode.

`list_tasks_due_today` follows NoteDude's task lists: backlog (`#task`), todo (`#task-todo`),
today (`#task-today`) and done (`#task-done`). An active note in today is due today. Notes from
before the lists were renamed keep working under their older `#tasks-*` tags. Exact matching
prevents `#work` from matching `#workshop`.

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

## Firebase projects

Each environment is one Firebase project that runs this service **and** the NoteDude web app
([notedude2](https://github.com/app-sciences/notedude2)), and serves its own users, notes and
attachments (`NOTEDUDE_DATA_PROJECT_ID` stays empty):

| Environment | Firebase project             | Deployed by                                     |
| ----------- | ---------------------------- | ----------------------------------------------- |
| DEV         | `client-david-website-agent` | every merge to `main` (`deploy.yml`)            |
| PROD        | `notedude-mcp`               | Actions > Release to production (`release.yml`) |

The service keeps the project's default Hosting site in both projects; the web app deploys to a
second site of its own, so neither deploy can replace the other. Locally, use the emulators (see
"Local validation").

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
   AUTH_DOMAIN=<site-id>.web.app                       # the host of PUBLIC_BASE_URL, see step 4
   OPENAI_TRANSCRIPTION_MODEL=gpt-transcribe
   OPENAI_SUMMARY_MODEL=<enabled OpenAI text model chosen by the deployment owner>
   ```

4. Let people sign in on the host of `PUBLIC_BASE_URL` (#81):
   - Add it to Firebase Authentication's authorized domains.
   - Add `https://<host>/__/auth/handler` to the authorized redirect URIs of the project's "Web client
     (auto created by Google Service)" (Google Cloud console > Google Auth Platform > Clients).

   Without the second one, set `AUTH_DOMAIN=<project-id>.firebaseapp.com`. Sign-in then uses a pop-up,
   which does not work on an iPhone.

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
7. For the first deploy of a project, or an emergency, deploy from an up-to-date `main` only. A checkout cut from a stale branch ships old code
   over newer fixes (this reintroduced a broken sign-in page once, see #23):

   ```sh
   git fetch origin && git switch --detach origin/main
   npx firebase-tools deploy --only functions:notedude-mcp,hosting:mcp
   ```

8. Smoke-test the live deployment after every deploy. It checks the discovery metadata, the
   `/mcp` challenge, that the sign-in page's Content-Security-Policy lets Firebase Auth load, and
   that the phone app's return addresses are accepted:

   ```sh
   npm run smoke -- https://<site-id>.web.app
   ```

### Deploying: dev, then release to production

The two projects above, with no stored keys:

- **Merge to `main`** deploys to **dev** (`.github/workflows/deploy.yml`) and smoke-tests it.
- **Production** changes only when someone runs **Actions > Release to production**
  (`.github/workflows/release.yml`). It deploys a commit that already succeeded on dev, smoke-tests
  production, then tags it (`vX.Y.Z`, chosen with the `bump` input) and creates a GitHub Release
  with generated notes. The tag is created only after production succeeded.
- **Roll back** by re-running it with `redeploy=<tag>`: it redeploys that tag and creates no new tag.

```sh
gh workflow run release.yml -f bump=minor
gh workflow run release.yml -f redeploy=v1.2.0
```

Authentication uses Workload Identity Federation: GitHub proves its identity to Google for each
run, so there is no service account key to leak or rotate. Google trusts a run only when its
numeric repository and organization ids are allowed, it runs in that project's GitHub
environment, and it runs on `main` (the DEV project also accepts the web app's `preview`
environment, for pull request previews). Names are never trusted: a deleted name can be
registered again by someone else, an id cannot.

One-time setup per project (run as an owner of that Firebase project; DEV and PROD are
different Google accounts):

1. **DEV already runs this service.** For PROD, do the first deployment by hand from an
   up-to-date `main` (steps 1 to 8 above; in step 1 map the `mcp` target to the project's
   default site, `notedude-mcp`, which the web app does not use). That first deploy enables the
   APIs and the artifact cleanup policy, which CI does not set up.
2. Create the deploy identity and trust, once per project, for both repositories, in Cloud Shell:

   ```sh
   ops/setup-gcp-deploy.sh client-david-website-agent dev notedude_mcp notedude2
   ops/setup-gcp-deploy.sh notedude-mcp production notedude_mcp notedude2
   ```

   It creates `github-deploy@<project>.iam.gserviceaccount.com` with only the roles a deploy uses
   (listed in the script, and in `docs/specs/001-notedude-mcp-service.md`), and prints the
   variable values and `gh variable set` commands for step 3. It is safe to run again.

3. In GitHub, create environments `dev` and `production`, each limited to the `main` branch
   (Settings > Environments > Deployment branches), and set these variables on each:

   | Variable                     | DEV                                        | PROD                        |
   | ---------------------------- | ------------------------------------------ | --------------------------- |
   | `FIREBASE_PROJECT_ID`        | `client-david-website-agent`               | `notedude-mcp`              |
   | `FIREBASE_HOSTING_SITE`      | `client-david-website-agent`               | `notedude-mcp`              |
   | `GCP_WIF_PROVIDER`           | printed by the setup script                | printed by the setup script |
   | `AUTH_WEB_API_KEY`           | the project's web API key                  | the project's web API key   |
   | `OPENAI_SUMMARY_MODEL`       | enabled OpenAI text model                  | enabled OpenAI text model   |
   | `PUBLIC_BASE_URL`            | optional, default `https://<site>.web.app` | set for a custom domain     |
   | `AUTH_DOMAIN`                | optional, default the site's own host      | same                        |
   | `OPENAI_TRANSCRIPTION_MODEL` | optional, default `gpt-transcribe`         | same                        |

   Leave `NOTEDUDE_DATA_PROJECT_ID` and `NOTEDUDE_STORAGE_BUCKET` unset: each project serves its
   own data. A missing required variable fails the run with the list of what is missing.

4. Limit the `production` environment to the `main` branch and add yourself as its required
   reviewer (GitHub's Free plan allows reviewers only in public repositories). Whatever GitHub's
   settings say, the setup script lets Google accept a production run only when the releasing
   account (appsciences) started it (#62).
5. After the first green keyless deploy to DEV, delete the old `firebase` environment and its
   `FIREBASE_SERVICE_ACCOUNT` secret, and disable that key in the Cloud console (IAM > Service
   accounts > Keys). The `OPENAI_API_KEY` secret stays in Firebase Secret Manager and CI never
   touches it.

This workflow set was written without being run end to end; expect to fix small things on the
first dev deploy. If tag creation is later restricted by a ruleset, allow the `github-actions` bot.

After the first deployment, check that per-address limits see the caller's address (the
`TRUST_PROXY_HOPS` constant in `src/firebase.ts`), and that
`https://<site-id>.web.app/.well-known/oauth-protected-resource` returns the expected metadata.
Record the exact commit and QA evidence on the pull request using the QA template.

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

## License

Copyright the NoteDude MCP authors. Licensed under the
[GNU Affero General Public License v3.0 only](LICENSE) (SPDX: `AGPL-3.0-only`), with no warranty.

If you run a modified version of this server for other people to use over a network, section 13
of the license requires you to offer those users the source code of your version.

Report security problems privately as described in [SECURITY.md](SECURITY.md), not in a public
issue.
