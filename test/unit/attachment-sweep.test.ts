import { describe, expect, it } from "vitest";

import {
  ATTACHMENT_RETENTION_MS,
  sweepAttachments,
  type FlaggedAttachment,
} from "../../src/application/attachment-sweep.js";
import { listFlaggedAttachments } from "../../src/adapters/firebase-storage.js";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function flagged(userId: string, id: string, ageMs: number) {
  const calls = { deleted: 0, cleared: 0 };
  const file: FlaggedAttachment = {
    userId,
    id,
    removedAt: NOW - ageMs,
    delete: async () => {
      calls.deleted += 1;
    },
    clearFlag: async () => {
      calls.cleared += 1;
    },
  };
  return { file, calls };
}

async function* of(...files: FlaggedAttachment[]) {
  for (const file of files) yield file;
}

describe("sweepAttachments", () => {
  it("deletes a file flagged more than 30 days ago that no note mentions", async () => {
    const old = flagged("u1", "AAAAAAAA11111111", 31 * DAY);
    const result = await sweepAttachments(
      {
        listFlagged: () => of(old.file),
        noteContents: async () => ["nothing here"],
      },
      NOW,
    );
    expect(result).toEqual({ deleted: 1, restored: 0, waiting: 0 });
    expect(old.calls).toEqual({ deleted: 1, cleared: 0 });
  });

  it("keeps a file for the full 30 days", async () => {
    const young = flagged(
      "u1",
      "AAAAAAAA11111111",
      ATTACHMENT_RETENTION_MS - 1,
    );
    let read = false;
    const result = await sweepAttachments(
      {
        listFlagged: () => of(young.file),
        noteContents: async () => {
          read = true;
          return [];
        },
      },
      NOW,
    );
    expect(result).toEqual({ deleted: 0, restored: 0, waiting: 1 });
    expect(young.calls).toEqual({ deleted: 0, cleared: 0 });
    expect(read).toBe(false);
  });

  it("an expired file whose reference is back in some note is kept and unflagged", async () => {
    const back = flagged("u1", "AAAAAAAA11111111", 40 * DAY);
    const result = await sweepAttachments(
      {
        listFlagged: () => of(back.file),
        noteContents: async () => [
          "a",
          "see [x.pdf](attach:AAAAAAAA11111111) again",
        ],
      },
      NOW,
    );
    expect(result).toEqual({ deleted: 0, restored: 1, waiting: 0 });
    expect(back.calls).toEqual({ deleted: 0, cleared: 1 });
  });

  it("reads each user's notes once, and only the owner's", async () => {
    const a = flagged("u1", "AAAAAAAA11111111", 40 * DAY);
    const b = flagged("u1", "BBBBBBBB22222222", 40 * DAY);
    const c = flagged("u2", "CCCCCCCC33333333", 40 * DAY);
    const reads: string[] = [];
    await sweepAttachments(
      {
        listFlagged: () => of(a.file, b.file, c.file),
        noteContents: async (uid) => {
          reads.push(uid);
          return uid === "u2" ? ["(attach:AAAAAAAA11111111)"] : [];
        },
      },
      NOW,
    );
    expect(reads).toEqual(["u1", "u2"]);
    // u2 mentioning u1's id does not save u1's file.
    expect(a.calls.deleted).toBe(1);
  });
});

describe("listFlaggedAttachments", () => {
  it("yields only attachments carrying a removal flag", async () => {
    const meta = (removedAt?: unknown) => ({
      metadata: removedAt === undefined ? {} : { removedAt },
    });
    const mk = (name: string, metadata: ReturnType<typeof meta>) => ({
      name,
      metadata,
      delete: async () => {},
      setMetadata: async () => {},
    });
    const bucket = {
      getFiles: async () =>
        [
          [
            mk(
              "users/u1/attachments/AAAAAAAA11111111",
              meta("2026-01-01T00:00:00.000Z"),
            ),
            mk("users/u1/attachments/BBBBBBBB22222222", meta()),
            mk("users/u1/attachments/CCCCCCCC33333333", meta("")),
          ],
        ] as [ReturnType<typeof mk>[]],
    };
    const seen: string[] = [];
    for await (const f of listFlaggedAttachments(bucket))
      seen.push(`${f.userId}/${f.id}@${f.removedAt}`);
    expect(seen).toEqual([
      `u1/AAAAAAAA11111111@${Date.parse("2026-01-01T00:00:00.000Z")}`,
    ]);
  });
});
