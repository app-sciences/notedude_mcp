import type {
  Passage,
  PassageAnchor,
  TopicAssignment,
  TopicCorrection,
  TopicPage,
} from "@notedude/core";

// Ports for the Topics worker. Spec: docs/specs/004-topics-worker.md.

export type ThinkingLevel = "minimal" | "low" | "medium" | "high";
export type TopicStep = "chunk" | "assign" | "compile";

export interface TopicModelRequest {
  readonly step: TopicStep;
  readonly system: string;
  readonly prompt: string;
  readonly schema: object;
  readonly thinking: ThinkingLevel;
  /** Another model than the default, e.g. the fallback. */
  readonly model?: string;
}

export interface TopicModelResult {
  readonly json: unknown;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly model: string;
}

/**
 * blocked: safety or prompt feedback refused it. truncated: cut off at the token limit.
 * invalid-json: the answer didn't parse. invalid-request: the service rejected this request
 * (for example too large); retrying it unchanged won't help. unavailable: transport errors,
 * rate limits and server errors. misconfigured: permissions, a disabled API, an unknown model or
 * prompt caching left on; no request can succeed until an operator fixes the project.
 */
export type TopicModelErrorKind =
  | "blocked"
  | "truncated"
  | "invalid-json"
  | "invalid-request"
  | "unavailable"
  | "misconfigured";

export class TopicModelError extends Error {
  constructor(
    readonly kind: TopicModelErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "TopicModelError";
  }
}

export interface TopicModel {
  readonly model: string;
  readonly fallbackModel: string;
  readonly provider: string;
  generate(request: TopicModelRequest): Promise<TopicModelResult>;
}

export interface TopicsNote {
  readonly id: string;
  readonly content: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface StoredPassage extends Passage {
  readonly anchor: PassageAnchor;
  /** The model's assignments before corrections, so an undone correction can be replayed. */
  readonly aiTopics: readonly TopicAssignment[];
  readonly topics: readonly TopicAssignment[];
  readonly topicIds: readonly string[];
  readonly archived: boolean;
  readonly needsAssign: boolean;
  readonly builtAt: number;
}

export type TopicStatus = "forming" | "active" | "dismissed" | "merged";

export interface PassageRef {
  readonly id: string;
  readonly noteId: string;
  readonly start: number;
  readonly end: number;
}

export interface StoredTopic {
  readonly id: string;
  readonly title: string;
  readonly titleBy: "ai" | "user";
  readonly description: string;
  readonly status: TopicStatus;
  readonly mergedInto: string | null;
  readonly page: TopicPage | null;
  readonly passageRefs: readonly PassageRef[];
  readonly sourceNoteIds: readonly string[];
  readonly passageCount: number;
  readonly recentSubjects: readonly string[];
  readonly stale: boolean;
  readonly compiledAt: number | null;
  readonly activatedAt: number | null;
  readonly inputHash: string | null;
  readonly model: string | null;
  readonly provider: string | null;
  readonly promptVersion: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface TopicsState {
  readonly lastBuiltAt: number | null;
  readonly buildStatus: "idle" | "building" | "failed" | "paused";
  readonly leaseUntil: number;
  readonly tokensDay: string;
  readonly tokensToday: number;
  readonly pausedUntil: number | null;
  readonly correctionsVersion: string | null;
  readonly pending: number;
}

export function emptyTopicsState(): TopicsState {
  return {
    lastBuiltAt: null,
    buildStatus: "idle",
    leaseUntil: 0,
    tokensDay: "",
    tokensToday: 0,
    pausedUntil: null,
    correctionsVersion: null,
    pending: 0,
  };
}

export interface QueueEntry {
  readonly noteId: string;
  readonly changedAt: number;
}

export interface TopicsWrites {
  readonly putPassages: readonly StoredPassage[];
  readonly deletePassages: readonly string[];
  readonly putTopics: readonly StoredTopic[];
  readonly deleteTopics: readonly string[];
}

export interface TopicsStore {
  settings(uid: string): Promise<{ enabled: boolean }>;
  /** Takes the user's build lease, or returns null while another build holds it. */
  acquireLease(
    uid: string,
    now: number,
    leaseMs: number,
  ): Promise<TopicsState | null>;
  saveState(uid: string, patch: Partial<TopicsState>): Promise<void>;
  listQueue(uid: string): Promise<QueueEntry[]>;
  /** Deletes queue entries whose changedAt is still the one read. */
  clearQueue(uid: string, entries: readonly QueueEntry[]): Promise<void>;
  getNotes(
    uid: string,
    ids: readonly string[],
  ): Promise<Map<string, TopicsNote>>;
  passagesForNote(uid: string, noteId: string): Promise<StoredPassage[]>;
  passagesForTopic(uid: string, topicId: string): Promise<StoredPassage[]>;
  passagesByIds(uid: string, ids: readonly string[]): Promise<StoredPassage[]>;
  passagesNeedingAssign(uid: string, limit: number): Promise<StoredPassage[]>;
  listTopics(uid: string): Promise<StoredTopic[]>;
  listCorrections(uid: string): Promise<TopicCorrection[]>;
  apply(uid: string, writes: TopicsWrites): Promise<void>;
  globalUsage(day: string): Promise<number>;
  addGlobalUsage(day: string, tokens: number): Promise<void>;
  /** Marks a note for the next build (trigger). */
  enqueueNote(uid: string, noteId: string, changedAt: number): Promise<void>;
  /** Marks every note of the user, oldest first by creation (backfill when Topics is turned on). */
  enqueueAllNotes(uid: string): Promise<number>;
  /** Deletes the user's topics, passages, corrections, queue and state; keeps the settings. */
  deleteAll(uid: string): Promise<void>;
}

export interface BuildTask {
  readonly uid: string;
  /** Skip the wait for the user to stop typing (Topics mode opened, a correction, a backfill). */
  readonly immediate?: boolean;
}

export interface TopicsTaskQueue {
  /** Returns "duplicate" when a task with this id was already queued (de-duplication). */
  enqueue(
    task: BuildTask,
    /** Without an id the task is never treated as a duplicate. */
    options: { readonly delaySeconds: number; readonly id?: string },
  ): Promise<"queued" | "duplicate">;
}
