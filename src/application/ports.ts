import type { NoteRecord } from "../domain/note.js";

export interface StoredAudioSource {
  uri: string;
  path: string;
  /** The attachment id the note's link names: the object is `users/{uid}/attachments/{id}`. */
  attachmentId: string;
  mimeType: string;
  filename: string;
  byteLength: number;
  sha256: string;
}

/** A stored recording and the note's link to it, `[Recording.<ext>](attach:<id>)` (#67). */
export interface AudioNoteSource extends StoredAudioSource {
  reference: string;
}

/**
 * Where an audio note's recording goes: with the attachments, so the web app opens it like any
 * attached file and its Storage rules let only the owner read it (#67).
 */
export interface AudioSourceStore {
  saveOriginal(input: {
    userId: string;
    noteId: string;
    attachmentId: string;
    /** The name the note's link shows, also stored as the object's `name`. */
    name: string;
    bytes: Buffer;
    mimeType: string;
    /** The file name the client sent, kept as `originalFilename`. */
    filename: string;
  }): Promise<StoredAudioSource>;
}

export interface StoredAttachment {
  id: string;
  uri: string;
  path: string;
  mimeType: string;
  filename: string;
  byteLength: number;
  sha256: string;
}

/** Files attached to notes, stored where the web app reads them: `users/{uid}/attachments/{id}`. */
export interface AttachmentStore {
  save(input: {
    userId: string;
    id: string;
    bytes: Buffer;
    mimeType: string;
    filename: string;
  }): Promise<StoredAttachment>;
}

export type UpdateContentResult =
  | { status: "updated"; note: NoteRecord }
  | { status: "not-found" }
  | { status: "too-long" };

export type AppendResult = "appended" | "not-found" | "too-long";

export type UpdateNoteResult =
  | { status: "updated"; note: NoteRecord }
  | { status: "not-found" }
  /** The note's `updatedAt` is not what the caller last read; nothing was written. */
  | { status: "conflict"; updatedAt: number };

export interface AiProcessor {
  readonly transcriptionModel: string;
  readonly summaryModel: string;
  transcribe(input: {
    bytes: Buffer;
    mimeType: string;
    filename: string;
  }): Promise<string>;
  summarize(transcript: string): Promise<string>;
}

export interface CreateProcessingAudioNote {
  noteId: string;
  source: AudioNoteSource;
  tags: string[];
  createdAt: number;
}

export interface CreateTextNote {
  noteId: string;
  /** Final note content, tags already appended. */
  content: string;
  createdAt: number;
}

export interface CompleteAudioNote {
  noteId: string;
  source: AudioNoteSource;
  tags: string[];
  transcript: string;
  summary: string;
  models: {
    transcription: string;
    summary: string;
  };
  completedAt: number;
}

export type AudioNoteFailureStage =
  "storage" | "persistence" | "transcription" | "summarization" | "completion";

export interface FailAudioNote {
  noteId: string;
  source: AudioNoteSource;
  tags: string[];
  stage: Exclude<AudioNoteFailureStage, "storage">;
  message: string;
  failedAt: number;
}

/** Whether a user may use paid features such as server-side audio transcription. */
export interface EntitlementReader {
  isPaid(userId: string): Promise<boolean>;
}

export interface NoteRepository {
  allocateId(): Promise<string>;
  /** Creates a new note; must fail rather than overwrite an existing id. */
  createNote(input: CreateTextNote): Promise<void>;
  createProcessingAudioNote(input: CreateProcessingAudioNote): Promise<void>;
  completeAudioNote(input: CompleteAudioNote): Promise<void>;
  failAudioNote(input: FailAudioNote): Promise<void>;
  listNotes(): Promise<NoteRecord[]>;
  getNote(noteId: string): Promise<NoteRecord | null>;
  /**
   * Replaces a note's content and/or pin flag in one transaction. With `expectedUpdatedAt`
   * the write happens only if the note still carries that timestamp, so an edit made in the
   * app since the caller read it is never overwritten. `updatedAt` is stored only when content
   * changes: pinning is not an edit and must not reorder the list (#252 in the web app).
   */
  updateNote(input: {
    noteId: string;
    content?: string;
    pinned?: boolean;
    expectedUpdatedAt?: number;
    updatedAt: number;
  }): Promise<UpdateNoteResult>;
  /**
   * Appends `text` on a new line at the end of an existing note, atomically, so a concurrent
   * edit is never overwritten. Never creates a note, and never exceeds `maxLength`.
   */
  appendToNote(input: {
    noteId: string;
    text: string;
    maxLength: number;
  }): Promise<AppendResult>;
  /**
   * Rewrites an existing note's content atomically: `update` receives the current content and
   * returns the new one, and runs against the latest version so a concurrent edit is never
   * overwritten. Writes nothing, and keeps `updatedAt`, when the content is unchanged.
   */
  updateNoteContent(input: {
    noteId: string;
    update: (content: string) => string;
    maxLength: number;
  }): Promise<UpdateContentResult>;
}
