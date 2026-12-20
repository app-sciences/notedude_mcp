import type { TaskQueue } from "firebase-admin/functions";

import type {
  BuildTask,
  TopicsTaskQueue,
} from "../application/topics-ports.js";

/** Cloud Tasks waits this long for the build function; it times out sooner (15 min). */
export const DISPATCH_DEADLINE_SECONDS = 1800;

export type TaskQueueLike = Pick<TaskQueue<BuildTask>, "enqueue">;

function isDuplicate(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "functions/task-already-exists"
  );
}

/** Enqueues topicsBuild tasks through the Admin SDK; a reused id is the expected de-duplication. */
export class FirebaseTopicsTaskQueue implements TopicsTaskQueue {
  constructor(private readonly queue: TaskQueueLike) {}

  async enqueue(
    task: BuildTask,
    options: { readonly delaySeconds: number; readonly id?: string },
  ): Promise<"queued" | "duplicate"> {
    try {
      await this.queue.enqueue(
        {
          uid: task.uid,
          ...(task.immediate === true ? { immediate: true } : {}),
        },
        {
          scheduleDelaySeconds: Math.max(0, Math.round(options.delaySeconds)),
          dispatchDeadlineSeconds: DISPATCH_DEADLINE_SECONDS,
          ...(options.id !== undefined ? { id: options.id } : {}),
        },
      );
      return "queued";
    } catch (error) {
      if (isDuplicate(error)) return "duplicate";
      throw error;
    }
  }
}
