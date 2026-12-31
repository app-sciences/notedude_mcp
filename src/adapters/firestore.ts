import {
  FieldValue,
  Timestamp,
  type DocumentData,
  type Firestore,
  type QueryDocumentSnapshot,
} from "firebase-admin/firestore";

import type {
  AppendResult,
  UpdateContentResult,
  CompleteAudioNote,
  CreateProcessingAudioNote,
  CreateTextNote,
  FailAudioNote,
  NoteRepository,
  UpdateNoteResult,
} from "../application/ports.js";
import { buildAudioNoteContent, type NoteRecord } from "../domain/note.js";

export function asMilliseconds(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Timestamp) return value.toMillis();
  if (value instanceof Date) return value.getTime();
  return 0;
}

function noteFromSnapshot(
  snapshot: QueryDocumentSnapshot<DocumentData>,
  audioNoteIds: ReadonlySet<string>,
): NoteRecord {
  return noteFromData(
    snapshot.id,
    snapshot.data(),
    audioNoteIds.has(snapshot.id),
  );
}

function noteFromData(
  id: string,
  data: DocumentData,
  hasAudio: boolean,
): NoteRecord {
  return {
    id,
    content: typeof data.content === "string" ? data.content : "",
    pinned: data.pinned === true,
    tagPinned: data.tagPinned === true,
    createdAt: asMilliseconds(data.createdAt),
    updatedAt: asMilliseconds(data.updatedAt),
    hasAudio,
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

  async createNote(input: CreateTextNote): Promise<void> {
    // Only the five fields NoteDude's security rules accept; create() fails on an existing id.
    const batch = this.firestore.batch();
    batch.create(this.#notes().doc(input.noteId), {
      content: input.content,
      pinned: false,
      tagPinned: false,
      createdAt: input.createdAt,
      updatedAt: FieldValue.serverTimestamp(),
    });
    await batch.commit();
  }

  async getNote(noteId: string): Promise<NoteRecord | null> {
    const [snapshot, audio] = await Promise.all([
      this.#notes().doc(noteId).get(),
      this.#audioNotes().doc(noteId).get(),
    ]);
    if (!snapshot.exists) return null;
    return noteFromData(snapshot.id, snapshot.data() ?? {}, audio.exists);
  }

  async updateNote(input: {
    noteId: string;
    content?: string;
    pinned?: boolean;
    expectedUpdatedAt?: number;
    updatedAt: number;
  }): Promise<UpdateNoteResult> {
    const reference = this.#notes().doc(input.noteId);
    const audioReference = this.#audioNotes().doc(input.noteId);
    return this.firestore.runTransaction(async (transaction) => {
      const [snapshot, audio] = await Promise.all([
        transaction.get(reference),
        transaction.get(audioReference),
      ]);
      if (!snapshot.exists) return { status: "not-found" };
      const data = snapshot.data() ?? {};
      const current = asMilliseconds(data.updatedAt);
      if (
        input.expectedUpdatedAt !== undefined &&
        input.expectedUpdatedAt !== current
      ) {
        return { status: "conflict", updatedAt: current };
      }
      const changes: Record<string, unknown> = {};
      if (input.content !== undefined) {
        changes.content = input.content;
        changes.updatedAt = Timestamp.fromMillis(input.updatedAt);
      }
      if (input.pinned !== undefined) changes.pinned = input.pinned;
      transaction.update(reference, changes);
      return {
        status: "updated",
        note: noteFromData(snapshot.id, { ...data, ...changes }, audio.exists),
      };
    });
  }

  async appendToNote(input: {
    noteId: string;
    text: string;
    maxLength: number;
  }): Promise<AppendResult> {
    const reference = this.#notes().doc(input.noteId);
    return this.firestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(reference);
      if (!snapshot.exists) return "not-found";
      const current =
        typeof snapshot.data()?.content === "string"
          ? (snapshot.data()?.content as string)
          : "";
      const separator = current === "" || current.endsWith("\n") ? "" : "\n";
      const content = `${current}${separator}${input.text}`;
      if (content.length > input.maxLength) return "too-long";
      transaction.update(reference, {
        content,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return "appended";
    });
  }

  async updateNoteContent(input: {
    noteId: string;
    update: (content: string) => string;
    maxLength: number;
  }): Promise<UpdateContentResult> {
    const reference = this.#notes().doc(input.noteId);
    return this.firestore.runTransaction(
      async (transaction): Promise<UpdateContentResult> => {
        const snapshot = await transaction.get(reference);
        if (!snapshot.exists) return { status: "not-found" };
        const record = noteFromSnapshot(
          snapshot as QueryDocumentSnapshot<DocumentData>,
          new Set(),
        );
        const content = input.update(record.content);
        if (content.length > input.maxLength) return { status: "too-long" };
        if (content === record.content) {
          return { status: "updated", note: record };
        }
        transaction.update(reference, {
          content,
          updatedAt: FieldValue.serverTimestamp(),
        });
        return {
          status: "updated",
          note: { ...record, content, updatedAt: Date.now() },
        };
      },
    );
  }

  async createProcessingAudioNote(
    input: CreateProcessingAudioNote,
  ): Promise<void> {
    const batch = this.firestore.batch();
    batch.set(this.#notes().doc(input.noteId), {
      content: buildAudioNoteContent(
        "Audio note is being processed.",
        input.source.reference,
        input.tags,
      ),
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
      content: buildAudioNoteContent(
        input.summary,
        input.source.reference,
        input.tags,
      ),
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
      content: buildAudioNoteContent(
        "Audio note processing failed.",
        input.source.reference,
        input.tags,
      ),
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

  #notes() {
    return this.firestore.collection(`users/${this.userId}/notes`);
  }

  #audioNotes() {
    return this.firestore.collection(`users/${this.userId}/audioNotes`);
  }
}
