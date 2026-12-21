import { Timestamp } from "firebase-admin/firestore";
import { beforeEach, describe, expect, it } from "vitest";

import {
  FirestoreTopicsStore,
  correctionFromData,
  passageFromData,
  stateFromData,
  topicFromData,
} from "../../src/adapters/firestore-topics-store.js";
import type {
  StoredPassage,
  StoredTopic,
} from "../../src/application/topics-ports.js";
import { FakeFirestore } from "../helpers/fake-firestore.js";

// Spec: docs/specs/004-topics-worker.md (Data written). Issue #57.

const U = "users/u1";

function passage(
  id: string,
  overrides: Partial<StoredPassage> = {},
): StoredPassage {
  return {
    id,
    noteId: "n1",
    start: 0,
    end: 10,
    blockHashes: ["h1"],
    textHash: "t1",
    subject: "Kickoff",
    anchor: {
      start: 0,
      end: 10,
      textHash: "t1",
      head: "a",
      tail: "b",
      prefix: "",
      suffix: "",
    },
    aiTopics: [{ topicId: "topic1", primary: true, confidence: 0.9, by: "ai" }],
    topics: [{ topicId: "topic1", primary: true, confidence: 0.9, by: "ai" }],
    topicIds: ["topic1"],
    archived: false,
    needsAssign: false,
    builtAt: 5,
    ...overrides,
  };
}

function topic(id: string, overrides: Partial<StoredTopic> = {}): StoredTopic {
  return {
    id,
    title: "Acme",
    titleBy: "ai",
    description: "Client",
    status: "active",
    mergedInto: null,
    page: {
      summary: [{ text: "Hi.", kind: "text", sources: ["p1"] }],
      sections: [],
    },
    passageRefs: [{ id: "p1", noteId: "n1", start: 0, end: 10 }],
    sourceNoteIds: ["n1"],
    passageCount: 1,
    recentSubjects: ["Kickoff"],
    stale: false,
    compiledAt: 7,
    activatedAt: 6,
    inputHash: "hash",
    model: "gemini-3.5-flash-lite",
    provider: "vertex-ai",
    promptVersion: "topics-1",
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

describe("FirestoreTopicsStore", () => {
  let db: FakeFirestore;
  let store: FirestoreTopicsStore;

  beforeEach(() => {
    db = new FakeFirestore();
    store = new FirestoreTopicsStore(db.asFirestore());
  });

  it("reads the opt-in and rejects unsafe user ids", async () => {
    expect(await store.settings("u1")).toEqual({ enabled: false });
    db.docs.set(`${U}/topicsMeta/settings`, { enabled: true });
    expect(await store.settings("u1")).toEqual({ enabled: true });
    await expect(store.settings("a/b")).rejects.toThrow(
      "valid NoteDude user id",
    );
    await expect(store.settings("")).rejects.toThrow("valid NoteDude user id");
  });

  it("takes the lease only when it is free and saves state patches", async () => {
    const taken = await store.acquireLease("u1", 1_000, 600_000);
    expect(taken).toMatchObject({
      leaseUntil: 601_000,
      buildStatus: "building",
      tokensToday: 0,
    });
    expect(await store.acquireLease("u1", 2_000, 600_000)).toBeNull();
    await store.saveState("u1", {
      leaseUntil: 0,
      buildStatus: "idle",
      tokensToday: 42,
      tokensDay: "2026-12-20",
    });
    expect(await store.acquireLease("u1", 3_000, 600_000)).toMatchObject({
      tokensToday: 42,
      tokensDay: "2026-12-20",
    });
  });

  it("lists the queue and clears only markers that didn't move during the build", async () => {
    await store.enqueueNote("u1", "n1", 100);
    await store.enqueueNote("u1", "n2", 200);
    db.docs.set(`${U}/topicsQueue/n3`, {
      changedAt: Timestamp.fromMillis(300),
    });
    const queue = await store.listQueue("u1");
    expect(queue.sort((a, b) => a.changedAt - b.changedAt)).toEqual([
      { noteId: "n1", changedAt: 100 },
      { noteId: "n2", changedAt: 200 },
      { noteId: "n3", changedAt: 300 },
    ]);
    await store.enqueueNote("u1", "n2", 250);
    await store.clearQueue("u1", queue);
    expect(
      [...db.docs.keys()].filter((k) => k.includes("topicsQueue")),
    ).toEqual([`${U}/topicsQueue/n2`]);
  });

  it("reads notes by id with their timestamps, skipping missing ones", async () => {
    db.docs.set(`${U}/notes/n1`, {
      content: "Hello",
      createdAt: Timestamp.fromMillis(10),
      updatedAt: 20,
      pinned: false,
    });
    db.docs.set(`${U}/notes/n2`, { content: 5, createdAt: "bad" });
    const notes = await store.getNotes("u1", ["n1", "n2", "gone"]);
    expect([...notes.values()]).toEqual([
      { id: "n1", content: "Hello", createdAt: 10, updatedAt: 20 },
      { id: "n2", content: "", createdAt: 0, updatedAt: 0 },
    ]);
  });

  it("writes passages and topics in batches and reads them back by note, topic, id and pending assignment", async () => {
    const many = Array.from({ length: 450 }, (_, i) =>
      passage(`p${i}`, {
        noteId: `n${i % 3}`,
        needsAssign: i % 2 === 0,
        topicIds: i < 5 ? ["topic1"] : [],
      }),
    );
    await store.apply("u1", {
      putPassages: many,
      deletePassages: [],
      putTopics: [topic("topic1")],
      deleteTopics: [],
    });
    expect(db.batchCommits).toBe(2);
    expect(db.docs.get(`${U}/passages/p0`)).not.toHaveProperty("id");

    expect(await store.passagesForNote("u1", "n1")).toHaveLength(150);
    expect(
      (await store.passagesForTopic("u1", "topic1")).map((p) => p.id),
    ).toEqual(["p0", "p1", "p2", "p3", "p4"]);
    expect(await store.passagesByIds("u1", ["p1", "missing", "p2"])).toEqual([
      many[1],
      many[2],
    ]);
    expect(await store.passagesNeedingAssign("u1", 100)).toHaveLength(100);
    expect(await store.listTopics("u1")).toEqual([topic("topic1")]);

    await store.apply("u1", {
      putPassages: [],
      deletePassages: ["p0", "p1"],
      putTopics: [],
      deleteTopics: ["topic1"],
    });
    expect(await store.passagesByIds("u1", ["p0", "p1"])).toEqual([]);
    expect(await store.listTopics("u1")).toEqual([]);
  });

  it("reads corrections and ignores malformed ones", async () => {
    db.docs.set(`${U}/topicCorrections/c1`, {
      kind: "move",
      passageId: "p1",
      fromTopicId: "a",
      toTopicId: "b",
      by: "user",
      createdAt: Timestamp.fromMillis(5),
    });
    db.docs.set(`${U}/topicCorrections/c2`, { kind: "move", passageId: "p1" });
    db.docs.set(`${U}/topicCorrections/c3`, { kind: "explode" });
    expect(await store.listCorrections("u1")).toEqual([
      {
        id: "c1",
        kind: "move",
        passageId: "p1",
        fromTopicId: "a",
        toTopicId: "b",
        by: "user",
        createdAt: 5,
        undoneAt: null,
      },
    ]);
  });

  it("adds up global token usage per day", async () => {
    expect(await store.globalUsage("2026-12-20")).toBe(0);
    await store.addGlobalUsage("2026-12-20", 100);
    await store.addGlobalUsage("2026-12-20", 50);
    expect(await store.globalUsage("2026-12-20")).toBe(150);
    expect(db.docs.get("system/topicsUsage/days/2026-12-20")).toEqual({
      day: "2026-12-20",
      tokens: 150,
    });
  });

  it("queues every note for a backfill without reading note text", async () => {
    db.docs.set(`${U}/notes/a`, { content: "secret", createdAt: 30 });
    db.docs.set(`${U}/notes/b`, {
      content: "secret",
      createdAt: Timestamp.fromMillis(10),
    });
    expect(await store.enqueueAllNotes("u1")).toBe(2);
    expect(await store.listQueue("u1")).toEqual([
      { noteId: "a", changedAt: 30 },
      { noteId: "b", changedAt: 10 },
    ]);
    expect(db.queries.find((q) => q.path === `${U}/notes`)?.select).toEqual([
      "createdAt",
    ]);
  });

  it("deletes all Topics data but keeps the settings and the notes", async () => {
    for (let i = 0; i < 450; i++)
      db.docs.set(`${U}/passages/p${i}`, { noteId: "n1" });
    db.docs.set(`${U}/topics/t1`, {});
    db.docs.set(`${U}/topicCorrections/c1`, {});
    db.docs.set(`${U}/topicsQueue/n1`, {});
    db.docs.set(`${U}/topicsMeta/state`, { leaseUntil: 1 });
    db.docs.set(`${U}/topicsMeta/settings`, { enabled: false });
    db.docs.set(`${U}/notes/n1`, { content: "keep" });
    db.docs.set(`users/u2/passages/p1`, { noteId: "x" });
    await store.deleteAll("u1");
    expect([...db.docs.keys()].sort()).toEqual([
      `${U}/notes/n1`,
      `${U}/topicsMeta/settings`,
      "users/u2/passages/p1",
    ]);
  });
});

describe("Topics document parsing", () => {
  it("round-trips stored passages and topics and fills defaults for missing fields", () => {
    const passageData: Record<string, unknown> = { ...passage("p1") };
    delete passageData.id;
    expect(passageFromData("p1", passageData)).toEqual(passage("p1"));
    expect(
      passageFromData("p2", {
        topics: [{ topicId: "x", confidence: "high" }, "junk", { topicId: 3 }],
      }),
    ).toMatchObject({
      noteId: "",
      topics: [{ topicId: "x", primary: false, confidence: 0, by: "ai" }],
      topicIds: ["x"],
      anchor: { head: "", textHash: "" },
    });
    const topicData: Record<string, unknown> = { ...topic("t1") };
    delete topicData.id;
    expect(topicFromData("t1", topicData)).toEqual(topic("t1"));
    expect(
      topicFromData("t2", {
        status: "weird",
        passageRefs: [{ id: "p" }, null],
        compiledAt: Timestamp.fromMillis(9),
      }),
    ).toMatchObject({
      status: "forming",
      titleBy: "ai",
      page: null,
      passageRefs: [],
      compiledAt: 9,
      activatedAt: null,
    });
  });

  it("parses every correction kind", () => {
    const base = { by: "user", createdAt: 1 };
    expect(
      correctionFromData("c", {
        ...base,
        kind: "remove",
        passageId: "p",
        topicId: "t",
        undoneAt: 4,
      }),
    ).toMatchObject({ kind: "remove", undoneAt: 4 });
    expect(
      correctionFromData("c", {
        ...base,
        kind: "merge",
        topicId: "a",
        toTopicId: "b",
        by: "ai",
      }),
    ).toMatchObject({ kind: "merge", by: "ai" });
    expect(
      correctionFromData("c", {
        ...base,
        kind: "rename",
        topicId: "t",
        title: "New",
      }),
    ).toMatchObject({ kind: "rename", title: "New" });
    expect(
      correctionFromData("c", {
        ...base,
        kind: "dismiss",
        topicId: "t",
        title: "Old",
      }),
    ).toMatchObject({ kind: "dismiss", title: "Old" });
    expect(
      correctionFromData("c", { ...base, kind: "dismiss", topicId: "t" }),
    ).not.toHaveProperty("title");
    for (const bad of [
      { kind: "remove", passageId: "p" },
      { kind: "merge", topicId: "a" },
      { kind: "rename", topicId: "t", title: "" },
      { kind: "dismiss" },
    ]) {
      expect(correctionFromData("c", { ...base, ...bad })).toBeNull();
    }
  });

  it("reads state with defaults", () => {
    expect(stateFromData(undefined)).toMatchObject({
      buildStatus: "idle",
      leaseUntil: 0,
      correctionsVersion: null,
    });
    expect(
      stateFromData({
        buildStatus: "nonsense",
        leaseUntil: Timestamp.fromMillis(5),
        pausedUntil: 9,
        correctionsVersion: "v",
        lastBuiltAt: 3,
      }),
    ).toEqual({
      lastBuiltAt: 3,
      buildStatus: "idle",
      leaseUntil: 5,
      tokensDay: "",
      tokensToday: 0,
      pausedUntil: 9,
      correctionsVersion: "v",
      pending: 0,
    });
  });
});
