import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";

import {
  AudioNoteProcessingError,
  type NoteDudeService,
} from "../application/notedude-service.js";
import { AudioInputError } from "../domain/audio-input.js";
import {
  NoteInputError,
  NoteNotFoundError,
  type NoteView,
} from "../domain/note.js";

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

function errorResult(error: unknown) {
  const text =
    error instanceof AudioInputError ||
    error instanceof AudioNoteProcessingError ||
    error instanceof NoteInputError ||
    error instanceof NoteNotFoundError
      ? error.message
      : "The NoteDude operation failed.";
  return {
    isError: true,
    content: [{ type: "text" as const, text }],
  };
}

export function createNoteDudeMcpServer(service: NoteDudeService): McpServer {
  const server = new McpServer({ name: "notedude", version: "0.1.0" });

  server.registerTool(
    "create_audio_note",
    {
      title: "Create audio note",
      description:
        "Preserve original audio, generate an AI transcript and summary, and create a NoteDude note.",
      inputSchema: {
        audio_base64: z.string().describe("Original audio encoded as base64"),
        mime_type: z
          .string()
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
        source_uri: z.string(),
        transcript: z.string(),
        summary: z.string(),
        tags: z.array(z.string()),
      },
    },
    async ({ audio_base64, mime_type, filename, tags }) => {
      try {
        const created = await service.createAudioNote({
          audioBase64: audio_base64,
          mimeType: mime_type,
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

  const noteIdField = z
    .string()
    .min(1)
    .max(1500)
    .describe("NoteDude note id (Firestore document id)");

  server.registerTool(
    "save_note",
    {
      title: "Save note",
      description:
        "Create a note, or fully replace the note, under the supplied id. Omitted pinned flags reset to false.",
      inputSchema: {
        id: noteIdField,
        content: z.string().max(100_000).describe("Full note content"),
        pinned: z.boolean().optional(),
        tag_pinned: z.boolean().optional(),
      },
      outputSchema: { note: noteOutputSchema },
      annotations: { idempotentHint: true, destructiveHint: true },
    },
    async ({ id, content, pinned, tag_pinned }) => {
      try {
        const note = await service.saveNote({
          id,
          content,
          ...(pinned === undefined ? {} : { pinned }),
          ...(tag_pinned === undefined ? {} : { tagPinned: tag_pinned }),
        });
        return successResult({ note: serializeNote(note) });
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
        "Change only the supplied fields of an existing note. At least one of content, pinned or tag_pinned is required.",
      inputSchema: {
        id: noteIdField,
        content: z.string().max(100_000).optional(),
        pinned: z.boolean().optional(),
        tag_pinned: z.boolean().optional(),
      },
      outputSchema: { note: noteOutputSchema },
      annotations: { idempotentHint: true, destructiveHint: false },
    },
    async ({ id, content, pinned, tag_pinned }) => {
      try {
        const note = await service.updateNote({
          id,
          ...(content === undefined ? {} : { content }),
          ...(pinned === undefined ? {} : { pinned }),
          ...(tag_pinned === undefined ? {} : { tagPinned: tag_pinned }),
        });
        return successResult({ note: serializeNote(note) });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete note",
      description:
        "Permanently delete a note and its audio metadata. Preserved source audio is retained. Use update_note with #archived to archive instead.",
      inputSchema: { id: noteIdField },
      outputSchema: { id: z.string(), deleted: z.literal(true) },
      annotations: { destructiveHint: true },
    },
    async ({ id }) => {
      try {
        await service.deleteNote({ id });
        return successResult({ id, deleted: true });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  return server;
}
