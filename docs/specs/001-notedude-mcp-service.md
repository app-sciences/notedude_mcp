# NoteDude Firebase MCP service

Status: Implemented

Issue: [#1](https://github.com/appsciences/notedude_mcp/issues/1)

Last updated: 2026-12-20

Launch: ships at launch. Authentication and tenancy are specified in
[002-per-user-oauth.md](002-per-user-oauth.md); the data project in
[003-cross-project-data.md](003-cross-project-data.md).

## Overview

This repository provides a remotely hosted Model Context Protocol (MCP) service for NoteDude.
Every request acts as the signed-in NoteDude user (see 002). The service creates, reads, updates
and archives text notes, attaches files, creates audio notes, lists notes, lists notes by exact
tag, and lists the NoteDude "today" task queue: nine tools in all. It runs as a second-generation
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
tokens embedded in `content`; task queues use `#tasks-*`, including `#tasks-today`.

The MCP service preserves that contract. Audio-specific data is stored separately under
`users/{uid}/audioNotes/{noteId}`, keyed by the same note id. A completed audio note writes
its AI summary followed by its normalized tags to the compatible `content` field. The full
transcript remains in the audio metadata record. Existing non-audio notes remain listable.

Accordingly, `list_tasks_due_today` means notes carrying the exact `#tasks-today` token.
NoteDude does not currently have an independent calendar due-date field. Archived notes are
excluded from normal list and task results unless a tool explicitly offers and receives an
`include_archived` option.

## MCP endpoint and security

Specified in [002-per-user-oauth.md](002-per-user-oauth.md): per-user OAuth, the uid comes only
from a verified credential, never from tool arguments or deployment configuration. The OpenAI API
key is bound as the `OPENAI_API_KEY` Firebase secret and is never accepted in tool arguments or
written to logs or Firestore.

## Plans at launch

At launch every NoteDude feature is free (notedude2 `spec.md`, **The entitlement gate**;
billing is post-launch, notedude2#173). The plan is `users/{uid}.plan`, read with the Admin SDK;
only the exact string `paid` is the paid plan, and a missing document, any other value, or a read
failure is the free plan (fail closed). Clients cannot set their own plan.

| Capability                                                                | Rule at launch                                                                                |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Server transcription (`create_audio_note` with audio and no `transcript`) | Paid plan only. Post-launch (#18), so in practice unavailable at launch                       |
| `attach_file`                                                             | Free, like attachments in the app. The current paid-plan check is removed before launch (#51) |
| Every other tool                                                          | Free                                                                                          |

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
2. If the words, ignoring case and separators, are the same as an existing tag, that tag is
   reused (`tasks today`, `#tasks-today` and `#tasks_today` are one key). Several matching tags
   resolve to the most used, then the alphabetically first. Existing tags come from the user's
   notes, including archived ones.
3. Otherwise a new tag `#word1-word2` is created, lower-case and hyphen separated.
4. The tag is merged with any explicit `tags` without duplicates. If only the tag was spoken,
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
not repeated. A note created with `tasks-today` is therefore returned by `list_tasks_due_today`
immediately.

The write is a create-only document with exactly the compatible fields (`content`, `pinned`,
`tagPinned`, `createdAt`, `updatedAt`) and never overwrites an existing note. New notes are
unpinned and not tag-pinned. Output is `{ note }` in the same shape the list tools return.
Invalid or empty input is an MCP tool error and writes nothing.

### `get_note`

Input `note_id`. Returns `{ note }` with the full text and `updated_at` (ISO 8601). An unknown id
is a tool error. Clients read a note before changing it with `update_note`.

### `update_note`

Input `note_id`, optional `content` (the complete new text, tags included; same limits as
`create_note`), optional `pinned`, and optional `expected_updated_at` (the `updated_at` from the
last `get_note`).

- At least one of `content` and `pinned` is required.
- `content` is written with a field-level update of `content` and `updatedAt`; `pinned` with a
  field-level update of `pinned` alone, so pinning does not change `updated_at` (as in the app).
- With `expected_updated_at`, the write happens only if the note's current `updated_at` equals
  it; otherwise nothing is written and the tool error tells the client to read the note again.
- A note cannot be emptied or deleted here. Output is `{ note }`.

### `archive_note`

Input `note_id` and `archived` (default `true`). Archiving appends ` #archived` to the content
exactly as the app's `Shift+Y` does; `archived: false` removes every `#archived` tag the way the
app unarchives. Both are idempotent. An archived note leaves the default list results but is kept.
Output is `{ note }`.

### `attach_file`

Input `file_base64`, optional `mime_type`, optional `filename`, optional `note_id`. Any file type
up to 20 MB decoded. The object is stored at `users/{uid}/attachments/{id}` (the path the app
uses), and the reference line the app renders (`![name](attach:id)` for images,
`[name](attach:id)` otherwise) is appended to the note; without `note_id` a new note holding just
the reference is created. Output: `note_id`, `attachment_id`, `reference`, `mime_type`,
`filename`, `byte_length`.

### `list_notes`

Lists compatible note records newest-updated first. Input supports `limit` (default 50,
maximum 100) and `include_archived` (default false). Output includes id, content, title,
timestamps, pin flags, derived exact tags, and whether matching audio metadata exists. It
does not return transcript text or a source URI.

### `list_notes_by_tag`

Accepts one tag plus the same list controls. Matching is case-insensitive after normalization
and exact: `#work` does not match `#workshop`. Results preserve newest-updated ordering.

### `list_tasks_due_today`

Returns unarchived notes with the exact `#tasks-today` tag, newest-updated first. It accepts
only the bounded `limit`. Notes tagged `#tasks-done` are excluded defensively even if malformed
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
scan the signed-in user's notes and derive exact tags from content so legacy notes without a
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

Integration tests connect an MCP client to the registered server, enumerate and call all nine
tools, and exercise the HTTP authentication/Streamable HTTP boundary. Production Firebase and
OpenAI adapters are type-checked and tested with mocked SDK boundaries; credentials and live
provider calls are not required. There is no browser UI, so Playwright is not applicable.

CI runs formatting checks, linting, TypeScript checks, unit tests, integration tests, and the
production build for pull requests and the protected main branch.

A post-deploy smoke test (`npm run smoke -- <base-url>`, also the deploy workflow's last step)
checks the running service rather than the repository: the discovery metadata names
`<base-url>/mcp`, an unauthenticated `POST /mcp` is challenged with `resource_metadata`, and the
sign-in page's CSP has a nonce for its script, the Firebase SDK path, and
`https://apis.google.com` without `unsafe-inline`, `unsafe-eval` or a wildcard. Its checks are
unit-tested against a fake server, including the CSP that a stale deploy once restored (#19,
#23). Each run registers one throwaway OAuth client.

## Acceptance criteria

- The nine tools are discoverable and callable through MCP.
- `update_note` with a stale `expected_updated_at` writes nothing; pinning leaves `updated_at` unchanged.
- `archive_note` archives and restores exactly as the app's `Shift+Y`.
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
