import type {
  AiProcessor,
  AppendResult,
  UpdateContentResult,
  AttachmentStore,
  StoredAttachment,
  UpdateNoteResult,
  AudioSourceStore,
  CompleteAudioNote,
  CreateProcessingAudioNote,
  CreateTextNote,
  EntitlementReader,
  FailAudioNote,
  NoteRepository,
  StoredAudioSource,
} from "../../src/application/ports.js";
import type { NoteRecord } from "../../src/domain/note.js";

/** Defaults to a paid user so existing audio-transcription scenarios keep their meaning. */
export class FakeEntitlements implements EntitlementReader {
  paid = true;
  failWith?: Error;
  checks: string[] = [];

  async isPaid(userId: string): Promise<boolean> {
    this.checks.push(userId);
    if (this.failWith) throw this.failWith;
    return this.paid;
  }
}

export class FakeAudioSourceStore implements AudioSourceStore {
  readonly saved: Array<{
    noteId: string;
    attachmentId: string;
    name: string;
    bytes: Buffer;
    mimeType: string;
    filename: string;
  }> = [];
  failWith?: Error;
  onSave?: () => void;

  async saveOriginal(input: {
    userId: string;
    noteId: string;
    attachmentId: string;
    name: string;
    bytes: Buffer;
    mimeType: string;
    filename: string;
  }): Promise<StoredAudioSource> {
    this.onSave?.();
    if (this.failWith) throw this.failWith;
    this.saved.push({
      noteId: input.noteId,
      attachmentId: input.attachmentId,
      name: input.name,
      bytes: Buffer.from(input.bytes),
      mimeType: input.mimeType,
      filename: input.filename,
    });
    const path = `users/${input.userId}/attachments/${input.attachmentId}`;
    return {
      uri: `gs://test-bucket/${path}`,
      path,
      attachmentId: input.attachmentId,
      mimeType: input.mimeType,
      filename: input.filename,
      byteLength: input.bytes.byteLength,
      sha256: "stored-sha256",
    };
  }
}

export class FakeAttachmentStore implements AttachmentStore {
  readonly saved: Array<{
    userId: string;
    id: string;
    bytes: Buffer;
    mimeType: string;
    filename: string;
  }> = [];
  failWith?: Error;

  async save(input: {
    userId: string;
    id: string;
    bytes: Buffer;
    mimeType: string;
    filename: string;
  }): Promise<StoredAttachment> {
    if (this.failWith) throw this.failWith;
    this.saved.push({ ...input, bytes: Buffer.from(input.bytes) });
    const path = `users/${input.userId}/attachments/${input.id}`;
    return {
      id: input.id,
      uri: `gs://test-bucket/${path}`,
      path,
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
  textWrites: CreateTextNote[] = [];
  completions: CompleteAudioNote[] = [];
  failures: FailAudioNote[] = [];
  createNoteError?: Error;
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

  async createNote(input: CreateTextNote): Promise<void> {
    if (this.createNoteError) throw this.createNoteError;
    this.textWrites.push(input);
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

  listCalls = 0;
  listError?: Error;

  async appendToNote(input: {
    noteId: string;
    text: string;
    maxLength: number;
  }): Promise<AppendResult> {
    const note = this.notes.find((candidate) => candidate.id === input.noteId);
    if (!note) return "not-found";
    const separator =
      note.content === "" || note.content.endsWith("\n") ? "" : "\n";
    const content = `${note.content}${separator}${input.text}`;
    if (content.length > input.maxLength) return "too-long";
    note.content = content;
    return "appended";
  }

  async updateNoteContent(input: {
    noteId: string;
    update: (content: string) => string;
    maxLength: number;
  }): Promise<UpdateContentResult> {
    const note = this.notes.find((candidate) => candidate.id === input.noteId);
    if (!note) return { status: "not-found" };
    const content = input.update(note.content);
    if (content.length > input.maxLength) return { status: "too-long" };
    if (content !== note.content) {
      note.content = content;
      note.updatedAt += 1;
    }
    return { status: "updated", note: { ...note } };
  }

  async getNote(noteId: string): Promise<NoteRecord | null> {
    const note = this.notes.find((candidate) => candidate.id === noteId);
    return note ? { ...note } : null;
  }

  updates: Array<{
    noteId: string;
    content?: string;
    pinned?: boolean;
    expectedUpdatedAt?: number;
    updatedAt: number;
  }> = [];

  async updateNote(input: {
    noteId: string;
    content?: string;
    pinned?: boolean;
    expectedUpdatedAt?: number;
    updatedAt: number;
  }): Promise<UpdateNoteResult> {
    this.updates.push(input);
    const note = this.notes.find((candidate) => candidate.id === input.noteId);
    if (!note) return { status: "not-found" };
    if (
      input.expectedUpdatedAt !== undefined &&
      input.expectedUpdatedAt !== note.updatedAt
    ) {
      return { status: "conflict", updatedAt: note.updatedAt };
    }
    if (input.content !== undefined) {
      note.content = input.content;
      note.updatedAt = input.updatedAt;
    }
    if (input.pinned !== undefined) note.pinned = input.pinned;
    return { status: "updated", note: { ...note } };
  }

  async listNotes(): Promise<NoteRecord[]> {
    this.listCalls += 1;
    if (this.listError) throw this.listError;
    return this.notes.map((note) => ({ ...note }));
  }
}
