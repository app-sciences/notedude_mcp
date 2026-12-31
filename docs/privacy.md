# NoteDude MCP privacy notes

This describes what the NoteDude MCP service stores and shares when you connect it to an AI
assistant. It is written for users and for the deployment owner's privacy policy.

## What is stored

For each audio note you create through the service:

- The **original audio file** in Cloud Storage, with your attachments under
  `users/<your uid>/attachments/` (recordings made before this change are under
  `users/<your uid>/audio-notes/`). The note links to it so you can play it in NoteDude. Only
  your signed-in account can read it: the link is not a web address, and the app never creates
  a shareable download link for it.
- A **transcript**, a **summary**, the models used and the processing status, in Firestore
  under `users/<your uid>/audioNotes/`.
- A **note** in your normal NoteDude notes containing the summary and tags.

The service also stores OAuth records (which app you connected and when) and short-lived
rate-limit counters. Authorization codes, access tokens and refresh tokens are stored only as
one-way hashes.

## What is shared

- Your audio is sent to **OpenAI** to be transcribed, and the transcript is sent to OpenAI to be
  summarized. OpenAI's own terms and retention settings apply to that processing; the deployment
  owner chooses the OpenAI project and its data-retention configuration.
- The AI assistant you connected (for example Claude) receives the notes, summaries and
  transcripts that its tool calls return. Treat note text as content that the assistant will
  read.
- Nothing is shared with other NoteDude users. Every request is served only from the data of the
  account that signed in.

## Retention and deletion

- Audio, transcripts and summaries are kept until you delete them. If you remove a recording's
  link from its note, the recording is deleted 30 days later, like any attachment, unless a
  note links to it again.
- You can delete all audio-derived data at any time. Send an authenticated request:

  ```http
  DELETE /account/audio-data
  Authorization: Bearer <access token>
  Content-Type: application/json

  {"confirm": "delete-my-audio-data"}
  ```

  This removes your stored audio files, the audio metadata and transcripts, and the notes that
  were created from audio. Notes you wrote yourself are not touched. A note that started as an
  audio note is still deleted if you edited it afterwards. It also disconnects every
  app you connected. This is deliberately an HTTP request and not an assistant tool, so an
  assistant cannot be tricked into running it by text inside a note.

- An app you signed in to, such as NoteDude on your phone, can delete one note with
  `DELETE /notes/<note id>` and the `updated_at` it last read. The note, its transcript and its
  summary are deleted at once. Its recording and attached files are deleted 30 days later, unless
  another note links to them. This too is an HTTP request and not an assistant tool.
- You can disconnect an app at any time through `/oauth/revoke` or by removing the connector
  from your assistant. Access tokens expire after 4 hours and refresh tokens after 30 days.
- Expired OAuth records and rate-limit counters are removed automatically within days.

## Limits

To protect against abuse and cost, each account is limited to 600 requests per hour and 30 audio
notes per day (with a service-wide daily cap as well), and audio files are limited to 20 MiB.

## Attached files

`attach_file` stores each file in Cloud Storage under `users/<your uid>/attachments/<id>` and
writes a reference to it into one of your notes. The file is not sent to any other service.
Files you remove from a note are deleted after 30 days; until then they can be restored by
putting the reference back. Deleting your audio data does not remove attachments.
