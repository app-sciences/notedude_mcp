import { describe, expect, it, vi } from "vitest";

import {
  DISPATCH_DEADLINE_SECONDS,
  FirebaseTopicsTaskQueue,
} from "../../src/adapters/firebase-task-queue.js";

// Spec: docs/specs/004-topics-worker.md (Functions). Issue #57.

describe("FirebaseTopicsTaskQueue", () => {
  it("enqueues with the delay, the deadline and the id when there is one", async () => {
    const enqueue = vi.fn(async () => undefined);
    const queue = new FirebaseTopicsTaskQueue({ enqueue });
    expect(
      await queue.enqueue(
        { uid: "u1" },
        { delaySeconds: 120, id: "topics-u1-1" },
      ),
    ).toBe("queued");
    expect(
      await queue.enqueue(
        { uid: "u1", immediate: true },
        { delaySeconds: 0.4 },
      ),
    ).toBe("queued");
    expect(enqueue.mock.calls).toEqual([
      [
        { uid: "u1" },
        {
          scheduleDelaySeconds: 120,
          dispatchDeadlineSeconds: DISPATCH_DEADLINE_SECONDS,
          id: "topics-u1-1",
        },
      ],
      [
        { uid: "u1", immediate: true },
        {
          scheduleDelaySeconds: 0,
          dispatchDeadlineSeconds: DISPATCH_DEADLINE_SECONDS,
        },
      ],
    ]);
  });

  it("reports a reused id as a duplicate and passes other errors on", async () => {
    const duplicate = new FirebaseTopicsTaskQueue({
      enqueue: async () =>
        Promise.reject(
          Object.assign(new Error("exists"), {
            code: "functions/task-already-exists",
          }),
        ),
    });
    expect(
      await duplicate.enqueue({ uid: "u1" }, { delaySeconds: 1, id: "x" }),
    ).toBe("duplicate");
    const broken = new FirebaseTopicsTaskQueue({
      enqueue: async () => Promise.reject(new Error("permission denied")),
    });
    await expect(
      broken.enqueue({ uid: "u1" }, { delaySeconds: 1 }),
    ).rejects.toThrow("permission denied");
  });
});
