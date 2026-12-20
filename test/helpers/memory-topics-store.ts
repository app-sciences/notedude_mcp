import type { TopicCorrection } from "@notedude/core";

import type {
  QueueEntry,
  StoredPassage,
  StoredTopic,
  TopicsNote,
  TopicsState,
  TopicsStore,
  TopicsWrites,
} from "../../src/application/topics-ports.js";
import { emptyTopicsState } from "../../src/application/topics-ports.js";

/** In-memory TopicsStore for builder tests: one user's data, plain maps. */
export class MemoryTopicsStore implements TopicsStore {
  enabled = true;
  notes = new Map<string, TopicsNote>();
  queue = new Map<string, number>();
  passages = new Map<string, StoredPassage>();
  topics = new Map<string, StoredTopic>();
  corrections: TopicCorrection[] = [];
  state: TopicsState = emptyTopicsState();
  global = new Map<string, number>();
  applied: TopicsWrites[] = [];
  deletedAll = false;
  failApply = false;

  setNote(
    id: string,
    content: string,
    createdAt = 1_000,
    updatedAt = createdAt,
  ): void {
    this.notes.set(id, { id, content, createdAt, updatedAt });
  }
  enqueue(noteId: string, changedAt: number): void {
    this.queue.set(noteId, changedAt);
  }

  async settings() {
    return { enabled: this.enabled };
  }
  async acquireLease(_uid: string, now: number, leaseMs: number) {
    if (this.state.leaseUntil > now) return null;
    this.state = {
      ...this.state,
      leaseUntil: now + leaseMs,
      buildStatus: "building",
    };
    return { ...this.state };
  }
  async saveState(_uid: string, patch: Partial<TopicsState>) {
    this.state = { ...this.state, ...patch };
  }
  async listQueue() {
    return [...this.queue].map(([noteId, changedAt]) => ({
      noteId,
      changedAt,
    }));
  }
  async clearQueue(_uid: string, entries: readonly QueueEntry[]) {
    for (const e of entries)
      if (this.queue.get(e.noteId) === e.changedAt) this.queue.delete(e.noteId);
  }
  async getNotes(_uid: string, ids: readonly string[]) {
    const out = new Map<string, TopicsNote>();
    for (const id of ids) {
      const note = this.notes.get(id);
      if (note) out.set(id, note);
    }
    return out;
  }
  async passagesForNote(_uid: string, noteId: string) {
    return [...this.passages.values()].filter((p) => p.noteId === noteId);
  }
  async passagesForTopic(_uid: string, topicId: string) {
    return [...this.passages.values()].filter((p) =>
      p.topicIds.includes(topicId),
    );
  }
  async passagesByIds(_uid: string, ids: readonly string[]) {
    return ids
      .map((id) => this.passages.get(id))
      .filter((p): p is StoredPassage => p !== undefined);
  }
  async passagesNeedingAssign(_uid: string, limit: number) {
    return [...this.passages.values()]
      .filter((p) => p.needsAssign)
      .slice(0, limit);
  }
  async listTopics() {
    return [...this.topics.values()];
  }
  async listCorrections() {
    return [...this.corrections];
  }
  async apply(_uid: string, writes: TopicsWrites) {
    if (this.failApply) throw new Error("store down");
    this.applied.push(writes);
    for (const id of writes.deletePassages) this.passages.delete(id);
    for (const p of writes.putPassages) this.passages.set(p.id, p);
    for (const id of writes.deleteTopics) this.topics.delete(id);
    for (const t of writes.putTopics) this.topics.set(t.id, t);
  }
  async globalUsage(day: string) {
    return this.global.get(day) ?? 0;
  }
  async addGlobalUsage(day: string, tokens: number) {
    this.global.set(day, (this.global.get(day) ?? 0) + tokens);
  }
  async enqueueNote(_uid: string, noteId: string, changedAt: number) {
    this.queue.set(noteId, changedAt);
  }
  async enqueueAllNotes() {
    for (const note of this.notes.values())
      this.queue.set(note.id, note.createdAt);
    return this.notes.size;
  }
  async deleteAll() {
    this.deletedAll = true;
    this.passages.clear();
    this.topics.clear();
    this.queue.clear();
    this.corrections = [];
    this.state = emptyTopicsState();
  }
}
