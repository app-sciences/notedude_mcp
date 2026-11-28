import { createHash } from "node:crypto";

import { createInvitationService, NotInviteAdminError } from "@notedude/core";
import type { Firestore } from "firebase-admin/firestore";

import type { RateLimiter } from "../rate-limit.js";

const INVITES_PER_DAY = 10;
const DAY_MS = 86_400_000;

export class InviteQuotaError extends Error {
  constructor() {
    super("Daily invitation limit reached. Try again tomorrow (UTC).");
  }
}

export function createFirestoreInvitations(options: {
  firestore: Firestore;
  limiter: RateLimiter;
  adminUids: ReadonlySet<string>;
  connectorUrl: string;
}) {
  const { firestore, limiter, adminUids, connectorUrl } = options;
  return {
    isAdmin: (uid: string) => adminUids.has(uid),
    async invite(uid: string, input: { email: string; firstName?: string }) {
      if (!adminUids.has(uid)) throw new NotInviteAdminError();

      // Firestore can rerun the transaction callback. Charge quota only once per call.
      let quota: Promise<void> | undefined;
      const gate = () =>
        (quota ??= limiter
          .check(`mcp-invite:${uid}`, INVITES_PER_DAY, DAY_MS)
          .then((result) => {
            if (!result.allowed) throw new InviteQuotaError();
          }));

      const result = await firestore.runTransaction(async (transaction) => {
        const keyFor = (email: string) =>
          createHash("sha256").update(email).digest("hex");
        const service = createInvitationService({
          adminId: uid,
          admins: { isAdmin: (id) => Promise.resolve(adminUids.has(id)) },
          connectorUrl,
          clock: { now: Date.now },
          gate,
          store: {
            async reserve({ email, invitedBy, invitedAt }) {
              const ref = firestore.collection("mcpInvites").doc(keyFor(email));
              if ((await transaction.get(ref)).exists) return "exists";
              transaction.create(ref, { invitedBy, invitedAt });
              return "reserved";
            },
            // Aborting the transaction discards the reservation and the mail write together.
            release: () => Promise.resolve(),
          },
          mailer: {
            async send({ to, ...message }) {
              const ref = firestore.collection("mcpInviteMail").doc(keyFor(to));
              transaction.create(ref, { to: [to], message });
            },
          },
        });
        return service.invite(input);
      });
      return {
        email: result.email,
        status: result.status === "sent" ? ("queued" as const) : result.status,
      };
    },
  };
}
