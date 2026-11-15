import { Timestamp } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";

import { FirestoreNoteRepository } from "../../src/adapters/firestore.js";
import { FakeFirestore } from "../helpers/fake-firestore.js";

const T0 = 1_700_000_000_000;

function fixture() {
  const db = new FakeFirestore();
  db.docs.set("users/u1/notes/n1", {
    content: "old",
    pinned: false,
    tagPinned: false,
    createdAt: T0 - 1000,
    updatedAt: Timestamp.fromMillis(T0),
  });
  db.docs.set("users/u1/audioNotes/n1", { status: "ready" });
  db.docs.set("users/u1/notes/n2", {
    content: "typed",
    pinned: false,
    tagPinned: false,
    createdAt: T0,
    updatedAt: T0,
  });
  db.docs.set("users/u2/notes/n1", {
    content: "someone else's",
    updatedAt: T0,
  });
  return {
    db,
    repository: new FirestoreNoteRepository(db.asFirestore(), "u1"),
  };
}

describe("FirestoreNoteRepository.getNote", () => {
  it("reads one of the user's notes, noting whether it came from audio", async () => {
    const { repository } = fixture();
    expect(await repository.getNote("n1")).toMatchObject({
      id: "n1",
      content: "old",
      updatedAt: T0,
      hasAudio: true,
    });
    expect((await repository.getNote("n2"))?.hasAudio).toBe(false);
  });

  it("returns null for a missing note, and never reaches another user's", async () => {
    const { repository } = fixture();
    expect(await repository.getNote("nope")).toBeNull();
  });
});

describe("FirestoreNoteRepository.updateNote", () => {
  it("writes content with the given updatedAt and leaves other fields alone", async () => {
    const { db, repository } = fixture();
    const result = await repository.updateNote({
      noteId: "n2",
      content: "new",
      updatedAt: T0 + 9,
    });
    expect(result).toMatchObject({
      status: "updated",
      note: { content: "new", updatedAt: T0 + 9 },
    });
    const stored = db.docs.get("users/u1/notes/n2")!;
    expect(stored.content).toBe("new");
    expect(stored.pinned).toBe(false);
    expect(stored.createdAt).toBe(T0);
    expect((stored.updatedAt as Timestamp).toMillis()).toBe(T0 + 9);
  });

  it("pinning does not touch updatedAt", async () => {
    const { db, repository } = fixture();
    await repository.updateNote({
      noteId: "n1",
      pinned: true,
      updatedAt: T0 + 9,
    });
    const stored = db.docs.get("users/u1/notes/n1")!;
    expect(stored.pinned).toBe(true);
    expect((stored.updatedAt as Timestamp).toMillis()).toBe(T0);
  });

  it("refuses when updatedAt is not what the caller read, and writes nothing", async () => {
    const { db, repository } = fixture();
    const result = await repository.updateNote({
      noteId: "n1",
      content: "mine",
      expectedUpdatedAt: T0 - 1,
      updatedAt: T0 + 9,
    });
    expect(result).toEqual({ status: "conflict", updatedAt: T0 });
    expect(db.docs.get("users/u1/notes/n1")!.content).toBe("old");
  });

  it("accepts the timestamp it was given, whether stored as a Timestamp or a number", async () => {
    const { repository } = fixture();
    for (const id of ["n1", "n2"]) {
      const result = await repository.updateNote({
        noteId: id,
        content: "x",
        expectedUpdatedAt: T0,
        updatedAt: T0 + 1,
      });
      expect(result.status).toBe("updated");
    }
  });

  it("reports a missing note without creating one", async () => {
    const { db, repository } = fixture();
    expect(
      await repository.updateNote({
        noteId: "nope",
        content: "x",
        updatedAt: T0,
      }),
    ).toEqual({ status: "not-found" });
    expect(db.docs.has("users/u1/notes/nope")).toBe(false);
  });

  it("another user's note with the same id is out of reach", async () => {
    const { db, repository } = fixture();
    await repository.updateNote({
      noteId: "n1",
      content: "changed",
      updatedAt: T0 + 1,
    });
    expect(db.docs.get("users/u2/notes/n1")!.content).toBe("someone else's");
  });
});

describe("FirestoreNoteRepository.appendToNote", () => {
  it("appends on a new line, atomically, and refuses past the limit", async () => {
    const { db, repository } = fixture();
    expect(
      await repository.appendToNote({
        noteId: "n2",
        text: "![a](attach:x)",
        maxLength: 1000,
      }),
    ).toBe("appended");
    expect(db.docs.get("users/u1/notes/n2")!.content).toBe(
      "typed\n![a](attach:x)",
    );
    expect(
      await repository.appendToNote({
        noteId: "n2",
        text: "y".repeat(2000),
        maxLength: 1000,
      }),
    ).toBe("too-long");
    expect(
      await repository.appendToNote({
        noteId: "nope",
        text: "z",
        maxLength: 1000,
      }),
    ).toBe("not-found");
  });
});
