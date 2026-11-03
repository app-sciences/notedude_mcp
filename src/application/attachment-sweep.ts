/** How long a removed attachment's file is kept (spec.md "Removing an attachment"). */
export const ATTACHMENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface FlaggedAttachment {
  userId: string;
  id: string;
  /** When the web app saw the reference leave a note (ms since epoch). */
  removedAt: number;
  delete(): Promise<void>;
  clearFlag(): Promise<void>;
}

export interface AttachmentSweepPorts {
  /** Every stored attachment carrying a removal flag. */
  listFlagged(): AsyncIterable<FlaggedAttachment>;
  /** The text of all of a user's notes, archived ones included. */
  noteContents(userId: string): Promise<string[]>;
}

export interface SweepResult {
  deleted: number;
  /** Flag cleared because a note mentions the file again (an undo, or a copied reference). */
  restored: number;
  /** Flagged, but not yet 30 days old. */
  waiting: number;
}

/**
 * Deletes files whose reference left the notes more than 30 days ago. The flag is only a
 * hint set by the web app: before anything is deleted every note of the owner is searched for
 * the id, so a reference that came back — or was pasted into another note — keeps its file.
 * A user's notes are read once per run, and only for users with an expired flag.
 */
export async function sweepAttachments(
  ports: AttachmentSweepPorts,
  now: number,
): Promise<SweepResult> {
  const result: SweepResult = { deleted: 0, restored: 0, waiting: 0 };
  const notesByUser = new Map<string, Promise<string>>();

  for await (const file of ports.listFlagged()) {
    if (now - file.removedAt < ATTACHMENT_RETENTION_MS) {
      result.waiting += 1;
      continue;
    }
    let text = notesByUser.get(file.userId);
    if (text === undefined) {
      text = ports
        .noteContents(file.userId)
        .then((contents) => contents.join("\n"));
      notesByUser.set(file.userId, text);
    }
    if ((await text).includes(`attach:${file.id})`)) {
      await file.clearFlag();
      result.restored += 1;
    } else {
      await file.delete();
      result.deleted += 1;
    }
  }
  return result;
}
