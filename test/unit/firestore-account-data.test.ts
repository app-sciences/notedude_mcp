import { describe, expect, it } from "vitest";

import { FirestoreAccountDataStore } from "../../src/adapters/firestore-account-data.js";
import { FakeFirestore } from "../helpers/fake-firestore.js";

function fakeBucket(paths: string[]) {
  const deleted: string[] = [];
  const remove = (path: string) => async () => {
    deleted.push(path);
  };
  return {
    deleted,
    bucket: {
      async getFiles(options: {
        prefix: string;
      }): Promise<[Array<{ name: string; delete(): Promise<unknown> }>]> {
        return [
          paths
            .filter((path) => path.startsWith(options.prefix))
            .map((path) => ({ name: path, delete: remove(path) })),
        ];
      },
      file(path: string) {
        return {
          delete: async () => {
            if (!paths.includes(path) || deleted.includes(path)) {
              // What @google-cloud/storage throws for a missing object.
              throw Object.assign(new Error(`No such object: ${path}`), {
                code: 404,
              });
            }
            deleted.push(path);
          },
        };
      },
    },
  };
}

function seed() {
  const db = new FakeFirestore();
  db.docs.set("users/alice/notes/n-audio", { content: "from audio" });
  db.docs.set("users/alice/notes/n-typed", { content: "typed by alice" });
  db.docs.set("users/alice/audioNotes/n-audio", { status: "ready" });
  // #67: newer recordings live with the attachments; the audio note records where.
  db.docs.set("users/alice/notes/n-linked", {
    content: "summary\n\n[Recording.m4a](attach:AliceRec00000001)",
  });
  db.docs.set("users/alice/audioNotes/n-linked", {
    status: "ready",
    source: { path: "users/alice/attachments/AliceRec00000001" },
  });
  // A recording whose object is already gone (swept after its link was removed).
  db.docs.set("users/alice/audioNotes/n-swept", {
    status: "ready",
    source: { path: "users/alice/attachments/AliceRec00000002" },
  });
  db.docs.set("users/bob/notes/b-audio", { content: "bob audio" });
  db.docs.set("users/bob/audioNotes/b-audio", { status: "ready" });
  db.docs.set("users/bob/audioNotes/b-linked", {
    status: "ready",
    source: { path: "users/bob/attachments/BobRec0000000001" },
  });
  const files = fakeBucket([
    "users/alice/audio-notes/n-audio/source.mp3",
    "users/alice/attachments/AliceRec00000001",
    "users/alice/attachments/PastedPhoto00001",
    "users/bob/audio-notes/b-audio/source.mp3",
    "users/bob/attachments/BobRec0000000001",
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

    expect(result).toEqual({ audioNotes: 3, notes: 3, objects: 2 });
    expect(files.deleted.sort()).toEqual([
      "users/alice/attachments/AliceRec00000001",
      "users/alice/audio-notes/n-audio/source.mp3",
    ]);
    expect(db.docs.has("users/alice/audioNotes/n-audio")).toBe(false);
    expect(db.docs.has("users/alice/notes/n-audio")).toBe(false);
    expect(db.docs.has("users/alice/audioNotes/n-linked")).toBe(false);
    expect(db.docs.has("users/alice/notes/n-linked")).toBe(false);
    expect(db.docs.has("users/alice/notes/n-typed")).toBe(true);
    expect(db.docs.has("users/bob/notes/b-audio")).toBe(true);
    expect(db.docs.has("users/bob/audioNotes/b-audio")).toBe(true);
  });

  it("never deletes an object outside the user's own attachments, whatever a record says", async () => {
    const { db, files, store } = seed();
    db.docs.set("users/alice/audioNotes/n-forged", {
      status: "ready",
      source: { path: "users/bob/attachments/BobRec0000000001" },
    });
    db.docs.set("users/alice/audioNotes/n-nested", {
      status: "ready",
      source: {
        path: "users/alice/attachments/x/../../bob/attachments/BobRec0000000001",
      },
    });

    await store.deleteAudioData("alice");

    expect(files.deleted).not.toContain(
      "users/bob/attachments/BobRec0000000001",
    );
    expect(files.deleted).not.toContain(
      "users/alice/attachments/PastedPhoto00001",
    );
  });

  it("keeps metadata when storage deletion fails so it can be retried", async () => {
    const { db, store } = seed();
    const failing = new FirestoreAccountDataStore(db.asFirestore(), {
      async getFiles() {
        throw new Error("storage down");
      },
      file() {
        return {
          async delete() {
            throw new Error("storage down");
          },
        };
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
