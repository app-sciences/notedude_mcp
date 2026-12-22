import { NoteInputError } from "../domain/note.js";

/** Where a page of list results stopped: the last note's update time and id (#83). */
export interface ListPosition {
  readonly updatedAt: number;
  readonly id: string;
}

/** An opaque cursor for the position after `position`. */
export function encodeListCursor(position: ListPosition): string {
  return Buffer.from(
    JSON.stringify([position.updatedAt, position.id]),
  ).toString("base64url");
}

/** Reads a cursor made by `encodeListCursor`; anything else is a NoteInputError. */
export function decodeListCursor(cursor: string): ListPosition {
  const invalid = () =>
    new NoteInputError(
      "cursor is not valid. List again without a cursor to start over.",
    );
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw invalid();
  }
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    typeof value[0] !== "number" ||
    !Number.isFinite(value[0]) ||
    typeof value[1] !== "string" ||
    value[1] === ""
  ) {
    throw invalid();
  }
  return { updatedAt: value[0], id: value[1] };
}

/** Newest-updated first; notes updated at the same time by id. */
export function compareListOrder(
  left: ListPosition,
  right: ListPosition,
): number {
  return (
    right.updatedAt - left.updatedAt ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  );
}
