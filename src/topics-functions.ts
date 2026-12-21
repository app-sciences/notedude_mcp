import { applicationDefault, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getFunctions } from "firebase-admin/functions";
import * as logger from "firebase-functions/logger";
import {
  defineBoolean,
  defineInt,
  defineString,
} from "firebase-functions/params";
import { onDocumentWritten } from "firebase-functions/v2/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { onTaskDispatched } from "firebase-functions/v2/tasks";

import { FirebaseTopicsTaskQueue } from "./adapters/firebase-task-queue.js";
import { FirestoreTopicsStore } from "./adapters/firestore-topics-store.js";
import { TopicsBuilder } from "./application/topics-builder.js";
import { TopicsHandlers } from "./application/topics-handlers.js";
import type { BuildTask } from "./application/topics-ports.js";

// The Topics functions. Not exported from src/firebase.ts yet: deploying them needs the Eventarc
// and Cloud Tasks APIs and roles, Vertex AI set up with caching off, and the web app's rules.
// Spec: docs/specs/004-topics-worker.md (Turning it on). Issue #57.

const REGION = "us-central1";

const topicsEnabled = defineBoolean("TOPICS_ENABLED", {
  default: false,
  description:
    "Master switch for Topics. While false, nothing is sent to the model.",
});
const topicsModel = defineString("TOPICS_MODEL", {
  default: "gemini-3.5-flash-lite",
  description: "Gemini model for the chunk, assign and compile steps",
});
const topicsFallbackModel = defineString("TOPICS_FALLBACK_MODEL", {
  default: "gemini-3.8-flash",
  description:
    "Gemini model tried once for a compile that fails its checks or when the main model is down",
});
const topicsLocation = defineString("TOPICS_LOCATION", {
  default: "us-central1",
  description: "Vertex AI location for Gemini requests",
});
const topicsExcludeTag = defineString("TOPICS_EXCLUDE_TAG", {
  default: "#private",
  description: "Notes with this tag are never sent to the model",
});
const topicsDailyTokensPerUser = defineInt("TOPICS_DAILY_TOKENS_PER_USER", {
  default: 4_000_000,
  description: "Daily model token budget per user",
});
const topicsDailyTokensGlobal = defineInt("TOPICS_DAILY_TOKENS_GLOBAL", {
  default: 200_000_000,
  description: "Daily model token cap across all users",
});

function hostProject(): string {
  const project =
    process.env.GCLOUD_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT;
  if (!project) throw new Error("GCLOUD_PROJECT is not set.");
  return project;
}

/** A Firestore trigger only sees its own project's writes, so Topics needs data and host to match. */
function servesHostProject(): boolean {
  const data = process.env.NOTEDUDE_DATA_PROJECT_ID ?? "";
  return data === "" || data === hostProject();
}

let handlers: TopicsHandlers | undefined;
let builder: Promise<TopicsBuilder> | undefined;

async function createBuilder(
  store: FirestoreTopicsStore,
): Promise<TopicsBuilder> {
  // Loaded on first build only, so the triggers and the MCP server don't pay for the model SDK.
  const [{ GoogleGenAI }, vertex] = await Promise.all([
    import("@google/genai"),
    import("./adapters/vertex-topic-model.js"),
  ]);
  const project = hostProject();
  const location = topicsLocation.value();
  const credential = applicationDefault();
  const ai = new GoogleGenAI({ enterprise: true, project, location });
  const guard = new vertex.VertexCacheGuard(
    vertex.cacheConfigReader({
      project,
      location,
      getAccessToken: async () =>
        (await credential.getAccessToken()).access_token,
    }),
  );
  return new TopicsBuilder({
    store,
    model: new vertex.VertexTopicModel(ai.models, guard, {
      model: topicsModel.value(),
      fallbackModel: topicsFallbackModel.value(),
    }),
    clock: Date.now,
    excludeTag: topicsExcludeTag.value(),
    dailyTokensPerUser: topicsDailyTokensPerUser.value(),
    dailyTokensGlobal: topicsDailyTokensGlobal.value(),
    log: (event, data) => logger.info(event, data),
  });
}

function topicsHandlers(): TopicsHandlers {
  if (handlers) return handlers;
  const app = getApps()[0] ?? initializeApp();
  const store = new FirestoreTopicsStore(getFirestore(app));
  const queue = getFunctions(app).taskQueue<BuildTask>(
    `locations/${REGION}/functions/topicsBuild`,
  );
  handlers = new TopicsHandlers({
    enabled: topicsEnabled.value() && servesHostProject(),
    store,
    tasks: new FirebaseTopicsTaskQueue(queue),
    clock: Date.now,
    builder: () => (builder ??= createBuilder(store)),
  });
  return handlers;
}

function validUid(value: unknown): string | null {
  return typeof value === "string" && value !== "" && !value.includes("/")
    ? value
    : null;
}

export const topicsOnNoteWrite = onDocumentWritten(
  {
    document: "users/{uid}/notes/{noteId}",
    region: REGION,
    memory: "512MiB",
    cpu: 1,
    concurrency: 40,
    maxInstances: 20,
    timeoutSeconds: 60,
  },
  async (event) => {
    await topicsHandlers().onNoteWrite({
      uid: event.params.uid,
      noteId: event.params.noteId,
      before: event.data?.before.data(),
      after: event.data?.after.data(),
    });
  },
);

export const topicsBuild = onTaskDispatched<BuildTask>(
  {
    region: REGION,
    memory: "1GiB",
    timeoutSeconds: 900,
    maxInstances: 20,
    retryConfig: {
      maxAttempts: 3,
      minBackoffSeconds: 60,
      maxBackoffSeconds: 600,
    },
    rateLimits: { maxConcurrentDispatches: 20 },
  },
  async (request) => {
    const uid = validUid(request.data.uid);
    if (!uid) {
      logger.warn("topics build task without a valid uid");
      return;
    }
    const outcome = await topicsHandlers().onBuildTask({
      uid,
      immediate: request.data.immediate === true,
    });
    if (outcome.outcome !== "built") return;
    const { result } = outcome;
    const fields = { uid, ...result };
    if (result.deferred === "misconfigured") {
      logger.error(
        "topics build stopped: the Vertex AI project is misconfigured",
        fields,
      );
    } else {
      logger.info("topics build finished", fields);
    }
  },
);

export const topicsBuildNow = onCall(
  { region: REGION, maxInstances: 10 },
  async (request) => {
    const uid = validUid(request.auth?.uid);
    if (!uid) throw new HttpsError("unauthenticated", "Sign in to use Topics.");
    return { outcome: await topicsHandlers().buildNow(uid) };
  },
);

export const topicsOnSettingsWrite = onDocumentWritten(
  {
    document: "users/{uid}/topicsMeta/settings",
    region: REGION,
    memory: "512MiB",
    timeoutSeconds: 540,
    // Deleting a user's Topics data must not be lost to a transient error; deleteAll is idempotent.
    retry: true,
  },
  async (event) => {
    const outcome = await topicsHandlers().onSettingsWrite({
      uid: event.params.uid,
      before: event.data?.before.data(),
      after: event.data?.after.data(),
    });
    if (outcome !== "unchanged")
      logger.info(`topics ${outcome}`, { uid: event.params.uid });
  },
);
