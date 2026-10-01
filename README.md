# NoteDude MCP

A Firebase Functions-hosted Model Context Protocol service for a single NoteDude account.
It preserves original audio in Cloud Storage, derives a transcript and summary with OpenAI,
and exposes seven stateless Streamable HTTP tools:

- `create_audio_note`
- `list_notes`
- `list_notes_by_tag`
- `list_tasks_due_today`
- `save_note`
- `update_note`
- `delete_note`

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

## Requirements

- Node.js 22
- A Firebase project with Firestore, Cloud Storage, and Functions enabled
- An existing NoteDude Firebase Authentication uid
- An OpenAI project API key and enabled transcription/text models
- Firebase CLI authentication with permission to deploy Functions and bind secrets

No project id, bucket, user id, model selection, or credentials are checked into this
repository.

## Local validation

```sh
npm ci
npm run check
```

`npm run check` runs formatting, linting, strict type checks, unit tests, MCP/HTTP integration
tests, enforced coverage thresholds, the production build, and a high-severity production
dependency audit. There is no browser UI, so a Playwright suite is not applicable.

For local emulation, copy `.env.example` to `.env.local`, copy `.secret.local.example` to
`.secret.local`, replace every placeholder, select a Firebase project, then start the
emulators:

```sh
firebase use --add
npx firebase-tools emulators:start --only functions,firestore,storage
```

The local function URL follows Firebase's emulator convention:

```text
http://127.0.0.1:5001/<project-id>/us-central1/notedudeMcp
```

Send the configured token as `Authorization: Bearer <MCP_AUTH_TOKEN>`.

## Firebase configuration and deployment

Set the two secrets through Firebase Secret Manager:

```sh
npx firebase-tools functions:secrets:set MCP_AUTH_TOKEN
npx firebase-tools functions:secrets:set OPENAI_API_KEY
```

Provide these non-secret parameters when the Firebase CLI prompts during deployment, or in
the environment file for the selected Firebase project:

```text
NOTEDUDE_USER_UID=<existing Firebase Authentication uid>
OPENAI_TRANSCRIPTION_MODEL=gpt-transcribe
OPENAI_SUMMARY_MODEL=<enabled OpenAI text model chosen by the deployment owner>
```

Deploy to the repository's configured testing Firebase project or alias:

```sh
npx firebase-tools deploy --only functions:notedudeMcp
```

The deployed URL is reported by the CLI and typically follows this form:

```text
https://us-central1-<project-id>.cloudfunctions.net/notedudeMcp
```

This repository intentionally does not provide a `.firebaserc`: the testing and production
project aliases must be supplied by the deployment owner. Deploy the reviewed commit to the
testing project, record the exact commit and evidence on the pull request using the QA
template, and obtain separate QA and production approvals before release.

## AI API contract

The production adapter follows OpenAI's official JavaScript patterns for
[file transcription](https://developers.openai.com/api/docs/guides/speech-to-text) and
[Responses API text generation](https://developers.openai.com/api/docs/guides/text). Model
identifiers are parameters so deployment owners control model access, cost, and quality.

## MCP client contract

Point a Streamable HTTP MCP client at the function URL and add the bearer header. The service
is stateless: every request is independent and no `Mcp-Session-Id` is issued. Tool results
include both JSON text content and validated structured content.

The endpoint exposes one configured account. Multi-user deployment requires a separate OAuth
and account-authorization specification; callers cannot pass arbitrary Firebase user ids.
