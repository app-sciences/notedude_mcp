import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { InviteInputError, NotInviteAdminError } from "@notedude/core";

import { InviteQuotaError } from "../adapters/firestore-invitations.js";

import {
  AudioNoteProcessingError,
  PlanRequiredError,
  type NoteDudeService,
} from "../application/notedude-service.js";
import { AudioInputError } from "../domain/audio-input.js";
import { FileInputError } from "../domain/file-input.js";
import { NoteInputError, type NoteView } from "../domain/note.js";
import { RateLimitError } from "../rate-limit.js";

const noteOutputSchema = z.object({
  id: z.string(),
  content: z.string(),
  title: z.string(),
  pinned: z.boolean(),
  tag_pinned: z.boolean(),
  created_at: z.string(),
  updated_at: z.string(),
  tags: z.array(z.string()),
  has_audio: z.boolean(),
});

const notesOutputShape = {
  notes: z.array(noteOutputSchema),
};

const listInputShape = {
  limit: z.number().int().min(1).max(100).default(50),
  include_archived: z.boolean().default(false),
};

function serializeNote(note: NoteView) {
  return {
    id: note.id,
    content: note.content,
    title: note.title,
    pinned: note.pinned,
    tag_pinned: note.tagPinned,
    created_at: new Date(note.createdAt).toISOString(),
    updated_at: new Date(note.updatedAt).toISOString(),
    tags: note.tags,
    has_audio: note.hasAudio,
  };
}

function successResult(structuredContent: Record<string, unknown>) {
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(structuredContent) },
    ],
    structuredContent,
  };
}

function waitDescription(seconds: number): string {
  const hours = Math.ceil(seconds / 3600);
  return hours <= 1 ? "1 hour" : `${hours} hours`;
}

function errorResult(error: unknown) {
  if (error instanceof RateLimitError) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: `Daily audio note limit reached. Try again in about ${waitDescription(error.retryAfterSeconds)}.`,
        },
      ],
    };
  }
  const text =
    error instanceof InviteInputError ||
    error instanceof NotInviteAdminError ||
    error instanceof InviteQuotaError ||
    error instanceof AudioInputError ||
    error instanceof FileInputError ||
    error instanceof NoteInputError ||
    error instanceof PlanRequiredError ||
    error instanceof AudioNoteProcessingError
      ? error.message
      : "The NoteDude operation failed.";
  return {
    isError: true,
    content: [{ type: "text" as const, text }],
  };
}

export type InviteUser = (input: {
  email: string;
  firstName?: string;
}) => Promise<{ email: string; status: "queued" | "already_invited" }>;

export function createNoteDudeMcpServer(
  service: NoteDudeService,
  inviteUser?: InviteUser,
): McpServer {
  const server = new McpServer({ name: "notedude", version: "0.1.0" });

  server.registerTool(
    "create_audio_note",
    {
      title: "Create audio note",
      description:
        "Create a NoteDude note from a voice recording. Send the text in transcript, transcribed on the device (free): it is used as written. Optionally send audio_base64 and mime_type as well to keep the original audio. Audio alone is transcribed and summarized by the server, which is part of the paid plan.",
      inputSchema: {
        transcript: z
          .string()
          .optional()
          .describe(
            "Text transcribed on the device. Used as the note, as written",
          ),
        audio_base64: z
          .string()
          .optional()
          .describe("Original audio encoded as base64; needs mime_type"),
        mime_type: z
          .string()
          .optional()
          .describe("Audio MIME type, for example audio/mpeg"),
        filename: z.string().optional().describe("Original display filename"),
        tags: z
          .array(z.string())
          .max(20)
          .optional()
          .describe("Tags with or without #"),
      },
      outputSchema: {
        note_id: z.string(),
        status: z.literal("ready"),
        source_uri: z
          .string()
          .nullable()
          .describe("Stored audio location, null when no audio was sent"),
        transcript: z.string(),
        summary: z
          .string()
          .nullable()
          .describe("AI summary, null when the text was used as written"),
        tags: z.array(z.string()),
      },
    },
    async ({ transcript, audio_base64, mime_type, filename, tags }) => {
      try {
        const created = await service.createAudioNote({
          ...(transcript === undefined ? {} : { transcript }),
          ...(audio_base64 === undefined ? {} : { audioBase64: audio_base64 }),
          ...(mime_type === undefined ? {} : { mimeType: mime_type }),
          ...(filename === undefined ? {} : { filename }),
          ...(tags === undefined ? {} : { tags }),
        });
        return successResult({
          note_id: created.noteId,
          status: created.status,
          source_uri: created.sourceUri,
          transcript: created.transcript,
          summary: created.summary,
          tags: created.tags,
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "attach_file",
    {
      title: "Attach file",
      description:
        "Attach a file, such as an image or PDF, to a NoteDude note (paid plan). Sends the file as base64. With note_id the file is appended to that note; without it a new note holding just the file is created. Any file type up to 20 MB.",
      inputSchema: {
        file_base64: z.string().describe("The file encoded as base64"),
        mime_type: z
          .string()
          .optional()
          .describe("File MIME type, for example image/png"),
        filename: z.string().optional().describe("Display filename"),
        note_id: z
          .string()
          .optional()
          .describe("Existing note to attach to; omitted, a new note is made"),
      },
      outputSchema: {
        note_id: z.string(),
        attachment_id: z.string(),
        reference: z
          .string()
          .describe("The Markdown now in the note that shows the attachment"),
        mime_type: z.string(),
        filename: z.string(),
        byte_length: z.number(),
      },
    },
    async ({ file_base64, mime_type, filename, note_id }) => {
      try {
        const attached = await service.attachFile({
          fileBase64: file_base64,
          ...(mime_type === undefined ? {} : { mimeType: mime_type }),
          ...(filename === undefined ? {} : { filename }),
          ...(note_id === undefined ? {} : { noteId: note_id }),
        });
        return successResult({
          note_id: attached.noteId,
          attachment_id: attached.attachmentId,
          reference: attached.reference,
          mime_type: attached.mimeType,
          filename: attached.filename,
          byte_length: attached.byteLength,
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create note",
      description:
        "Create a NoteDude text note. Tags are stored inline in the note, so it appears in tag lists such as #tasks-today immediately.",
      inputSchema: {
        content: z
          .string()
          .describe("Note text; the first non-empty line becomes the title"),
        tags: z
          .array(z.string())
          .max(20)
          .optional()
          .describe(
            "Tags with or without #, for example tasks-today. A tag already in the text is not repeated",
          ),
      },
      outputSchema: { note: noteOutputSchema },
    },
    async ({ content, tags }) => {
      try {
        const created = await service.createNote({
          content,
          ...(tags === undefined ? {} : { tags }),
        });
        return successResult({ note: serializeNote(created) });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "archive_note",
    {
      title: "Archive note",
      description:
        "Archive a NoteDude note by adding the #archived tag. Archived notes are hidden from the list tools unless include_archived is true. Set archived to false to restore a note.",
      inputSchema: {
        note_id: z.string().describe("Id of the note to archive"),
        archived: z
          .boolean()
          .default(true)
          .describe("true to archive (default), false to unarchive"),
      },
      outputSchema: { note: noteOutputSchema },
    },
    async ({ note_id, archived }) => {
      try {
        const note = await service.archiveNote({
          noteId: note_id,
          archived,
        });
        return successResult({ note: serializeNote(note) });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get note",
      description:
        "Read one NoteDude note by id, with its full text and updated_at. Read a note before changing it with update_note.",
      inputSchema: { note_id: z.string().describe("The note's id") },
      outputSchema: { note: noteOutputSchema },
    },
    async ({ note_id }) => {
      try {
        return successResult({
          note: serializeNote(await service.getNote(note_id)),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "update_note",
    {
      title: "Update note",
      description:
        "Replace the text of an existing NoteDude note, and/or pin or unpin it. content is the note's complete new text, tags included (the first non-empty line is the title), so start from get_note and keep what should stay. Pass expected_updated_at from that read: if the note was edited since, nothing is written and you are told to read it again. A note cannot be emptied or deleted here.",
      inputSchema: {
        note_id: z.string().describe("The note's id"),
        content: z
          .string()
          .optional()
          .describe("The full new text; omit to leave the text alone"),
        pinned: z
          .boolean()
          .optional()
          .describe(
            "Pin or unpin the note; pinning does not change updated_at",
          ),
        expected_updated_at: z
          .string()
          .optional()
          .describe(
            "updated_at from your last get_note, as returned (ISO 8601). Guards against overwriting a newer edit",
          ),
      },
      outputSchema: { note: noteOutputSchema },
    },
    async ({ note_id, content, pinned, expected_updated_at }) => {
      try {
        let expectedUpdatedAt: number | undefined;
        if (expected_updated_at !== undefined) {
          expectedUpdatedAt = Date.parse(expected_updated_at);
          if (Number.isNaN(expectedUpdatedAt)) {
            throw new NoteInputError(
              "expected_updated_at must be an ISO 8601 timestamp, as returned by get_note.",
            );
          }
        }
        const updated = await service.updateNote({
          noteId: note_id,
          ...(content === undefined ? {} : { content }),
          ...(pinned === undefined ? {} : { pinned }),
          ...(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }),
        });
        return successResult({ note: serializeNote(updated) });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description: "List NoteDude notes newest first.",
      inputSchema: listInputShape,
      outputSchema: notesOutputShape,
    },
    async ({ limit, include_archived }) => {
      try {
        const notes = await service.listNotes({
          limit,
          includeArchived: include_archived,
        });
        return successResult({ notes: notes.map(serializeNote) });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "list_notes_by_tag",
    {
      title: "List notes by tag",
      description: "List notes containing one exact NoteDude tag.",
      inputSchema: {
        tag: z.string().describe("Exact tag, with or without #"),
        ...listInputShape,
      },
      outputSchema: notesOutputShape,
    },
    async ({ tag, limit, include_archived }) => {
      try {
        const notes = await service.listNotesByTag({
          tag,
          limit,
          includeArchived: include_archived,
        });
        return successResult({ notes: notes.map(serializeNote) });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "list_tasks_due_today",
    {
      title: "List tasks due today",
      description: "List active notes in NoteDude's exact #tasks-today queue.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(50),
      },
      outputSchema: notesOutputShape,
    },
    async ({ limit }) => {
      try {
        const notes = await service.listTasksDueToday({ limit });
        return successResult({ notes: notes.map(serializeNote) });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  if (inviteUser) {
    server.registerTool(
      "invite_user",
      {
        title: "Invite someone to NoteDude MCP",
        description:
          "Queue a setup email for one recipient. Ask the administrator to confirm the recipient before calling.",
        annotations: { readOnlyHint: false, openWorldHint: true },
        inputSchema: {
          email: z.string().trim().max(254).pipe(z.email()),
          first_name: z.string().max(80).optional(),
          confirmed: z
            .literal(true)
            .describe(
              "The administrator confirmed sending to this email address",
            ),
        },
        outputSchema: {
          email: z.string(),
          status: z.enum(["queued", "already_invited"]),
        },
      },
      async ({ email, first_name }) => {
        try {
          return successResult(
            await inviteUser({
              email,
              ...(first_name === undefined ? {} : { firstName: first_name }),
            }),
          );
        } catch (error) {
          return errorResult(error);
        }
      },
    );
  }

  return server;
}
