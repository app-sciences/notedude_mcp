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
  file(path: string): { delete(): Promise<unknown> };
}

function isNotFound(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 404;
}

/**
 * The recording an audio note points at (#67), only when it is one of `uid`'s own attachments:
 * `users/{uid}/attachments/{id}` with a plain id. Anything else a record says is ignored.
 */
function ownRecordingPath(uid: string, data: unknown): string | null {
  const path = (data as { source?: { path?: unknown } } | undefined)?.source
    ?.path;
  if (typeof path !== "string") return null;
  const prefix = `users/${uid}/attachments/`;
  if (!path.startsWith(prefix)) return null;
  return /^[A-Za-z0-9]{8,64}$/.test(path.slice(prefix.length)) ? path : null;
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
    const recordings = audioNotes.docs
      .map((document) => ownRecordingPath(uid, document.data()))
      .filter((path): path is string => path !== null);

    // Storage first: if it fails the metadata remains and the deletion can be retried.
    // Recordings made before #67 sit under audio-notes/; newer ones with the attachments.
    const [files] = await this.bucket.getFiles({
      prefix: `users/${uid}/audio-notes/`,
    });
    for (const file of files) await file.delete();
    let deletedRecordings = 0;
    for (const path of recordings) {
      try {
        await this.bucket.file(path).delete();
        deletedRecordings += 1;
      } catch (error) {
        // Already gone when its link left the note and the 30-day sweep ran.
        if (!isNotFound(error)) throw error;
      }
    }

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

    return {
      audioNotes: ids.length,
      notes: ids.length,
      objects: files.length + deletedRecordings,
    };
  }
}
