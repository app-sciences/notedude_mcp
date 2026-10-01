import { Timestamp, type Firestore } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";

import { FirestoreNoteRepository } from "../../src/adapters/firestore.js";

interface Operation {
  kind: "set" | "update" | "delete";
  path: string;
  data?: Record<string, unknown>;
}

function createFirestore(docs: Record<string, Record<string, unknown>> = {}) {
  const operations: Operation[] = [];
  const reference = (path: string) => ({
    path,
    id: path.split("/").at(-1) as string,
    get: async () => snapshot(path),
  });
  const snapshot = (path: string) => ({
    id: path.split("/").at(-1) as string,
    exists: path in docs,
    data: () => docs[path],
  });
  const firestore = {
    operations,
    collection: (path: string) => ({
      doc: (id: string) => reference(`${path}/${id}`),
    }),
    runTransaction: async <T>(
      work: (transaction: unknown) => Promise<T>,
    ): Promise<T> =>
      work({
        get: async (ref: { path: string }) => snapshot(ref.path),
        set: (ref: { path: string }, data: Record<string, unknown>) =>
          operations.push({ kind: "set", path: ref.path, data }),
        update: (ref: { path: string }, data: Record<string, unknown>) =>
          operations.push({ kind: "update", path: ref.path, data }),
        delete: (ref: { path: string }) =>
          operations.push({ kind: "delete", path: ref.path }),
      }),
  };
  return firestore;
}

function repositoryFor(fake: ReturnType<typeof createFirestore>) {
  return new FirestoreNoteRepository(fake as unknown as Firestore, "user-1");
}

describe("FirestoreNoteRepository note CRUD", () => {
  it("creates a compatible note record under the supplied id", async () => {
    const fake = createFirestore();

    await repositoryFor(fake).saveNote({
      id: "n1",
      content: "Hello",
      pinned: true,
      tagPinned: false,
      now: 1000,
    });

    expect(fake.operations).toEqual([
      {
        kind: "set",
        path: "users/user-1/notes/n1",
        data: expect.objectContaining({
          content: "Hello",
          pinned: true,
          tagPinned: false,
          createdAt: 1000,
        }),
      },
    ]);
  });

  it("keeps createdAt when replacing an existing note", async () => {
    const fake = createFirestore({
      "users/user-1/notes/n1": { content: "old", createdAt: 42 },
    });

    await repositoryFor(fake).saveNote({
      id: "n1",
      content: "new",
      pinned: false,
      tagPinned: false,
      now: 1000,
    });

    expect(fake.operations[0]?.data).toMatchObject({
      content: "new",
      createdAt: 42,
    });
  });

  it("updates only the patched fields plus updatedAt", async () => {
    const fake = createFirestore({ "users/user-1/notes/n1": { content: "x" } });

    const found = await repositoryFor(fake).updateNote("n1", { pinned: true });

    expect(found).toBe(true);
    expect(fake.operations).toEqual([
      {
        kind: "update",
        path: "users/user-1/notes/n1",
        data: { pinned: true, updatedAt: expect.anything() },
      },
    ]);
  });

  it("does not write when updating a missing note", async () => {
    const fake = createFirestore();

    await expect(
      repositoryFor(fake).updateNote("n1", { pinned: true }),
    ).resolves.toBe(false);
    expect(fake.operations).toEqual([]);
  });

  it("deletes the note and its audio metadata, never the source object", async () => {
    const fake = createFirestore({ "users/user-1/notes/n1": { content: "x" } });

    await expect(repositoryFor(fake).deleteNote("n1")).resolves.toBe(true);

    expect(fake.operations).toEqual([
      { kind: "delete", path: "users/user-1/notes/n1" },
      { kind: "delete", path: "users/user-1/audioNotes/n1" },
    ]);
  });

  it("does not delete anything for a missing note", async () => {
    const fake = createFirestore();

    await expect(repositoryFor(fake).deleteNote("n1")).resolves.toBe(false);
    expect(fake.operations).toEqual([]);
  });

  it("reads one note with audio membership", async () => {
    const fake = createFirestore({
      "users/user-1/notes/n1": {
        content: "x",
        pinned: true,
        createdAt: 1,
        updatedAt: Timestamp.fromMillis(9),
      },
      "users/user-1/audioNotes/n1": {},
    });

    await expect(repositoryFor(fake).getNote("n1")).resolves.toEqual({
      id: "n1",
      content: "x",
      pinned: true,
      tagPinned: false,
      createdAt: 1,
      updatedAt: 9,
      hasAudio: true,
    });
    await expect(repositoryFor(fake).getNote("nope")).resolves.toBeUndefined();
  });
});
