import { describe, expect, it } from "vitest";

import {
  DEBOUNCE_IDLE_MS,
  DEBOUNCE_MAX_MS,
  debounceTaskId,
  decideBuildTiming,
  immediateTaskId,
  noteContentChanged,
} from "../../src/application/topics-trigger.js";

// Spec: docs/specs/004-topics-worker.md (Functions). Issue #57.

describe("noteContentChanged", () => {
  it("ignores writes that leave content as it was", () => {
    expect(
      noteContentChanged(
        { content: "a", pinned: false },
        { content: "a", pinned: true },
      ),
    ).toBe(false);
    expect(noteContentChanged(undefined, { content: "" })).toBe(false);
    expect(noteContentChanged({ content: "" }, undefined)).toBe(false);
  });

  it("sees edits, creations with text and deletions of text", () => {
    expect(noteContentChanged({ content: "a" }, { content: "b" })).toBe(true);
    expect(noteContentChanged(undefined, { content: "hello" })).toBe(true);
    expect(noteContentChanged({ content: "hello" }, undefined)).toBe(true);
    expect(noteContentChanged({ content: 3 }, { content: "3" })).toBe(true);
  });
});

describe("task ids", () => {
  it("dedups saves within one idle window and stays within Cloud Tasks' id alphabet", () => {
    const t = 1_700_000_000_000;
    const start = Math.floor(t / DEBOUNCE_IDLE_MS) * DEBOUNCE_IDLE_MS;
    expect(debounceTaskId("uid1", start)).toBe(
      debounceTaskId("uid1", start + DEBOUNCE_IDLE_MS - 1),
    );
    expect(debounceTaskId("uid1", start)).not.toBe(
      debounceTaskId("uid1", start + DEBOUNCE_IDLE_MS),
    );
    expect(debounceTaskId("uid1", t)).not.toBe(debounceTaskId("uid2", t));
    expect(debounceTaskId("uid1", t)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(immediateTaskId("uid1", t)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(immediateTaskId("uid1", t)).not.toBe(debounceTaskId("uid1", t));
  });
});

describe("decideBuildTiming", () => {
  const now = 10_000_000;
  it("does nothing on an empty queue", () => {
    expect(decideBuildTiming([], now)).toEqual({ action: "nothing" });
  });

  it("waits until the newest change is two minutes old", () => {
    expect(
      decideBuildTiming([{ noteId: "a", changedAt: now - 30_000 }], now),
    ).toEqual({ action: "wait", delayMs: 90_000 });
    expect(
      decideBuildTiming(
        [{ noteId: "a", changedAt: now - DEBOUNCE_IDLE_MS }],
        now,
      ),
    ).toEqual({ action: "build" });
  });

  it("builds anyway once the oldest unbuilt change is ten minutes old", () => {
    const queue = [
      { noteId: "a", changedAt: now - DEBOUNCE_MAX_MS + 20_000 },
      { noteId: "b", changedAt: now - 5_000 },
    ];
    expect(decideBuildTiming(queue, now)).toEqual({
      action: "wait",
      delayMs: 20_000,
    });
    expect(decideBuildTiming(queue, now + 20_000)).toEqual({ action: "build" });
  });

  it("never asks for a wait shorter than a second", () => {
    expect(
      decideBuildTiming(
        [{ noteId: "a", changedAt: now - DEBOUNCE_IDLE_MS + 10 }],
        now,
      ),
    ).toEqual({ action: "wait", delayMs: 1_000 });
  });
});
