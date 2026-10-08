import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { FirebaseAudioSourceStore } from "../../src/adapters/firebase-storage.js";

describe("FirebaseAudioSourceStore", () => {
  it("writes byte-identical audio once with integrity metadata", async () => {
    const save = vi.fn(async () => undefined);
    const file = vi.fn(() => ({ save }));
    const bucket = { name: "notes-bucket", file };
    const store = new FirebaseAudioSourceStore(bucket);
    const bytes = Buffer.from([0, 10, 127, 128, 255]);

    const result = await store.saveOriginal({
      userId: "user-1",
      noteId: "note-1",
      bytes,
      mimeType: "audio/mpeg",
      filename: "voice.mp3",
      extension: "mp3",
    });

    const sha256 = createHash("sha256").update(bytes).digest("hex");
    expect(file).toHaveBeenCalledWith(
      "users/user-1/audio-notes/note-1/source.mp3",
    );
    expect(save).toHaveBeenCalledWith(
      bytes,
      expect.objectContaining({
        resumable: false,
        validation: "crc32c",
        preconditionOpts: { ifGenerationMatch: 0 },
        metadata: expect.objectContaining({
          contentType: "audio/mpeg",
          cacheControl: "private, max-age=0, no-store",
          metadata: { sha256, originalFilename: "voice.mp3" },
        }),
      }),
    );
    expect(result).toEqual({
      uri: "gs://notes-bucket/users/user-1/audio-notes/note-1/source.mp3",
      path: "users/user-1/audio-notes/note-1/source.mp3",
      mimeType: "audio/mpeg",
      filename: "voice.mp3",
      byteLength: bytes.byteLength,
      sha256,
    });
  });

  it("rejects identifiers that could escape the storage path", async () => {
    const store = new FirebaseAudioSourceStore({
      name: "notes-bucket",
      file: vi.fn(() => ({ save: vi.fn(async () => undefined) })),
    });

    await expect(
      store.saveOriginal({
        userId: "../user",
        noteId: "note-1",
        bytes: Buffer.from("audio"),
        mimeType: "audio/mpeg",
        filename: "voice.mp3",
        extension: "mp3",
      }),
    ).rejects.toThrow(/identifier/i);
  });
});
