import type { Firestore } from "firebase-admin/firestore";

import type {
  DeleteNoteResult,
  NoteDeletionStore,
} from "../application/note-deletion.js";
import { asMilliseconds } from "./firestore.js";

export interface DeletionBucketLike {
  file(path: string): {
    setMetadata(metadata: {
      metadata: Record<string, string>;
    }): Promise<unknown>;
  };
  getFiles(options: {
    prefix: string;
  }): Promise<[Array<{ delete(): Promise<unknown> }>, ...unknown[]]>;
}

function isNotFound(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 404;
}

function assertUid(uid: string): void {
  if (uid === "" || uid.includes("/") || uid === "." || uid === "..") {
    throw new Error("A valid uid is required.");
  }
}

export class FirestoreNoteDeletionStore implements NoteDeletionStore {
  constructor(
    private readonly firestore: Firestore,
    private readonly bucket: DeletionBucketLike,
  ) {}

  async getContent(uid: string, noteId: string): Promise<string | null> {
    const snapshot = await this.#note(uid, noteId).get();
    if (!snapshot.exists) return null;
    const content: unknown = snapshot.data()?.content;
    return typeof content === "string" ? content : "";
  }

  async flagAttachments(
    uid: string,
    ids: string[],
    removedAt: number,
  ): Promise<void> {
    assertUid(uid);
    for (const id of ids) {
      try {
        // The flag the web app sets when a reference leaves a note.
        await this.bucket.file(`users/${uid}/attachments/${id}`).setMetadata({
          metadata: { removedAt: new Date(removedAt).toISOString() },
        });
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    }
  }

  async deleteNote(input: {
    uid: string;
    noteId: string;
    expectedUpdatedAt: number;
  }): Promise<DeleteNoteResult> {
    const reference = this.#note(input.uid, input.noteId);
    const audioReference = this.firestore
      .collection(`users/${input.uid}/audioNotes`)
      .doc(input.noteId);
    return this.firestore.runTransaction(
      async (transaction): Promise<DeleteNoteResult> => {
        const snapshot = await transaction.get(reference);
        if (!snapshot.exists) return { status: "not-found" };
        const current = asMilliseconds(snapshot.data()?.updatedAt);
        if (current !== input.expectedUpdatedAt) {
          return { status: "conflict", updatedAt: current };
        }
        transaction.delete(reference);
        transaction.delete(audioReference);
        return { status: "deleted" };
      },
    );
  }

  async deleteOldRecording(uid: string, noteId: string): Promise<void> {
    assertUid(uid);
    const [files] = await this.bucket.getFiles({
      prefix: `users/${uid}/audio-notes/${noteId}/`,
    });
    for (const file of files) {
      try {
        await file.delete();
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    }
  }

  #note(uid: string, noteId: string) {
    assertUid(uid);
    return this.firestore.collection(`users/${uid}/notes`).doc(noteId);
  }
}
