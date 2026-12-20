import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { FirebaseAudioSourceStore } from "../../src/adapters/firebase-storage.js";

describe("FirebaseAudioSourceStore", () => {
  // #67: the recording lives where the web app keeps attachments, so the note's
  // `[Recording.<ext>](attach:<id>)` link opens it, and storage.rules let only its owner read it.
  it("writes the recording once, byte-identical, at the user's attachment path", async () => {
    const save = vi.fn(async () => undefined);
    const file = vi.fn(() => ({ save }));
    const bucket = { name: "notes-bucket", file };
    const store = new FirebaseAudioSourceStore(bucket);
    const bytes = Buffer.from([0, 10, 127, 128, 255]);

    const result = await store.saveOriginal({
      userId: "user-1",
      noteId: "note-1",
      attachmentId: "Rec0rdingId12345",
      name: "Recording.mp3",
      bytes,
      mimeType: "audio/mpeg",
      filename: "voice.mp3",
    });

    const sha256 = createHash("sha256").update(bytes).digest("hex");
    expect(file).toHaveBeenCalledWith(
      "users/user-1/attachments/Rec0rdingId12345",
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
          metadata: {
            sha256,
            originalFilename: "voice.mp3",
            name: "Recording.mp3",
            noteId: "note-1",
          },
        }),
      }),
    );
    expect(result).toEqual({
      uri: "gs://notes-bucket/users/user-1/attachments/Rec0rdingId12345",
      path: "users/user-1/attachments/Rec0rdingId12345",
      attachmentId: "Rec0rdingId12345",
      mimeType: "audio/mpeg",
      filename: "voice.mp3",
      byteLength: bytes.byteLength,
      sha256,
    });
  });

  it.each(["../x", "short", "has space in it!", "a".repeat(65)])(
    "rejects the attachment id %j, which the web app could not resolve",
    async (attachmentId) => {
      const store = new FirebaseAudioSourceStore({
        name: "notes-bucket",
        file: vi.fn(() => ({ save: vi.fn(async () => undefined) })),
      });
      await expect(
        store.saveOriginal({
          userId: "user-1",
          noteId: "note-1",
          attachmentId,
          name: "Recording.mp3",
          bytes: Buffer.from("audio"),
          mimeType: "audio/mpeg",
          filename: "voice.mp3",
        }),
      ).rejects.toThrow(/attachment id/i);
    },
  );

  it("rejects identifiers that could escape the storage path", async () => {
    const store = new FirebaseAudioSourceStore({
      name: "notes-bucket",
      file: vi.fn(() => ({ save: vi.fn(async () => undefined) })),
    });

    await expect(
      store.saveOriginal({
        userId: "../user",
        noteId: "note-1",
        attachmentId: "Rec0rdingId12345",
        name: "Recording.mp3",
        bytes: Buffer.from("audio"),
        mimeType: "audio/mpeg",
        filename: "voice.mp3",
      }),
    ).rejects.toThrow(/identifier/i);
  });
});
