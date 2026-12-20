import { Buffer } from "node:buffer";

export const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
export const MAX_TAGS = 20;

const MIME_EXTENSIONS = new Map<string, string>([
  ["audio/flac", "flac"],
  ["audio/m4a", "m4a"],
  ["audio/mp4", "m4a"],
  ["audio/mpeg", "mp3"],
  ["audio/ogg", "ogg"],
  ["audio/wav", "wav"],
  ["audio/webm", "webm"],
  ["audio/x-m4a", "m4a"],
  ["audio/x-wav", "wav"],
]);

export interface EncodedAudioInput {
  audioBase64: string;
  mimeType: string;
  filename?: string;
}

export interface DecodedAudioInput {
  bytes: Buffer;
  mimeType: string;
  filename: string;
  extension: string;
}

export class AudioInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AudioInputError";
  }
}

/** Wording for the errors, so the audio and file tools each name their own parameter. */
export interface Base64Labels {
  /** Sentence subject, e.g. "Audio" or "File". */
  subject: string;
  /** The tool parameter carrying the data, e.g. "audio_base64". */
  parameter: string;
  error?: new (message: string) => Error;
}

const AUDIO_LABELS: Base64Labels = {
  subject: "Audio",
  parameter: "audio_base64",
};

export function decodeCanonicalBase64(
  value: string,
  maxBytes: number,
  labels: Base64Labels = AUDIO_LABELS,
): Buffer {
  const Fail = labels.error ?? AudioInputError;
  const { subject, parameter } = labels;
  if (value.length === 0) {
    throw new Fail(`${subject} must not be empty.`);
  }
  if (
    value.trim() !== value ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(value) ||
    value.length % 4 === 1
  ) {
    throw new Fail(`${parameter} must be valid base64 without whitespace.`);
  }

  const firstPadding = value.indexOf("=");
  if (firstPadding >= 0 && value.length % 4 !== 0) {
    throw new Fail(`${parameter} has invalid padding.`);
  }

  const paddingLength = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const estimatedBytes = Math.floor((value.length * 3) / 4) - paddingLength;
  if (estimatedBytes > maxBytes) {
    throw new Fail(`${subject} must be at most ${maxBytes} bytes.`);
  }

  const bytes = Buffer.from(value, "base64");
  const canonicalInput = value.replace(/=+$/, "");
  const canonicalDecoded = bytes.toString("base64").replace(/=+$/, "");
  if (canonicalInput !== canonicalDecoded) {
    throw new Fail(`${parameter} must use canonical base64 encoding.`);
  }
  if (bytes.byteLength === 0) {
    throw new Fail(`${subject} must not be empty.`);
  }
  return bytes;
}

/**
 * The name an audio note's link shows (#67). Devices name files by an id (the iPhone app sends
 * `<uuid>.m4a`), so the link reads `Recording.<ext>`; the sent name is kept in the metadata.
 */
export function recordingName(extension: string): string {
  return `Recording.${extension}`;
}

export function sanitizeFilename(
  filename: string | undefined,
  extension: string,
): string {
  const leaf = filename?.replaceAll("\\", "/").split("/").at(-1);
  const sanitized = leaf
    ?.replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 255);
  return sanitized || `audio.${extension}`;
}

export function decodeAudioInput(
  input: EncodedAudioInput,
  options: { maxBytes?: number } = {},
): DecodedAudioInput {
  const mimeType = input.mimeType.trim().toLowerCase();
  const extension = MIME_EXTENSIONS.get(mimeType);
  if (!extension) {
    throw new AudioInputError(
      `Unsupported audio MIME type: ${input.mimeType}.`,
    );
  }

  const maxBytes = options.maxBytes ?? MAX_AUDIO_BYTES;
  const bytes = decodeCanonicalBase64(input.audioBase64, maxBytes);
  if (bytes.byteLength > maxBytes) {
    throw new AudioInputError(`Audio must be at most ${maxBytes} bytes.`);
  }

  return {
    bytes,
    mimeType,
    filename: sanitizeFilename(input.filename, extension),
    extension,
  };
}

export function normalizeTags(tags: readonly string[] = []): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();

  for (const original of tags) {
    const value = original.trim().toLowerCase();
    const tag = value.startsWith("#") ? value : `#${value}`;
    if (!/^#[a-z0-9_-]+$/.test(tag)) {
      throw new AudioInputError(`Invalid tag: ${original}.`);
    }
    if (!seen.has(tag)) {
      normalized.push(tag);
      seen.add(tag);
    }
  }

  if (normalized.length > MAX_TAGS) {
    throw new AudioInputError(`A note may have at most ${MAX_TAGS} tags.`);
  }
  return normalized;
}
