import { createHash } from "node:crypto";

import type { FlaggedAttachment } from "../application/attachment-sweep.js";
import type {
  AttachmentStore,
  AudioSourceStore,
  StoredAttachment,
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
          metadata: {
            sha256: string;
            originalFilename: string;
            name?: string;
            noteId?: string;
          };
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

/** The id format the web app's `attach:<id>` parser accepts and its rules path expects. */
function assertAttachmentId(value: string): void {
  if (!/^[A-Za-z0-9]{8,64}$/.test(value)) {
    throw new Error("Attachment id is invalid.");
  }
}

/**
 * Stores an audio note's recording with the attachments (#67), at the path the web app reads
 * for `[Recording.<ext>](attach:<id>)`. Its Storage rules let only the owner read it there.
 */
export class FirebaseAudioSourceStore implements AudioSourceStore {
  constructor(private readonly bucket: StorageBucketLike) {
    if (bucket.name === "") throw new Error("Storage bucket name is required.");
  }

  async saveOriginal(input: {
    userId: string;
    noteId: string;
    attachmentId: string;
    name: string;
    bytes: Buffer;
    mimeType: string;
    filename: string;
  }): Promise<StoredAudioSource> {
    assertPathIdentifier(input.userId);
    assertPathIdentifier(input.noteId);
    assertAttachmentId(input.attachmentId);

    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
    const path = `users/${input.userId}/attachments/${input.attachmentId}`;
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
          name: input.name,
          noteId: input.noteId,
        },
      },
    });

    return {
      uri: `gs://${this.bucket.name}/${path}`,
      path,
      attachmentId: input.attachmentId,
      mimeType: input.mimeType,
      filename: input.filename,
      byteLength: input.bytes.byteLength,
      sha256,
    };
  }
}

export class FirebaseAttachmentStore implements AttachmentStore {
  constructor(private readonly bucket: StorageBucketLike) {
    if (bucket.name === "") throw new Error("Storage bucket name is required.");
  }

  async save(input: {
    userId: string;
    id: string;
    bytes: Buffer;
    mimeType: string;
    filename: string;
  }): Promise<StoredAttachment> {
    assertPathIdentifier(input.userId);
    assertAttachmentId(input.id);

    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
    // The web app's storage.rules and reference syntax expect exactly this path.
    const path = `users/${input.userId}/attachments/${input.id}`;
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
          name: input.filename,
        },
      },
    });

    return {
      id: input.id,
      uri: `gs://${this.bucket.name}/${path}`,
      path,
      mimeType: input.mimeType,
      filename: input.filename,
      byteLength: input.bytes.byteLength,
      sha256,
    };
  }
}

export interface FlaggedFileLike {
  name: string;
  metadata: { metadata?: Record<string, unknown> };
  delete(): Promise<unknown>;
  setMetadata(metadata: {
    metadata: Record<string, string | null>;
  }): Promise<unknown>;
}

export interface FlaggedBucketLike {
  getFiles(query: {
    prefix: string;
    matchGlob: string;
  }): Promise<[FlaggedFileLike[], ...unknown[]]>;
}

/** Attachments the web app flagged with `removedAt` (an ISO timestamp) when a reference left a note. */
export async function* listFlaggedAttachments(
  bucket: FlaggedBucketLike,
): AsyncGenerator<FlaggedAttachment> {
  const [files] = await bucket.getFiles({
    prefix: "users/",
    matchGlob: "users/*/attachments/*",
  });
  for (const file of files) {
    const flag = file.metadata.metadata?.removedAt;
    const removedAt = typeof flag === "string" ? Date.parse(flag) : NaN;
    const [, userId, , id] = file.name.split("/");
    if (!userId || !id || Number.isNaN(removedAt)) continue;
    yield {
      userId,
      id,
      removedAt,
      delete: async () => {
        await file.delete();
      },
      clearFlag: async () => {
        await file.setMetadata({ metadata: { removedAt: null } });
      },
    };
  }
}
