import { describe, expect, it } from "vitest";

import { FirestoreAccountDataStore } from "../../src/adapters/firestore-account-data.js";
import { FakeFirestore } from "../helpers/fake-firestore.js";

function fakeBucket(paths: string[]) {
  const deleted: string[] = [];
  return {
    deleted,
    bucket: {
      async getFiles(options: {
        prefix: string;
      }): Promise<[Array<{ name: string; delete(): Promise<unknown> }>]> {
        return [
          paths
            .filter((path) => path.startsWith(options.prefix))
            .map((path) => ({
              name: path,
              delete: async () => {
                deleted.push(path);
              },
            })),
        ];
      },
    },
  };
}

function seed() {
  const db = new FakeFirestore();
  db.docs.set("users/alice/notes/n-audio", { content: "from audio" });
  db.docs.set("users/alice/notes/n-typed", { content: "typed by alice" });
  db.docs.set("users/alice/audioNotes/n-audio", { status: "ready" });
  db.docs.set("users/bob/notes/b-audio", { content: "bob audio" });
  db.docs.set("users/bob/audioNotes/b-audio", { status: "ready" });
  const files = fakeBucket([
    "users/alice/audio-notes/n-audio/source.mp3",
    "users/bob/audio-notes/b-audio/source.mp3",
  ]);
  return {
    db,
    files,
    store: new FirestoreAccountDataStore(db.asFirestore(), files.bucket),
  };
}

describe("FirestoreAccountDataStore", () => {
  it("deletes audio-derived data for one user and nothing else", async () => {
    const { db, files, store } = seed();

    const result = await store.deleteAudioData("alice");

    expect(result).toEqual({ audioNotes: 1, notes: 1, objects: 1 });
    expect(files.deleted).toEqual([
      "users/alice/audio-notes/n-audio/source.mp3",
    ]);
    expect(db.docs.has("users/alice/audioNotes/n-audio")).toBe(false);
    expect(db.docs.has("users/alice/notes/n-audio")).toBe(false);
    expect(db.docs.has("users/alice/notes/n-typed")).toBe(true);
    expect(db.docs.has("users/bob/notes/b-audio")).toBe(true);
    expect(db.docs.has("users/bob/audioNotes/b-audio")).toBe(true);
  });

  it("keeps metadata when storage deletion fails so it can be retried", async () => {
    const { db, store } = seed();
    const failing = new FirestoreAccountDataStore(db.asFirestore(), {
      async getFiles() {
        throw new Error("storage down");
      },
    });

    await expect(failing.deleteAudioData("alice")).rejects.toThrow(
      "storage down",
    );

    expect(db.docs.has("users/alice/audioNotes/n-audio")).toBe(true);
    expect(db.docs.has("users/alice/notes/n-audio")).toBe(true);
    await expect(store.deleteAudioData("alice")).resolves.toBeDefined();
  });

  it.each(["", "a/b", ".."])("rejects the unsafe uid %j", async (uid) => {
    const { store } = seed();
    await expect(store.deleteAudioData(uid)).rejects.toThrow(/uid/);
  });

  it("handles a user with no audio data", async () => {
    const { store } = seed();
    expect(await store.deleteAudioData("carol")).toEqual({
      audioNotes: 0,
      notes: 0,
      objects: 0,
    });
  });
});
