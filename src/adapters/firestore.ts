import {
  FieldValue,
  Timestamp,
  type DocumentData,
  type Firestore,
} from "firebase-admin/firestore";

import type {
  CompleteAudioNote,
  CreateProcessingAudioNote,
  FailAudioNote,
  NotePatch,
  NoteRepository,
  SaveNote,
} from "../application/ports.js";
import { buildNoteContent, type NoteRecord } from "../domain/note.js";

function asMilliseconds(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Timestamp) return value.toMillis();
  if (value instanceof Date) return value.getTime();
  return 0;
}

function noteFromSnapshot(
  snapshot: { id: string; data(): DocumentData | undefined },
  audioNoteIds: ReadonlySet<string>,
): NoteRecord {
  const data = snapshot.data() ?? {};
  return {
    id: snapshot.id,
    content: typeof data.content === "string" ? data.content : "",
    pinned: data.pinned === true,
    tagPinned: data.tagPinned === true,
    createdAt: asMilliseconds(data.createdAt),
    updatedAt: asMilliseconds(data.updatedAt),
    hasAudio: audioNoteIds.has(snapshot.id),
  };
}

export class FirestoreNoteRepository implements NoteRepository {
  constructor(
    private readonly firestore: Firestore,
    private readonly userId: string,
  ) {
    if (userId === "" || userId.includes("/"))
      throw new Error("A valid NoteDude user id is required.");
  }

  async allocateId(): Promise<string> {
    return this.#notes().doc().id;
  }

  async createProcessingAudioNote(
    input: CreateProcessingAudioNote,
  ): Promise<void> {
    const batch = this.firestore.batch();
    batch.set(this.#notes().doc(input.noteId), {
      content: buildNoteContent("Audio note is being processed.", input.tags),
      pinned: false,
      tagPinned: false,
      createdAt: input.createdAt,
      updatedAt: FieldValue.serverTimestamp(),
    });
    batch.set(this.#audioNotes().doc(input.noteId), {
      status: "processing",
      source: input.source,
      tags: input.tags,
      createdAt: Timestamp.fromMillis(input.createdAt),
      updatedAt: FieldValue.serverTimestamp(),
    });
    await batch.commit();
  }

  async completeAudioNote(input: CompleteAudioNote): Promise<void> {
    const batch = this.firestore.batch();
    batch.update(this.#notes().doc(input.noteId), {
      content: buildNoteContent(input.summary, input.tags),
      updatedAt: FieldValue.serverTimestamp(),
    });
    batch.set(
      this.#audioNotes().doc(input.noteId),
      {
        status: "ready",
        source: input.source,
        tags: input.tags,
        transcript: input.transcript,
        summary: input.summary,
        models: input.models,
        completedAt: Timestamp.fromMillis(input.completedAt),
        updatedAt: FieldValue.serverTimestamp(),
        failure: FieldValue.delete(),
      },
      { merge: true },
    );
    await batch.commit();
  }

  async failAudioNote(input: FailAudioNote): Promise<void> {
    const batch = this.firestore.batch();
    const noteReference = this.#notes().doc(input.noteId);
    const noteData = {
      content: buildNoteContent("Audio note processing failed.", input.tags),
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (input.stage === "persistence") {
      batch.set(noteReference, {
        ...noteData,
        pinned: false,
        tagPinned: false,
        createdAt: input.failedAt,
      });
    } else {
      batch.update(noteReference, noteData);
    }

    batch.set(
      this.#audioNotes().doc(input.noteId),
      {
        status: "failed",
        source: input.source,
        tags: input.tags,
        failure: { stage: input.stage, message: input.message },
        failedAt: Timestamp.fromMillis(input.failedAt),
        updatedAt: FieldValue.serverTimestamp(),
        ...(input.stage === "persistence"
          ? { createdAt: Timestamp.fromMillis(input.failedAt) }
          : {}),
      },
      { merge: true },
    );
    await batch.commit();
  }

  async listNotes(): Promise<NoteRecord[]> {
    const [notesSnapshot, audioNotesSnapshot] = await Promise.all([
      this.#notes().orderBy("updatedAt", "desc").get(),
      this.#audioNotes().select().get(),
    ]);
    const audioNoteIds = new Set(
      audioNotesSnapshot.docs.map((snapshot) => snapshot.id),
    );
    return notesSnapshot.docs.map((snapshot) =>
      noteFromSnapshot(snapshot, audioNoteIds),
    );
  }

  async getNote(id: string): Promise<NoteRecord | undefined> {
    const [note, audio] = await Promise.all([
      this.#notes().doc(id).get(),
      this.#audioNotes().doc(id).get(),
    ]);
    if (!note.exists) return undefined;
    return noteFromSnapshot(note, new Set(audio.exists ? [id] : []));
  }

  async saveNote(input: SaveNote): Promise<void> {
    const reference = this.#notes().doc(input.id);
    await this.firestore.runTransaction(async (transaction) => {
      const existing = await transaction.get(reference);
      const createdAt = existing.exists
        ? asMilliseconds(existing.data()?.createdAt) || input.now
        : input.now;
      transaction.set(reference, {
        content: input.content,
        pinned: input.pinned,
        tagPinned: input.tagPinned,
        createdAt,
        updatedAt: FieldValue.serverTimestamp(),
      });
    });
  }

  async updateNote(id: string, patch: NotePatch): Promise<boolean> {
    const reference = this.#notes().doc(id);
    return this.firestore.runTransaction(async (transaction) => {
      if (!(await transaction.get(reference)).exists) return false;
      transaction.update(reference, {
        ...patch,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return true;
    });
  }

  async deleteNote(id: string): Promise<boolean> {
    const reference = this.#notes().doc(id);
    return this.firestore.runTransaction(async (transaction) => {
      if (!(await transaction.get(reference)).exists) return false;
      transaction.delete(reference);
      // Metadata only: the preserved source audio object is never deleted here.
      transaction.delete(this.#audioNotes().doc(id));
      return true;
    });
  }

  #notes() {
    return this.firestore.collection(`users/${this.userId}/notes`);
  }

  #audioNotes() {
    return this.firestore.collection(`users/${this.userId}/audioNotes`);
  }
}
