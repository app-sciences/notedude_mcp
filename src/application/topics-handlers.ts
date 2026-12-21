import { createHash } from "node:crypto";

import type { BuildResult, TopicsBuilder } from "./topics-builder.js";
import type {
  BuildTask,
  TopicsStore,
  TopicsTaskQueue,
} from "./topics-ports.js";
import {
  DEBOUNCE_IDLE_MS,
  debounceTaskId,
  decideBuildTiming,
  immediateTaskId,
  noteContentChanged,
} from "./topics-trigger.js";

// What each Topics function does, without Firebase: the functions in src/topics-functions.ts
// only adapt events to these calls. Spec: docs/specs/004-topics-worker.md (Functions).

export const SETTINGS_CACHE_MS = 60_000;
/** How long a build that found another build's lease waits before trying again. */
export const LEASED_RETRY_MS = 120_000;

export interface TopicsHandlerDeps {
  /** The TOPICS_ENABLED switch. While false nothing reaches the model; turning Topics off still deletes. */
  readonly enabled: boolean;
  readonly store: TopicsStore;
  readonly tasks: TopicsTaskQueue;
  readonly clock: () => number;
  /** Created on first use, so functions that never build don't load the model SDK. */
  readonly builder: () => Promise<TopicsBuilder>;
}

/** Cloud Tasks ids allow letters, digits, - and _: other uids are hashed. */
export function taskKey(uid: string): string {
  return /^[A-Za-z0-9_-]{1,128}$/.test(uid)
    ? uid
    : createHash("sha256").update(uid).digest("hex").slice(0, 32);
}

function enabledIn(settings: unknown): boolean {
  return (
    typeof settings === "object" &&
    settings !== null &&
    (settings as { enabled?: unknown }).enabled === true
  );
}

export type NoteWriteOutcome = "off" | "unchanged" | "not-opted-in" | "queued";
export type BuildTaskOutcome =
  | { readonly outcome: "off" | "nothing" | "waiting" }
  | { readonly outcome: "built"; readonly result: BuildResult };
export type SettingsOutcome = "unchanged" | "deleted" | "backfilled";
export type BuildNowOutcome = "off" | "not-opted-in" | "queued" | "duplicate";

export class TopicsHandlers {
  private readonly optIns = new Map<string, { enabled: boolean; at: number }>();

  constructor(private readonly deps: TopicsHandlerDeps) {}

  private async optedIn(uid: string, now: number): Promise<boolean> {
    const cached = this.optIns.get(uid);
    if (cached && now - cached.at < SETTINGS_CACHE_MS) return cached.enabled;
    const { enabled } = await this.deps.store.settings(uid);
    this.optIns.set(uid, { enabled, at: now });
    return enabled;
  }

  /** Firestore trigger on users/{uid}/notes/{noteId}. */
  async onNoteWrite(input: {
    readonly uid: string;
    readonly noteId: string;
    readonly before: unknown;
    readonly after: unknown;
  }): Promise<NoteWriteOutcome> {
    if (!this.deps.enabled) return "off";
    if (!noteContentChanged(input.before, input.after)) return "unchanged";
    const now = this.deps.clock();
    if (!(await this.optedIn(input.uid, now))) return "not-opted-in";
    await this.deps.store.enqueueNote(input.uid, input.noteId, now);
    // A burst of saves lands in one task: the same id fails as a duplicate.
    await this.deps.tasks.enqueue(
      { uid: input.uid },
      {
        delaySeconds: DEBOUNCE_IDLE_MS / 1000,
        id: debounceTaskId(taskKey(input.uid), now),
      },
    );
    return "queued";
  }

  /** Task queue function: waits for the user to stop typing, then builds. */
  async onBuildTask(task: BuildTask): Promise<BuildTaskOutcome> {
    if (!this.deps.enabled) return { outcome: "off" };
    const now = this.deps.clock();
    if (task.immediate !== true) {
      const timing = decideBuildTiming(
        await this.deps.store.listQueue(task.uid),
        now,
      );
      if (timing.action === "nothing") return { outcome: "nothing" };
      if (timing.action === "wait") {
        const at = now + timing.delayMs;
        await this.deps.tasks.enqueue(
          { uid: task.uid },
          {
            delaySeconds: Math.ceil(timing.delayMs / 1000),
            id: `topics-${taskKey(task.uid)}-w-${Math.floor(at / 10_000)}`,
          },
        );
        return { outcome: "waiting" };
      }
    }
    const builder = await this.deps.builder();
    const result = await builder.build(task.uid);
    if (result.status === "disabled") {
      // Turning Topics off deletes everything; this catches a marker written just after.
      await this.deps.store.deleteAll(task.uid);
    } else if (result.status === "leased") {
      await this.followUp(task.uid, now + LEASED_RETRY_MS, now);
    } else if (result.nextBuildAt !== null) {
      await this.followUp(task.uid, result.nextBuildAt, now);
    }
    return { outcome: "built", result };
  }

  /** Follow-ups get no id: each build schedules at most one, and a reused id could drop it. */
  private async followUp(uid: string, at: number, now: number): Promise<void> {
    await this.deps.tasks.enqueue(
      { uid, immediate: true },
      { delaySeconds: Math.max(1, Math.ceil((at - now) / 1000)) },
    );
  }

  /** Firestore trigger on users/{uid}/topicsMeta/settings. */
  async onSettingsWrite(input: {
    readonly uid: string;
    readonly before: unknown;
    readonly after: unknown;
  }): Promise<SettingsOutcome> {
    const was = enabledIn(input.before);
    const is = enabledIn(input.after);
    this.optIns.delete(input.uid);
    if (was && !is) {
      await this.deps.store.deleteAll(input.uid);
      return "deleted";
    }
    if (!was && is) {
      // Queue markers hold no note text, so they are written even while the switch is off; the
      // first build after it turns on picks them up.
      await this.deps.store.enqueueAllNotes(input.uid);
      if (this.deps.enabled) {
        await this.deps.tasks.enqueue(
          { uid: input.uid, immediate: true },
          { delaySeconds: 0 },
        );
      }
      return "backfilled";
    }
    return "unchanged";
  }

  /** Callable from the web app when Topics mode opens with changes pending, or after a correction. */
  async buildNow(uid: string): Promise<BuildNowOutcome> {
    if (!this.deps.enabled) return "off";
    const now = this.deps.clock();
    if (!(await this.optedIn(uid, now))) return "not-opted-in";
    return this.deps.tasks.enqueue(
      { uid, immediate: true },
      { delaySeconds: 0, id: immediateTaskId(taskKey(uid), now) },
    );
  }
}
