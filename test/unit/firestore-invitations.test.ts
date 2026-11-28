import type { Firestore } from "firebase-admin/firestore";
import { expect, it, vi } from "vitest";

import {
  createFirestoreInvitations,
  InviteQuotaError,
} from "../../src/adapters/firestore-invitations.js";
import { RateLimiter } from "../../src/rate-limit.js";

function fixture() {
  const documents = new Map<string, unknown>();
  const increment = vi.fn(async () => 1);
  let fail = false;
  let retry = false;
  type TestTransaction = {
    get(path: string): Promise<{ exists: boolean }>;
    create(path: string, value: unknown): unknown;
  };
  const runTransaction = vi.fn(
    async (run: (transaction: TestTransaction) => Promise<unknown>) => {
      const writes = new Map<string, unknown>();
      const transaction = {
        get: async (path: string) => ({ exists: documents.has(path) }),
        create: (path: string, value: unknown) => writes.set(path, value),
      };
      if (retry) {
        await run(transaction);
        writes.clear();
      }
      const result: unknown = await run(transaction);
      if (fail) throw new Error("commit failed");
      for (const [path, value] of writes) documents.set(path, value);
      return result;
    },
  );
  const invitations = createFirestoreInvitations({
    firestore: {
      runTransaction,
      collection: (name: string) => ({ doc: (id: string) => `${name}/${id}` }),
    } as unknown as Firestore,
    limiter: new RateLimiter({ increment }),
    adminUids: new Set(["admin"]),
    connectorUrl: "https://example.com/mcp",
  });
  return {
    ...invitations,
    documents,
    increment,
    runTransaction,
    failCommit: (value: boolean) => {
      fail = value;
    },
    retryTransaction: () => {
      retry = true;
    },
  };
}

it("queues a single email and records the admin atomically", async () => {
  const f = fixture();
  expect(f.isAdmin("admin")).toBe(true);
  expect(f.isAdmin("guest")).toBe(false);
  f.retryTransaction();
  expect(await f.invite("admin", { email: "Sam@example.com" })).toEqual({
    email: "sam@example.com",
    status: "queued",
  });
  expect(f.increment).toHaveBeenCalledTimes(1);
  const [audit, mail] = [...f.documents];
  expect(audit).toEqual([
    expect.stringMatching(/^mcpInvites\//),
    { invitedBy: "admin", invitedAt: expect.any(Number) },
  ]);
  expect(mail).toEqual([
    expect.stringMatching(/^mcpInviteMail\//),
    {
      to: ["sam@example.com"],
      message: {
        subject: expect.any(String),
        text: expect.stringContaining("https://example.com/mcp"),
        html: expect.any(String),
      },
    },
  ]);
  expect(await f.invite("admin", { email: "sam@example.com" })).toMatchObject({
    status: "already_invited",
  });
  expect(f.documents.size).toBe(2);
});

it("rejects regular users and stops when the quota is spent", async () => {
  const f = fixture();
  const input = { email: "sam@example.com" };
  await expect(f.invite("guest", input)).rejects.toThrow("administrator");
  expect(f.runTransaction).not.toHaveBeenCalled();
  f.increment.mockResolvedValue(11);
  await expect(f.invite("admin", input)).rejects.toBeInstanceOf(
    InviteQuotaError,
  );
  expect(f.documents.size).toBe(0);
});

it("allows another attempt after a failed commit", async () => {
  const f = fixture();
  const input = { email: "sam@example.com" };
  f.failCommit(true);
  await expect(f.invite("admin", input)).rejects.toThrow("commit failed");
  expect(f.documents.size).toBe(0);
  f.failCommit(false);
  await expect(f.invite("admin", input)).resolves.toMatchObject({
    status: "queued",
  });
});
