/**
 * NoteDude's task lists (notedude2#307). A task is a note that carries one list tag.
 *
 * Notes written before the lists were renamed still hold the old `#tasks-*` tags, and nothing
 * rewrites them until the user moves them, so `aliases` says which list each old tag means.
 *
 * The same table is in notedude2 (src/lib/taskLists.ts) and notedude-core (src/taskLists.ts).
 * Change all three together.
 */
export interface TaskList {
  readonly name: string;
  readonly tag: string;
  readonly aliases: readonly string[];
}

export const BACKLOG: TaskList = {
  name: "backlog",
  tag: "#task",
  aliases: [
    "#task-backlog",
    "#tasks-backlog",
    "#tasks-inbox",
    "#tasks-nearterm",
    "#tasks-shortterm",
    "#tasks-longterm",
    "#tasks-near-term",
    "#tasks-short-term",
    "#tasks-long-term",
  ],
};
export const TODO: TaskList = {
  name: "todo",
  tag: "#task-todo",
  aliases: ["#tasks-todo"],
};
export const TODAY: TaskList = {
  name: "today",
  tag: "#task-today",
  aliases: ["#tasks-today"],
};
export const DONE: TaskList = {
  name: "done",
  tag: "#task-done",
  aliases: ["#tasks-done"],
};

export const TASK_LISTS: readonly TaskList[] = [BACKLOG, TODO, TODAY, DONE];

/** Every tag a lookup of `tag` must find: itself and, for a task list, its older tags. */
export function tagSpellings(tag: string): readonly string[] {
  const list = TASK_LISTS.find(
    (candidate) => candidate.tag === tag.toLowerCase(),
  );
  return [tag, ...(list?.aliases ?? [])];
}

/** One sentence for tool descriptions, so clients file tasks under the current tags. */
export const TASK_LISTS_HELP =
  "NoteDude's task lists are tags: #task (backlog, the default for a new task), #task-todo (high priority), #task-today and #task-done.";
