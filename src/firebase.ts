import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { onRequest } from "firebase-functions/v2/https";
import { defineSecret, defineString } from "firebase-functions/params";
import OpenAI from "openai";

import { FirebaseAudioSourceStore } from "./adapters/firebase-storage.js";
import { FirestoreNoteRepository } from "./adapters/firestore.js";
import { OpenAiProcessor } from "./adapters/openai.js";
import { NoteDudeService } from "./application/notedude-service.js";
import { createMcpHttpHandler } from "./mcp/http.js";
import { createNoteDudeMcpServer } from "./mcp/server.js";

const mcpAuthToken = defineSecret("MCP_AUTH_TOKEN");
const openAiApiKey = defineSecret("OPENAI_API_KEY");
const noteDudeUserId = defineString("NOTEDUDE_USER_UID", {
  description:
    "Firebase Authentication uid for the single NoteDude account exposed by this service",
});
const transcriptionModel = defineString("OPENAI_TRANSCRIPTION_MODEL", {
  default: "gpt-transcribe",
  description: "OpenAI audio transcription model",
});
const summaryModel = defineString("OPENAI_SUMMARY_MODEL", {
  description: "OpenAI text model used to summarize audio transcripts",
});

function createProductionServer() {
  const app = getApps()[0] ?? initializeApp();
  const userId = noteDudeUserId.value();
  const repository = new FirestoreNoteRepository(getFirestore(app), userId);
  const storage = new FirebaseAudioSourceStore(getStorage(app).bucket());
  const openAi = new OpenAI({ apiKey: openAiApiKey.value() });
  const ai = new OpenAiProcessor(openAi, {
    transcriptionModel: transcriptionModel.value(),
    summaryModel: summaryModel.value(),
  });
  const service = new NoteDudeService({ userId, repository, storage, ai });
  return createNoteDudeMcpServer(service);
}

export const notedudeMcp = onRequest(
  {
    cors: false,
    memory: "1GiB",
    timeoutSeconds: 540,
    secrets: [mcpAuthToken, openAiApiKey],
  },
  async (request, response) => {
    const handler = createMcpHttpHandler({
      authToken: mcpAuthToken.value(),
      createServer: createProductionServer,
    });
    await handler(request, response);
  },
);
