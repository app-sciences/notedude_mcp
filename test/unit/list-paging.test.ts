import { describe, expect, it } from "vitest";

import { NoteDudeService } from "../../src/application/notedude-service.js";
import { NoteInputError, type NoteRecord } from "../../src/domain/note.js";
import {
  FakeAiProcessor,
  FakeAudioSourceStore,
  FakeEntitlements,
  FakeNoteRepository,
} from "../helpers/fakes.js";

// Paging through list results (#83, spec 001 "list_notes").

function serviceWith(notes: NoteRecord[]) {
  const repository = new FakeNoteRepository();
  repository.notes = notes;
  return new NoteDudeService({
    userId: "user-1",
    repository,
    storage: new FakeAudioSourceStore(),
    ai: new FakeAiProcessor(),
    entitlements: new FakeEntitlements(),
  });
}

function note(
  id: string,
  updatedAt: number,
  content = `Note ${id}`,
): NoteRecord {
  return {
    id,
    content,
    pinned: false,
    tagPinned: false,
    createdAt: 1,
    updatedAt,
    hasAudio: false,
  };
}

describe("list paging", () => {
  it("reads every note, page by page, newest-updated first, without repeats", async () => {
    const service = serviceWith([
      note("a", 1),
      note("b", 5),
      note("c", 3),
      note("d", 4),
      note("e", 2),
    ]);
    const first = await service.listNotesPage({ limit: 2 });
    expect(first.notes.map(({ id }) => id)).toEqual(["b", "d"]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await service.listNotesPage({
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(second.notes.map(({ id }) => id)).toEqual(["c", "e"]);
    const third = await service.listNotesPage({
      limit: 2,
      cursor: second.nextCursor,
    });
    expect(third.notes.map(({ id }) => id)).toEqual(["a"]);
    expect(third.nextCursor).toBeUndefined();
  });

  it("has no next cursor when the page holds exactly the last notes", async () => {
    const service = serviceWith([note("a", 1), note("b", 2)]);
    expect(
      (await service.listNotesPage({ limit: 2 })).nextCursor,
    ).toBeUndefined();
  });

  it("orders notes updated at the same time by id, and pages across them", async () => {
    const service = serviceWith([
      note("z", 7),
      note("m", 7),
      note("a", 7),
      note("old", 1),
    ]);
    const first = await service.listNotesPage({ limit: 2 });
    expect(first.notes.map(({ id }) => id)).toEqual(["a", "m"]);
    const second = await service.listNotesPage({
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(second.notes.map(({ id }) => id)).toEqual(["z", "old"]);
    expect(second.nextCursor).toBeUndefined();
  });

  it("pages a tag's notes the same way", async () => {
    const service = serviceWith([
      note("w1", 3, "One #work"),
      note("home", 4, "Home #home"),
      note("w2", 2, "Two #work"),
      note("w3", 1, "Three #work"),
    ]);
    const first = await service.listNotesByTagPage({ tag: "#work", limit: 2 });
    expect(first.notes.map(({ id }) => id)).toEqual(["w1", "w2"]);
    const second = await service.listNotesByTagPage({
      tag: "#work",
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(second.notes.map(({ id }) => id)).toEqual(["w3"]);
    expect(second.nextCursor).toBeUndefined();
  });

  it("still leaves archived notes out unless asked", async () => {
    const service = serviceWith([
      note("a", 3),
      note("arch", 2, "Gone #archived"),
      note("b", 1),
    ]);
    const first = await service.listNotesPage({ limit: 1 });
    const second = await service.listNotesPage({
      limit: 1,
      cursor: first.nextCursor,
    });
    expect(second.notes.map(({ id }) => id)).toEqual(["b"]);
    expect(second.nextCursor).toBeUndefined();
  });

  it.each([
    "",
    "not-a-cursor",
    Buffer.from("[1]").toString("base64url"),
    Buffer.from('["x","a"]').toString("base64url"),
  ])("refuses a cursor the server did not make: %j", async (cursor) => {
    const service = serviceWith([note("a", 1)]);
    await expect(service.listNotesPage({ cursor })).rejects.toBeInstanceOf(
      NoteInputError,
    );
  });

  it("keeps the old list methods returning just the notes", async () => {
    const service = serviceWith([note("a", 1), note("b", 2)]);
    expect((await service.listNotes({ limit: 1 })).map(({ id }) => id)).toEqual(
      ["b"],
    );
  });
});
