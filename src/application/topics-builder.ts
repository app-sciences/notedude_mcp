import { randomUUID } from "node:crypto";

import {
  TOPIC_PAGE_JSON_SCHEMA,
  applyCorrections,
  buildCorrectionState,
  buildPassages,
  extractTagNames,
  getNoteTitle,
  isArchived,
  isShortNote,
  makeAnchor,
  maskSensitiveNumbers,
  parseTopicPage,
  resolveAnchor,
  resolveTopicId,
  sha256Hex,
  splitBlocks,
  topicInputHash,
  validateChunkGroups,
  validateTopicPage,
  type CorrectionState,
  type TopicAssignment,
  type TopicBlock,
  type TopicCorrection,
  type TopicPage,
} from "@notedude/core";

import {
  ASSIGN_SCHEMA,
  CHUNK_SCHEMA,
  PROMPT_VERSION,
  assignPrompt,
  chunkPrompt,
  compilePrompt,
  firstWords,
  normalizeTitle,
  parseAssignOutput,
  type AssignResult,
  type PromptBlock,
} from "../domain/topics-prompts.js";
import {
  TopicModelError,
  type PassageRef,
  type QueueEntry,
  type StoredPassage,
  type StoredTopic,
  type ThinkingLevel,
  type TopicModel,
  type TopicModelRequest,
  type TopicModelResult,
  type TopicsNote,
  type TopicsState,
  type TopicsStore,
} from "./topics-ports.js";

// One Topics build for one user: notes -> passages -> topic assignments -> compiled pages.
// Spec: docs/specs/004-topics-worker.md (One build). Issue #57.

export const LEASE_MS = 15 * 60_000;
/** Stop starting model calls after this long, well inside the lease and the task deadline. */
export const BUILD_TIME_MS = 7 * 60_000;
export const MAX_NOTES_PER_BUILD = 50;
export const ASSIGN_BATCH = 20;
export const MAX_CHUNK_BLOCKS = 60;
export const CONTEXT_BLOCKS = 2;
export const MAX_ASSIGN_LEFTOVERS = 100;
export const RECENT_SUBJECTS = 3;
export const RETRY_UNAVAILABLE_MS = 5 * 60_000;
/** About 40k tokens: past this a compile uses the newest passages that fit (big-topic path is a follow-up). */
export const MAX_COMPILE_CHARS = 160_000;
/** Forming topics shown in the assign catalog, newest first; a proposal still joins any by title. */
export const MAX_CATALOG_FORMING = 200;

export type BuildLog = (
  event: string,
  data: Record<string, string | number | boolean | null>,
) => void;

export interface TopicsBuilderOptions {
  readonly store: TopicsStore;
  readonly model: TopicModel;
  readonly clock: () => number;
  /** Notes carrying this tag are never sent to the model. */
  readonly excludeTag: string;
  readonly dailyTokensPerUser: number;
  readonly dailyTokensGlobal: number;
  readonly newId?: () => string;
  /** Receives counts only: never note text, passage text or topic titles. */
  readonly log?: BuildLog;
}

export type BuildStatus =
  "built" | "empty" | "disabled" | "leased" | "paused-user" | "paused-global";

export interface BuildResult {
  readonly status: BuildStatus;
  readonly notes: number;
  readonly remaining: number;
  readonly passagesChanged: number;
  readonly topicsCompiled: number;
  readonly topicsStale: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly linesDropped: number;
  /** When the next build should run: soon for leftover work, at the budget reset when paused, null when done. */
  readonly nextBuildAt: number | null;
  /** Why the build stopped calling the model early, if it did. */
  readonly deferred: DeferReason | null;
}

export type DeferReason =
  "budget-user" | "budget-global" | "time" | "unavailable" | "misconfigured";

/** Thrown inside a build when no more model calls may be made now. */
class DeferBuild extends Error {
  constructor(readonly reason: DeferReason) {
    super(`topics build deferred: ${reason}`);
  }
}

interface Group {
  readonly first: number;
  readonly last: number;
  readonly subject: string;
}

interface AssignItem {
  readonly passage: StoredPassage;
  readonly noteTitle: string;
  readonly date: string;
  readonly text: string;
}

interface IncludedPassage {
  readonly passage: StoredPassage;
  readonly note: TopicsNote;
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

const EMPTY_PAGE: TopicPage = { summary: [], sections: [] };

const mask = maskSensitiveNumbers;

function utcDay(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

function nextUtcMidnight(time: number): number {
  const d = new Date(time);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

function isoDate(time: number): string {
  return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : "";
}

function sameAssignments(
  a: readonly TopicAssignment[],
  b: readonly TopicAssignment[],
): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The newest passages whose text fits MAX_COMPILE_CHARS (at least one), still oldest first. */
function newestThatFit(
  included: readonly IncludedPassage[],
): IncludedPassage[] {
  let total = 0;
  let start = included.length;
  while (start > 0) {
    const length = included[start - 1]?.text.length ?? 0;
    if (start < included.length && total + length > MAX_COMPILE_CHARS) break;
    total += length;
    start -= 1;
  }
  return included.slice(start);
}

function isUnavailable(error: unknown): boolean {
  return !(error instanceof TopicModelError) || error.kind === "unavailable";
}

function errorKind(error: unknown): string {
  return error instanceof TopicModelError ? error.kind : "unavailable";
}

export class TopicsBuilder {
  constructor(private readonly options: TopicsBuilderOptions) {}

  async build(uid: string): Promise<BuildResult> {
    const { store, clock } = this.options;
    const settings = await store.settings(uid);
    if (!settings.enabled) return idleResult("disabled");
    const now = clock();
    const state = await store.acquireLease(uid, now, LEASE_MS);
    if (!state) return idleResult("leased");
    const run = new BuildRun(uid, this.options, state, now);
    try {
      return await run.execute();
    } catch (error) {
      await run.fail();
      throw error;
    }
  }
}

function idleResult(
  status: BuildStatus,
  nextBuildAt: number | null = null,
  remaining = 0,
): BuildResult {
  return {
    status,
    notes: 0,
    remaining,
    passagesChanged: 0,
    topicsCompiled: 0,
    topicsStale: 0,
    inputTokens: 0,
    outputTokens: 0,
    linesDropped: 0,
    nextBuildAt,
    deferred: null,
  };
}

class BuildRun {
  private readonly store: TopicsStore;
  private readonly model: TopicModel;
  private readonly newId: () => string;
  private readonly excludeTag: string;
  private readonly day: string;
  private readonly tokensBefore: number;
  private globalBefore = 0;

  private readonly notes = new Map<string, TopicsNote | null>();
  private readonly topicReads = new Map<string, StoredPassage[]>();
  private readonly dirty = new Map<string, StoredPassage>();
  private readonly deleted = new Set<string>();
  private readonly affected = new Set<string>();
  private readonly toAssign = new Map<string, AssignItem>();
  private topics = new Map<string, StoredTopic>();
  private originalTopics = new Map<string, string>();
  private readonly deletedTopics = new Set<string>();
  private corrections: TopicCorrection[] = [];
  private cstate: CorrectionState = buildCorrectionState([]);

  private inputTokens = 0;
  private outputTokens = 0;
  private deferReason: DeferReason | null = null;
  private readonly stats = {
    chunkCalls: 0,
    chunkFallbacks: 0,
    assignCalls: 0,
    assignFailures: 0,
    compileCalls: 0,
    compileRetries: 0,
    fallbacks: 0,
    modelErrors: 0,
    linesDropped: 0,
    topicsCompiled: 0,
    topicsStale: 0,
    topicsCreated: 0,
    passagesLeftOut: 0,
  };

  constructor(
    private readonly uid: string,
    private readonly options: TopicsBuilderOptions,
    private readonly state: TopicsState,
    private readonly now: number,
  ) {
    this.store = options.store;
    this.model = options.model;
    this.newId = options.newId ?? (() => randomUUID().replace(/-/g, ""));
    const tag = options.excludeTag.trim().toLowerCase();
    this.excludeTag = tag === "" || tag.startsWith("#") ? tag : `#${tag}`;
    this.day = utcDay(now);
    this.tokensBefore = state.tokensDay === this.day ? state.tokensToday : 0;
  }

  private get spent(): number {
    return this.inputTokens + this.outputTokens;
  }

  async execute(): Promise<BuildResult> {
    const { dailyTokensPerUser, dailyTokensGlobal } = this.options;
    const resumeAt = nextUtcMidnight(this.now);
    if (this.tokensBefore >= dailyTokensPerUser) {
      await this.store.saveState(this.uid, {
        buildStatus: "paused",
        pausedUntil: resumeAt,
        leaseUntil: 0,
      });
      this.log("paused-user");
      return idleResult("paused-user", resumeAt, this.state.pending);
    }
    this.globalBefore = await this.store.globalUsage(this.day);
    if (this.globalBefore >= dailyTokensGlobal) {
      await this.store.saveState(this.uid, {
        buildStatus: "paused",
        pausedUntil: resumeAt,
        leaseUntil: 0,
      });
      this.log("paused-global");
      return idleResult("paused-global", resumeAt, this.state.pending);
    }

    const queue = (await this.store.listQueue(this.uid)).sort(
      (a, b) =>
        a.changedAt - b.changedAt ||
        (a.noteId < b.noteId ? -1 : a.noteId > b.noteId ? 1 : 0),
    );
    const batch = queue.slice(0, MAX_NOTES_PER_BUILD);
    const [corrections, topics, leftovers] = await Promise.all([
      this.store.listCorrections(this.uid),
      this.store.listTopics(this.uid),
      this.store.passagesNeedingAssign(this.uid, MAX_ASSIGN_LEFTOVERS),
    ]);
    this.corrections = corrections;
    this.cstate = buildCorrectionState(corrections);
    this.topics = new Map(topics.map((t) => [t.id, t]));
    this.originalTopics = new Map(topics.map((t) => [t.id, JSON.stringify(t)]));
    const correctionsChanged =
      this.cstate.version !== this.state.correctionsVersion;
    const staleTopics = topics.some((t) => t.stale && t.status === "active");

    if (
      batch.length === 0 &&
      leftovers.length === 0 &&
      !correctionsChanged &&
      !staleTopics
    ) {
      await this.store.saveState(this.uid, {
        buildStatus: "idle",
        pausedUntil: null,
        leaseUntil: 0,
        pending: 0,
      });
      this.log("empty");
      return idleResult("empty");
    }

    await this.loadNotes(batch.map((e) => e.noteId));
    const processed: QueueEntry[] = [];
    for (const entry of batch) {
      try {
        await this.processNote(entry.noteId);
      } catch (error) {
        if (error instanceof DeferBuild) break;
        throw error;
      }
      processed.push(entry);
    }

    if (correctionsChanged) await this.reapplyCorrections();
    await this.addLeftovers(leftovers);
    await this.assignAll();
    await this.finishTopics();

    const putTopics = [...this.topics.values()]
      .filter((t) => this.originalTopics.get(t.id) !== JSON.stringify(t))
      .map((t) => ({ ...t, updatedAt: this.now }));
    const writes = {
      putPassages: [...this.dirty.values()],
      deletePassages: [...this.deleted],
      putTopics,
      deleteTopics: [...this.deletedTopics],
    };
    if (
      writes.putPassages.length +
        writes.deletePassages.length +
        writes.putTopics.length +
        writes.deleteTopics.length >
      0
    ) {
      await this.store.apply(this.uid, writes);
    }
    if (processed.length > 0) await this.store.clearQueue(this.uid, processed);

    const remaining = queue.length - processed.length;
    const budgetPaused =
      this.deferReason === "budget-user" ||
      this.deferReason === "budget-global";
    await this.store.saveState(this.uid, {
      lastBuiltAt: this.now,
      buildStatus: budgetPaused ? "paused" : "idle",
      pausedUntil: budgetPaused ? resumeAt : null,
      leaseUntil: 0,
      tokensDay: this.day,
      tokensToday: this.tokensBefore + this.spent,
      correctionsVersion: this.cstate.version,
      pending: remaining,
    });
    if (this.spent > 0) await this.store.addGlobalUsage(this.day, this.spent);

    const result: BuildResult = {
      status: "built",
      notes: processed.length,
      remaining,
      passagesChanged: writes.putPassages.length + writes.deletePassages.length,
      topicsCompiled: this.stats.topicsCompiled,
      topicsStale: this.stats.topicsStale,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      linesDropped: this.stats.linesDropped,
      nextBuildAt: this.nextBuildAt(remaining, resumeAt),
      deferred: this.deferReason,
    };
    this.log("built", {
      notes: result.notes,
      remaining,
      passagesPut: writes.putPassages.length,
      passagesDeleted: writes.deletePassages.length,
      topicsPut: putTopics.length,
      topicsDeleted: writes.deleteTopics.length,
    });
    return result;
  }

  /** Records a failed build and releases the lease; never hides the original error. */
  async fail(): Promise<void> {
    try {
      await this.store.saveState(this.uid, {
        buildStatus: "failed",
        leaseUntil: 0,
        tokensDay: this.day,
        tokensToday: this.tokensBefore + this.spent,
      });
      if (this.spent > 0) await this.store.addGlobalUsage(this.day, this.spent);
    } catch {
      // The lease expires on its own.
    }
    this.log("failed");
  }

  private nextBuildAt(remaining: number, resumeAt: number): number | null {
    switch (this.deferReason) {
      case "budget-user":
      case "budget-global":
        return resumeAt;
      case "unavailable":
        return this.now + RETRY_UNAVAILABLE_MS;
      case "time":
        return this.now;
      case "misconfigured":
        // Retrying can't help until an operator fixes the project; the next note write retries.
        return null;
      case null:
        return remaining > 0 ? this.now : null;
    }
  }

  private log(
    outcome: string,
    extra: Record<string, string | number | boolean | null> = {},
  ): void {
    this.options.log?.("topics_build", {
      outcome,
      ...extra,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      deferred: this.deferReason,
      ...this.stats,
    });
  }

  // ------------------------------------------------------------------------------------------
  // Model calls

  private checkCanCall(): void {
    if (this.deferReason) throw new DeferBuild(this.deferReason);
    const { dailyTokensPerUser, dailyTokensGlobal, clock } = this.options;
    let reason: DeferReason | null = null;
    if (this.tokensBefore + this.spent >= dailyTokensPerUser)
      reason = "budget-user";
    else if (this.globalBefore + this.spent >= dailyTokensGlobal)
      reason = "budget-global";
    else if (clock() - this.now >= BUILD_TIME_MS) reason = "time";
    if (reason) {
      this.deferReason = reason;
      throw new DeferBuild(reason);
    }
  }

  private async call(request: TopicModelRequest): Promise<TopicModelResult> {
    this.checkCanCall();
    try {
      const result = await this.model.generate(request);
      this.inputTokens += result.inputTokens;
      this.outputTokens += result.outputTokens;
      return result;
    } catch (error) {
      this.stats.modelErrors += 1;
      if (error instanceof TopicModelError && error.kind === "misconfigured") {
        this.defer("misconfigured");
      }
      throw error;
    }
  }

  private defer(reason: DeferReason): never {
    this.deferReason ??= reason;
    throw new DeferBuild(reason);
  }

  // ------------------------------------------------------------------------------------------
  // Notes and passages

  private async loadNotes(ids: readonly string[]): Promise<void> {
    const missing = [...new Set(ids)].filter((id) => !this.notes.has(id));
    if (missing.length === 0) return;
    const found = await this.store.getNotes(this.uid, missing);
    for (const id of missing) this.notes.set(id, found.get(id) ?? null);
  }

  private excluded(note: TopicsNote): boolean {
    return (
      this.excludeTag !== "" &&
      extractTagNames(note.content).includes(this.excludeTag)
    );
  }

  private putPassage(passage: StoredPassage): void {
    this.dirty.set(passage.id, passage);
    this.deleted.delete(passage.id);
  }

  private removePassage(passage: StoredPassage): void {
    this.deleted.add(passage.id);
    this.dirty.delete(passage.id);
    this.toAssign.delete(passage.id);
    for (const t of passage.topicIds) this.affected.add(t);
  }

  private queueAssign(
    passage: StoredPassage,
    note: TopicsNote,
    text: string,
  ): void {
    this.toAssign.set(passage.id, {
      passage,
      noteTitle: getNoteTitle(note),
      date: isoDate(note.createdAt),
      text,
    });
  }

  private passageText(
    note: TopicsNote,
    passage: StoredPassage,
  ): { text: string; start: number; end: number } | null {
    const resolved = resolveAnchor(note.content, passage.anchor);
    if (!resolved) return null;
    return {
      text: note.content.slice(resolved.start, resolved.end),
      start: resolved.start,
      end: resolved.end,
    };
  }

  private async processNote(noteId: string): Promise<void> {
    const note = this.notes.get(noteId) ?? null;
    const existing = (await this.store.passagesForNote(this.uid, noteId))
      .filter((p) => !this.deleted.has(p.id))
      .map((p) => this.dirty.get(p.id) ?? p);
    if (!note || this.excluded(note)) {
      for (const p of existing) this.removePassage(p);
      return;
    }
    const blocks = splitBlocks(note.content);
    if (blocks.length === 0) {
      for (const p of existing) this.removePassage(p);
      return;
    }
    const archived = isArchived(note);
    // May throw DeferBuild: nothing has been changed for this note yet.
    const groups = await this.planGroups(note, blocks, existing);
    const passages = buildPassages(note.id, note.content, blocks, groups);
    const before = new Map(existing.map((p) => [p.id, p]));
    for (const p of passages) {
      const old = before.get(p.id);
      before.delete(p.id);
      const anchor = makeAnchor(note.content, p.start, p.end);
      if (old && old.textHash === p.textHash) {
        const unchanged =
          old.start === p.start &&
          old.end === p.end &&
          old.archived === archived &&
          old.subject === p.subject &&
          JSON.stringify(old.blockHashes) === JSON.stringify(p.blockHashes);
        const next: StoredPassage = unchanged
          ? old
          : { ...old, ...p, anchor, archived, builtAt: this.now };
        if (!unchanged) {
          this.putPassage(next);
          for (const t of old.topicIds) this.affected.add(t);
        }
        if (next.needsAssign) {
          this.queueAssign(next, note, note.content.slice(p.start, p.end));
        }
        continue;
      }
      const next: StoredPassage = {
        ...p,
        anchor,
        aiTopics: old?.aiTopics ?? [],
        topics: old?.topics ?? [],
        topicIds: old?.topicIds ?? [],
        archived,
        needsAssign: true,
        builtAt: this.now,
      };
      this.putPassage(next);
      for (const t of next.topicIds) this.affected.add(t);
      this.queueAssign(next, note, note.content.slice(p.start, p.end));
    }
    for (const old of before.values()) this.removePassage(old);
  }

  /** Keeps passages in the unchanged leading and trailing blocks; sends only the rest to chunk. */
  private async planGroups(
    note: TopicsNote,
    blocks: readonly TopicBlock[],
    existing: readonly StoredPassage[],
  ): Promise<Group[]> {
    const lastBlock = blocks.length - 1;
    if (isShortNote(note.content, blocks)) {
      return [
        {
          first: 0,
          last: lastBlock,
          subject: firstWords(blocks[0]?.text ?? ""),
        },
      ];
    }
    const old = [...existing].sort((a, b) => a.start - b.start);
    const oldHashes = old.flatMap((p) => p.blockHashes);
    const newHashes = blocks.map((b) => b.hash);
    let prefix = 0;
    while (
      prefix < oldHashes.length &&
      prefix < newHashes.length &&
      oldHashes[prefix] === newHashes[prefix]
    ) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < oldHashes.length - prefix &&
      suffix < newHashes.length - prefix &&
      oldHashes[oldHashes.length - 1 - suffix] ===
        newHashes[newHashes.length - 1 - suffix]
    ) {
      suffix += 1;
    }
    const shift = newHashes.length - oldHashes.length;
    const head: Group[] = [];
    const tail: Group[] = [];
    let cursor = 0;
    for (const p of old) {
      if (p.blockHashes.length === 0) continue;
      const first = cursor;
      const last = cursor + p.blockHashes.length - 1;
      cursor = last + 1;
      if (last < prefix) head.push({ first, last, subject: p.subject });
      else if (first >= oldHashes.length - suffix) {
        tail.push({
          first: first + shift,
          last: last + shift,
          subject: p.subject,
        });
      }
    }
    const winFirst = head.length > 0 ? (head.at(-1)?.last ?? -1) + 1 : 0;
    const winLast = tail.length > 0 ? (tail[0]?.first ?? 0) - 1 : lastBlock;
    const middle: Group[] = [];
    for (let s = winFirst; s <= winLast; s += MAX_CHUNK_BLOCKS) {
      const e = Math.min(winLast, s + MAX_CHUNK_BLOCKS - 1);
      if (s === e) {
        middle.push({
          first: s,
          last: e,
          subject: firstWords(blocks[s]?.text ?? ""),
        });
      } else {
        middle.push(...(await this.chunk(note, blocks, s, e)));
      }
    }
    return [...head, ...middle, ...tail];
  }

  private async chunk(
    note: TopicsNote,
    blocks: readonly TopicBlock[],
    first: number,
    last: number,
  ): Promise<Group[]> {
    const toPrompt = (b: TopicBlock, context: boolean): PromptBlock => ({
      index: b.index,
      text: mask(b.text),
      context,
    });
    const promptBlocks = [
      ...blocks
        .slice(Math.max(0, first - CONTEXT_BLOCKS), first)
        .map((b) => toPrompt(b, true)),
      ...blocks.slice(first, last + 1).map((b) => toPrompt(b, false)),
      ...blocks
        .slice(last + 1, last + 1 + CONTEXT_BLOCKS)
        .map((b) => toPrompt(b, true)),
    ];
    const { system, prompt } = chunkPrompt({
      noteTitle: mask(getNoteTitle(note)),
      blocks: promptBlocks,
    });
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        this.stats.chunkCalls += 1;
        const result = await this.call({
          step: "chunk",
          system,
          prompt,
          schema: CHUNK_SCHEMA,
          thinking: "minimal",
        });
        lastError = null;
        const check = validateChunkGroups(
          (result.json as { groups?: unknown } | null)?.groups,
          { first, last },
        );
        if (check.ok) return check.groups;
      } catch (error) {
        if (error instanceof DeferBuild) throw error;
        lastError = error;
      }
    }
    // A model that can't be reached shouldn't leave a note cut into one passage per block.
    if (lastError !== null && isUnavailable(lastError))
      this.defer("unavailable");
    this.stats.chunkFallbacks += 1;
    return blocks.slice(first, last + 1).map((b) => ({
      first: b.index,
      last: b.index,
      subject: firstWords(b.text),
    }));
  }

  // ------------------------------------------------------------------------------------------
  // Corrections

  private async storedPassagesForTopic(
    topicId: string,
  ): Promise<StoredPassage[]> {
    let found = this.topicReads.get(topicId);
    if (!found) {
      found = await this.store.passagesForTopic(this.uid, topicId);
      this.topicReads.set(topicId, found);
    }
    return found;
  }

  /** Re-derives assignments in code for the passages and topics that corrections touch. */
  private async reapplyCorrections(): Promise<void> {
    const passageIds = new Set<string>();
    const topicIds = new Set<string>();
    for (const c of this.corrections) {
      if (c.kind === "move" || c.kind === "remove") passageIds.add(c.passageId);
      if (c.kind === "merge" || c.kind === "dismiss") {
        topicIds.add(c.topicId);
        // After an undo, the passages the topic had are found through its frozen references.
        for (const ref of this.topics.get(c.topicId)?.passageRefs ?? []) {
          passageIds.add(ref.id);
        }
      }
      if (c.kind === "merge") topicIds.add(c.toTopicId);
    }
    const found = new Map<string, StoredPassage>();
    for (const p of await this.store.passagesByIds(this.uid, [...passageIds])) {
      found.set(p.id, p);
    }
    for (const topicId of topicIds) {
      for (const p of await this.storedPassagesForTopic(topicId))
        found.set(p.id, p);
    }
    const orphans: StoredPassage[] = [];
    for (const stored of found.values()) {
      if (this.deleted.has(stored.id) || this.toAssign.has(stored.id)) continue;
      const p = this.dirty.get(stored.id) ?? stored;
      const topics = applyCorrections(p.id, p.aiTopics, this.cstate);
      // Assign again only a passage that corrections just emptied, so this can't repeat.
      const orphaned = topics.length === 0 && p.topics.length > 0;
      if (sameAssignments(topics, p.topics) && !orphaned) continue;
      const next: StoredPassage = {
        ...p,
        topics,
        topicIds: topics.map((t) => t.topicId),
        needsAssign: p.needsAssign || orphaned,
      };
      this.putPassage(next);
      for (const t of p.topicIds) this.affected.add(t);
      for (const t of next.topicIds) this.affected.add(t);
      if (orphaned) orphans.push(next);
    }
    await this.loadNotes(orphans.map((p) => p.noteId));
    for (const p of orphans) {
      const note = this.notes.get(p.noteId);
      if (!note || this.excluded(note)) continue;
      const slice = this.passageText(note, p);
      if (slice) this.queueAssign(p, note, slice.text);
    }

    for (const t of [...this.topics.values()]) {
      let next = t;
      const locked = this.cstate.lockedTitles.get(t.id);
      if (locked !== undefined) {
        if (next.title !== locked || next.titleBy !== "user") {
          next = { ...next, title: locked, titleBy: "user" };
        }
      } else if (next.titleBy === "user") {
        next = { ...next, titleBy: "ai" };
      }
      const target = resolveTopicId(t.id, this.cstate.aliases);
      if (target !== t.id) {
        if (next.status !== "merged" || next.mergedInto !== target) {
          next = { ...next, status: "merged", mergedInto: target };
          this.affected.add(target);
        }
      } else if (this.cstate.dismissed.has(t.id)) {
        if (next.status !== "dismissed")
          next = { ...next, status: "dismissed" };
      } else if (next.status === "merged" || next.status === "dismissed") {
        next = { ...next, status: "forming", mergedInto: null };
      }
      if (next !== t) {
        this.topics.set(t.id, next);
        this.affected.add(t.id);
      }
    }
  }

  private async addLeftovers(
    leftovers: readonly StoredPassage[],
  ): Promise<void> {
    const pending = leftovers.filter(
      (p) =>
        !this.deleted.has(p.id) &&
        !this.dirty.has(p.id) &&
        !this.toAssign.has(p.id),
    );
    await this.loadNotes(pending.map((p) => p.noteId));
    for (const p of pending) {
      const note = this.notes.get(p.noteId);
      if (!note || this.excluded(note)) {
        this.removePassage(p);
        continue;
      }
      // A passage that no longer resolves is rebuilt when its note's queue entry is processed.
      const slice = this.passageText(note, p);
      if (slice) this.queueAssign(p, note, slice.text);
    }
  }

  // ------------------------------------------------------------------------------------------
  // Assign

  private async assignAll(): Promise<void> {
    const items = [...this.toAssign.values()];
    for (let i = 0; i < items.length; i += ASSIGN_BATCH) {
      try {
        await this.assignBatch(items.slice(i, i + ASSIGN_BATCH));
      } catch (error) {
        if (error instanceof DeferBuild) return;
        throw error;
      }
    }
  }

  private dismissedTitles(): string[] {
    const titles = new Map<string, string>();
    for (const title of this.cstate.dismissedTitles) {
      titles.set(normalizeTitle(title), title);
    }
    for (const t of this.topics.values()) {
      if (t.status === "dismissed")
        titles.set(normalizeTitle(t.title), t.title);
    }
    return [...titles.values()];
  }

  private async assignBatch(batch: readonly AssignItem[]): Promise<void> {
    const all = [...this.topics.values()];
    const catalog = [
      ...all.filter((t) => t.status === "active"),
      ...all
        .filter((t) => t.status === "forming")
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, MAX_CATALOG_FORMING),
    ];
    const catalogIds = new Set(catalog.map((t) => t.id));
    const dismissed = this.dismissedTitles();
    const { system, prompt } = assignPrompt({
      catalog: catalog.map((t) => ({
        id: t.id,
        title: mask(t.title),
        description: mask(t.description),
        recentSubjects: t.recentSubjects.map(mask),
      })),
      dismissedTitles: dismissed.map(mask),
      passages: batch.map((item) => ({
        id: item.passage.id,
        subject: mask(item.passage.subject),
        noteTitle: mask(item.noteTitle),
        date: item.date,
        text: mask(item.text),
      })),
    });
    const ids = batch.map((item) => item.passage.id);
    let results: Map<string, AssignResult> | null = null;
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 2 && !results; attempt++) {
      try {
        this.stats.assignCalls += 1;
        const result = await this.call({
          step: "assign",
          system,
          prompt,
          schema: ASSIGN_SCHEMA,
          thinking: "minimal",
        });
        lastError = null;
        const parsed = parseAssignOutput(result.json, ids, catalogIds);
        if (parsed.ok) results = parsed.results;
      } catch (error) {
        if (error instanceof DeferBuild) throw error;
        lastError = error;
      }
    }
    if (!results) {
      // The passages keep needsAssign and are picked up by the next build.
      this.stats.assignFailures += 1;
      if (lastError !== null && isUnavailable(lastError))
        this.defer("unavailable");
      return;
    }

    const titleIndex = new Map<string, string>();
    for (const t of this.topics.values()) {
      if (t.status !== "dismissed")
        titleIndex.set(normalizeTitle(t.title), t.id);
    }
    const dismissedNorm = new Set(dismissed.map(normalizeTitle));
    for (const item of batch) {
      const result = results.get(item.passage.id);
      if (!result) continue;
      let ai: TopicAssignment[] = result.topics.map((t) => ({
        topicId: t.topicId,
        primary: t.primary,
        confidence: t.confidence,
        by: "ai",
      }));
      if (ai.length === 0 && result.proposed) {
        const topicId = this.topicForProposal(
          result.proposed,
          titleIndex,
          dismissedNorm,
        );
        if (topicId) {
          ai = [
            {
              topicId,
              primary: true,
              confidence: result.proposed.confidence,
              by: "ai",
            },
          ];
        }
      }
      const prev = this.dirty.get(item.passage.id) ?? item.passage;
      // Corrections hide topics but don't erase them: keep earlier assignments that a dismissal or
      // removal hides, so undoing the correction brings them back.
      const aiTopics = [...ai, ...this.hiddenAssignments(prev, ai)];
      const topics = applyCorrections(prev.id, aiTopics, this.cstate);
      const next: StoredPassage = {
        ...prev,
        aiTopics,
        topics,
        topicIds: topics.map((t) => t.topicId),
        needsAssign: false,
      };
      this.putPassage(next);
      this.toAssign.delete(prev.id);
      for (const t of prev.topicIds) this.affected.add(t);
      for (const t of next.topicIds) {
        this.affected.add(t);
        this.addRecentSubject(t, next.subject);
      }
    }
  }

  private hiddenAssignments(
    passage: StoredPassage,
    chosen: readonly TopicAssignment[],
  ): TopicAssignment[] {
    const { aliases, dismissed, blocked } = this.cstate;
    const resolve = (id: string) => resolveTopicId(id, aliases);
    const chosenIds = new Set(chosen.map((a) => resolve(a.topicId)));
    const blockedHere = new Set(
      [...(blocked.get(passage.id) ?? [])].map(resolve),
    );
    return passage.aiTopics
      .filter((a) => {
        const topicId = resolve(a.topicId);
        return (
          !chosenIds.has(topicId) &&
          (dismissed.has(topicId) || blockedHere.has(topicId))
        );
      })
      .map((a) => ({ ...a, primary: false }));
  }

  private topicForProposal(
    proposed: NonNullable<AssignResult["proposed"]>,
    titleIndex: Map<string, string>,
    dismissedNorm: ReadonlySet<string>,
  ): string | null {
    const norm = normalizeTitle(proposed.title);
    if (norm === "" || dismissedNorm.has(norm)) return null;
    const existing = titleIndex.get(norm);
    if (existing !== undefined) {
      const target = resolveTopicId(existing, this.cstate.aliases);
      const topic = this.topics.get(target);
      return topic && topic.status !== "dismissed" ? target : null;
    }
    const id = this.newId();
    this.topics.set(
      id,
      this.newTopic(id, proposed.title, "ai", proposed.description, "forming"),
    );
    titleIndex.set(norm, id);
    this.affected.add(id);
    this.stats.topicsCreated += 1;
    return id;
  }

  private newTopic(
    id: string,
    title: string,
    titleBy: StoredTopic["titleBy"],
    description: string,
    status: StoredTopic["status"],
  ): StoredTopic {
    return {
      id,
      title,
      titleBy,
      description,
      status,
      mergedInto: null,
      page: null,
      passageRefs: [],
      sourceNoteIds: [],
      passageCount: 0,
      recentSubjects: [],
      stale: false,
      compiledAt: null,
      activatedAt: status === "active" ? this.now : null,
      inputHash: null,
      model: null,
      provider: null,
      promptVersion: null,
      createdAt: this.now,
      updatedAt: this.now,
    };
  }

  private addRecentSubject(topicId: string, subject: string): void {
    const topic = this.topics.get(topicId);
    if (!topic || subject === "") return;
    const recentSubjects = [
      subject,
      ...topic.recentSubjects.filter((s) => s !== subject),
    ].slice(0, RECENT_SUBJECTS);
    this.topics.set(topicId, { ...topic, recentSubjects });
  }

  // ------------------------------------------------------------------------------------------
  // Promote and compile

  private async currentPassagesForTopic(
    topicId: string,
  ): Promise<StoredPassage[]> {
    const out = new Map<string, StoredPassage>();
    for (const p of await this.storedPassagesForTopic(topicId)) {
      if (!this.deleted.has(p.id)) out.set(p.id, this.dirty.get(p.id) ?? p);
    }
    for (const p of this.dirty.values()) out.set(p.id, p);
    return [...out.values()].filter((p) => p.topicIds.includes(topicId));
  }

  private async finishTopics(): Promise<void> {
    const ids = new Set(this.affected);
    for (const t of this.topics.values()) {
      if (t.stale && t.status === "active") ids.add(t.id);
    }
    const live = new Map<string, StoredPassage[]>();
    for (const id of ids) live.set(id, await this.currentPassagesForTopic(id));
    await this.loadNotes([...live.values()].flat().map((p) => p.noteId));
    for (const [id, passages] of live) await this.finishTopic(id, passages);
  }

  private includedPassages(
    passages: readonly StoredPassage[],
  ): IncludedPassage[] {
    const out: IncludedPassage[] = [];
    for (const passage of passages) {
      if (passage.archived) continue;
      const note = this.notes.get(passage.noteId);
      // A note excluded since its passages were built is never sent, even before its queue entry runs.
      if (!note || this.excluded(note)) continue;
      const slice = this.passageText(note, passage);
      if (slice) out.push({ passage, note, ...slice });
    }
    return out.sort(
      (a, b) =>
        a.note.createdAt - b.note.createdAt ||
        (a.note.id < b.note.id ? -1 : a.note.id > b.note.id ? 1 : 0) ||
        a.start - b.start,
    );
  }

  private correctionLines(
    topicId: string,
    includedIds: ReadonlySet<string>,
  ): string[] {
    const lines: string[] = [];
    for (const c of this.corrections) {
      if (c.undoneAt !== undefined && c.undoneAt !== null) continue;
      if (
        c.kind === "move" &&
        c.toTopicId === topicId &&
        includedIds.has(c.passageId)
      ) {
        lines.push(`The user moved passage ${c.passageId} into this topic.`);
      } else if (
        c.kind === "merge" &&
        resolveTopicId(c.toTopicId, this.cstate.aliases) === topicId
      ) {
        lines.push("The user merged another topic into this one.");
      } else if (c.kind === "rename" && c.topicId === topicId) {
        lines.push("The user chose this topic's title.");
      }
    }
    return [...new Set(lines)];
  }

  private async finishTopic(
    id: string,
    passages: readonly StoredPassage[],
  ): Promise<void> {
    let topic = this.topics.get(id);
    if (!topic) {
      // Only a correction can point at a topic the worker doesn't know: show it under the user's title.
      if (passages.length === 0) return;
      topic = this.newTopic(
        id,
        this.cstate.lockedTitles.get(id) ?? "Untitled topic",
        "user",
        "",
        "active",
      );
      this.stats.topicsCreated += 1;
    }
    if (topic.status === "dismissed" || topic.status === "merged") return;
    if (passages.length === 0) {
      if (topic.titleBy === "ai") {
        this.topics.delete(id);
        if (this.originalTopics.has(id)) this.deletedTopics.add(id);
        return;
      }
      this.topics.set(id, {
        ...topic,
        page: EMPTY_PAGE,
        passageRefs: [],
        sourceNoteIds: [],
        passageCount: 0,
        stale: false,
        inputHash: null,
      });
      return;
    }

    const included = this.includedPassages(passages);
    const passageRefs: PassageRef[] = included.map((i) => ({
      id: i.passage.id,
      noteId: i.passage.noteId,
      start: i.start,
      end: i.end,
    }));
    const sourceNoteIds = [...new Set(included.map((i) => i.passage.noteId))];
    topic = {
      ...topic,
      passageRefs,
      sourceNoteIds,
      passageCount: included.length,
    };
    if (
      topic.status === "forming" &&
      included.length >= 2 &&
      sourceNoteIds.length >= 2
    ) {
      topic = { ...topic, status: "active", activatedAt: this.now };
    }
    this.topics.set(id, topic);
    if (topic.status !== "active" || included.length === 0) return;

    const compiling = newestThatFit(included);
    this.stats.passagesLeftOut += included.length - compiling.length;
    const includedIds = new Set(compiling.map((i) => i.passage.id));
    const corrections = this.correctionLines(id, includedIds);
    const inputHash = topicInputHash({
      topicId: id,
      title: topic.title,
      passages: compiling.map((i) => ({
        id: i.passage.id,
        textHash: i.passage.textHash,
      })),
      correctionsVersion: sha256Hex(corrections.join("\n")),
      promptVersion: PROMPT_VERSION,
      model: this.model.model,
    });
    if (inputHash === topic.inputHash && !topic.stale) return;

    const compiled = this.deferReason
      ? null
      : await this.compile(topic, compiling, corrections);
    if (compiled) {
      this.stats.topicsCompiled += 1;
      this.stats.linesDropped += compiled.dropped;
      this.topics.set(id, {
        ...topic,
        page: compiled.page,
        inputHash,
        compiledAt: this.now,
        model: compiled.model,
        provider: this.model.provider,
        promptVersion: PROMPT_VERSION,
        stale: false,
      });
    } else {
      // The previous page stays, marked stale; the next build tries again.
      this.stats.topicsStale += 1;
      this.topics.set(id, { ...topic, stale: true });
    }
  }

  /** Main model at low, then medium thinking, then the fallback model; the first clean page wins. */
  private async compile(
    topic: StoredTopic,
    included: readonly IncludedPassage[],
    corrections: readonly string[],
  ): Promise<{ page: TopicPage; dropped: number; model: string } | null> {
    const { system, prompt } = compilePrompt({
      title: mask(topic.title),
      description: mask(topic.description),
      passages: included.map((i) => ({
        id: i.passage.id,
        noteTitle: mask(getNoteTitle(i.note)),
        date: isoDate(i.note.createdAt),
        text: mask(i.text),
      })),
      previousPage: topic.page,
      corrections,
    });
    // Checked against the unmasked text: a masked number can't be copied, so it can't pass either.
    const sources = new Map(included.map((i) => [i.passage.id, i.text]));
    const attempts: { thinking: ThinkingLevel; model?: string }[] = [
      { thinking: "low" },
      { thinking: "medium" },
      { thinking: "low", model: this.model.fallbackModel },
    ];
    for (let i = 0; i < attempts.length; i++) {
      const attempt = attempts[i];
      if (!attempt) break;
      if (i > 0) this.stats.compileRetries += 1;
      if (attempt.model !== undefined) this.stats.fallbacks += 1;
      try {
        this.stats.compileCalls += 1;
        const result = await this.call({
          step: "compile",
          system,
          prompt,
          schema: TOPIC_PAGE_JSON_SCHEMA,
          thinking: attempt.thinking,
          ...(attempt.model !== undefined ? { model: attempt.model } : {}),
        });
        const parsed = parseTopicPage(result.json);
        if (!parsed.ok) continue;
        const check = validateTopicPage(parsed.page, sources);
        if (check.needsRetry) continue;
        return {
          page: check.page,
          dropped: check.dropped.length,
          model: result.model,
        };
      } catch (error) {
        if (error instanceof DeferBuild) return null;
        const kind = errorKind(error);
        // The main model is down or refuses: go straight to the fallback model.
        if (
          (kind === "unavailable" || kind === "blocked") &&
          i < attempts.length - 1
        ) {
          i = attempts.length - 2;
        }
      }
    }
    return null;
  }
}
