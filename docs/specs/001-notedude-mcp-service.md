# NoteDude Firebase MCP service

Status: Implemented

Issue: [#1](https://github.com/appsciences/notedude_mcp/issues/1)

Last updated: 2026-08-26

## Overview

This repository provides a remotely hosted Model Context Protocol (MCP) service for a
single configured NoteDude account. The service creates audio notes, lists notes, lists
notes by exact tag, and lists the NoteDude "today" task queue. It runs as a second-generation
Firebase HTTPS Function and uses the stateless Streamable HTTP MCP transport.

The original audio object is the source of truth. A transcript and summary are derived data:
they may be regenerated, but the service never replaces or deletes the source object while
creating a note.

The recording is stored as one of the user's attachments and the note links to it, so it plays
in the NoteDude app (#67, see "The recording's link" below). Removing that link from the note
hands the file to the attachment sweep like any attachment: it is deleted 30 days later unless a
note mentions it again. The transcript and summary stay.

## Compatibility decisions

The existing NoteDude application stores notes under `users/{uid}/notes/{noteId}` with the
fields `content`, `pinned`, `tagPinned`, `createdAt`, and `updatedAt`. Tags are exact `#tag`
tokens embedded in `content`. Task lists are tags too (notedude2#307, spec.md "Task lists"):

| List    | Tag           | Older tags that still mean it                                                                                                       |
| ------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| backlog | `#task`       | `#tasks-inbox`, `#tasks-shortterm`, `#tasks-longterm` (also spelled `-short-term`, `-long-term`), `#tasks-backlog`, `#task-backlog` |
| todo    | `#task-todo`  | `#tasks-nearterm` (also spelled `-near-term`), `#tasks-todo`                                                                        |
| today   | `#task-today` | `#tasks-today`                                                                                                                      |
| done    | `#task-done`  | `#tasks-done`                                                                                                                       |

The service never rewrites an older tag. It finds notes under it, as the app does. The table is
in `src/domain/task-lists.ts`, with copies in notedude2 and notedude-core; change all three
together.

The MCP service preserves that contract. Audio-specific data is stored separately under
`users/{uid}/audioNotes/{noteId}`, keyed by the same note id. A completed audio note writes
its AI summary followed by its normalized tags to the compatible `content` field. The full
transcript remains in the audio metadata record. Existing non-audio notes remain listable.

Accordingly, `list_tasks_due_today` means notes in the today list.
NoteDude does not currently have an independent calendar due-date field. Archived notes are
excluded from normal list and task results unless a tool explicitly offers and receives an
`include_archived` option.

## MCP endpoint and security

> Superseded by [002-per-user-oauth.md](002-per-user-oauth.md). The shared `MCP_AUTH_TOKEN` and
> the fixed `NOTEDUDE_USER_UID` described below no longer exist.

- Firebase export: `notedudeMcp`.
- Transport: stateless Streamable HTTP, with one MCP server and transport per request.
- Supported endpoint methods are delegated to the MCP transport after authentication.
- Every request must carry `Authorization: Bearer <token>` matching the `MCP_AUTH_TOKEN`
  Firebase secret. Missing or invalid credentials return HTTP 401 before MCP processing.
- The service account uses Firebase Admin SDK access. The configured account id comes from
  the required `NOTEDUDE_USER_UID` Firebase string parameter; callers cannot select another
  user id.
- The OpenAI API key is bound as the `OPENAI_API_KEY` Firebase secret. It is never accepted
  in MCP tool arguments or written to logs or Firestore.

Authentication identifies access to this single-account service. Per-user OAuth is outside
this version and must be specified separately before the endpoint can become multi-tenant.

## Tools

### `create_audio_note`

Input:

| Field          | Type     | Required | Rules                                                      |
| -------------- | -------- | -------- | ---------------------------------------------------------- |
| `transcript`   | string   | one of   | Text transcribed on the device; used as written            |
| `audio_base64` | string   | one of   | Canonical or unpadded base64; decoded size at most 20 MiB  |
| `mime_type`    | string   | with it  | One of the configured supported audio MIME types           |
| `filename`     | string   | no       | Display/input filename only; path components are discarded |
| `tags`         | string[] | no       | At most 20 unique tags, with or without `#`                |

At least one of `transcript` and `audio_base64` is required. Tags are normalized to lower-case
`#[a-z0-9_-]+`. Empty audio, malformed base64, unsupported MIME types, invalid tags, oversized
audio, and text that with its tags exceeds 100,000 characters are rejected before persistence.

What is sent decides where transcription happens and who may do it:

| Sent                   | Result                                                                                                                                                | Server AI | Plan |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ---- |
| `transcript` only      | A note whose content is the text as written plus tags, created exactly like `create_note`. No audio, no audio metadata, no audio quota.               | none      | any  |
| audio and `transcript` | The original audio is stored and the text is the transcript and the note content, as written plus tags. Server transcription and summary are skipped. | none      | any  |
| `audio_base64` only    | The processing order below: store, transcribe, summarize.                                                                                             | OpenAI    | paid |

This is how the free tier works: the phone's on-device model transcribes and the client sends
the text, while paid users may send audio and have the server transcribe it. The plan is
`users/{uid}.plan`, read with the Admin SDK; only the exact string `paid` is the paid plan, and
a missing document, any other value, or a read failure is the free plan (fail closed). NoteDude's
security rules do not match that document, so clients cannot set their own plan. Audio alone from
a free user is refused with a message telling the client to send `transcript`, before anything is
stored, transcribed, or counted against the audio quota.

Processing order for audio with no `transcript`:

1. Allocate a Firestore note id.
2. Save the exact decoded bytes to `users/{uid}/attachments/{attachmentId}`, the web app's
   attachment path, using a create-only storage precondition. `attachmentId` is a new random
   16-character alphanumeric id. Record the SHA-256 digest, the sent file name
   (`originalFilename`), the link's name (`name`) and the note id as object metadata.
3. Atomically create the compatible note record and audio metadata record with processing
   status `processing`. The note content is a visible processing placeholder, the recording's
   link, then tags.
4. Transcribe the preserved bytes through the configured AI adapter.
5. Summarize the transcript through the configured AI adapter.
6. Atomically store the transcript, summary, model identifiers, completion timestamp, and
   status `ready`, and replace the compatible note content with the summary, the recording's
   link, then tags.

The default production AI adapter uses OpenAI file transcription and the Responses API.
`OPENAI_TRANSCRIPTION_MODEL` defaults to `gpt-transcribe`; `OPENAI_SUMMARY_MODEL` is a
required Firebase string parameter so deployment owners choose the cost/quality point.

If transcription, summarization, or the completion write fails after the source upload, the
source object is retained. The audio metadata becomes `failed` with a sanitized stage and
message, and the compatible note becomes a visible failed-processing placeholder that keeps the
recording's link, so the audio can still be played. The tool
returns an MCP error containing the note id but no secret or raw provider response. This
version does not expose retry or deletion tools.

Output includes the note id, processing status, summary, transcript, normalized tags, a
`gs://` source URI and `audio_reference`, the note's link to the recording. `source_uri` and
`audio_reference` are null when no audio was sent, and `summary` is null whenever the text was
supplied as written. When the client supplies the transcript, the audio metadata records the
models as `client` and `none`. It never returns audio bytes or a public download URL.

#### The recording's link

When audio is sent, the note holds `[Recording.<ext>](attach:<attachmentId>)` on a paragraph
of its own, after the text and before the tags, from its first write: processing, ready and
failed notes all carry it. `<ext>` is the stored extension for the MIME type (`m4a`, `mp3`,
`wav`, …); devices name files by an id, so the link always reads `Recording.<ext>`. The note
content limit counts the link, and text that would not fit with it is refused before anything
is stored.

The link is the web app's attachment syntax (notedude2 spec.md, "Attachments"): the app shows
it as a chip and opens the recording in a new tab, in the browser's own player. Having the link
is not enough to play someone else's recording: `attach:<id>` is not a URL, the app resolves it
only under the signed-in user's own `users/{uid}/` path, and the web app's `storage.rules` let
only the owner read it. The app reads the bytes as the signed-in user and never creates a
shareable download URL (notedude2 #346).

Recordings made before #67 stay under `users/{uid}/audio-notes/{noteId}/source.<extension>`
with no link in their note.

#### Spoken tags

A voice note can name its tag aloud. When the transcript, whether from the phone or from the
server, contains "pound pound" (any case, punctuation or a hyphen between the words allowed),
the **last** occurrence marks the tag and everything after it is the tag phrase. The phrase is
expected to be the last thing in the note, and it is removed from the note body.

1. The phrase is lower-cased, diacritics are folded, and it is split into words on anything
   that is not `a-z` or `0-9`.
2. If the words name a task list, by its current tag or an older one, the tag is that list's
   current tag. `task today` and `tasks today` sound alike, and both give `#task-today`.
3. Otherwise, if the words, ignoring case and separators, are the same as an existing tag, that
   tag is reused (`q3 plans`, `#q3-plans` and `#q3_plans` are one key). Several matching tags
   resolve to the most used, then the alphabetically first. Existing tags come from the user's
   notes, including archived ones.
4. Otherwise a new tag `#word1-word2` is created, lower-case and hyphen separated.
5. The tag is merged with any explicit `tags` without duplicates. If only the tag was spoken,
   the note content is just the tag.

A marker with no words after it, or with more than 10 words, is not a tag and the text is left
exactly as spoken. For audio transcribed by the server, the phrase is removed before the summary
is generated. The returned `transcript` and the stored audio metadata keep the words as spoken.
The user's notes are read only when a marker is present, and if that read fails a new tag is
created rather than failing the note. This is a deterministic stand-in for AI matching, which is
left for later (#29).

### `create_note`

Creates a plain text note, with no audio, storage, or AI involved. Input is `content`
(required; trimmed; must not be empty; at most 100,000 characters including tags, which is the
limit NoteDude's Firestore rules enforce) and optional `tags` (at most 20, `#` optional,
normalized exactly as for `create_audio_note`). Tags are stored the way NoteDude stores them:
inline in `content`, appended after a blank line, and a tag that the text already contains is
not repeated. A note created with `task-today` is therefore returned by `list_tasks_due_today`
immediately.

The write is a create-only document with exactly the compatible fields (`content`, `pinned`,
`tagPinned`, `createdAt`, `updatedAt`) and never overwrites an existing note. New notes are
unpinned and not tag-pinned. Output is `{ note }` in the same shape the list tools return.
Invalid or empty input is an MCP tool error and writes nothing. Edit, pin, and delete tools
remain out of scope (#3).

### Deleting a note (HTTP, not a tool)

The phone app deletes a note with `DELETE /notes/{noteId}`, the same bearer token as `/mcp`, and
the body `{ "expected_updated_at": "<updated_at it last read>" }`. There is no MCP tool for it, so
text inside a note cannot get an assistant to delete anything.

| Answer                               | Meaning                                               |
| ------------------------------------ | ----------------------------------------------------- |
| `200 {"deleted": true}`              | The note is gone                                      |
| `404 {"error": "note_not_found"}`    | The caller has no such note                           |
| `409 {"error": "note_changed", ...}` | Edited since it was read; nothing was deleted         |
| `400 {"error": "..."}`               | No valid `expected_updated_at`, or an invalid note id |

The note and its `audioNotes` record go in one transaction. Files the note links to get the web
app's `removedAt` flag, so the attachment sweep deletes them 30 days later unless another note
mentions them. A recording from before #67 is deleted at once, because the sweep does not cover it.
The apps ask before deleting; the server does not keep a copy.

### `list_notes`

Lists compatible note records newest-updated first (equal times by id). Input supports `limit`
(default 50, maximum 100), `include_archived` (default false) and `cursor`. Output includes id,
content, title, timestamps, pin flags, derived exact tags, and whether matching audio metadata
exists. It does not return transcript text or a source URI.

Paging (#83): when more notes match than `limit`, the output also has `next_cursor`. Passing it as
`cursor` returns the notes after the last one listed, so every note can be read 100 at a time. The
cursor is opaque. A note edited while paging moves to the front and may be missed by that pass; a
new pass from no cursor sees it. A cursor that isn't one the server made is a tool error.

### `list_notes_by_tag`

Accepts one tag plus the same list controls, paging included. Matching is case-insensitive after normalization
and exact: `#work` does not match `#workshop`. A task list's current tag also finds notes under
its older tags; an older tag finds only itself. Results preserve newest-updated ordering.

### `list_tasks_due_today`

Returns unarchived notes in the today list, newest-updated first. It accepts only the bounded
`limit`. Notes also in the done list are excluded defensively even if malformed
legacy data contains both task tags.

## Persistence model

`users/{uid}/notes/{noteId}` remains compatible with NoteDude:

```text
content: string
pinned: boolean
tagPinned: boolean
createdAt: number (Unix milliseconds)
updatedAt: Firestore timestamp
```

`users/{uid}/audioNotes/{noteId}` stores:

```text
status: "processing" | "ready" | "failed"
source: { uri, path, attachmentId, mimeType, filename, byteLength, sha256, reference }
tags: string[]
transcript?: string
summary?: string
models?: { transcription, summary }
failure?: { stage, message }
createdAt: Firestore timestamp
updatedAt: Firestore timestamp
completedAt?: Firestore timestamp
```

The production repository uses a Firestore batch when updating both records. List operations
scan the configured user's notes and derive exact tags from content so legacy notes without a
`tags` field remain discoverable. This is appropriate for the existing personal-note model;
pagination/indexed tag materialization is deferred until collection size requires it.

## Operational constraints

- Runtime: Node.js 22 on Firebase Functions v2.
- Region and memory may use checked-in defaults but remain ordinary Firebase deployment
  settings, not credentials.
- Maximum decoded audio size: 20 MiB. This leaves room for base64 and JSON overhead inside
  the platform request limit and bounds function memory usage.
- The function timeout must accommodate upload plus two AI calls.
- No Firebase project id, bucket, testing channel, Slack channel, QA contact, or production
  credential is invented by this repository. Application Default Credentials and the active
  Firebase project supply Firebase resources at deployment/runtime.
- Logs include stage, note id, duration, and sanitized errors; they never include audio,
  transcript, bearer tokens, or API keys.

## Deployment environments (#55)

- Two GitHub environments, each bound to one Firebase project that hosts this service **and**
  the NoteDude web app, and serves its own Auth, Firestore and Storage:
  `dev` (every merge to `main`) and `production` (only through "Release to production", for a
  commit that has already deployed to `dev`). The project ids live in each environment's
  variables, not in this repository's code.
- CI never holds a service account key. It signs in with Workload Identity Federation: GitHub's
  short-lived OIDC token is exchanged for a deploy-only service account
  (`github-deploy@<project>.iam.gserviceaccount.com`).
- The sign-in step leaves a short-lived credentials file (`gha-creds-*.json`) in the checkout for
  the rest of the job. Git and the format check ignore it, and the functions upload leaves it
  out, so it is never checked as source or deployed with the function (#60).
- Google trusts a token only when its numeric `repository_owner_id` and `repository_id` name an
  allowed repository (names can be re-registered by someone else; ids cannot), it runs in the
  project's GitHub environment, and its ref is `refs/heads/main`. The `dev` project also accepts
  the web app's `preview` environment from any ref, for pull request preview channels.
- `production` also requires that the releasing account started the run: the token's numeric
  `actor_id` must be `20212` (appsciences). Google then refuses a release that any other account
  or GitHub App starts, whatever the GitHub environment settings say (#62). The `production`
  environment also names that account as its required reviewer where GitHub allows one (on the
  Free plan, only in public repositories). This covers the web app's releases too, since both
  repositories share the production provider.
- The deploy account holds only the roles a deploy of this service and the web app uses:
  Cloud Functions Admin, Service Account User, Artifact Registry Writer, Cloud Build Editor,
  Cloud Scheduler Admin (the attachment sweep's schedule), Secret Manager Viewer (the CLI reads
  the bound secret's latest version), Service Usage Consumer (the CLI checks APIs on every
  deploy), Firebase Hosting Admin, Firebase Rules Admin, Cloud Datastore Index Admin and Cloud
  Storage for Firebase Viewer (the web app's rules and indexes).
- `ops/setup-gcp-deploy.sh` creates the account, its roles and the trust, and is safe to re-run.
  A newly created account takes a moment to become visible to IAM, so the script retries each
  refused grant for about a minute before it reports the grant as refused.
  A deploy with missing configuration fails and lists what is missing; it never skips quietly.

## Test contract

Unit tests cover input decoding, MIME and tag validation, exact tag matching, title derivation,
processing order, successful persistence, and every post-upload failure stage. Repository and
storage adapters are exercised against deterministic fakes.

Integration tests connect an MCP client to the registered server, enumerate and call all five
tools, and exercise the HTTP authentication/Streamable HTTP boundary. Production Firebase and
OpenAI adapters are type-checked and tested with mocked SDK boundaries; credentials and live
provider calls are not required. There is no browser UI, so Playwright is not applicable.

CI runs formatting checks, linting, TypeScript checks, unit tests, integration tests, and the
production build for pull requests and the protected main branch.

A post-deploy smoke test (`npm run smoke -- <base-url>`, also the deploy workflow's last step)
checks the running service rather than the repository: the discovery metadata names
`<base-url>/mcp`, an unauthenticated `POST /mcp` is challenged with `resource_metadata`, and the
sign-in page's CSP has a nonce for its script, the Firebase SDK path, and
`https://apis.google.com` without `unsafe-inline`, `unsafe-eval` or a wildcard. It also checks
that the phone app can sign in (#83): the server registers clients for `app.notedude.mobile:/oauth`
and for an Expo Go address (`exp://<host>/--/oauth`), refuses `app.notedude.mobile://oauth`, and the
sign-in page for the Expo Go client names "Expo Go on this device" and carries the Return to the app
link. Its checks are unit-tested against a fake server, including the CSP that a stale deploy once
restored (#19, #23). Each run registers three throwaway OAuth clients.

## Acceptance criteria

- The five tools are discoverable and callable through MCP.
- `create_note` stores text with its tags in NoteDude's inline format using only the
  compatible fields, so the note is immediately visible to `list_notes_by_tag` and
  `list_tasks_due_today`.
- A successful create preserves byte-identical original audio and returns stored transcript
  and summary data.
- A note made with audio links to its recording as an attachment, in every processing state.
- A failure after upload leaves a traceable source object and failed record.
- Note, tag, and today-task queries follow exact NoteDude tag semantics.
- The endpoint rejects unauthenticated requests without invoking tool dependencies.
- Firebase configuration, secrets, local checks, and deployment steps are documented.
