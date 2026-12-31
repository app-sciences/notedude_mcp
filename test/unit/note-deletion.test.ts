import { Timestamp } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";

import { FirestoreNoteDeletionStore } from "../../src/adapters/firestore-note-deletion.js";
import { NoteDeletionService } from "../../src/application/note-deletion.js";
import { FakeFirestore } from "../helpers/fake-firestore.js";

const T0 = 1_700_000_000_000;

function fixture(
  content = "Voice memo\n[Recording.m4a](attach:Rec0rding1234)",
) {
  const db = new FakeFirestore();
  db.docs.set("users/u1/notes/n1", {
    content,
    updatedAt: Timestamp.fromMillis(T0),
  });
  db.docs.set("users/u1/audioNotes/n1", { transcript: "private words" });
  db.docs.set("users/u1/notes/n2", { content: "other", updatedAt: T0 });
  const flagged: Array<[string, unknown]> = [];
  const removed: string[] = [];
  const old = ["users/u1/audio-notes/n1/source.m4a"];
  let storageError: Error | undefined;
  const bucket = {
    file: (path: string) => ({
      setMetadata: async (metadata: unknown) => {
        if (storageError) throw storageError;
        flagged.push([path, metadata]);
      },
    }),
    getFiles: async ({
      prefix,
    }: {
      prefix: string;
    }): Promise<[Array<{ delete(): Promise<void> }>]> => [
      old
        .filter((name) => name.startsWith(prefix))
        .map((name) => ({
          delete: async () => {
            removed.push(name);
          },
        })),
    ],
  };
  const service = new NoteDeletionService({
    store: new FirestoreNoteDeletionStore(db.asFirestore(), bucket),
    now: () => T0 + 5,
  });
  return {
    db,
    service,
    flagged,
    removed,
    failStorage: (error: Error) => (storageError = error),
  };
}

const target = { uid: "u1", noteId: "n1", expectedUpdatedAt: T0 };

describe("deleting a note", () => {
  it("removes the note and its transcript, and leaves other notes", async () => {
    const { db, service, removed } = fixture();
    expect(await service.deleteNote(target)).toEqual({ status: "deleted" });
    expect([...db.docs.keys()]).toEqual(["users/u1/notes/n2"]);
    expect(removed).toEqual(["users/u1/audio-notes/n1/source.m4a"]);
  });

  it("hands the note's files to the 30-day sweep", async () => {
    const { service, flagged } = fixture(
      "a ![x.png](attach:Image0001) [x](attach:Image0001) [f](attach:../../u2)",
    );
    await service.deleteNote(target);
    expect(flagged).toEqual([
      [
        "users/u1/attachments/Image0001",
        { metadata: { removedAt: new Date(T0 + 5).toISOString() } },
      ],
    ]);
  });

  it("deletes nothing when the note changed since it was read", async () => {
    const { db, service, removed } = fixture();
    expect(
      await service.deleteNote({ ...target, expectedUpdatedAt: T0 - 1 }),
    ).toEqual({ status: "conflict", updatedAt: T0 });
    expect(db.docs.size).toBe(3);
    expect(removed).toEqual([]);
  });

  it("reports a missing note", async () => {
    const { service } = fixture();
    expect(await service.deleteNote({ ...target, noteId: "nope" })).toEqual({
      status: "not-found",
    });
  });

  it("goes on when a linked file is already gone, and stops when storage fails", async () => {
    const gone = fixture();
    gone.failStorage(Object.assign(new Error("gone"), { code: 404 }));
    expect(await gone.service.deleteNote(target)).toEqual({
      status: "deleted",
    });
    const down = fixture();
    down.failStorage(new Error("storage down"));
    await expect(down.service.deleteNote(target)).rejects.toThrow(
      "storage down",
    );
    expect(down.db.docs.size).toBe(3);
  });

  it.each(["", "a/b", ".."])("refuses the uid %j", async (uid) => {
    const { service } = fixture();
    await expect(service.deleteNote({ ...target, uid })).rejects.toThrow(/uid/);
  });
});
