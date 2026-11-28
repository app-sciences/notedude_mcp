import { describe, expect, it } from "vitest";

import { NoteDudeService } from "../../src/application/notedude-service.js";
import { NoteInputError } from "../../src/domain/note.js";
import {
  FakeAiProcessor,
  FakeAudioSourceStore,
  FakeEntitlements,
  FakeNoteRepository,
} from "../helpers/fakes.js";

const T0 = 1_700_000_000_000;
const NOW = 1_700_000_500_000;

function fixture() {
  const repository = new FakeNoteRepository();
  repository.notes.push({
    id: "n1",
    content: "Groceries #tasks-today\nmilk",
    pinned: false,
    tagPinned: false,
    createdAt: T0 - 1000,
    updatedAt: T0,
    hasAudio: false,
  });
  const service = new NoteDudeService({
    userId: "user-1",
    repository,
    storage: new FakeAudioSourceStore(),
    ai: new FakeAiProcessor(),
    entitlements: new FakeEntitlements(),
    now: () => NOW,
  });
  return { service, repository };
}

describe("get_note", () => {
  it("returns the note with its title and tags", async () => {
    const { service } = fixture();
    const note = await service.getNote("n1");
    expect(note).toMatchObject({
      id: "n1",
      title: "Groceries #tasks-today",
      tags: ["#tasks-today"],
      updatedAt: T0,
    });
  });

  it("reports a missing note", async () => {
    await expect(fixture().service.getNote("nope")).rejects.toThrow(
      NoteInputError,
    );
  });

  it("refuses an id that could address anything but one note", async () => {
    const { service } = fixture();
    for (const id of ["", "a/b", ".", "..", "x".repeat(1501)]) {
      await expect(service.getNote(id)).rejects.toThrow(/not a valid note id/);
    }
  });
});

describe("update_note", () => {
  it("replaces the text exactly as given, tags included, and stamps updatedAt", async () => {
    const { service, repository } = fixture();
    const updated = await service.updateNote({
      noteId: "n1",
      content: "Groceries #tasks-done\nmilk, eggs",
    });
    expect(updated.content).toBe("Groceries #tasks-done\nmilk, eggs");
    expect(updated.tags).toEqual(["#tasks-done"]);
    expect(updated.updatedAt).toBe(NOW);
    expect(repository.notes[0]!.content).toBe(
      "Groceries #tasks-done\nmilk, eggs",
    );
  });

  it("pinning alone leaves the text and updatedAt untouched", async () => {
    const { service, repository } = fixture();
    const updated = await service.updateNote({ noteId: "n1", pinned: true });
    expect(updated.pinned).toBe(true);
    expect(updated.content).toBe("Groceries #tasks-today\nmilk");
    expect(updated.updatedAt).toBe(T0);
    expect(repository.updates[0]).not.toHaveProperty("content");
  });

  it("a matching expectedUpdatedAt lets the write through", async () => {
    const { service } = fixture();
    const updated = await service.updateNote({
      noteId: "n1",
      content: "new",
      expectedUpdatedAt: T0,
    });
    expect(updated.content).toBe("new");
  });

  it("a stale expectedUpdatedAt writes nothing and says to read again", async () => {
    const { service, repository } = fixture();
    repository.notes[0]!.updatedAt = T0 + 5_000; // edited in the app since the read
    await expect(
      service.updateNote({
        noteId: "n1",
        content: "mine",
        expectedUpdatedAt: T0,
      }),
    ).rejects.toThrow(/changed since you read it.*get_note/);
    expect(repository.notes[0]!.content).toBe("Groceries #tasks-today\nmilk");
  });

  it("without expectedUpdatedAt the write is unconditional", async () => {
    const { service, repository } = fixture();
    repository.notes[0]!.updatedAt = T0 + 5_000;
    await expect(
      service.updateNote({ noteId: "n1", content: "mine" }),
    ).resolves.toBeDefined();
  });

  it("needs something to change", async () => {
    await expect(
      fixture().service.updateNote({ noteId: "n1" }),
    ).rejects.toThrow(/content, pinned, or both/);
  });

  it("will not blank a note", async () => {
    const { service, repository } = fixture();
    for (const content of ["", "   \n  "]) {
      await expect(
        service.updateNote({ noteId: "n1", content }),
      ).rejects.toThrow(/must not be empty/);
    }
    expect(repository.updates).toEqual([]);
  });

  it("refuses text past the 100,000-character limit", async () => {
    const { service, repository } = fixture();
    await expect(
      service.updateNote({ noteId: "n1", content: "x".repeat(100_001) }),
    ).rejects.toThrow(/at most 100000/);
    expect(repository.updates).toEqual([]);
  });

  it("reports a missing note and a bad id", async () => {
    const { service } = fixture();
    await expect(
      service.updateNote({ noteId: "nope", content: "x" }),
    ).rejects.toThrow(/was not found/);
    await expect(
      service.updateNote({ noteId: "a/b", content: "x" }),
    ).rejects.toThrow(/not a valid note id/);
  });
});
