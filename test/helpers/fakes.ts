import type {
  AiProcessor,
  AudioSourceStore,
  CompleteAudioNote,
  CreateProcessingAudioNote,
  FailAudioNote,
  NoteRepository,
  NotePatch,
  SaveNote,
  StoredAudioSource,
} from "../../src/application/ports.js";
import type { NoteRecord } from "../../src/domain/note.js";

export class FakeAudioSourceStore implements AudioSourceStore {
  readonly saved: Array<{
    noteId: string;
    bytes: Buffer;
    mimeType: string;
    filename: string;
  }> = [];
  failWith?: Error;
  onSave?: () => void;

  async saveOriginal(input: {
    userId: string;
    noteId: string;
    bytes: Buffer;
    mimeType: string;
    filename: string;
  }): Promise<StoredAudioSource> {
    this.onSave?.();
    if (this.failWith) throw this.failWith;
    this.saved.push({
      noteId: input.noteId,
      bytes: Buffer.from(input.bytes),
      mimeType: input.mimeType,
      filename: input.filename,
    });
    return {
      uri: `gs://test-bucket/users/${input.userId}/audio-notes/${input.noteId}/source.mp3`,
      path: `users/${input.userId}/audio-notes/${input.noteId}/source.mp3`,
      mimeType: input.mimeType,
      filename: input.filename,
      byteLength: input.bytes.byteLength,
      sha256: "stored-sha256",
    };
  }
}

export class FakeAiProcessor implements AiProcessor {
  readonly transcriptionModel = "fake-transcription-model";
  readonly summaryModel = "fake-summary-model";
  transcript = "Transcript from the recording.";
  summary = "Summary of the recording.";
  transcriptionError?: Error;
  summaryError?: Error;
  onTranscribe?: () => void;
  onSummarize?: () => void;
  transcribedBytes?: Buffer;
  summarizedTranscript?: string;

  async transcribe(input: {
    bytes: Buffer;
    mimeType: string;
    filename: string;
  }): Promise<string> {
    this.onTranscribe?.();
    this.transcribedBytes = Buffer.from(input.bytes);
    if (this.transcriptionError) throw this.transcriptionError;
    return this.transcript;
  }

  async summarize(transcript: string): Promise<string> {
    this.onSummarize?.();
    this.summarizedTranscript = transcript;
    if (this.summaryError) throw this.summaryError;
    return this.summary;
  }
}

export class FakeNoteRepository implements NoteRepository {
  notes: NoteRecord[] = [];
  nextId = "note-123";
  processingWrites: CreateProcessingAudioNote[] = [];
  completions: CompleteAudioNote[] = [];
  failures: FailAudioNote[] = [];
  createError?: Error;
  completeError?: Error;
  failError?: Error;
  onAllocate?: () => void;
  onCreate?: () => void;
  onComplete?: () => void;
  onFail?: () => void;

  async allocateId(): Promise<string> {
    this.onAllocate?.();
    return this.nextId;
  }

  async createProcessingAudioNote(
    input: CreateProcessingAudioNote,
  ): Promise<void> {
    this.onCreate?.();
    if (this.createError) throw this.createError;
    this.processingWrites.push(input);
  }

  async completeAudioNote(input: CompleteAudioNote): Promise<void> {
    this.onComplete?.();
    if (this.completeError) throw this.completeError;
    this.completions.push(input);
  }

  async failAudioNote(input: FailAudioNote): Promise<void> {
    this.onFail?.();
    this.failures.push(input);
    if (this.failError) throw this.failError;
  }

  async listNotes(): Promise<NoteRecord[]> {
    return this.notes.map((note) => ({ ...note }));
  }

  async getNote(id: string): Promise<NoteRecord | undefined> {
    const found = this.notes.find((note) => note.id === id);
    return found && { ...found };
  }

  async saveNote(input: SaveNote): Promise<void> {
    const existing = this.notes.find((note) => note.id === input.id);
    const record: NoteRecord = {
      id: input.id,
      content: input.content,
      pinned: input.pinned,
      tagPinned: input.tagPinned,
      createdAt: existing?.createdAt ?? input.now,
      updatedAt: input.now,
      hasAudio: existing?.hasAudio ?? false,
    };
    this.notes = [...this.notes.filter((note) => note.id !== input.id), record];
  }

  async updateNote(id: string, patch: NotePatch): Promise<boolean> {
    const existing = this.notes.find((note) => note.id === id);
    if (!existing) return false;
    Object.assign(existing, patch, { updatedAt: existing.updatedAt + 1 });
    return true;
  }

  async deleteNote(id: string): Promise<boolean> {
    const before = this.notes.length;
    this.notes = this.notes.filter((note) => note.id !== id);
    return this.notes.length < before;
  }
}
