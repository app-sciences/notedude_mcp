import { describe, expect, it } from "vitest";

import {
  AudioNoteProcessingError,
  NoteDudeService,
} from "../../src/application/notedude-service.js";
import type { NoteRecord } from "../../src/domain/note.js";
import {
  FakeAiProcessor,
  FakeAudioSourceStore,
  FakeEntitlements,
  FakeNoteRepository,
} from "../helpers/fakes.js";

function createFixture() {
  const repository = new FakeNoteRepository();
  const storage = new FakeAudioSourceStore();
  const ai = new FakeAiProcessor();
  const entitlements = new FakeEntitlements();
  const service = new NoteDudeService({
    userId: "user-1",
    repository,
    storage,
    ai,
    entitlements,
  });
  return { service, repository, storage, ai, entitlements };
}

function note(
  overrides: Partial<NoteRecord> & Pick<NoteRecord, "id" | "content">,
): NoteRecord {
  return {
    pinned: false,
    tagPinned: false,
    createdAt: 1,
    updatedAt: 1,
    hasAudio: false,
    ...overrides,
  };
}

describe("NoteDudeService.createAudioNote", () => {
  it("stores the original before deriving and persisting transcript and summary", async () => {
    const { service, repository, storage, ai } = createFixture();
    const order: string[] = [];
    repository.onAllocate = () => order.push("allocate");
    storage.onSave = () => order.push("store");
    repository.onCreate = () => order.push("create-processing");
    ai.onTranscribe = () => order.push("transcribe");
    ai.onSummarize = () => order.push("summarize");
    repository.onComplete = () => order.push("complete");
    const original = Buffer.from([0, 100, 200, 255]);

    const result = await service.createAudioNote({
      audioBase64: original.toString("base64"),
      mimeType: "audio/mpeg",
      filename: "note.mp3",
      tags: ["Work", "#task-today"],
    });

    expect(order).toEqual([
      "allocate",
      "store",
      "create-processing",
      "transcribe",
      "summarize",
      "complete",
    ]);
    expect(storage.saved[0]?.bytes).toEqual(original);
    // #67: the recording is stored as an attachment and the note links to it.
    const attachmentId = storage.saved[0]!.attachmentId;
    expect(attachmentId).toMatch(/^[A-Za-z0-9]{16}$/);
    expect(storage.saved[0]?.name).toBe("Recording.mp3");
    const reference = `[Recording.mp3](attach:${attachmentId})`;
    expect(ai.transcribedBytes).toEqual(original);
    expect(ai.summarizedTranscript).toBe(ai.transcript);
    expect(repository.processingWrites[0]).toMatchObject({
      noteId: "note-123",
      tags: ["#work", "#task-today"],
      source: {
        uri: expect.stringMatching(/^gs:\/\//),
        path: `users/user-1/attachments/${attachmentId}`,
        attachmentId,
        reference,
      },
    });
    expect(repository.completions[0]).toMatchObject({
      noteId: "note-123",
      source: { reference },
      transcript: ai.transcript,
      summary: ai.summary,
      models: {
        transcription: ai.transcriptionModel,
        summary: ai.summaryModel,
      },
    });
    expect(result).toEqual({
      noteId: "note-123",
      status: "ready",
      sourceUri: expect.stringMatching(/^gs:\/\//),
      audioReference: reference,
      transcript: ai.transcript,
      summary: ai.summary,
      tags: ["#work", "#task-today"],
    });
  });

  it("names the recording by its type, whatever the device called the file", async () => {
    const { service, storage } = createFixture();

    await service.createAudioNote({
      audioBase64: "AQI=",
      mimeType: "audio/mp4",
      filename: "4f1c2b9e-0d7a-4c55-9b1e-2a6f3d8e7c10.m4a",
      transcript: "Call Sam",
    });

    expect(storage.saved[0]).toMatchObject({
      name: "Recording.m4a",
      filename: "4f1c2b9e-0d7a-4c55-9b1e-2a6f3d8e7c10.m4a",
    });
  });

  it("gives every recording its own attachment id", async () => {
    const { service, storage } = createFixture();

    await service.createAudioNote({
      audioBase64: "AQI=",
      mimeType: "audio/wav",
      transcript: "one",
    });
    await service.createAudioNote({
      audioBase64: "AQI=",
      mimeType: "audio/wav",
      transcript: "two",
    });

    expect(storage.saved[0]?.attachmentId).not.toBe(
      storage.saved[1]?.attachmentId,
    );
  });

  it("does not create a record when the source upload fails", async () => {
    const { service, repository, storage } = createFixture();
    storage.failWith = new Error("bucket unavailable");

    await expect(
      service.createAudioNote({ audioBase64: "AQI=", mimeType: "audio/wav" }),
    ).rejects.toMatchObject({ stage: "storage", noteId: "note-123" });
    expect(repository.processingWrites).toHaveLength(0);
    expect(repository.failures).toHaveLength(0);
  });

  it.each([
    [
      "transcription",
      (fixture: ReturnType<typeof createFixture>) => {
        fixture.ai.transcriptionError = new Error(
          "provider transcript body with secret",
        );
      },
    ],
    [
      "summarization",
      (fixture: ReturnType<typeof createFixture>) => {
        fixture.ai.summaryError = new Error(
          "provider summary body with secret",
        );
      },
    ],
    [
      "completion",
      (fixture: ReturnType<typeof createFixture>) => {
        fixture.repository.completeError = new Error("firestore unavailable");
      },
    ],
  ] as const)(
    "retains the source and marks a %s failure",
    async (stage, arrange) => {
      const fixture = createFixture();
      arrange(fixture);

      const error = await fixture.service
        .createAudioNote({
          audioBase64: "AQI=",
          mimeType: "audio/wav",
          tags: ["work"],
        })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(AudioNoteProcessingError);
      expect(error).toMatchObject({ noteId: "note-123", stage });
      expect(String(error)).not.toContain("with secret");
      expect(fixture.storage.saved).toHaveLength(1);
      expect(fixture.repository.failures).toEqual([
        expect.objectContaining({
          noteId: "note-123",
          stage,
          tags: ["#work"],
          // The failed note keeps its link, so the recording can still be played.
          source: expect.objectContaining({
            reference: `[Recording.wav](attach:${fixture.storage.saved[0]!.attachmentId})`,
          }),
        }),
      ]);
    },
  );
});

describe("NoteDudeService note queries", () => {
  it("lists active notes newest first with derived titles and tags", async () => {
    const { service, repository } = createFixture();
    repository.notes = [
      note({ id: "old", content: "Old #work", updatedAt: 10 }),
      note({ id: "archived", content: "Hidden #archived", updatedAt: 30 }),
      note({
        id: "new",
        content: "\nNewest\n#Home",
        updatedAt: 20,
        hasAudio: true,
      }),
    ];

    await expect(service.listNotes({ limit: 50 })).resolves.toEqual([
      expect.objectContaining({
        id: "new",
        title: "Newest",
        tags: ["#home"],
        hasAudio: true,
      }),
      expect.objectContaining({
        id: "old",
        title: "Old #work",
        tags: ["#work"],
      }),
    ]);
  });

  it("can include archived notes and applies the limit after filtering", async () => {
    const { service, repository } = createFixture();
    repository.notes = [
      note({ id: "one", content: "One", updatedAt: 1 }),
      note({ id: "archived", content: "Archived #archived", updatedAt: 3 }),
      note({ id: "two", content: "Two", updatedAt: 2 }),
    ];

    const results = await service.listNotes({
      limit: 2,
      includeArchived: true,
    });

    expect(results.map(({ id }) => id)).toEqual(["archived", "two"]);
  });

  it("filters by an exact normalized tag", async () => {
    const { service, repository } = createFixture();
    repository.notes = [
      note({ id: "exact", content: "Ship it #Work", updatedAt: 2 }),
      note({ id: "partial", content: "Workshop #workshop", updatedAt: 3 }),
      note({ id: "archived", content: "Old #work #archived", updatedAt: 4 }),
    ];

    const results = await service.listNotesByTag({ tag: "work", limit: 10 });

    expect(results.map(({ id }) => id)).toEqual(["exact"]);
  });

  it("lists only active, not-done notes in the exact today task queue", async () => {
    const { service, repository } = createFixture();
    repository.notes = [
      note({ id: "today", content: "Call Sam #task-today", updatedAt: 1 }),
      note({
        id: "substring",
        content: "Not today #task-todayish",
        updatedAt: 5,
      }),
      note({
        id: "done",
        content: "Finished #task-today #task-done",
        updatedAt: 4,
      }),
      note({
        id: "archived",
        content: "Old #task-today #archived",
        updatedAt: 3,
      }),
      note({ id: "newer", content: "Write report #TASK-TODAY", updatedAt: 2 }),
    ];

    const results = await service.listTasksDueToday({ limit: 10 });

    expect(results.map(({ id }) => id)).toEqual(["newer", "today"]);
  });

  it("finds today's notes under the older tag, and leaves out notes done under either", async () => {
    const { service, repository } = createFixture();
    repository.notes = [
      note({ id: "old", content: "Call Sam #tasks-today", updatedAt: 1 }),
      note({ id: "new", content: "Call Jo #task-today", updatedAt: 2 }),
      note({ id: "a", content: "x #tasks-today #task-done", updatedAt: 3 }),
      note({ id: "b", content: "x #task-today #tasks-done", updatedAt: 4 }),
      note({ id: "backlog", content: "x #task", updatedAt: 5 }),
    ];

    const results = await service.listTasksDueToday({ limit: 10 });

    expect(results.map(({ id }) => id)).toEqual(["new", "old"]);
    expect(results[1]?.content).toBe("Call Sam #tasks-today");
  });

  it("lists a task list's notes under its current and older tags, but an older tag only by itself", async () => {
    const { service, repository } = createFixture();
    repository.notes = [
      note({ id: "backlog", content: "a #task", updatedAt: 7 }),
      note({ id: "short", content: "b #tasks-shortterm", updatedAt: 6 }),
      note({ id: "near", content: "c #tasks-nearterm", updatedAt: 5 }),
      note({
        id: "hyphen",
        content: "c #tasks-acme #tasks-near-term",
        updatedAt: 4,
      }),
      note({ id: "todo", content: "d #task-todo", updatedAt: 3 }),
      note({ id: "today", content: "e #tasks-today", updatedAt: 2 }),
      note({ id: "plain", content: "f #tasks", updatedAt: 1 }),
    ];
    const ids = async (tag: string) =>
      (await service.listNotesByTag({ tag, limit: 10 })).map(({ id }) => id);

    expect(await ids("task")).toEqual(["backlog", "short"]);
    expect(await ids("#Task-Todo")).toEqual(["near", "hyphen", "todo"]);
    expect(await ids("task-today")).toEqual(["today"]);
    expect(await ids("tasks-shortterm")).toEqual(["short"]);
    expect(await ids("tasks")).toEqual(["plain"]);
  });
});

describe("NoteDudeService.createNote", () => {
  function textFixture() {
    const repository = new FakeNoteRepository();
    const storage = new FakeAudioSourceStore();
    const ai = new FakeAiProcessor();
    const entitlements = new FakeEntitlements();
    const service = new NoteDudeService({
      userId: "user-1",
      repository,
      storage,
      ai,
      entitlements,
      now: () => 1_700_000_000_000,
    });
    return { service, repository, storage, ai, entitlements };
  }

  it("stores the text with normalized tags appended, in NoteDude's inline tag format", async () => {
    const { service, repository } = textFixture();

    const created = await service.createNote({
      content: "  Call Sam about the contract  ",
      tags: ["Work", "#task-today"],
    });

    expect(repository.textWrites).toEqual([
      {
        noteId: "note-123",
        content: "Call Sam about the contract\n\n#work #task-today",
        createdAt: 1_700_000_000_000,
      },
    ]);
    expect(created).toEqual({
      id: "note-123",
      content: "Call Sam about the contract\n\n#work #task-today",
      title: "Call Sam about the contract",
      pinned: false,
      tagPinned: false,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      hasAudio: false,
      tags: ["#work", "#task-today"],
    });
  });

  it("does not repeat a tag that the text already contains", async () => {
    const { service, repository } = textFixture();

    const created = await service.createNote({
      content: "Plan the trip #Travel",
      tags: ["travel", "home"],
    });

    expect(repository.textWrites[0]?.content).toBe(
      "Plan the trip #Travel\n\n#home",
    );
    expect(created.tags).toEqual(["#travel", "#home"]);
  });

  it("stores text without tags exactly as written, apart from trimming", async () => {
    const { service, repository } = textFixture();

    await service.createNote({ content: "Just a thought\n" });

    expect(repository.textWrites[0]?.content).toBe("Just a thought");
  });

  it("is a plain text write that never touches audio storage or AI", async () => {
    const { service, storage, ai } = textFixture();
    ai.onTranscribe = () => {
      throw new Error("must not transcribe");
    };
    ai.onSummarize = () => {
      throw new Error("must not summarize");
    };

    await service.createNote({ content: "No audio here" });

    expect(storage.saved).toEqual([]);
  });

  it("rejects empty or whitespace-only text", async () => {
    const { service, repository } = textFixture();

    await expect(service.createNote({ content: "   \n " })).rejects.toThrow(
      /content is required/i,
    );
    expect(repository.textWrites).toEqual([]);
  });

  it("rejects text that would exceed NoteDude's 100,000 character limit with its tags", async () => {
    const { service, repository } = textFixture();

    await expect(
      service.createNote({ content: "a".repeat(100_001) }),
    ).rejects.toThrow(/100000/);
    await expect(
      service.createNote({ content: "a".repeat(99_995), tags: ["longer"] }),
    ).rejects.toThrow(/100000/);
    await expect(
      service.createNote({ content: "a".repeat(100_000) }),
    ).resolves.toMatchObject({ id: "note-123" });
    expect(repository.textWrites).toHaveLength(1);
  });

  it("rejects invalid tags before writing", async () => {
    const { service, repository } = textFixture();

    await expect(
      service.createNote({ content: "Hello", tags: ["not a tag"] }),
    ).rejects.toThrow(/invalid tag/i);
    expect(repository.textWrites).toEqual([]);
  });

  it("surfaces repository failures without reporting success", async () => {
    const { service, repository } = textFixture();
    repository.createNoteError = new Error("firestore unavailable");

    await expect(service.createNote({ content: "Hello" })).rejects.toThrow(
      "firestore unavailable",
    );
  });
});
