import type { Express } from "express";
import { getApps, initializeApp, type App } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import * as logger from "firebase-functions/logger";
import { onRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { defineSecret, defineString } from "firebase-functions/params";
import OpenAI from "openai";

import { FirebaseIdentityVerifier } from "./adapters/firebase-identity.js";
import {
  FirebaseAttachmentStore,
  FirebaseAudioSourceStore,
  listFlaggedAttachments,
} from "./adapters/firebase-storage.js";
import { FirestoreAccountDataStore } from "./adapters/firestore-account-data.js";
import { FirestoreEntitlementReader } from "./adapters/firestore-entitlements.js";
import { createFirestoreInvitations } from "./adapters/firestore-invitations.js";
import { FirestoreNoteRepository } from "./adapters/firestore.js";
import { FirestoreOAuthStore } from "./adapters/firestore-oauth-store.js";
import { FirestoreRateLimitStore } from "./adapters/firestore-rate-limit-store.js";
import { OpenAiProcessor } from "./adapters/openai.js";
import { createApp } from "./app.js";
import {
  resolveFirebaseTarget,
  type FirebaseTarget,
} from "./firebase-target.js";
import { sweepAttachments } from "./application/attachment-sweep.js";
import { AccountDataService } from "./application/account-data-service.js";
import { NoteDudeService } from "./application/notedude-service.js";
import { createNoteDudeMcpServer } from "./mcp/server.js";
import { OAuthService } from "./oauth/service.js";
import { RateLimiter, createAudioNoteGate } from "./rate-limit.js";

const AUDIO_NOTES_PER_DAY = 30;
// Circuit breaker on total transcriptions per day across all accounts.
const GLOBAL_AUDIO_NOTES_PER_DAY = 2000;
const REGISTRATIONS_PER_HOUR = 200;
const TOKEN_REQUESTS_PER_CLIENT_PER_MINUTE = 300;
// Each audio request can hold ~27 MB of base64 plus the decoded bytes, so keep concurrency low.
const CONCURRENCY = 4;
const MCP_REQUESTS_PER_HOUR = 600;
const MAX_INSTANCES = 10;
// Number of trusted proxy hops in front of the function. Verify after the first deployment
// that `request.ip` reports the caller's address, and adjust.
const TRUST_PROXY_HOPS = 2;

const openAiApiKey = defineSecret("OPENAI_API_KEY");
const publicBaseUrl = defineString("PUBLIC_BASE_URL", {
  description:
    "Public https origin that serves this function, for example the Firebase Hosting domain",
});
const authWebApiKey = defineString("AUTH_WEB_API_KEY", {
  description: "Firebase web API key used by the sign-in page (public value)",
});
const authDomain = defineString("AUTH_DOMAIN", {
  description:
    "Firebase Authentication domain, for example <project>.firebaseapp.com",
});
const transcriptionModel = defineString("OPENAI_TRANSCRIPTION_MODEL", {
  default: "gpt-transcribe",
  description: "OpenAI audio transcription model",
});
const summaryModel = defineString("OPENAI_SUMMARY_MODEL", {
  description: "OpenAI text model used to summarize audio transcripts",
});
// Optional: serve the users, notes and attachments of another Firebase project (#6).
const dataProjectId = defineString("NOTEDUDE_DATA_PROJECT_ID", {
  default: "",
  description:
    "Firebase project whose Auth, Firestore and Storage are served; empty means this project",
});
const dataStorageBucket = defineString("NOTEDUDE_STORAGE_BUCKET", {
  default: "",
  description:
    "Storage bucket of NOTEDUDE_DATA_PROJECT_ID, required when it is set; empty otherwise",
});

const inviteAdminUids = defineString("MCP_INVITE_ADMIN_UIDS", {
  default: "",
  description:
    "Comma-separated Firebase Auth UIDs permitted to queue MCP invitations",
});

function firebaseTarget(): FirebaseTarget {
  return resolveFirebaseTarget({
    dataProjectId: dataProjectId.value(),
    storageBucket: dataStorageBucket.value(),
    hostProjectId: process.env.GCLOUD_PROJECT,
  });
}

function firebaseApp(target: FirebaseTarget): App {
  const existing = getApps()[0];
  if (existing) return existing;
  // Without a credential option the Admin SDK uses the function's runtime service account.
  return target.appOptions ? initializeApp(target.appOptions) : initializeApp();
}

let cachedApp: Express | undefined;

function buildApp(): Express {
  const target = firebaseTarget();
  const firebase = firebaseApp(target);
  const firestore = getFirestore(firebase);
  const bucket = getStorage(firebase).bucket();
  const limiter = new RateLimiter(new FirestoreRateLimitStore(firestore));

  const oauth = new OAuthService({
    baseUrl: publicBaseUrl.value(),
    store: new FirestoreOAuthStore(firestore),
    identity: new FirebaseIdentityVerifier(getAuth(firebase)),
    onSecurityEvent: (event) => {
      logger.warn("oauth security event", event);
    },
  });

  const invitations = createFirestoreInvitations({
    firestore,
    limiter,
    adminUids: new Set(
      inviteAdminUids
        .value()
        .split(",")
        .map((uid) => uid.trim())
        .filter(Boolean),
    ),
    connectorUrl: oauth.resource,
  });

  const openAi = new OpenAI({ apiKey: openAiApiKey.value() });
  const ai = new OpenAiProcessor(openAi, {
    transcriptionModel: transcriptionModel.value(),
    summaryModel: summaryModel.value(),
  });
  const storage = new FirebaseAudioSourceStore(bucket);
  const attachments = new FirebaseAttachmentStore(bucket);

  return createApp({
    oauth,
    limiter,
    baseUrl: publicBaseUrl.value(),
    createServer: (uid) =>
      createNoteDudeMcpServer(
        new NoteDudeService({
          userId: uid,
          repository: new FirestoreNoteRepository(firestore, uid),
          storage,
          attachments,
          ai,
          entitlements: new FirestoreEntitlementReader(firestore),
          audioNoteGate: createAudioNoteGate(limiter, uid, {
            perUserPerDay: AUDIO_NOTES_PER_DAY,
            globalPerDay: GLOBAL_AUDIO_NOTES_PER_DAY,
          }),
        }),
        invitations.isAdmin(uid)
          ? (input) => invitations.invite(uid, input)
          : undefined,
      ),
    accountData: new AccountDataService({
      store: new FirestoreAccountDataStore(firestore, bucket),
      oauth,
    }),
    firebaseWebConfig: {
      apiKey: authWebApiKey.value(),
      authDomain: authDomain.value(),
      projectId: target.projectId,
    },
    limits: {
      mcpPerHour: MCP_REQUESTS_PER_HOUR,
      registerGlobalPerHour: REGISTRATIONS_PER_HOUR,
      tokenPerClientPerMinute: TOKEN_REQUESTS_PER_CLIENT_PER_MINUTE,
    },
    trustProxyHops: TRUST_PROXY_HOPS,
  });
}

export const notedudeMcp = onRequest(
  {
    cors: false,
    maxInstances: MAX_INSTANCES,
    concurrency: CONCURRENCY,
    memory: "1GiB",
    timeoutSeconds: 540,
    secrets: [openAiApiKey],
  },
  (request, response) => {
    cachedApp ??= buildApp();
    cachedApp(request, response);
  },
);

/**
 * Deletes attachment files whose reference left the user's notes more than 30 days ago —
 * the promise the web app makes when it says "deleted in 30 days". See the sweep for why it
 * re-reads the notes before deleting anything.
 */
export const sweepRemovedAttachments = onSchedule(
  { schedule: "every day 04:00", timeZone: "Etc/UTC", timeoutSeconds: 540 },
  async () => {
    const firebase = firebaseApp(firebaseTarget());
    const firestore = getFirestore(firebase);
    const bucket = getStorage(firebase).bucket();
    const result = await sweepAttachments(
      {
        listFlagged: () => listFlaggedAttachments(bucket),
        noteContents: async (userId) => {
          const notes = await firestore
            .collection(`users/${userId}/notes`)
            .get();
          return notes.docs.map((note) => String(note.data().content ?? ""));
        },
      },
      Date.now(),
    );
    logger.info("attachment sweep finished", result);
  },
);
