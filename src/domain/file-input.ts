import { randomBytes } from "node:crypto";
import type { Buffer } from "node:buffer";

import { decodeCanonicalBase64, sanitizeFilename } from "./audio-input.js";

/** The same cap the web app enforces (spec.md, "Attachments"). */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export class FileInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FileInputError";
  }
}

export interface DecodedFileInput {
  bytes: Buffer;
  mimeType: string;
  /** Safe to put inside `[…]` in a note: no path, control characters or brackets. */
  filename: string;
}

const MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

/** Any file type is accepted; an unusable MIME type is stored as a generic download. */
export function decodeFileInput(
  input: { fileBase64: string; mimeType?: string; filename?: string },
  options: { maxBytes?: number } = {},
): DecodedFileInput {
  const claimed = input.mimeType?.trim().toLowerCase() ?? "";
  const mimeType = MIME_PATTERN.test(claimed)
    ? claimed
    : "application/octet-stream";
  const bytes = decodeCanonicalBase64(
    input.fileBase64,
    options.maxBytes ?? MAX_ATTACHMENT_BYTES,
    { subject: "File", parameter: "file_base64", error: FileInputError },
  );
  const filename = sanitizeFilename(input.filename, "bin")
    .replace(/\[/g, "(")
    .replace(/\]/g, ")");
  return { bytes, mimeType, filename };
}

/** SVG is excluded on purpose: it can carry script, so it is never drawn inline. */
export function isImageMimeType(mimeType: string): boolean {
  return /^image\/(png|jpe?g|gif|webp|avif|bmp)$/i.test(mimeType);
}

const ID_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** 16 URL-safe characters; the web app's reference parser accepts 8 to 64. */
export function newAttachmentId(): string {
  return Array.from(
    randomBytes(16),
    (byte) => ID_ALPHABET[byte % ID_ALPHABET.length],
  ).join("");
}

/**
 * The Markdown the web app renders as an attachment: `![name](attach:id)` for an image,
 * `[name](attach:id)` for anything else.
 */
export function attachmentReference(input: {
  id: string;
  filename: string;
  mimeType: string;
}): string {
  return `${isImageMimeType(input.mimeType) ? "!" : ""}[${input.filename}](attach:${input.id})`;
}
