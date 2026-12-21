# Topics worker

Status: Implemented, not deployed. The functions are not exported from `src/firebase.ts` yet, and
`TOPICS_ENABLED` defaults to `false`. See [Turning it on](#turning-it-on).

Issue: [#57](https://github.com/app-sciences/notedude_mcp/issues/57). Product spec and architecture: app-sciences/notedude2#341 (`docs/proposals/topics.md`, `docs/proposals/topics-architecture.md`). Pure functions: `@notedude/core` Topics core (app-sciences/notedude-core#10).

## Goal

Build each user's topic pages in the background from passages of their notes, without ever editing a note, sending an excluded note, or showing a line that its sources don't support.

## Switches

| Parameter                      | Default                 | Meaning                                                                                                                                   |
| ------------------------------ | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `TOPICS_ENABLED`               | `false`                 | Master switch. While false, the note trigger, the build task and the callable do nothing. Turning Topics off still deletes.               |
| `TOPICS_MODEL`                 | `gemini-3.5-flash-lite` | Model for chunk, assign and compile (founder's choice, 2026-12-20).                                                                       |
| `TOPICS_FALLBACK_MODEL`        | `gemini-3.8-flash`      | Tried once for a compile that still fails its checks, and when the main model is unavailable or refuses.                                  |
| `TOPICS_LOCATION`              | `us-central1`           | Vertex AI location (`global` is allowed but may process anywhere).                                                                        |
| `TOPICS_EXCLUDE_TAG`           | `#private`              | Notes with this tag (core's tag syntax, any case) are never sent; their passages are deleted. The name is still an open product question. |
| `TOPICS_DAILY_TOKENS_PER_USER` | `4000000`               | Per-user daily token budget (about ten times a heavy writer).                                                                             |
| `TOPICS_DAILY_TOKENS_GLOBAL`   | `200000000`             | Global daily token cap across users.                                                                                                      |

Each user must also opt in: `users/{uid}/topicsMeta/settings` with `enabled: true`. Topics only runs when the data project is the host project (`NOTEDUDE_DATA_PROJECT_ID` empty or equal), because a Firestore trigger only sees its own project's writes.

## Functions

All in `us-central1`, defined in `src/topics-functions.ts`; the logic is in `src/application/topics-handlers.ts`.

- **`topicsOnNoteWrite`** (Firestore `onDocumentWritten`, `users/{uid}/notes/{noteId}`): does nothing while the switch is off, when `content` is unchanged (pin toggles, re-saves), or when the user hasn't opted in (the opt-in is cached in memory for a minute). Otherwise it writes `users/{uid}/topicsQueue/{noteId}` `{ changedAt }` and enqueues a `topicsBuild` task, delayed 120 s, with id `topics-{uid}-{floor(now / 120 s)}`; a duplicate id (`functions/task-already-exists`) is the expected result of a burst of saves and is ignored. Uids that task ids can't carry are hashed. Triggers are at-least-once and unordered; the queue marker and the build are idempotent.
- **`topicsBuild`** (task queue, 15 min timeout, 3 attempts): `{ uid, immediate? }`. Unless `immediate`, it waits for the user to stop writing: if the newest queue entry is under 120 s old and the oldest under 600 s, it re-enqueues itself for when the newest turns 120 s and stops; with an empty queue it stops. Then it runs one build (below) and schedules at most one follow-up, without an id so it can't be dropped as a duplicate: right away when notes are still queued or the build ran out of time, in 5 minutes when the model was unavailable, at 00:00 UTC when a budget ran out, in 120 s when another build held the lease, and none when the project is misconfigured. A build that finds the user opted out deletes their Topics data.
- **`topicsBuildNow`** (callable, signed-in user): enqueues an immediate build for the caller, at most one per 10 s. The web app calls it when Topics mode opens with changes pending, and after a correction.
- **`topicsOnSettingsWrite`** (Firestore, `users/{uid}/topicsMeta/settings`, retried on failure): turning Topics on writes a queue marker for every note (`changedAt` = the note's creation time, so the backfill runs oldest first; only `createdAt` is read) and, while the switch is on, enqueues an immediate build. Turning it off, or deleting the settings, deletes all topics, passages, corrections, queue entries and state of that user, even while the switch is off; the settings document stays.

## One build

A build holds a lease (`topicsMeta/state.leaseUntil`, 15 minutes, taken in a transaction) so only one runs per user; a build that finds the lease taken stops. It processes at most 50 queued notes, oldest change first, and starts no model call after 7 minutes.

1. **Budget.** Past the user's daily budget, the build stops, sets `buildStatus: "paused"` and `pausedUntil` (next 00:00 UTC), and leaves the queue as it is. Past the global cap, it stops the same way without touching the state's budget fields. A budget that runs out during a build stops further model calls: unprocessed notes stay queued, unassigned passages keep `needsAssign`, and topics that needed a compile are marked `stale`.
2. **Notes.** For each queued note: a deleted note, or one carrying the exclusion tag, loses all its passages. Otherwise the note is split into blocks (core `splitBlocks`). Passages whose blocks are all in the unchanged leading or trailing run of blocks are kept with their subjects. The rest form one window: a short note (core `isShortNote`) or a one-block window becomes one passage without a model call; anything else goes to the **chunk** step with up to two unchanged blocks on each side as read-only context, at most 60 blocks per call. Chunk output is checked with core `validateChunkGroups`; on failure the call is retried once, then each block becomes its own passage. If the model can't be reached, the note stays queued instead. Passage ids come from core `buildPassages`, so an unchanged passage keeps its id, topics and corrections. Archived notes (`#archived`) keep their passages, marked `archived`; they are assigned like others and drop out of compiled pages.
3. **Corrections.** When the corrections version (core `buildCorrectionState`) differs from the one stored in the state, the passages that corrections name, the passages of merged and dismissed topics, and the passages those topics last referenced, are reassigned in code from their stored model assignments (`aiTopics`) with core `applyCorrections`. A passage that corrections just emptied is assigned again. Merged topics get `status: "merged"` and `mergedInto`; dismissed ones `status: "dismissed"` (their passage references are frozen); renamed ones the locked title with `titleBy: "user"`. Undoing a merge or dismissal sets the topic back to `forming`. A correction that names a topic the worker doesn't know creates it, active, under the user's title.
4. **Assign.** New and changed passages, plus up to 100 earlier ones marked `needsAssign`, go to the **assign** step in batches of 20, after the topic catalog (id, title, description, three recent subjects of every active topic and of the 200 most recently changed forming ones) and the dismissed titles. Per passage the model returns up to three catalog topics with confidence and one primary, or one proposed new topic. Unknown topic ids are ignored. A proposal whose normalised title matches an existing topic joins it; one matching a dismissed title is dropped; otherwise a topic is created with `status: "forming"`. Corrections are applied after the model. The stored `aiTopics` keep earlier assignments that a dismissal or removal currently hides, so undoing it brings them back. A batch whose output doesn't parse is retried once; its passages otherwise keep `needsAssign: true` for the next build.
5. **Promote.** A forming topic becomes `active` (`activatedAt` set) once at least two passages from at least two notes support it.
6. **Compile.** Each active topic that gained, lost or changed a passage, was renamed, or is `stale`, is compiled when its `topicInputHash` changed or it is stale. Passage text is sliced from the note through core `resolveAnchor`; passages that can't be found, are archived, or whose note now carries the exclusion tag are left out. A topic whose passages pass 160,000 characters (about 40k tokens) is compiled from its newest passages that fit, while its page still lists every passage as a source; the per-section path for big topics in the architecture proposal is a follow-up. The page is parsed (core `parseTopicPage`) and checked against the unmasked passage text (core `validateTopicPage`). Attempts: main model at `LOW` thinking, then `MEDIUM`, then the fallback model at `LOW`; a main model that is unavailable or refuses goes straight to the fallback. The first attempt that passes without `needsRetry` is stored; if none does, the previous page stays with `stale: true`. A topic left with no passages is deleted if the AI named it, or kept with an empty page if the user renamed it.
7. **Store.** Passages, topics and deletions are written in batches of at most 400 operations. Queue entries are deleted in a transaction, and only if their `changedAt` hasn't moved since the build read them. The state gets `lastBuiltAt`, `buildStatus`, the token counts, the corrections version and `pending`, and the lease is released; tokens are added to the global usage. Any thrown error sets `buildStatus: "failed"` and releases the lease, and the task is retried.

Everything sent to the model (note text, note titles, subjects, topic titles and descriptions) goes through core `maskSensitiveNumbers` first (card numbers, IBANs, US SSNs).

## Model calls (Vertex AI)

Google renamed Vertex AI to Gemini Enterprise Agent Platform in 2026; the API (`aiplatform.googleapis.com`) and roles are unchanged. The adapter (`src/adapters/vertex-topic-model.ts`) calls `models.generateContent` of `@google/genai` (3.12) with `enterprise: true` and the functions' service account (no API key), `responseMimeType: "application/json"`, `responseJsonSchema` set to the step's schema, `thinkingConfig.thinkingLevel`, `labels: { feature: "topics", step }`, a 120 s timeout and up to 3 attempts on 408, 429 and 5xx. Temperature is left at the model default; the SDK and the model are loaded on the first build only.

The SDK refuses the request-level `store` and `cacheControl` options in this mode (they are Gemini Developer API only), so privacy rests on project settings:

- **Prompt caching** (in memory, and at rest for up to 24 hours) is on by default and only a project setting turns it off: `PATCH projects/{project}/cacheConfig` with `disableCache: true` (needs `roles/aiplatform.admin`; applies to all regions). Before any request, the adapter reads that setting (`VertexCacheGuard`, needs `roles/aiplatform.user`) and refuses to send anything unless `disableCache` is `true`; a passing check is remembered for 10 minutes.
- **Request-response logging** is off unless someone turns it on for the project; it must stay off.
- **Abuse monitoring:** Google may log prompts under section 4.3 of the Google Cloud terms; no opt-out is documented. The privacy policy (app-sciences/notedude2#330) has to say so.

Errors become a `TopicModelError` without request text in the message: `blocked` (prompt feedback or a withheld finish reason such as `SAFETY` or `SPII`), `truncated` (`MAX_TOKENS`), `invalid-json`, `invalid-request` (other 4xx), `unavailable` (transport, 408, 429, 5xx, a failed caching check read) and `misconfigured` (401, 403, 404, caching on). A `misconfigured` error stops the build's model calls, is logged as an error, and schedules no retry. Token usage counts prompt, output and thinking tokens.

Prompts (`PROMPT_VERSION`) treat note text as untrusted data inside delimiters and tell the model to ignore instructions in it. The compile prompt asks for facts only from the passages, a source on every line, exact copies of numbers, dates, emails, URLs, `#tags` and `@handles`, inline markdown only, the passages' language, and the previous page's structure where it still fits.

## Data written

Under `users/{uid}`: `topics/{topicId}`, `passages/{passageId}`, `topicsQueue/{noteId}`, `topicsMeta/state`, as in the architecture proposal's data model, plus these worker-only fields on passages: `anchor` (core `makeAnchor`), `aiTopics` (the model's assignments), `topicIds` (for `array-contains` queries), `archived`, `needsAssign`; and on topics: `recentSubjects`, `activatedAt`, `passageCount`. Corrections are read from `topicCorrections/{id}`; malformed ones are ignored. Global usage: `system/topicsUsage/days/{YYYY-MM-DD}` `{ day, tokens }`. Notes are never written. No log line contains note text, passage text or topic titles; builds log counts, tokens, drops, retries, fallbacks and why a build stopped early.

Account deletion (the web app has none yet) must delete `topicsMeta/settings` or otherwise run the same deletion, because the owner can't delete worker-written documents.

## Turning it on

In order, per project (DEV first):

1. Web app: ship the Firestore rules for the Topics collections (owner read-only, except `topicCorrections` and `topicsMeta/settings` with closed schemas) before any of this is deployed.
2. Enable `aiplatform.googleapis.com`, `cloudtasks.googleapis.com` and `eventarc.googleapis.com` (the deploy service account can't enable APIs).
3. Grant the deploy service account what Firebase needs to deploy task queue functions and Firestore triggers (Cloud Tasks queue admin, Eventarc), and the functions' runtime service account `roles/aiplatform.user`.
4. Turn off Vertex AI caching: `PATCH https://us-central1-aiplatform.googleapis.com/v1/projects/{project}/cacheConfig` with `{"name": "projects/{project}/cacheConfig", "disableCache": true}`, as someone with `roles/aiplatform.admin`.
5. Export the functions: add `export * from "./topics-functions.js";` to `src/firebase.ts`, and the `TOPICS_*` parameters to the deploy workflow's parameter file.
6. Set `TOPICS_ENABLED=true` in DEV, run the evaluation from the architecture proposal, then decide on PROD.
