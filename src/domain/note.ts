import { tagSpellings } from "./task-lists.js";

export interface NoteRecord {
  id: string;
  content: string;
  pinned: boolean;
  tagPinned: boolean;
  createdAt: number;
  updatedAt: number;
  hasAudio: boolean;
}

export interface NoteView extends NoteRecord {
  title: string;
  tags: string[];
}

/** NoteDude's Firestore rules reject note content longer than this. */
export const MAX_NOTE_CONTENT_LENGTH = 100_000;

export class NoteInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoteInputError";
  }
}

const TAG_PATTERN = /(^|[^a-z0-9_-])(#[a-z0-9_-]+)(?=$|[^a-z0-9_-])/gi;

export function extractTags(content: string): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const match of content.matchAll(TAG_PATTERN)) {
    const tag = match[2]?.toLowerCase();
    if (tag && !seen.has(tag)) {
      tags.push(tag);
      seen.add(tag);
    }
  }
  return tags;
}

export function hasExactTag(content: string, tag: string): boolean {
  return extractTags(content).includes(tag.toLowerCase());
}

/** Like hasExactTag, but a task list's tag also finds notes under the list's older tags. */
export function hasTagOrAlias(content: string, tag: string): boolean {
  const tags = extractTags(content);
  return tagSpellings(tag.toLowerCase()).some((spelling) =>
    tags.includes(spelling),
  );
}

export const ARCHIVED_TAG = "#archived";

/** Adds `tag` unless the note already carries it, on the note's trailing tag line if it has one. */
export function withTag(content: string, tag: string): string {
  if (hasExactTag(content, tag)) return content;
  const trimmed = content.trimEnd();
  if (trimmed === "") return tag;
  const lastLine = trimmed.split("\n").pop() ?? "";
  const onlyTags =
    lastLine.trim() !== "" && lastLine.replace(TAG_PATTERN, "$1").trim() === "";
  return onlyTags ? `${trimmed} ${tag}` : `${trimmed}\n\n${tag}`;
}

/** Removes every occurrence of `tag`, tidying the whitespace it leaves behind. */
export function withoutTag(content: string, tag: string): string {
  if (!hasExactTag(content, tag)) return content;
  const target = tag.toLowerCase();
  return content
    .replace(TAG_PATTERN, (match, before: string, found: string) =>
      found.toLowerCase() === target ? before : match,
    )
    .replace(/(\S) {2,}(?=\S)/g, "$1 ")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function titleFromContent(content: string): string {
  return (
    content
      .split("\n")
      .find((line) => line.trim() !== "")
      ?.trim() ?? "No Text Entered"
  );
}

export function toNoteView(note: NoteRecord): NoteView {
  return {
    ...note,
    title: titleFromContent(note.content),
    tags: extractTags(note.content),
  };
}

export function buildNoteContent(
  body: string,
  tags: readonly string[],
): string {
  const normalizedBody = body.trim();
  if (tags.length === 0) return normalizedBody;
  if (normalizedBody === "") return tags.join(" ");
  return `${normalizedBody}\n\n${tags.join(" ")}`;
}

/**
 * An audio note's text (#67): what was said, or a status line, then the link to its recording
 * on a paragraph of its own, then the tags. The link stays first-line-free, so the note's title
 * is always its text.
 */
export function buildAudioNoteContent(
  body: string,
  reference: string,
  tags: readonly string[],
): string {
  const normalizedBody = body.trim();
  return buildNoteContent(
    normalizedBody === "" ? reference : `${normalizedBody}\n\n${reference}`,
    tags,
  );
}
