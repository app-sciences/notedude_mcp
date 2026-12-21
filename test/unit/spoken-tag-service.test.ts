import { describe, expect, it } from "vitest";

import { NoteDudeService } from "../../src/application/notedude-service.js";
import type { NoteRecord } from "../../src/domain/note.js";
import {
  FakeAiProcessor,
  FakeAudioSourceStore,
  FakeEntitlements,
  FakeNoteRepository,
} from "../helpers/fakes.js";

const audio = Buffer.from([0, 100, 200, 255]).toString("base64");

function existing(id: string, content: string): NoteRecord {
  return {
    id,
    content,
    pinned: false,
    tagPinned: false,
    createdAt: 1,
    updatedAt: 1,
    hasAudio: false,
  };
}

function fixture() {
  const repository = new FakeNoteRepository();
  repository.notes = [
    existing("a", "Prepare demo #work #tasks-today"),
    existing("b", "Old thing #task-today #archived"),
    existing("c", "Ideas #side-projects"),
  ];
  const ai = new FakeAiProcessor();
  const entitlements = new FakeEntitlements();
  const service = new NoteDudeService({
    userId: "user-1",
    repository,
    storage: new FakeAudioSourceStore(),
    ai,
    entitlements,
    now: () => 1_700_000_000_000,
  });
  return { service, repository, ai, entitlements };
}

describe("spoken tags in create_audio_note", () => {
  it("text only: files the note under the task list the spoken words name, and removes the phrase", async () => {
    const { service, repository } = fixture();

    const created = await service.createAudioNote({
      transcript: "Call Sam about the contract. Pound pound tasks today",
    });

    expect(repository.textWrites[0]?.content).toBe(
      "Call Sam about the contract\n\n#task-today",
    );
    expect(created.tags).toEqual(["#task-today"]);
    expect(created.transcript).toBe(
      "Call Sam about the contract. Pound pound tasks today",
    );
  });

  it("text only: creates a lowercase, hyphenated tag when nothing matches", async () => {
    const { service, repository } = fixture();

    const created = await service.createAudioNote({
      transcript: "Pick up the dry cleaning pound pound Errands This Week",
    });

    expect(repository.textWrites[0]?.content).toBe(
      "Pick up the dry cleaning\n\n#errands-this-week",
    );
    expect(created.tags).toEqual(["#errands-this-week"]);
  });

  it("merges with explicit tags without duplicating", async () => {
    const { service, repository } = fixture();

    const created = await service.createAudioNote({
      transcript: "Draft the plan pound pound work",
      tags: ["Home", "#work"],
    });

    expect(repository.textWrites[0]?.content).toBe(
      "Draft the plan\n\n#home #work",
    );
    expect(created.tags).toEqual(["#home", "#work"]);
  });

  it("makes a note of just the tag when only the tag was spoken", async () => {
    const { service, repository } = fixture();

    await service.createAudioNote({ transcript: "pound pound side projects" });

    expect(repository.textWrites[0]?.content).toBe("#side-projects");
  });

  it("audio with text: stores the audio and uses the body and tag, with no server AI", async () => {
    const { service, repository, ai } = fixture();
    ai.onTranscribe = () => {
      throw new Error("must not transcribe");
    };
    ai.onSummarize = () => {
      throw new Error("must not summarize");
    };

    const created = await service.createAudioNote({
      audioBase64: audio,
      mimeType: "audio/mpeg",
      transcript: "Remember the milk pound pound groceries",
    });

    expect(repository.completions[0]).toMatchObject({
      transcript: "Remember the milk pound pound groceries",
      summary: "Remember the milk",
      tags: ["#groceries"],
    });
    expect(created).toMatchObject({
      transcript: "Remember the milk pound pound groceries",
      tags: ["#groceries"],
    });
  });

  it("audio only: summarizes the transcript without the phrase and adds the tag", async () => {
    const { service, repository, ai } = fixture();
    ai.transcript = "Review the budget pound pound tasks today";
    ai.summary = "Review the budget.";

    const created = await service.createAudioNote({
      audioBase64: audio,
      mimeType: "audio/mpeg",
    });

    expect(ai.summarizedTranscript).toBe("Review the budget");
    expect(repository.completions[0]).toMatchObject({
      transcript: "Review the budget pound pound tasks today",
      summary: "Review the budget.",
      tags: ["#task-today"],
    });
    expect(created.tags).toEqual(["#task-today"]);
    expect(created.summary).toBe("Review the budget.");
  });

  it("audio only: skips the summary when only the tag was spoken", async () => {
    const { service, repository, ai } = fixture();
    ai.transcript = "pound pound errands";
    ai.onSummarize = () => {
      throw new Error("nothing to summarize");
    };

    await service.createAudioNote({
      audioBase64: audio,
      mimeType: "audio/mpeg",
    });

    expect(repository.completions[0]).toMatchObject({
      summary: "",
      tags: ["#errands"],
    });
  });

  it("does not read the user's notes when nobody said the marker", async () => {
    const { service, repository } = fixture();

    await service.createAudioNote({ transcript: "Just a plain note" });

    expect(repository.listCalls).toBe(0);
    expect(repository.textWrites[0]?.content).toBe("Just a plain note");
  });

  it("still tags the note when the existing tags cannot be read", async () => {
    const { service, repository } = fixture();
    repository.listError = new Error("firestore unavailable");

    const created = await service.createAudioNote({
      transcript: "Call Sam pound pound tasks today",
    });

    expect(created.tags).toEqual(["#task-today"]);
    expect(repository.textWrites[0]?.content).toBe("Call Sam\n\n#task-today");
  });

  it("leaves a marker with no words after it as spoken", async () => {
    const { service, repository } = fixture();

    await service.createAudioNote({ transcript: "Remember this pound pound" });

    expect(repository.textWrites[0]?.content).toBe("Remember this pound pound");
    expect(repository.listCalls).toBe(0);
  });
});
