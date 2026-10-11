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
