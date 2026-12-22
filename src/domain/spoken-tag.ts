import { extractTags } from "./note.js";
import { TASK_LISTS } from "./task-lists.js";

/**
 * Spoken tags: a voice note that ends with "pound pound <words>" means "tag this note with
 * <words>". The words are matched against the user's existing tags, otherwise they become a
 * new `#word1-word2` tag. A deterministic stand-in until AI does the matching (#29).
 */

/** More words than this is a sentence, not a tag, so the text is left alone. */
export const MAX_SPOKEN_TAG_WORDS = 10;

const MARKER = /\bpound[\s,.:;-]+pound\b/gi;

export interface SplitSpokenTag {
  /** The note text with the marker and the tag words removed. May be empty. */
  body: string;
  /** Lower-case a-z0-9 words that followed the marker. Never empty. */
  words: string[];
}

export interface ResolvedSpokenTag {
  tag: string;
  /** True when an existing tag was reused rather than a new one created. */
  existing: boolean;
}

function wordsOf(text: string): string[] {
  return text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");
}

/**
 * Finds the last "pound pound" and treats everything after it as the tag words. Returns null
 * when there is no marker, no usable words after it, or too many words to be a tag.
 */
export function splitSpokenTag(text: string): SplitSpokenTag | null {
  let last: RegExpExecArray | undefined;
  for (const match of text.matchAll(MARKER)) last = match;
  if (last === undefined) return null;

  const words = wordsOf(text.slice(last.index + last[0].length));
  if (words.length === 0 || words.length > MAX_SPOKEN_TAG_WORDS) return null;

  const body = text.slice(0, last.index).replace(/[\s,.;:-]+$/u, "");
  return { body, words };
}

/** How many notes use each tag, from the notes' text. Tags are lower-cased. */
export function tagUsage(contents: Iterable<string>): Map<string, number> {
  const usage = new Map<string, number>();
  for (const content of contents) {
    for (const tag of extractTags(content)) {
      usage.set(tag, (usage.get(tag) ?? 0) + 1);
    }
  }
  return usage;
}

function keyOf(tagOrWords: string): string {
  return tagOrWords.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * The name of a task list, in any of its spellings, is that list's current tag: "task today"
 * and "tasks today" sound the same, and both mean `#task-today`.
 *
 * Otherwise reuses the existing tag with exactly these words, ignoring case and separators (so
 * "q3 plans", `#q3-plans` and `#q3_plans` are the same). Among several, the most used
 * wins, then the alphabetically first. Otherwise creates `#word1-word2`.
 */
export function resolveSpokenTag(
  words: readonly string[],
  usage: ReadonlyMap<string, number>,
): ResolvedSpokenTag {
  const key = keyOf(words.join(""));
  for (const list of TASK_LISTS) {
    const spellings = [list.tag, ...list.aliases];
    if (spellings.some((spelling) => keyOf(spelling) === key)) {
      return {
        tag: list.tag,
        existing: spellings.some((spelling) => usage.has(spelling)),
      };
    }
  }
  const matches = [...usage.entries()]
    .filter(([tag]) => keyOf(tag) === key)
    .sort(([tagA, countA], [tagB, countB]) =>
      countA !== countB
        ? countB - countA
        : tagA < tagB
          ? -1
          : tagA > tagB
            ? 1
            : 0,
    );
  const best = matches[0];
  if (best !== undefined) return { tag: best[0], existing: true };
  return {
    tag: `#${words.map((word) => keyOf(word)).join("-")}`,
    existing: false,
  };
}
