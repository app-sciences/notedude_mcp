import type { QueueEntry } from "./topics-ports.js";

// When a note write should queue a Topics build, and when a queued build should run.
// Spec: docs/specs/004-topics-worker.md (Functions).

export const DEBOUNCE_IDLE_MS = 120_000;
export const DEBOUNCE_MAX_MS = 600_000;
const MIN_WAIT_MS = 1_000;

function contentOf(data: unknown): string {
  if (typeof data !== "object" || data === null) return "";
  const content = (data as { content?: unknown }).content;
  return typeof content === "string" ? content : "";
}

function hasContent(data: unknown): boolean {
  return typeof data === "object" && data !== null && "content" in data;
}

/** True when a note write changed the text Topics reads. Pin toggles and re-saves are not. */
export function noteContentChanged(before: unknown, after: unknown): boolean {
  if (hasContent(before) && hasContent(after)) {
    const a = (before as { content?: unknown }).content;
    const b = (after as { content?: unknown }).content;
    return a !== b;
  }
  return contentOf(before) !== contentOf(after);
}

/** One debounced build per user per idle window: duplicates fail with task-already-exists. */
export function debounceTaskId(uid: string, now: number): string {
  return `topics-${uid}-${Math.floor(now / DEBOUNCE_IDLE_MS)}`;
}

export function immediateTaskId(uid: string, now: number): string {
  return `topics-${uid}-now-${Math.floor(now / 10_000)}`;
}

export type BuildTiming =
  | { action: "nothing" }
  | { action: "build" }
  | { action: "wait"; delayMs: number };

/** Build once the user has been idle for two minutes, or ten minutes after the first change. */
export function decideBuildTiming(
  queue: readonly QueueEntry[],
  now: number,
): BuildTiming {
  if (queue.length === 0) return { action: "nothing" };
  const newest = Math.max(...queue.map((e) => e.changedAt));
  const oldest = Math.min(...queue.map((e) => e.changedAt));
  const idleLeft = DEBOUNCE_IDLE_MS - (now - newest);
  const maxLeft = DEBOUNCE_MAX_MS - (now - oldest);
  if (idleLeft <= 0 || maxLeft <= 0) return { action: "build" };
  return {
    action: "wait",
    delayMs: Math.max(MIN_WAIT_MS, Math.min(idleLeft, maxLeft)),
  };
}
