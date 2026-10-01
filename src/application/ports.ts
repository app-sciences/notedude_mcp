import type { NoteRecord } from "../domain/note.js";

export interface StoredAudioSource {
  uri: string;
  path: string;
  mimeType: string;
  filename: string;
  byteLength: number;
  sha256: string;
}

export interface AudioSourceStore {
  saveOriginal(input: {
    userId: string;
    noteId: string;
    bytes: Buffer;
    mimeType: string;
    filename: string;
    extension: string;
  }): Promise<StoredAudioSource>;
}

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
  source: StoredAudioSource;
  tags: string[];
  createdAt: number;
}

export interface CompleteAudioNote {
  noteId: string;
  source: StoredAudioSource;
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
  source: StoredAudioSource;
  tags: string[];
  stage: Exclude<AudioNoteFailureStage, "storage">;
  message: string;
  failedAt: number;
}

export interface SaveNote {
  id: string;
  content: string;
  pinned: boolean;
  tagPinned: boolean;
  /** Used as createdAt only when the note does not already exist. */
  now: number;
}

export type NotePatch = Partial<
  Pick<NoteRecord, "content" | "pinned" | "tagPinned">
>;

export interface NoteRepository {
  allocateId(): Promise<string>;
  createProcessingAudioNote(input: CreateProcessingAudioNote): Promise<void>;
  completeAudioNote(input: CompleteAudioNote): Promise<void>;
  failAudioNote(input: FailAudioNote): Promise<void>;
  listNotes(): Promise<NoteRecord[]>;
  getNote(id: string): Promise<NoteRecord | undefined>;
  /** Creates the note or fully replaces it, keeping an existing createdAt. */
  saveNote(input: SaveNote): Promise<void>;
  /** Returns false, writing nothing, when the note does not exist. */
  updateNote(id: string, patch: NotePatch): Promise<boolean>;
  /** Removes the note and its audio metadata; false when the note is absent. */
  deleteNote(id: string): Promise<boolean>;
}
