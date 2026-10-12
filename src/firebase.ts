import type { Express } from "express";
import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import * as logger from "firebase-functions/logger";
import { onRequest } from "firebase-functions/v2/https";
import { defineSecret, defineString } from "firebase-functions/params";
import OpenAI from "openai";

import { FirebaseIdentityVerifier } from "./adapters/firebase-identity.js";
import { FirebaseAudioSourceStore } from "./adapters/firebase-storage.js";
import { FirestoreAccountDataStore } from "./adapters/firestore-account-data.js";
import { FirestoreEntitlementReader } from "./adapters/firestore-entitlements.js";
import { FirestoreNoteRepository } from "./adapters/firestore.js";
import { FirestoreOAuthStore } from "./adapters/firestore-oauth-store.js";
import { FirestoreRateLimitStore } from "./adapters/firestore-rate-limit-store.js";
import { OpenAiProcessor } from "./adapters/openai.js";
import { createApp } from "./app.js";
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

let cachedApp: Express | undefined;

function buildApp(): Express {
  const firebase = getApps()[0] ?? initializeApp();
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

  const openAi = new OpenAI({ apiKey: openAiApiKey.value() });
  const ai = new OpenAiProcessor(openAi, {
    transcriptionModel: transcriptionModel.value(),
    summaryModel: summaryModel.value(),
  });
  const storage = new FirebaseAudioSourceStore(bucket);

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
          ai,
          entitlements: new FirestoreEntitlementReader(firestore),
          audioNoteGate: createAudioNoteGate(limiter, uid, {
            perUserPerDay: AUDIO_NOTES_PER_DAY,
            globalPerDay: GLOBAL_AUDIO_NOTES_PER_DAY,
          }),
        }),
      ),
    accountData: new AccountDataService({
      store: new FirestoreAccountDataStore(firestore, bucket),
      oauth,
    }),
    firebaseWebConfig: {
      apiKey: authWebApiKey.value(),
      authDomain: authDomain.value(),
      projectId: process.env.GCLOUD_PROJECT ?? "",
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
