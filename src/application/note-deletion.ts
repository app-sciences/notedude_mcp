import { assertNoteId } from "./notedude-service.js";

export type DeleteNoteResult =
  | { status: "deleted" }
  | { status: "not-found" }
  /** The note's `updatedAt` is not what the caller last read; nothing was deleted. */
  | { status: "conflict"; updatedAt: number };

export interface NoteDeletionStore {
  getContent(uid: string, noteId: string): Promise<string | null>;
  /**
   * Marks files for the 30-day attachment sweep. The mark is only a hint: the sweep keeps any
   * file a note still mentions, so marking before the note is gone is safe.
   */
  flagAttachments(uid: string, ids: string[], removedAt: number): Promise<void>;
  /** Deletes the note and its audio record in one transaction, if `expectedUpdatedAt` matches. */
  deleteNote(input: {
    uid: string;
    noteId: string;
    expectedUpdatedAt: number;
  }): Promise<DeleteNoteResult>;
  /** Recordings made before #67 are not attachments, so no sweep would ever find them. */
  deleteOldRecording(uid: string, noteId: string): Promise<void>;
}

const ATTACHMENT_RE = /\]\(attach:([A-Za-z0-9]{8,64})\)/g;

/**
 * Deletes one note for good. Reached only by an HTTP request from an app, never by an MCP tool,
 * so text inside a note cannot trick an assistant into it.
 */
export class NoteDeletionService {
  readonly #store: NoteDeletionStore;
  readonly #now: () => number;

  constructor(dependencies: { store: NoteDeletionStore; now?: () => number }) {
    this.#store = dependencies.store;
    this.#now = dependencies.now ?? Date.now;
  }

  async deleteNote(input: {
    uid: string;
    noteId: string;
    expectedUpdatedAt: number;
  }): Promise<DeleteNoteResult> {
    assertNoteId(input.noteId);
    const content = await this.#store.getContent(input.uid, input.noteId);
    if (content === null) return { status: "not-found" };
    // Files first: if this fails the note is still there and the caller can try again.
    const ids = [...content.matchAll(ATTACHMENT_RE)].map((match) => match[1]!);
    await this.#store.flagAttachments(
      input.uid,
      [...new Set(ids)],
      this.#now(),
    );
    const result = await this.#store.deleteNote(input);
    if (result.status === "deleted") {
      await this.#store.deleteOldRecording(input.uid, input.noteId);
    }
    return result;
  }
}
