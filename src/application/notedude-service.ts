import {
  decodeAudioInput,
  normalizeTags,
  type EncodedAudioInput,
} from "../domain/audio-input.js";
import {
  hasExactTag,
  NoteInputError,
  NoteNotFoundError,
  toNoteView,
  validateNoteContent,
  validateNoteId,
  type NoteRecord,
  type NoteView,
} from "../domain/note.js";
import type {
  AiProcessor,
  AudioNoteFailureStage,
  AudioSourceStore,
  NotePatch,
  NoteRepository,
  StoredAudioSource,
} from "./ports.js";

export interface CreateAudioNoteInput extends EncodedAudioInput {
  tags?: string[];
}

export interface CreatedAudioNote {
  noteId: string;
  status: "ready";
  sourceUri: string;
  transcript: string;
  summary: string;
  tags: string[];
}

export interface ListNotesInput {
  limit?: number;
  includeArchived?: boolean;
}

export interface ListNotesByTagInput extends ListNotesInput {
  tag: string;
}

export interface SaveNoteInput {
  id: string;
  content: string;
  pinned?: boolean;
  tagPinned?: boolean;
}

export interface UpdateNoteInput {
  id: string;
  content?: string;
  pinned?: boolean;
  tagPinned?: boolean;
}

export class AudioNoteProcessingError extends Error {
  constructor(
    readonly noteId: string,
    readonly stage: AudioNoteFailureStage,
  ) {
    super(`Audio note ${noteId} failed during ${stage}.`);
    this.name = "AudioNoteProcessingError";
  }
}

export interface NoteDudeServiceDependencies {
  userId: string;
  repository: NoteRepository;
  storage: AudioSourceStore;
  ai: AiProcessor;
  now?: () => number;
}

function nonEmptyDerivedText(
  value: string,
  label: "transcript" | "summary",
): string {
  const normalized = value.trim();
  if (normalized === "") {
    throw new Error(`AI returned an empty ${label}.`);
  }
  return normalized;
}

function validatedLimit(limit: number | undefined): number {
  const value = limit ?? 50;
  if (!Number.isInteger(value) || value < 1 || value > 100) {
    throw new RangeError("limit must be an integer from 1 through 100.");
  }
  return value;
}

export class NoteDudeService {
  readonly #userId: string;
  readonly #repository: NoteRepository;
  readonly #storage: AudioSourceStore;
  readonly #ai: AiProcessor;
  readonly #now: () => number;

  constructor(dependencies: NoteDudeServiceDependencies) {
    if (dependencies.userId.trim() === "")
      throw new Error("userId is required.");
    this.#userId = dependencies.userId;
    this.#repository = dependencies.repository;
    this.#storage = dependencies.storage;
    this.#ai = dependencies.ai;
    this.#now = dependencies.now ?? Date.now;
  }

  async createAudioNote(
    input: CreateAudioNoteInput,
  ): Promise<CreatedAudioNote> {
    const audio = decodeAudioInput(input);
    const tags = normalizeTags(input.tags);
    const noteId = await this.#repository.allocateId();

    let source: StoredAudioSource;
    try {
      source = await this.#storage.saveOriginal({
        userId: this.#userId,
        noteId,
        bytes: audio.bytes,
        mimeType: audio.mimeType,
        filename: audio.filename,
        extension: audio.extension,
      });
    } catch {
      throw new AudioNoteProcessingError(noteId, "storage");
    }

    try {
      await this.#repository.createProcessingAudioNote({
        noteId,
        source,
        tags,
        createdAt: this.#now(),
      });
    } catch {
      await this.#recordFailure(noteId, source, tags, "persistence");
      throw new AudioNoteProcessingError(noteId, "persistence");
    }

    let transcript: string;
    try {
      transcript = nonEmptyDerivedText(
        await this.#ai.transcribe({
          bytes: audio.bytes,
          mimeType: audio.mimeType,
          filename: audio.filename,
        }),
        "transcript",
      );
    } catch {
      await this.#recordFailure(noteId, source, tags, "transcription");
      throw new AudioNoteProcessingError(noteId, "transcription");
    }

    let summary: string;
    try {
      summary = nonEmptyDerivedText(
        await this.#ai.summarize(transcript),
        "summary",
      );
    } catch {
      await this.#recordFailure(noteId, source, tags, "summarization");
      throw new AudioNoteProcessingError(noteId, "summarization");
    }

    try {
      await this.#repository.completeAudioNote({
        noteId,
        source,
        tags,
        transcript,
        summary,
        models: {
          transcription: this.#ai.transcriptionModel,
          summary: this.#ai.summaryModel,
        },
        completedAt: this.#now(),
      });
    } catch {
      await this.#recordFailure(noteId, source, tags, "completion");
      throw new AudioNoteProcessingError(noteId, "completion");
    }

    return {
      noteId,
      status: "ready",
      sourceUri: source.uri,
      transcript,
      summary,
      tags,
    };
  }

  async listNotes(input: ListNotesInput = {}): Promise<NoteView[]> {
    return this.#filterAndProject(await this.#repository.listNotes(), {
      ...input,
      predicate: () => true,
    });
  }

  async listNotesByTag(input: ListNotesByTagInput): Promise<NoteView[]> {
    const [tag] = normalizeTags([input.tag]);
    if (!tag) throw new Error("tag is required.");
    return this.#filterAndProject(await this.#repository.listNotes(), {
      ...input,
      predicate: (note) => hasExactTag(note.content, tag),
    });
  }

  async listTasksDueToday(
    input: Pick<ListNotesInput, "limit"> = {},
  ): Promise<NoteView[]> {
    return this.#filterAndProject(await this.#repository.listNotes(), {
      ...input,
      includeArchived: false,
      predicate: (note) =>
        hasExactTag(note.content, "#tasks-today") &&
        !hasExactTag(note.content, "#tasks-done"),
    });
  }

  async saveNote(input: SaveNoteInput): Promise<NoteView> {
    const id = validateNoteId(input.id);
    await this.#repository.saveNote({
      id,
      content: validateNoteContent(input.content),
      pinned: input.pinned ?? false,
      tagPinned: input.tagPinned ?? false,
      now: this.#now(),
    });
    return this.#requireNote(id);
  }

  async updateNote(input: UpdateNoteInput): Promise<NoteView> {
    const id = validateNoteId(input.id);
    const patch: NotePatch = {
      ...(input.content === undefined
        ? {}
        : { content: validateNoteContent(input.content) }),
      ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
      ...(input.tagPinned === undefined ? {} : { tagPinned: input.tagPinned }),
    };
    if (Object.keys(patch).length === 0) {
      throw new NoteInputError(
        "Provide at least one of content, pinned or tag_pinned.",
      );
    }
    if (!(await this.#repository.updateNote(id, patch))) {
      throw new NoteNotFoundError(id);
    }
    return this.#requireNote(id);
  }

  async deleteNote(input: { id: string }): Promise<void> {
    const id = validateNoteId(input.id);
    if (!(await this.#repository.deleteNote(id))) {
      throw new NoteNotFoundError(id);
    }
  }

  async #requireNote(id: string): Promise<NoteView> {
    const note = await this.#repository.getNote(id);
    if (!note) throw new NoteNotFoundError(id);
    return toNoteView(note);
  }

  async #recordFailure(
    noteId: string,
    source: StoredAudioSource,
    tags: string[],
    stage: Exclude<AudioNoteFailureStage, "storage">,
  ): Promise<void> {
    try {
      await this.#repository.failAudioNote({
        noteId,
        source,
        tags,
        stage,
        message: `Audio note processing failed during ${stage}.`,
        failedAt: this.#now(),
      });
    } catch {
      // The original source is intentionally retained even if status persistence also fails.
    }
  }

  #filterAndProject(
    notes: NoteRecord[],
    options: ListNotesInput & { predicate: (note: NoteRecord) => boolean },
  ): NoteView[] {
    const limit = validatedLimit(options.limit);
    return notes
      .filter(
        (note) =>
          options.includeArchived || !hasExactTag(note.content, "#archived"),
      )
      .filter(options.predicate)
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, limit)
      .map(toNoteView);
  }
}
