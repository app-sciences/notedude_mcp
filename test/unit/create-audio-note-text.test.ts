import { describe, expect, it, vi } from "vitest";

import {
  NoteDudeService,
  PlanRequiredError,
} from "../../src/application/notedude-service.js";
import {
  FakeAiProcessor,
  FakeAudioSourceStore,
  FakeEntitlements,
  FakeNoteRepository,
} from "../helpers/fakes.js";

const audio = Buffer.from([0, 100, 200, 255]);

function fixture(options: { gate?: () => Promise<void> } = {}) {
  const repository = new FakeNoteRepository();
  const storage = new FakeAudioSourceStore();
  const ai = new FakeAiProcessor();
  const entitlements = new FakeEntitlements();
  ai.onTranscribe = () => {
    throw new Error("the server must not transcribe here");
  };
  ai.onSummarize = () => {
    throw new Error("the server must not summarize here");
  };
  const service = new NoteDudeService({
    userId: "user-1",
    repository,
    storage,
    ai,
    entitlements,
    now: () => 1_700_000_000_000,
    ...(options.gate ? { audioNoteGate: options.gate } : {}),
  });
  return { service, repository, storage, ai, entitlements };
}

describe("create_audio_note with text (free on-device transcripts)", () => {
  it("text only: stores the text as written with tags, using no audio, AI, plan check or audio quota", async () => {
    const gate = vi.fn(async () => {});
    const { service, repository, storage, entitlements } = fixture({ gate });
    entitlements.paid = false;

    const created = await service.createAudioNote({
      transcript: "  Call Sam about the contract  ",
      tags: ["Work"],
    });

    expect(created).toEqual({
      noteId: "note-123",
      status: "ready",
      sourceUri: null,
      audioReference: null,
      transcript: "Call Sam about the contract",
      summary: null,
      tags: ["#work"],
    });
    expect(repository.textWrites).toEqual([
      {
        noteId: "note-123",
        content: "Call Sam about the contract\n\n#work",
        createdAt: 1_700_000_000_000,
      },
    ]);
    expect(repository.processingWrites).toEqual([]);
    expect(storage.saved).toEqual([]);
    expect(entitlements.checks).toEqual([]);
    expect(gate).not.toHaveBeenCalled();
  });

  it("audio with text: keeps the original, uses the text as transcript and note, and skips server transcription for any plan", async () => {
    const gate = vi.fn(async () => {});
    const { service, repository, storage, entitlements } = fixture({ gate });
    entitlements.paid = false;

    const created = await service.createAudioNote({
      audioBase64: audio.toString("base64"),
      mimeType: "audio/mpeg",
      filename: "voice.mp3",
      transcript: "Remember the milk",
      tags: ["tasks-today"],
    });

    expect(storage.saved[0]?.bytes).toEqual(audio);
    expect(created).toMatchObject({
      noteId: "note-123",
      status: "ready",
      transcript: "Remember the milk",
      summary: null,
      tags: ["#tasks-today"],
    });
    expect(created.sourceUri).toMatch(/^gs:\/\//);
    const reference = `[Recording.mp3](attach:${storage.saved[0]!.attachmentId})`;
    expect(created.audioReference).toBe(reference);
    expect(repository.processingWrites[0]).toMatchObject({
      noteId: "note-123",
      tags: ["#tasks-today"],
      source: { reference },
    });
    expect(repository.completions[0]).toMatchObject({
      noteId: "note-123",
      transcript: "Remember the milk",
      summary: "Remember the milk",
      models: { transcription: "client", summary: "none" },
    });
    expect(entitlements.checks).toEqual([]);
    expect(gate).toHaveBeenCalledOnce();
  });

  it("audio only: a free user is told to send a transcript, before anything is stored, transcribed or counted", async () => {
    const gate = vi.fn(async () => {});
    const { service, storage, repository, entitlements } = fixture({ gate });
    entitlements.paid = false;
    const input = {
      audioBase64: audio.toString("base64"),
      mimeType: "audio/mpeg",
    };

    await expect(service.createAudioNote(input)).rejects.toBeInstanceOf(
      PlanRequiredError,
    );
    await expect(service.createAudioNote(input)).rejects.toThrow(/transcript/);
    expect(storage.saved).toEqual([]);
    expect(repository.processingWrites).toEqual([]);
    expect(gate).not.toHaveBeenCalled();
  });

  it("audio only: fails closed when the plan cannot be read", async () => {
    const { service, storage, entitlements } = fixture();
    entitlements.failWith = new Error("firestore unavailable");

    await expect(
      service.createAudioNote({
        audioBase64: audio.toString("base64"),
        mimeType: "audio/mpeg",
      }),
    ).rejects.toBeInstanceOf(PlanRequiredError);
    expect(storage.saved).toEqual([]);
  });

  it("audio only: a paid user is transcribed and summarized by the server, as before", async () => {
    const repository = new FakeNoteRepository();
    const ai = new FakeAiProcessor();
    const entitlements = new FakeEntitlements();
    const service = new NoteDudeService({
      userId: "user-1",
      repository,
      storage: new FakeAudioSourceStore(),
      ai,
      entitlements,
    });

    const created = await service.createAudioNote({
      audioBase64: audio.toString("base64"),
      mimeType: "audio/mpeg",
    });

    expect(entitlements.checks).toEqual(["user-1"]);
    expect(created).toMatchObject({
      transcript: ai.transcript,
      summary: ai.summary,
    });
  });

  it("requires audio, text, or both", async () => {
    const { service, repository } = fixture();

    await expect(service.createAudioNote({})).rejects.toThrow(
      /audio_base64.*transcript/i,
    );
    await expect(
      service.createAudioNote({ transcript: "   " }),
    ).rejects.toThrow(/audio_base64.*transcript/i);
    expect(repository.textWrites).toEqual([]);
  });

  it("rejects audio sent without a MIME type, and text beyond NoteDude's limit", async () => {
    const { service, repository } = fixture();

    await expect(
      service.createAudioNote({ audioBase64: audio.toString("base64") }),
    ).rejects.toThrow(/mime/i);
    await expect(
      service.createAudioNote({ transcript: "a".repeat(100_001) }),
    ).rejects.toThrow(/100000/);
    expect(repository.textWrites).toEqual([]);
  });

  it("counts the recording's link toward the limit, before anything is stored", async () => {
    const { service, repository, storage } = fixture();
    // Fits on its own, but not with "\n\n[Recording.mp3](attach:<16 chars>)" after it.
    const text = "a".repeat(100_000 - 20);

    await expect(
      service.createAudioNote({
        audioBase64: audio.toString("base64"),
        mimeType: "audio/mpeg",
        transcript: text,
      }),
    ).rejects.toThrow(/100000/);
    expect(storage.saved).toEqual([]);
    expect(repository.processingWrites).toEqual([]);
  });
});
