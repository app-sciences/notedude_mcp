import { Timestamp, type Firestore } from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";

import type {
  CompleteAudioNote,
  CreateProcessingAudioNote,
  FailAudioNote,
  AudioNoteSource,
} from "../../src/application/ports.js";
import { FirestoreNoteRepository } from "../../src/adapters/firestore.js";

const source: AudioNoteSource = {
  uri: "gs://bucket/users/user-1/attachments/Rec0rdingId12345",
  path: "users/user-1/attachments/Rec0rdingId12345",
  attachmentId: "Rec0rdingId12345",
  mimeType: "audio/mpeg",
  filename: "voice.mp3",
  byteLength: 3,
  sha256: "abc123",
  reference: "[Recording.mp3](attach:Rec0rdingId12345)",
};

class FakeDocumentReference {
  constructor(
    readonly path: string,
    readonly id: string,
  ) {}
}

class FakeCollectionReference {
  constructor(
    readonly path: string,
    readonly snapshots: unknown[],
  ) {}

  doc(id = "allocated-note"): FakeDocumentReference {
    return new FakeDocumentReference(`${this.path}/${id}`, id);
  }

  orderBy(field: string, direction: string) {
    expect([field, direction]).toEqual(["updatedAt", "desc"]);
    return { get: vi.fn(async () => ({ docs: this.snapshots })) };
  }

  select(): this {
    return this;
  }

  async get() {
    return { docs: this.snapshots };
  }
}

class FakeBatch {
  readonly operations: Array<{
    kind: "set" | "update" | "create";
    path: string;
    data: Record<string, unknown>;
    options?: unknown;
  }> = [];

  create(
    reference: FakeDocumentReference,
    data: Record<string, unknown>,
  ): this {
    this.operations.push({ kind: "create", path: reference.path, data });
    return this;
  }

  set(
    reference: FakeDocumentReference,
    data: Record<string, unknown>,
    options?: unknown,
  ): this {
    this.operations.push({
      kind: "set",
      path: reference.path,
      data,
      ...(options === undefined ? {} : { options }),
    });
    return this;
  }

  update(
    reference: FakeDocumentReference,
    data: Record<string, unknown>,
  ): this {
    this.operations.push({ kind: "update", path: reference.path, data });
    return this;
  }

  commit = vi.fn(async () => undefined);
}

function createFirestore(notes: unknown[] = [], audioNotes: unknown[] = []) {
  const batches: FakeBatch[] = [];
  const collections = new Map([
    [
      "users/user-1/notes",
      new FakeCollectionReference("users/user-1/notes", notes),
    ],
    [
      "users/user-1/audioNotes",
      new FakeCollectionReference("users/user-1/audioNotes", audioNotes),
    ],
  ]);
  return {
    batches,
    collection: vi.fn((path: string) => collections.get(path)),
    batch: vi.fn(() => {
      const batch = new FakeBatch();
      batches.push(batch);
      return batch;
    }),
  };
}

function asFirestore(fake: ReturnType<typeof createFirestore>): Firestore {
  return fake as unknown as Firestore;
}

describe("FirestoreNoteRepository", () => {
  it("allocates ids from the compatible notes collection", async () => {
    const firestore = createFirestore();
    const repository = new FirestoreNoteRepository(
      asFirestore(firestore),
      "user-1",
    );

    await expect(repository.allocateId()).resolves.toBe("allocated-note");
  });

  it("creates a text note with only the fields NoteDude's security rules allow, and never overwrites", async () => {
    const firestore = createFirestore();
    const repository = new FirestoreNoteRepository(
      asFirestore(firestore),
      "user-1",
    );

    await repository.createNote({
      noteId: "note-9",
      content: "Buy milk\n\n#home",
      createdAt: 5000,
    });

    const [operation] = firestore.batches[0]?.operations ?? [];
    expect(firestore.batches[0]?.operations).toHaveLength(1);
    expect(operation).toMatchObject({
      kind: "create",
      path: "users/user-1/notes/note-9",
      data: {
        content: "Buy milk\n\n#home",
        pinned: false,
        tagPinned: false,
        createdAt: 5000,
      },
    });
    expect(Object.keys(operation?.data ?? {}).sort()).toEqual([
      "content",
      "createdAt",
      "pinned",
      "tagPinned",
      "updatedAt",
    ]);
    expect(firestore.batches[0]?.commit).toHaveBeenCalledOnce();
  });

  it("atomically creates compatible and audio processing records", async () => {
    const firestore = createFirestore();
    const repository = new FirestoreNoteRepository(
      asFirestore(firestore),
      "user-1",
    );
    const input: CreateProcessingAudioNote = {
      noteId: "note-1",
      source,
      tags: ["#work"],
      createdAt: 1000,
    };

    await repository.createProcessingAudioNote(input);

    expect(firestore.batches[0]?.operations).toEqual([
      expect.objectContaining({
        kind: "set",
        path: "users/user-1/notes/note-1",
        data: expect.objectContaining({
          content:
            "Audio note is being processed.\n\n[Recording.mp3](attach:Rec0rdingId12345)\n\n#work",
          pinned: false,
          tagPinned: false,
          createdAt: 1000,
        }),
      }),
      expect.objectContaining({
        kind: "set",
        path: "users/user-1/audioNotes/note-1",
        data: expect.objectContaining({
          status: "processing",
          source,
          tags: ["#work"],
        }),
      }),
    ]);
    expect(firestore.batches[0]?.commit).toHaveBeenCalledOnce();
  });

  it("atomically completes the note and derived audio metadata", async () => {
    const firestore = createFirestore();
    const repository = new FirestoreNoteRepository(
      asFirestore(firestore),
      "user-1",
    );
    const input: CompleteAudioNote = {
      noteId: "note-1",
      source,
      tags: ["#work"],
      transcript: "Full transcript",
      summary: "Short summary",
      models: { transcription: "transcribe", summary: "summarize" },
      completedAt: 2000,
    };

    await repository.completeAudioNote(input);

    expect(firestore.batches[0]?.operations).toEqual([
      expect.objectContaining({
        kind: "update",
        path: "users/user-1/notes/note-1",
        data: expect.objectContaining({
          content:
            "Short summary\n\n[Recording.mp3](attach:Rec0rdingId12345)\n\n#work",
        }),
      }),
      expect.objectContaining({
        kind: "set",
        path: "users/user-1/audioNotes/note-1",
        options: { merge: true },
        data: expect.objectContaining({
          status: "ready",
          transcript: "Full transcript",
          summary: "Short summary",
          models: input.models,
        }),
      }),
    ]);
  });

  it("writes a sanitized failed state and placeholder", async () => {
    const firestore = createFirestore();
    const repository = new FirestoreNoteRepository(
      asFirestore(firestore),
      "user-1",
    );
    const input: FailAudioNote = {
      noteId: "note-1",
      source,
      tags: ["#work"],
      stage: "transcription",
      message: "Audio note processing failed during transcription.",
      failedAt: 2000,
    };

    await repository.failAudioNote(input);

    expect(firestore.batches[0]?.operations).toEqual([
      expect.objectContaining({
        kind: "update",
        path: "users/user-1/notes/note-1",
        data: expect.objectContaining({
          content:
            "Audio note processing failed.\n\n[Recording.mp3](attach:Rec0rdingId12345)\n\n#work",
        }),
      }),
      expect.objectContaining({
        kind: "set",
        path: "users/user-1/audioNotes/note-1",
        options: { merge: true },
        data: expect.objectContaining({
          status: "failed",
          failure: { stage: "transcription", message: input.message },
        }),
      }),
    ]);
  });

  it("maps legacy timestamps and audio-note membership", async () => {
    const firestore = createFirestore(
      [
        {
          id: "audio",
          data: () => ({
            content: "Audio note",
            pinned: true,
            tagPinned: false,
            createdAt: 1000,
            updatedAt: Timestamp.fromMillis(3000),
          }),
        },
        {
          id: "legacy",
          data: () => ({ content: "Legacy", createdAt: 500, updatedAt: 2000 }),
        },
      ],
      [{ id: "audio" }],
    );
    const repository = new FirestoreNoteRepository(
      asFirestore(firestore),
      "user-1",
    );

    await expect(repository.listNotes()).resolves.toEqual([
      {
        id: "audio",
        content: "Audio note",
        pinned: true,
        tagPinned: false,
        createdAt: 1000,
        updatedAt: 3000,
        hasAudio: true,
      },
      {
        id: "legacy",
        content: "Legacy",
        pinned: false,
        tagPinned: false,
        createdAt: 500,
        updatedAt: 2000,
        hasAudio: false,
      },
    ]);
  });
});
