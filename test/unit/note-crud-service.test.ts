import { describe, expect, it } from "vitest";

import { NoteDudeService } from "../../src/application/notedude-service.js";
import { NoteInputError, NoteNotFoundError } from "../../src/domain/note.js";
import {
  FakeAiProcessor,
  FakeAudioSourceStore,
  FakeNoteRepository,
} from "../helpers/fakes.js";

function createFixture() {
  const repository = new FakeNoteRepository();
  const service = new NoteDudeService({
    userId: "user-1",
    repository,
    storage: new FakeAudioSourceStore(),
    ai: new FakeAiProcessor(),
    now: () => 1000,
  });
  return { service, repository };
}

describe("NoteDudeService.saveNote", () => {
  it("creates a note under the caller-supplied id with app defaults", async () => {
    const { service, repository } = createFixture();

    const saved = await service.saveNote({
      id: "note-a",
      content: "Plan #work",
    });

    expect(saved).toMatchObject({
      id: "note-a",
      content: "Plan #work",
      pinned: false,
      tagPinned: false,
      createdAt: 1000,
      title: "Plan #work",
      tags: ["#work"],
    });
    expect(repository.notes).toHaveLength(1);
  });

  it("fully replaces an existing note, resetting omitted flags", async () => {
    const { service, repository } = createFixture();
    repository.notes = [
      {
        id: "note-a",
        content: "old",
        pinned: true,
        tagPinned: true,
        createdAt: 5,
        updatedAt: 6,
        hasAudio: false,
      },
    ];

    const saved = await service.saveNote({ id: "note-a", content: "new" });

    expect(saved).toMatchObject({
      content: "new",
      pinned: false,
      tagPinned: false,
      createdAt: 5,
    });
  });

  it.each([
    ["empty id", { id: "", content: "x" }],
    ["slash in id", { id: "a/b", content: "x" }],
    ["dot id", { id: "..", content: "x" }],
    ["oversized id", { id: "a".repeat(1501), content: "x" }],
    ["oversized content", { id: "a", content: "x".repeat(100_001) }],
  ])("rejects %s", async (_label, input) => {
    const { service, repository } = createFixture();

    await expect(service.saveNote(input)).rejects.toBeInstanceOf(
      NoteInputError,
    );
    expect(repository.notes).toEqual([]);
  });

  it("allows empty content, as the app does", async () => {
    const { service } = createFixture();

    await expect(
      service.saveNote({ id: "a", content: "" }),
    ).resolves.toMatchObject({ title: "No Text Entered" });
  });
});

describe("NoteDudeService.updateNote", () => {
  const existing = {
    id: "note-a",
    content: "old",
    pinned: false,
    tagPinned: false,
    createdAt: 5,
    updatedAt: 6,
    hasAudio: false,
  };

  it("changes only the supplied fields", async () => {
    const { service, repository } = createFixture();
    repository.notes = [{ ...existing, tagPinned: true }];

    const updated = await service.updateNote({ id: "note-a", pinned: true });

    expect(updated).toMatchObject({
      content: "old",
      pinned: true,
      tagPinned: true,
    });
  });

  it("can change content and tagPinned together", async () => {
    const { service, repository } = createFixture();
    repository.notes = [{ ...existing }];

    const updated = await service.updateNote({
      id: "note-a",
      content: "new #x",
      tagPinned: true,
    });

    expect(updated).toMatchObject({
      content: "new #x",
      tagPinned: true,
      pinned: false,
    });
  });

  it("requires at least one field to change", async () => {
    const { service } = createFixture();

    await expect(service.updateNote({ id: "note-a" })).rejects.toBeInstanceOf(
      NoteInputError,
    );
  });

  it("reports a missing note", async () => {
    const { service } = createFixture();

    await expect(
      service.updateNote({ id: "missing", pinned: true }),
    ).rejects.toBeInstanceOf(NoteNotFoundError);
  });
});

describe("NoteDudeService.deleteNote", () => {
  it("permanently removes the note", async () => {
    const { service, repository } = createFixture();
    repository.notes = [
      {
        id: "note-a",
        content: "x",
        pinned: false,
        tagPinned: false,
        createdAt: 1,
        updatedAt: 1,
        hasAudio: false,
      },
    ];

    await service.deleteNote({ id: "note-a" });

    expect(repository.notes).toEqual([]);
  });

  it("reports a missing note", async () => {
    const { service } = createFixture();

    await expect(service.deleteNote({ id: "missing" })).rejects.toBeInstanceOf(
      NoteNotFoundError,
    );
  });
});
