import {
  Timestamp,
  type DocumentData,
  type DocumentReference,
  type Firestore,
} from "firebase-admin/firestore";
import type {
  PassageAnchor,
  TopicAssignment,
  TopicCorrection,
  TopicPage,
} from "@notedude/core";

import {
  emptyTopicsState,
  type PassageRef,
  type QueueEntry,
  type StoredPassage,
  type StoredTopic,
  type TopicsNote,
  type TopicsState,
  type TopicsStore,
  type TopicsWrites,
} from "../application/topics-ports.js";

// Topics data under users/{uid}: topics, passages, topicCorrections, topicsQueue, topicsMeta.
// Spec: docs/specs/004-topics-worker.md (Data written); the web app's firestore.rules make all of
// it read-only to the owner except topicCorrections and topicsMeta/settings.

const BATCH_OPS = 400;
const GET_ALL_CHUNK = 100;
const TOPIC_COLLECTIONS = [
  "topics",
  "passages",
  "topicCorrections",
  "topicsQueue",
] as const;
const USAGE_COLLECTION = "system/topicsUsage/days";

function millis(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Timestamp) return value.toMillis();
  if (value instanceof Date) return value.getTime();
  return 0;
}

function optionalMillis(value: unknown): number | null {
  return value === null || value === undefined ? null : millis(value);
}

const str = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;
const num = (value: unknown, fallback = 0): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;
const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];

function assignments(value: unknown): TopicAssignment[] {
  if (!Array.isArray(value)) return [];
  const out: TopicAssignment[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== "object" || item === null) continue;
    const a = item as Record<string, unknown>;
    if (typeof a.topicId !== "string") continue;
    out.push({
      topicId: a.topicId,
      primary: a.primary === true,
      confidence: num(a.confidence),
      by: a.by === "user" ? "user" : "ai",
    });
  }
  return out;
}

function anchorOf(
  value: unknown,
  start: number,
  end: number,
  textHash: string,
): PassageAnchor {
  const a =
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};
  return {
    start: num(a.start, start),
    end: num(a.end, end),
    textHash: str(a.textHash, textHash),
    head: str(a.head),
    tail: str(a.tail),
    prefix: str(a.prefix),
    suffix: str(a.suffix),
  };
}

export function passageFromData(id: string, data: DocumentData): StoredPassage {
  const start = num(data.start);
  const end = num(data.end);
  const textHash = str(data.textHash);
  const topics = assignments(data.topics);
  return {
    id,
    noteId: str(data.noteId),
    start,
    end,
    blockHashes: strings(data.blockHashes),
    textHash,
    subject: str(data.subject),
    anchor: anchorOf(data.anchor, start, end, textHash),
    aiTopics: assignments(data.aiTopics),
    topics,
    topicIds: Array.isArray(data.topicIds)
      ? strings(data.topicIds)
      : topics.map((t) => t.topicId),
    archived: data.archived === true,
    needsAssign: data.needsAssign === true,
    builtAt: millis(data.builtAt),
  };
}

function passageRefs(value: unknown): PassageRef[] {
  if (!Array.isArray(value)) return [];
  const out: PassageRef[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== "object" || item === null) continue;
    const r = item as Record<string, unknown>;
    if (typeof r.id !== "string" || typeof r.noteId !== "string") continue;
    out.push({
      id: r.id,
      noteId: r.noteId,
      start: num(r.start),
      end: num(r.end),
    });
  }
  return out;
}

const STATUSES = new Set<StoredTopic["status"]>([
  "forming",
  "active",
  "dismissed",
  "merged",
]);

export function topicFromData(id: string, data: DocumentData): StoredTopic {
  const status = STATUSES.has(data.status as StoredTopic["status"])
    ? (data.status as StoredTopic["status"])
    : "forming";
  const page =
    typeof data.page === "object" && data.page !== null
      ? (data.page as TopicPage)
      : null;
  return {
    id,
    title: str(data.title),
    titleBy: data.titleBy === "user" ? "user" : "ai",
    description: str(data.description),
    status,
    mergedInto: typeof data.mergedInto === "string" ? data.mergedInto : null,
    page,
    passageRefs: passageRefs(data.passageRefs),
    sourceNoteIds: strings(data.sourceNoteIds),
    passageCount: num(data.passageCount),
    recentSubjects: strings(data.recentSubjects),
    stale: data.stale === true,
    compiledAt: optionalMillis(data.compiledAt),
    activatedAt: optionalMillis(data.activatedAt),
    inputHash: typeof data.inputHash === "string" ? data.inputHash : null,
    model: typeof data.model === "string" ? data.model : null,
    provider: typeof data.provider === "string" ? data.provider : null,
    promptVersion:
      typeof data.promptVersion === "string" ? data.promptVersion : null,
    createdAt: millis(data.createdAt),
    updatedAt: millis(data.updatedAt),
  };
}

/** Reads a correction the web app wrote; anything malformed is ignored rather than guessed at. */
export function correctionFromData(
  id: string,
  data: DocumentData,
): TopicCorrection | null {
  const base = {
    id,
    by: data.by === "ai" ? ("ai" as const) : ("user" as const),
    createdAt: millis(data.createdAt),
    undoneAt: optionalMillis(data.undoneAt),
  };
  const s = (key: string): string | null =>
    typeof data[key] === "string" && data[key] !== "" ? data[key] : null;
  switch (data.kind) {
    case "move": {
      const passageId = s("passageId");
      const fromTopicId = s("fromTopicId");
      const toTopicId = s("toTopicId");
      return passageId && fromTopicId && toTopicId
        ? { ...base, kind: "move", passageId, fromTopicId, toTopicId }
        : null;
    }
    case "remove": {
      const passageId = s("passageId");
      const topicId = s("topicId");
      return passageId && topicId
        ? { ...base, kind: "remove", passageId, topicId }
        : null;
    }
    case "merge": {
      const topicId = s("topicId");
      const toTopicId = s("toTopicId");
      return topicId && toTopicId
        ? { ...base, kind: "merge", topicId, toTopicId }
        : null;
    }
    case "rename": {
      const topicId = s("topicId");
      const title = s("title");
      return topicId && title
        ? { ...base, kind: "rename", topicId, title }
        : null;
    }
    case "dismiss": {
      const topicId = s("topicId");
      const title = s("title");
      if (!topicId) return null;
      return title
        ? { ...base, kind: "dismiss", topicId, title }
        : { ...base, kind: "dismiss", topicId };
    }
    default:
      return null;
  }
}

export function stateFromData(data: DocumentData | undefined): TopicsState {
  const empty = emptyTopicsState();
  if (!data) return empty;
  const statuses = new Set(["idle", "building", "failed", "paused"]);
  return {
    lastBuiltAt: optionalMillis(data.lastBuiltAt),
    buildStatus: statuses.has(data.buildStatus as string)
      ? (data.buildStatus as TopicsState["buildStatus"])
      : empty.buildStatus,
    leaseUntil: millis(data.leaseUntil),
    tokensDay: str(data.tokensDay),
    tokensToday: num(data.tokensToday),
    pausedUntil: optionalMillis(data.pausedUntil),
    correctionsVersion:
      typeof data.correctionsVersion === "string"
        ? data.correctionsVersion
        : null,
    pending: num(data.pending),
  };
}

function withoutId(value: { readonly id: string }): DocumentData {
  const data: DocumentData = { ...value };
  delete data.id;
  return data;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size)
    out.push(items.slice(i, i + size));
  return out;
}

export class FirestoreTopicsStore implements TopicsStore {
  constructor(private readonly firestore: Firestore) {}

  private path(uid: string, collection: string): string {
    if (uid === "" || uid.includes("/")) {
      throw new Error("A valid NoteDude user id is required.");
    }
    return `users/${uid}/${collection}`;
  }

  private col(uid: string, collection: string) {
    return this.firestore.collection(this.path(uid, collection));
  }

  private stateRef(uid: string): DocumentReference {
    return this.col(uid, "topicsMeta").doc("state");
  }

  private async getAll(refs: DocumentReference[]) {
    const out = [];
    for (const part of chunks(refs, GET_ALL_CHUNK)) {
      if (part.length > 0) out.push(...(await this.firestore.getAll(...part)));
    }
    return out;
  }

  async settings(uid: string): Promise<{ enabled: boolean }> {
    const snapshot = await this.col(uid, "topicsMeta").doc("settings").get();
    return { enabled: snapshot.data()?.enabled === true };
  }

  async acquireLease(
    uid: string,
    now: number,
    leaseMs: number,
  ): Promise<TopicsState | null> {
    const ref = this.stateRef(uid);
    return this.firestore.runTransaction(async (transaction) => {
      const state = stateFromData((await transaction.get(ref)).data());
      if (state.leaseUntil > now) return null;
      const taken: TopicsState = {
        ...state,
        leaseUntil: now + leaseMs,
        buildStatus: "building",
      };
      transaction.set(
        ref,
        { leaseUntil: taken.leaseUntil, buildStatus: taken.buildStatus },
        { merge: true },
      );
      return taken;
    });
  }

  async saveState(uid: string, patch: Partial<TopicsState>): Promise<void> {
    await this.stateRef(uid).set({ ...patch }, { merge: true });
  }

  async listQueue(uid: string): Promise<QueueEntry[]> {
    const snapshot = await this.col(uid, "topicsQueue").get();
    return snapshot.docs.map((doc) => ({
      noteId: doc.id,
      changedAt: millis(doc.data().changedAt),
    }));
  }

  async clearQueue(uid: string, entries: readonly QueueEntry[]): Promise<void> {
    const queue = this.col(uid, "topicsQueue");
    for (const part of chunks(entries, BATCH_OPS)) {
      const refs = part.map((e) => queue.doc(e.noteId));
      await this.firestore.runTransaction(async (transaction) => {
        const snapshots = await transaction.getAll(...refs);
        snapshots.forEach((snapshot, i) => {
          const entry = part[i];
          const ref = refs[i];
          // A save during the build moved changedAt: keep the marker for the next build.
          if (
            entry &&
            ref &&
            snapshot.exists &&
            millis(snapshot.data()?.changedAt) === entry.changedAt
          ) {
            transaction.delete(ref);
          }
        });
      });
    }
  }

  async getNotes(
    uid: string,
    ids: readonly string[],
  ): Promise<Map<string, TopicsNote>> {
    const notes = this.col(uid, "notes");
    const out = new Map<string, TopicsNote>();
    for (const snapshot of await this.getAll(ids.map((id) => notes.doc(id)))) {
      const data = snapshot.data();
      if (!snapshot.exists || !data) continue;
      out.set(snapshot.id, {
        id: snapshot.id,
        content: str(data.content),
        createdAt: millis(data.createdAt),
        updatedAt: millis(data.updatedAt),
      });
    }
    return out;
  }

  async passagesForNote(uid: string, noteId: string): Promise<StoredPassage[]> {
    const snapshot = await this.col(uid, "passages")
      .where("noteId", "==", noteId)
      .get();
    return snapshot.docs.map((doc) => passageFromData(doc.id, doc.data()));
  }

  async passagesForTopic(
    uid: string,
    topicId: string,
  ): Promise<StoredPassage[]> {
    const snapshot = await this.col(uid, "passages")
      .where("topicIds", "array-contains", topicId)
      .get();
    return snapshot.docs.map((doc) => passageFromData(doc.id, doc.data()));
  }

  async passagesByIds(
    uid: string,
    ids: readonly string[],
  ): Promise<StoredPassage[]> {
    const passages = this.col(uid, "passages");
    const out: StoredPassage[] = [];
    for (const snapshot of await this.getAll(
      ids.map((id) => passages.doc(id)),
    )) {
      const data = snapshot.data();
      if (snapshot.exists && data) out.push(passageFromData(snapshot.id, data));
    }
    return out;
  }

  async passagesNeedingAssign(
    uid: string,
    limit: number,
  ): Promise<StoredPassage[]> {
    const snapshot = await this.col(uid, "passages")
      .where("needsAssign", "==", true)
      .limit(limit)
      .get();
    return snapshot.docs.map((doc) => passageFromData(doc.id, doc.data()));
  }

  async listTopics(uid: string): Promise<StoredTopic[]> {
    const snapshot = await this.col(uid, "topics").get();
    return snapshot.docs.map((doc) => topicFromData(doc.id, doc.data()));
  }

  async listCorrections(uid: string): Promise<TopicCorrection[]> {
    const snapshot = await this.col(uid, "topicCorrections").get();
    return snapshot.docs
      .map((doc) => correctionFromData(doc.id, doc.data()))
      .filter((c): c is TopicCorrection => c !== null);
  }

  async apply(uid: string, writes: TopicsWrites): Promise<void> {
    const passages = this.col(uid, "passages");
    const topics = this.col(uid, "topics");
    type Operation =
      | { readonly ref: DocumentReference; readonly data: DocumentData }
      | { readonly ref: DocumentReference; readonly data: null };
    const operations: Operation[] = [
      ...writes.putPassages.map((p) => ({
        ref: passages.doc(p.id),
        data: withoutId(p),
      })),
      ...writes.deletePassages.map((id) => ({
        ref: passages.doc(id),
        data: null,
      })),
      ...writes.putTopics.map((t) => ({
        ref: topics.doc(t.id),
        data: withoutId(t),
      })),
      ...writes.deleteTopics.map((id) => ({ ref: topics.doc(id), data: null })),
    ];
    // Batches of 400 are not one transaction: a failure part-way leaves the queue in place, and
    // the next build rewrites the same documents.
    for (const part of chunks(operations, BATCH_OPS)) {
      const batch = this.firestore.batch();
      for (const { ref, data } of part) {
        if (data === null) batch.delete(ref);
        else batch.set(ref, data);
      }
      await batch.commit();
    }
  }

  async globalUsage(day: string): Promise<number> {
    const snapshot = await this.firestore
      .collection(USAGE_COLLECTION)
      .doc(day)
      .get();
    return num(snapshot.data()?.tokens);
  }

  async addGlobalUsage(day: string, tokens: number): Promise<void> {
    const ref = this.firestore.collection(USAGE_COLLECTION).doc(day);
    await this.firestore.runTransaction(async (transaction) => {
      const current = num((await transaction.get(ref)).data()?.tokens);
      transaction.set(ref, { day, tokens: current + tokens }, { merge: true });
    });
  }

  async enqueueNote(
    uid: string,
    noteId: string,
    changedAt: number,
  ): Promise<void> {
    await this.col(uid, "topicsQueue").doc(noteId).set({ changedAt });
  }

  async enqueueAllNotes(uid: string): Promise<number> {
    const notes = await this.col(uid, "notes").select("createdAt").get();
    const queue = this.col(uid, "topicsQueue");
    for (const part of chunks(notes.docs, BATCH_OPS)) {
      const batch = this.firestore.batch();
      for (const note of part) {
        batch.set(queue.doc(note.id), {
          changedAt: millis(note.data().createdAt),
        });
      }
      await batch.commit();
    }
    return notes.docs.length;
  }

  async deleteAll(uid: string): Promise<void> {
    for (const name of TOPIC_COLLECTIONS) {
      const collection = this.col(uid, name);
      for (;;) {
        const snapshot = await collection.limit(BATCH_OPS).get();
        if (snapshot.docs.length === 0) break;
        const batch = this.firestore.batch();
        for (const doc of snapshot.docs) batch.delete(doc.ref);
        await batch.commit();
      }
    }
    await this.stateRef(uid).delete();
  }
}
