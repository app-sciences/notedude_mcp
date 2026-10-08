import type { Firestore } from "firebase-admin/firestore";

import type {
  AccountDataStore,
  DeletedAudioData,
} from "../application/account-data-service.js";

export interface AudioBucketLike {
  getFiles(options: {
    prefix: string;
  }): Promise<
    [Array<{ name: string; delete(): Promise<unknown> }>, ...unknown[]]
  >;
}

const BATCH_SIZE = 400;

export class FirestoreAccountDataStore implements AccountDataStore {
  constructor(
    private readonly firestore: Firestore,
    private readonly bucket: AudioBucketLike,
  ) {}

  async deleteAudioData(uid: string): Promise<DeletedAudioData> {
    if (uid === "" || uid.includes("/") || uid === "." || uid === "..") {
      throw new Error("A valid uid is required.");
    }
    const audioNotes = await this.firestore
      .collection(`users/${uid}/audioNotes`)
      .get();
    const ids = audioNotes.docs.map((document) => document.id);

    // Storage first: if it fails the metadata remains and the deletion can be retried.
    const [files] = await this.bucket.getFiles({
      prefix: `users/${uid}/audio-notes/`,
    });
    for (const file of files) await file.delete();

    const references = ids.flatMap((id) => [
      this.firestore.collection(`users/${uid}/audioNotes`).doc(id),
      this.firestore.collection(`users/${uid}/notes`).doc(id),
    ]);
    for (let start = 0; start < references.length; start += BATCH_SIZE) {
      const batch = this.firestore.batch();
      for (const reference of references.slice(start, start + BATCH_SIZE)) {
        batch.delete(reference);
      }
      await batch.commit();
    }

    return { audioNotes: ids.length, notes: ids.length, objects: files.length };
  }
}
