import { beforeEach, describe, expect, it, vi } from "vitest";

import { TopicsBuilder } from "../../src/application/topics-builder.js";
import {
  LEASED_RETRY_MS,
  SETTINGS_CACHE_MS,
  TopicsHandlers,
  taskKey,
} from "../../src/application/topics-handlers.js";
import type {
  BuildTask,
  TopicsTaskQueue,
} from "../../src/application/topics-ports.js";
import { MemoryTopicsStore } from "../helpers/memory-topics-store.js";
import { ScriptedTopicModel } from "../helpers/scripted-topic-model.js";

// Spec: docs/specs/004-topics-worker.md (Functions). Issue #57.

const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);

class RecordingQueue implements TopicsTaskQueue {
  readonly tasks: { task: BuildTask; delaySeconds: number; id?: string }[] = [];
  private readonly ids = new Set<string>();
  async enqueue(
    task: BuildTask,
    options: { delaySeconds: number; id?: string },
  ) {
    if (options.id !== undefined) {
      if (this.ids.has(options.id)) return "duplicate" as const;
      this.ids.add(options.id);
    }
    this.tasks.push({ task, ...options });
    return "queued" as const;
  }
}

describe("TopicsHandlers", () => {
  let store: MemoryTopicsStore;
  let tasks: RecordingQueue;
  let now: number;
  let model: ScriptedTopicModel;

  const handlers = (enabled = true) =>
    new TopicsHandlers({
      enabled,
      store,
      tasks,
      clock: () => now,
      builder: async () =>
        new TopicsBuilder({
          store,
          model,
          clock: () => now,
          excludeTag: "#private",
          dailyTokensPerUser: 1e6,
          dailyTokensGlobal: 1e7,
        }),
    });

  beforeEach(() => {
    store = new MemoryTopicsStore();
    tasks = new RecordingQueue();
    now = T0;
    model = new ScriptedTopicModel((request) => {
      if (request.step === "assign") return { passages: [] };
      throw new Error("unexpected");
    });
  });

  it("does nothing on note writes while the switch is off, for unchanged content, or for users who haven't opted in", async () => {
    const note = (content: string) => ({ content, pinned: false });
    expect(
      await handlers(false).onNoteWrite({
        uid: "u1",
        noteId: "n1",
        before: note("a"),
        after: note("b"),
      }),
    ).toBe("off");
    const h = handlers();
    expect(
      await h.onNoteWrite({
        uid: "u1",
        noteId: "n1",
        before: note("a"),
        after: { ...note("a"), pinned: true },
      }),
    ).toBe("unchanged");
    store.enabled = false;
    expect(
      await h.onNoteWrite({
        uid: "u1",
        noteId: "n1",
        before: note("a"),
        after: note("b"),
      }),
    ).toBe("not-opted-in");
    expect(store.queue.size).toBe(0);
    expect(tasks.tasks).toHaveLength(0);
  });

  it("marks the note and enqueues one debounced build per burst of saves", async () => {
    const h = handlers();
    const settings = vi.spyOn(store, "settings");
    for (let i = 0; i < 5; i++) {
      expect(
        await h.onNoteWrite({
          uid: "u1",
          noteId: "n1",
          before: { content: `v${i}` },
          after: { content: `v${i + 1}` },
        }),
      ).toBe("queued");
      now += 500;
    }
    expect(store.queue.get("n1")).toBe(T0 + 2000);
    expect(tasks.tasks).toEqual([
      {
        task: { uid: "u1" },
        delaySeconds: 120,
        id: `topics-u1-${Math.floor(T0 / 120_000)}`,
      },
    ]);
    expect(settings).toHaveBeenCalledTimes(1);
    now += SETTINGS_CACHE_MS;
    await h.onNoteWrite({
      uid: "u1",
      noteId: "n2",
      before: null,
      after: { content: "new" },
    });
    expect(settings).toHaveBeenCalledTimes(2);
  });

  it("hashes uids that task ids can't carry", () => {
    expect(taskKey("abcDEF123_-")).toBe("abcDEF123_-");
    expect(taskKey("user@example")).toMatch(/^[0-9a-f]{32}$/);
  });

  it("waits while the user is still typing, then builds", async () => {
    store.setNote("n1", "Plain note.", T0 - 1000);
    store.enqueue("n1", T0 - 30_000);
    const h = handlers();
    expect(await h.onBuildTask({ uid: "u1" })).toEqual({ outcome: "waiting" });
    expect(tasks.tasks[0]).toMatchObject({
      task: { uid: "u1" },
      delaySeconds: 90,
    });
    expect(tasks.tasks[0]!.id).toMatch(/^topics-u1-w-\d+$/);
    expect(model.calls).toHaveLength(0);

    now += 90_000;
    const built = await h.onBuildTask({ uid: "u1" });
    expect(built).toMatchObject({
      outcome: "built",
      result: { status: "built", notes: 1, nextBuildAt: null },
    });
    expect(store.queue.size).toBe(0);
    expect(await h.onBuildTask({ uid: "u1" })).toEqual({ outcome: "nothing" });
    expect(
      await handlers(false).onBuildTask({ uid: "u1", immediate: true }),
    ).toEqual({ outcome: "off" });
  });

  it("schedules a follow-up for leftover work and a retry when another build holds the lease", async () => {
    for (let i = 0; i < 51; i++) {
      store.setNote(`n${i}`, `Plain note ${i}.`, T0 - 1000);
      store.enqueue(`n${i}`, T0 - 3_600_000 + i);
    }
    const h = handlers();
    const first = await h.onBuildTask({ uid: "u1", immediate: true });
    expect(first).toMatchObject({
      outcome: "built",
      result: { remaining: 1, nextBuildAt: T0 },
    });
    expect(tasks.tasks.at(-1)).toEqual({
      task: { uid: "u1", immediate: true },
      delaySeconds: 1,
    });

    store.state = { ...store.state, leaseUntil: now + 60_000 };
    await h.onBuildTask({ uid: "u1", immediate: true });
    expect(tasks.tasks.at(-1)).toEqual({
      task: { uid: "u1", immediate: true },
      delaySeconds: LEASED_RETRY_MS / 1000,
    });
  });

  it("deletes leftovers when a build finds Topics turned off", async () => {
    store.enabled = false;
    store.enqueue("n1", T0);
    const deleteAll = vi.spyOn(store, "deleteAll");
    expect(
      await handlers().onBuildTask({ uid: "u1", immediate: true }),
    ).toMatchObject({ result: { status: "disabled" } });
    expect(deleteAll).toHaveBeenCalledWith("u1");
    expect(store.queue.size).toBe(0);
  });

  it("backfills on opt-in and deletes everything on opt-out, even with the switch off", async () => {
    store.setNote("old", "Old note.", 1_000);
    store.setNote("new", "New note.", 2_000);
    const h = handlers();
    expect(
      await h.onSettingsWrite({
        uid: "u1",
        before: null,
        after: { enabled: true },
      }),
    ).toBe("backfilled");
    expect(store.queue.get("old")).toBe(1_000);
    expect(tasks.tasks).toEqual([
      { task: { uid: "u1", immediate: true }, delaySeconds: 0 },
    ]);
    expect(
      await h.onSettingsWrite({
        uid: "u1",
        before: { enabled: true },
        after: { enabled: true, enabledAt: 5 },
      }),
    ).toBe("unchanged");

    expect(
      await handlers(false).onSettingsWrite({
        uid: "u1",
        before: { enabled: true },
        after: { enabled: false },
      }),
    ).toBe("deleted");
    expect(store.deletedAll).toBe(true);

    tasks = new RecordingQueue();
    expect(
      await handlers(false).onSettingsWrite({
        uid: "u1",
        before: undefined,
        after: { enabled: true },
      }),
    ).toBe("backfilled");
    expect(store.queue.size).toBe(2);
    expect(tasks.tasks).toHaveLength(0);
  });

  it("enqueues an immediate build on request, once per ten seconds", async () => {
    const h = handlers();
    expect(await h.buildNow("u1")).toBe("queued");
    expect(await h.buildNow("u1")).toBe("duplicate");
    now += 10_000;
    expect(await h.buildNow("u1")).toBe("queued");
    expect(tasks.tasks[0]).toMatchObject({
      task: { uid: "u1", immediate: true },
      delaySeconds: 0,
    });
    expect(await handlers(false).buildNow("u1")).toBe("off");
    store.enabled = false;
    expect(await handlers().buildNow("u2")).toBe("not-opted-in");
  });
});
