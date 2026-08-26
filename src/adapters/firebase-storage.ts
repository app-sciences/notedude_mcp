import { createHash } from "node:crypto";

import type {
  AudioSourceStore,
  StoredAudioSource,
} from "../application/ports.js";

export interface StorageBucketLike {
  readonly name: string;
  file(path: string): {
    save(
      data: Buffer,
      options: {
        resumable: boolean;
        validation: "crc32c";
        preconditionOpts: { ifGenerationMatch: number };
        metadata: {
          contentType: string;
          cacheControl: string;
          metadata: { sha256: string; originalFilename: string };
        };
      },
    ): Promise<unknown>;
  };
}

function assertPathIdentifier(value: string): void {
  if (value === "" || value.includes("/") || value.includes("\\")) {
    throw new Error("Storage path identifier is invalid.");
  }
}

export class FirebaseAudioSourceStore implements AudioSourceStore {
  constructor(private readonly bucket: StorageBucketLike) {
    if (bucket.name === "") throw new Error("Storage bucket name is required.");
  }

  async saveOriginal(input: {
    userId: string;
    noteId: string;
    bytes: Buffer;
    mimeType: string;
    filename: string;
    extension: string;
  }): Promise<StoredAudioSource> {
    assertPathIdentifier(input.userId);
    assertPathIdentifier(input.noteId);
    if (!/^[a-z0-9]+$/.test(input.extension)) {
      throw new Error("Storage file extension is invalid.");
    }

    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
    const path = `users/${input.userId}/audio-notes/${input.noteId}/source.${input.extension}`;
    await this.bucket.file(path).save(input.bytes, {
      resumable: false,
      validation: "crc32c",
      preconditionOpts: { ifGenerationMatch: 0 },
      metadata: {
        contentType: input.mimeType,
        cacheControl: "private, max-age=0, no-store",
        metadata: {
          sha256,
          originalFilename: input.filename,
        },
      },
    });

    return {
      uri: `gs://${this.bucket.name}/${path}`,
      path,
      mimeType: input.mimeType,
      filename: input.filename,
      byteLength: input.bytes.byteLength,
      sha256,
    };
  }
}
