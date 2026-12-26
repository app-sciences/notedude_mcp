# Agent instructions for notedude_mcp

This file is the one set of instructions for every coding agent working in this repository
(Claude Code reads it through `CLAUDE.md`; Codex and others read it directly). Put shared rules
here, Claude-only notes in `CLAUDE.md`, and setup and deployment details in `README.md`.

## What this is

The hosted NoteDude MCP service: a second-generation Firebase HTTPS Function (Node.js 22) that
serves stateless Streamable HTTP MCP at `/mcp` and is its own OAuth 2.1 authorization server,
with Firebase Authentication (Google sign-in) as the identity provider. It reads and writes the
same Firestore notes and Storage attachments as the NoteDude web app
([notedude2](https://github.com/app-sciences/notedude2)) in the same Firebase project, and uses
OpenAI for transcription and summaries. `README.md` lists the nine tools.

- `src/domain/`: pure rules (notes, tags, audio and file input, spoken tags, task lists).
- `src/application/`: the services and `ports.ts`, the interfaces they depend on.
- `src/adapters/`: the Firestore, Storage, Firebase identity and OpenAI implementations of
  those ports.
- `src/mcp/`: `server.ts` registers the tools, `http.ts` serves the transport.
- `src/oauth/`: the authorization server. `src/app.ts`: the Express app.
- `src/firebase.ts`: the function entry point, which wires adapters to services and sets the
  rate limits. `src/smoke.ts`: the post-deploy smoke test.
- `test/unit/`, `test/oauth/`, `test/integration/`, with fakes in `test/helpers/`.
- `docs/specs/`: the behavior contract. `docs/privacy.md`: what is stored and why.
- `ops/`: `setup-gcp-deploy.sh` (one-time keyless deploy setup, run by a project owner) and
  `next-version.sh` (release tags).

## Spec first

`docs/specs/001-notedude-mcp-service.md`, `002-per-user-oauth.md` and `003-cross-project-data.md`
are the contract. A behavior change starts there, then tests, then code. The history shows the
order: a `Spec: …` commit, then `Failing tests: …`, then the change, each naming its issue as
`(#123)` at the end of the subject.

## Commands

```sh
npm ci
npm run check            # the full gate CI runs on every pull request
npm test                 # unit and OAuth tests (not integration)
npm run test:integration # MCP client and HTTP boundary, incl. cross-user isolation
npm run test:coverage    # enforced thresholds, see vitest.config.ts
npm run lint
npm run typecheck
npm run format           # Prettier writes every file, Markdown included
npm run build            # tsc to lib/
```

- `npm run check` runs, in order: `format:check`, `lint`, `typecheck`, `test`,
  `test:integration`, `test:coverage`, `build` and `audit:prod`. Run it before calling work done.
- Prettier checks every file it doesn't ignore, so run `npm run format` after editing Markdown
  too.
- `npm run smoke -- <base-url>` tests a live deployment and registers three throwaway OAuth
  clients each run. Don't point it at production unless asked.
- Local emulation: copy `.env.example` to `.env.local` and `.secret.local.example` to
  `.secret.local`, fill them in, then
  `npx firebase-tools emulators:start --only functions,firestore,storage,hosting`.

## Code conventions

- ESM with `NodeNext` resolution: relative imports end in `.js`.
- Strict TypeScript, including `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess`.
- ESLint requires `import type` for type-only imports and forbids floating promises. Prefix
  unused arguments with `_`.
- Tests use Vitest with globals. Adapters are tested against the fakes in `test/helpers/`; no
  test needs credentials or makes a live Firebase or OpenAI call.

## Rules that protect users' data

- The user id comes only from the verified token, never from tool arguments or configuration.
  Every request is served only from that user's data.
- Logs carry stage, note id, duration and sanitized errors. They never include audio,
  transcripts, bearer tokens or API keys.
- No Firebase project id, bucket, model choice or credential is checked in. `.env.local` and
  `.secret.local` stay local (`*.local` is ignored).
- The original audio object is the source of truth: creating a note never replaces or deletes
  it. A note can't be emptied or deleted through the service.
- This repository ships no Firestore or Storage rules. The web app owns them, so a change that
  needs new rules is released in notedude2 first.

## Deploys

- A merge to `main` deploys to DEV (`.github/workflows/deploy.yml`) and smoke-tests it.
- Production changes only through **Release to production** (`.github/workflows/release.yml`),
  which Google accepts only when the releasing account starts it. Agents don't run it, and
  don't run `firebase deploy` by hand.
- Deploys are keyless (Workload Identity Federation). Don't add a service account key or a
  secret to the repository or to a workflow.

## Shared with other repositories

- `src/domain/task-lists.ts` has copies in notedude2 (`src/lib/taskLists.ts`) and
  notedude-core (`src/taskLists.ts`). Change all three together.
- Note documents (`users/{uid}/notes/{noteId}`) and attachments
  (`users/{uid}/attachments/{id}`) must stay readable by the web app; see "Compatibility
  decisions" in spec 001.

## Maintaining this file

Update this file when you confirm a lasting convention, a validation step or a setup
requirement that future agent sessions need. Keep it short: link to `README.md` and
`docs/specs/` rather than copying them.
