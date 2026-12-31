import {
  compareListOrder,
  decodeListCursor,
  encodeListCursor,
} from "./list-cursor.js";
import {
  decodeAudioInput,
  normalizeTags,
  recordingName,
} from "../domain/audio-input.js";
import {
  attachmentReference,
  decodeFileInput,
  newAttachmentId,
} from "../domain/file-input.js";
import {
  ARCHIVED_TAG,
  buildAudioNoteContent,
  buildNoteContent,
  extractTags,
  hasExactTag,
  hasTagOrAlias,
  MAX_NOTE_CONTENT_LENGTH,
  NoteInputError,
  toNoteView,
  withoutTag,
  withTag,
  type NoteRecord,
  type NoteView,
} from "../domain/note.js";
import {
  resolveSpokenTag,
  splitSpokenTag,
  tagUsage,
} from "../domain/spoken-tag.js";
import { DONE, TODAY } from "../domain/task-lists.js";
import type {
  AiProcessor,
  AttachmentStore,
  AudioNoteFailureStage,
  AudioNoteSource,
  AudioSourceStore,
  EntitlementReader,
  NoteRepository,
} from "./ports.js";

/**
 * Audio, text, or both. Text is a transcript produced on the device (the free path) and is
 * used as written; audio alone is transcribed and summarized by the server (paid).
 */
export interface CreateAudioNoteInput {
  audioBase64?: string;
  mimeType?: string;
  filename?: string;
  transcript?: string;
  tags?: string[];
}

export interface CreatedAudioNote {
  noteId: string;
  status: "ready";
  /** Null when no audio was sent. */
  sourceUri: string | null;
  /** The note's link to its recording, `[Recording.<ext>](attach:<id>)`; null without audio. */
  audioReference: string | null;
  transcript: string;
  /** Null when the text was supplied as written and no summary was generated. */
  summary: string | null;
  tags: string[];
}

export interface CreateNoteInput {
  content: string;
  tags?: string[];
}

export interface ListNotesInput {
  limit?: number;
  includeArchived?: boolean;
  /** Where the previous page stopped: its `nextCursor` (#83). */
  cursor?: string | undefined;
}

/** One page of list results; `nextCursor` is set when more notes match (#83). */
export interface NotesPage {
  notes: NoteView[];
  nextCursor?: string;
}

export interface ListNotesByTagInput extends ListNotesInput {
  tag: string;
}

export interface ArchiveNoteInput {
  noteId: string;
  /** Defaults to true; false restores a note that was archived. */
  archived?: boolean;
}

export interface UpdateNoteInput {
  noteId: string;
  /** The note's full new text. Omitted, the text is left alone. */
  content?: string;
  pinned?: boolean;
  /** `updatedAt` (ms) from when the note was read; the write is refused if it has moved on. */
  expectedUpdatedAt?: number;
}

/** A Firestore document id: it must never be able to address anything but one note. */
export function assertNoteId(noteId: string): void {
  if (
    noteId === "" ||
    noteId.length > 1500 ||
    noteId.includes("/") ||
    noteId === "." ||
    noteId === ".."
  ) {
    throw new NoteInputError("note_id is not a valid note id.");
  }
}

export interface AttachFileInput {
  /** An existing note to append to; omitted, a new note is created. */
  noteId?: string;
  fileBase64: string;
  mimeType?: string;
  filename?: string;
}

export interface AttachedFile {
  noteId: string;
  attachmentId: string;
  /** The Markdown now in the note. */
  reference: string;
  mimeType: string;
  filename: string;
  byteLength: number;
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

export class PlanRequiredError extends Error {
  constructor(
    message = "Transcribing audio on the server is part of the paid plan. Transcribe on the device and send the text in transcript, optionally together with the audio.",
  ) {
    super(message);
    this.name = "PlanRequiredError";
  }
}

export interface NoteDudeServiceDependencies {
  userId: string;
  repository: NoteRepository;
  storage: AudioSourceStore;
  /** Where attached files go. Without it, attach_file reports that it is unavailable. */
  attachments?: AttachmentStore;
  ai: AiProcessor;
  entitlements: EntitlementReader;
  now?: () => number;
  /** Called once per accepted audio note, before any storage or AI work. May throw. */
  audioNoteGate?: () => Promise<void>;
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
  readonly #attachments: AttachmentStore | undefined;
  readonly #ai: AiProcessor;
  readonly #entitlements: EntitlementReader;
  readonly #now: () => number;
  readonly #audioNoteGate: () => Promise<void>;

  constructor(dependencies: NoteDudeServiceDependencies) {
    if (dependencies.userId.trim() === "")
      throw new Error("userId is required.");
    this.#userId = dependencies.userId;
    this.#repository = dependencies.repository;
    this.#storage = dependencies.storage;
    this.#attachments = dependencies.attachments;
    this.#ai = dependencies.ai;
    this.#entitlements = dependencies.entitlements;
    this.#now = dependencies.now ?? Date.now;
    this.#audioNoteGate = dependencies.audioNoteGate ?? (async () => {});
  }

  async createAudioNote(
    input: CreateAudioNoteInput,
  ): Promise<CreatedAudioNote> {
    const text = input.transcript?.trim() ?? "";
    if (input.audioBase64 === undefined) {
      if (text === "") {
        throw new NoteInputError(
          "Send audio_base64 with mime_type, text in transcript, or both.",
        );
      }
      return this.#createFromText(text, input.tags);
    }

    const audio = decodeAudioInput({
      audioBase64: input.audioBase64,
      mimeType: input.mimeType ?? "",
      ...(input.filename === undefined ? {} : { filename: input.filename }),
    });
    const tags = normalizeTags(input.tags);
    // The recording is stored as an attachment and the note links to it, so it can be played
    // in the app (#67). The link exists from the first write, failed notes included.
    const attachmentId = newAttachmentId();
    const name = recordingName(audio.extension);
    const reference = attachmentReference({
      id: attachmentId,
      filename: name,
      mimeType: audio.mimeType,
    });
    // What the note says and how it is tagged, once a spoken "pound pound <tag>" is applied.
    let body = text;
    let finalTags = tags;
    if (text === "") {
      await this.#requirePaidPlan();
    } else {
      const spoken = await this.#applySpokenTag(text, tags);
      body = spoken.body;
      finalTags = normalizeTags(spoken.tags);
      if (
        buildAudioNoteContent(body, reference, finalTags).length >
        MAX_NOTE_CONTENT_LENGTH
      ) {
        throw new NoteInputError(
          `A note may contain at most ${MAX_NOTE_CONTENT_LENGTH} characters, including tags.`,
        );
      }
    }
    await this.#audioNoteGate();
    const noteId = await this.#repository.allocateId();

    let source: AudioNoteSource;
    try {
      const stored = await this.#storage.saveOriginal({
        userId: this.#userId,
        noteId,
        attachmentId,
        name,
        bytes: audio.bytes,
        mimeType: audio.mimeType,
        filename: audio.filename,
      });
      source = { ...stored, reference };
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

    // Text from the device is used as written; the server transcribes only when none was sent.
    let transcript: string;
    let generatedSummary: string | null = null;
    let models = { transcription: "client", summary: "none" };
    if (text !== "") {
      transcript = text;
    } else {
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

      // A spoken tag is removed before summarizing, so it cannot be dropped or mangled.
      const spoken = await this.#applySpokenTag(transcript, tags);
      body = spoken.body;
      finalTags = normalizeTags(spoken.tags);
      if (body.trim() === "") {
        generatedSummary = "";
      } else {
        try {
          generatedSummary = nonEmptyDerivedText(
            await this.#ai.summarize(body),
            "summary",
          );
        } catch {
          await this.#recordFailure(noteId, source, tags, "summarization");
          throw new AudioNoteProcessingError(noteId, "summarization");
        }
      }
      models = {
        transcription: this.#ai.transcriptionModel,
        summary: this.#ai.summaryModel,
      };
    }

    try {
      await this.#repository.completeAudioNote({
        noteId,
        source,
        tags: finalTags,
        transcript,
        summary: generatedSummary ?? body,
        models,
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
      audioReference: source.reference,
      transcript,
      summary: generatedSummary === "" ? null : generatedSummary,
      tags: finalTags,
    };
  }

  async #createFromText(
    text: string,
    tags: string[] | undefined,
  ): Promise<CreatedAudioNote> {
    const spoken = await this.#applySpokenTag(text, tags ?? []);
    // If only the tag was spoken, the note is just that tag.
    const created = await this.createNote(
      spoken.body === ""
        ? { content: spoken.tags.join(" ") }
        : { content: spoken.body, tags: spoken.tags },
    );
    return {
      noteId: created.id,
      status: "ready",
      sourceUri: null,
      audioReference: null,
      transcript: text,
      summary: null,
      tags: created.tags,
    };
  }

  /**
   * A trailing "pound pound <words>" becomes a tag: an existing one whose words match, else a
   * new `#word1-word2`. The user's notes are read only when the marker is present, and if
   * that read fails a new tag is created rather than losing the note.
   */
  async #applySpokenTag(
    text: string,
    tags: readonly string[],
  ): Promise<{ body: string; tags: string[] }> {
    const phrase = splitSpokenTag(text);
    if (phrase === null) return { body: text, tags: [...tags] };
    const notes = await this.#repository
      .listNotes()
      .catch((): NoteRecord[] => []);
    const { tag } = resolveSpokenTag(
      phrase.words,
      tagUsage(notes.map((note) => note.content)),
    );
    return { body: phrase.body, tags: [...tags, tag] };
  }

  /** Fails closed: an unreadable plan is treated as the free plan. */
  async #requirePaidPlan(message?: string): Promise<void> {
    const paid = await this.#entitlements
      .isPaid(this.#userId)
      .catch(() => false);
    if (!paid) throw new PlanRequiredError(message);
  }

  /**
   * Stores a file where the web app reads attachments and writes the reference into a note:
   * appended to `noteId` when given, else a new note that holds just the reference. Attaching
   * is part of the paid plan, as it is in the app.
   */
  async attachFile(input: AttachFileInput): Promise<AttachedFile> {
    if (!this.#attachments) {
      throw new NoteInputError("Attaching files is not available.");
    }
    await this.#requirePaidPlan("Attaching files is part of the paid plan.");
    const file = decodeFileInput({
      fileBase64: input.fileBase64,
      ...(input.mimeType === undefined ? {} : { mimeType: input.mimeType }),
      ...(input.filename === undefined ? {} : { filename: input.filename }),
    });

    const id = newAttachmentId();
    const stored = await this.#attachments.save({
      userId: this.#userId,
      id,
      bytes: file.bytes,
      mimeType: file.mimeType,
      filename: file.filename,
    });
    const reference = attachmentReference({
      id,
      filename: file.filename,
      mimeType: file.mimeType,
    });

    let noteId: string;
    if (input.noteId === undefined) {
      noteId = (await this.createNote({ content: reference })).id;
    } else {
      assertNoteId(input.noteId);
      const result = await this.#repository.appendToNote({
        noteId: input.noteId,
        text: reference,
        maxLength: MAX_NOTE_CONTENT_LENGTH,
      });
      if (result === "not-found") {
        throw new NoteInputError(`Note ${input.noteId} was not found.`);
      }
      if (result === "too-long") {
        throw new NoteInputError(
          `A note may contain at most ${MAX_NOTE_CONTENT_LENGTH} characters, including tags.`,
        );
      }
      noteId = input.noteId;
    }
    return {
      noteId,
      attachmentId: id,
      reference,
      mimeType: stored.mimeType,
      filename: stored.filename,
      byteLength: stored.byteLength,
    };
  }

  async getNote(noteId: string): Promise<NoteView> {
    assertNoteId(noteId);
    const note = await this.#repository.getNote(noteId);
    if (!note) throw new NoteInputError(`Note ${noteId} was not found.`);
    return toNoteView(note);
  }

  /**
   * Replaces a note's text and/or pin flag. The text is stored exactly as given — tags
   * included, so the caller must keep any it wants to keep (read the note first). Pass
   * `expectedUpdatedAt` from that read and an edit made in the app in between is reported as
   * a conflict instead of being overwritten.
   */
  async updateNote(input: UpdateNoteInput): Promise<NoteView> {
    assertNoteId(input.noteId);
    if (input.content === undefined && input.pinned === undefined) {
      throw new NoteInputError("Send content, pinned, or both.");
    }
    if (input.content !== undefined) {
      if (input.content.trim() === "") {
        throw new NoteInputError(
          "content must not be empty; a blank note is discarded by the app. Notes cannot be deleted here.",
        );
      }
      if (input.content.length > MAX_NOTE_CONTENT_LENGTH) {
        throw new NoteInputError(
          `A note may contain at most ${MAX_NOTE_CONTENT_LENGTH} characters, including tags.`,
        );
      }
    }

    const result = await this.#repository.updateNote({
      noteId: input.noteId,
      ...(input.content === undefined ? {} : { content: input.content }),
      ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
      ...(input.expectedUpdatedAt === undefined
        ? {}
        : { expectedUpdatedAt: input.expectedUpdatedAt }),
      updatedAt: this.#now(),
    });
    if (result.status === "not-found") {
      throw new NoteInputError(`Note ${input.noteId} was not found.`);
    }
    if (result.status === "conflict") {
      throw new NoteInputError(
        `Note ${input.noteId} changed since you read it (updated_at is now ${new Date(result.updatedAt).toISOString()}). Read it again with get_note and re-apply your change.`,
      );
    }
    return toNoteView(result.note);
  }

  async createNote(input: CreateNoteInput): Promise<NoteView> {
    const body = input.content.trim();
    if (body === "") throw new NoteInputError("content is required.");
    const present = new Set(extractTags(body));
    const tags = normalizeTags(input.tags).filter((tag) => !present.has(tag));
    const content = buildNoteContent(body, tags);
    if (content.length > MAX_NOTE_CONTENT_LENGTH) {
      throw new NoteInputError(
        `A note may contain at most ${MAX_NOTE_CONTENT_LENGTH} characters, including tags.`,
      );
    }

    const noteId = await this.#repository.allocateId();
    const createdAt = this.#now();
    await this.#repository.createNote({ noteId, content, createdAt });
    return toNoteView({
      id: noteId,
      content,
      pinned: false,
      tagPinned: false,
      createdAt,
      updatedAt: createdAt,
      hasAudio: false,
    });
  }

  /**
   * Archives a note the way the app does, with the `#archived` tag in its content, so the note
   * leaves the default lists but is kept. Archiving twice is a no-op; `archived: false` restores.
   */
  async archiveNote(input: ArchiveNoteInput): Promise<NoteView> {
    const archived = input.archived ?? true;
    const result = await this.#repository.updateNoteContent({
      noteId: input.noteId,
      update: (content) =>
        archived
          ? withTag(content, ARCHIVED_TAG)
          : withoutTag(content, ARCHIVED_TAG),
      maxLength: MAX_NOTE_CONTENT_LENGTH,
    });
    if (result.status === "not-found") {
      throw new NoteInputError(`Note ${input.noteId} was not found.`);
    }
    if (result.status === "too-long") {
      throw new NoteInputError(
        `A note may contain at most ${MAX_NOTE_CONTENT_LENGTH} characters, including tags.`,
      );
    }
    return toNoteView(result.note);
  }

  async listNotes(input: ListNotesInput = {}): Promise<NoteView[]> {
    return (await this.listNotesPage(input)).notes;
  }

  async listNotesPage(input: ListNotesInput = {}): Promise<NotesPage> {
    return this.#filterAndProject(await this.#repository.listNotes(), {
      ...input,
      predicate: () => true,
    });
  }

  async listNotesByTag(input: ListNotesByTagInput): Promise<NoteView[]> {
    return (await this.listNotesByTagPage(input)).notes;
  }

  async listNotesByTagPage(input: ListNotesByTagInput): Promise<NotesPage> {
    const [tag] = normalizeTags([input.tag]);
    if (!tag) throw new Error("tag is required.");
    return this.#filterAndProject(await this.#repository.listNotes(), {
      ...input,
      predicate: (note) => hasTagOrAlias(note.content, tag),
    });
  }

  async listTasksDueToday(
    input: Pick<ListNotesInput, "limit"> = {},
  ): Promise<NoteView[]> {
    return this.#filterAndProject(await this.#repository.listNotes(), {
      ...input,
      includeArchived: false,
      predicate: (note) =>
        hasTagOrAlias(note.content, TODAY.tag) &&
        !hasTagOrAlias(note.content, DONE.tag),
    }).notes;
  }

  async #recordFailure(
    noteId: string,
    source: AudioNoteSource,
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
  ): NotesPage {
    const limit = validatedLimit(options.limit);
    const after =
      options.cursor === undefined
        ? undefined
        : decodeListCursor(options.cursor);
    const matching = notes
      .filter(
        (note) =>
          options.includeArchived || !hasExactTag(note.content, "#archived"),
      )
      .filter(options.predicate)
      .sort(compareListOrder)
      .filter(
        (note) => after === undefined || compareListOrder(after, note) < 0,
      );
    const page = matching.slice(0, limit);
    const last = page.at(-1);
    return {
      notes: page.map(toNoteView),
      ...(matching.length > limit && last
        ? { nextCursor: encodeListCursor(last) }
        : {}),
    };
  }
}
