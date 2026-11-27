import { describe, expect, it } from "vitest";

import { NoteDudeService } from "../../src/application/notedude-service.js";
import {
  NoteInputError,
  hasExactTag,
  withTag,
  withoutTag,
} from "../../src/domain/note.js";
import {
  FakeAiProcessor,
  FakeAudioSourceStore,
  FakeEntitlements,
  FakeNoteRepository,
} from "../helpers/fakes.js";

function fixture(content = "Plan trip\n\n#travel") {
  const repository = new FakeNoteRepository();
  repository.notes.push({
    id: "n1",
    content,
    pinned: false,
    tagPinned: false,
    createdAt: 1,
    updatedAt: 1,
    hasAudio: false,
  });
  const service = new NoteDudeService({
    userId: "user-1",
    repository,
    storage: new FakeAudioSourceStore(),
    ai: new FakeAiProcessor(),
    entitlements: new FakeEntitlements(),
  });
  return { service, repository };
}

describe("tag helpers", () => {
  it("adds the tag to a trailing tag line or a new paragraph", () => {
    expect(withTag("Plan trip\n\n#travel", "#archived")).toBe(
      "Plan trip\n\n#travel #archived",
    );
    expect(withTag("Plan trip", "#archived")).toBe("Plan trip\n\n#archived");
    expect(withTag("", "#archived")).toBe("#archived");
    expect(withTag("x #Archived", "#archived")).toBe("x #Archived");
  });

  it("removes only the exact tag", () => {
    expect(withoutTag("Plan #archived trip", "#archived")).toBe("Plan trip");
    expect(withoutTag("Plan\n\n#travel #archived", "#archived")).toBe(
      "Plan\n\n#travel",
    );
    expect(withoutTag("Plan\n\n#archived", "#archived")).toBe("Plan");
    expect(withoutTag("Plan #archived-2020", "#archived")).toBe(
      "Plan #archived-2020",
    );
  });
});

describe("archiveNote", () => {
  it("archives a note and hides it from default lists", async () => {
    const { service, repository } = fixture();

    const note = await service.archiveNote({ noteId: "n1" });

    expect(note.tags).toContain("#archived");
    expect(hasExactTag(repository.notes[0]!.content, "#archived")).toBe(true);
    expect(await service.listNotes()).toEqual([]);
    expect(await service.listNotes({ includeArchived: true })).toHaveLength(1);
  });

  it("is a no-op when already archived, and restores with archived: false", async () => {
    const { service, repository } = fixture("Plan trip #archived");

    await service.archiveNote({ noteId: "n1" });
    expect(repository.notes[0]!.content).toBe("Plan trip #archived");

    const restored = await service.archiveNote({
      noteId: "n1",
      archived: false,
    });
    expect(restored.tags).not.toContain("#archived");
    expect(repository.notes[0]!.content).toBe("Plan trip");
    expect(await service.listNotes()).toHaveLength(1);
  });

  it("rejects a missing note and one too long to tag", async () => {
    const { service, repository } = fixture();
    await expect(service.archiveNote({ noteId: "nope" })).rejects.toThrow(
      NoteInputError,
    );

    repository.notes[0]!.content = "a".repeat(100_000);
    await expect(service.archiveNote({ noteId: "n1" })).rejects.toThrow(
      NoteInputError,
    );
  });
});
