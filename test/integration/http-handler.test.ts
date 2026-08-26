import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";

import { NoteDudeService } from "../../src/application/notedude-service.js";
import { createMcpHttpHandler } from "../../src/mcp/http.js";
import { createNoteDudeMcpServer } from "../../src/mcp/server.js";
import {
  FakeAiProcessor,
  FakeAudioSourceStore,
  FakeNoteRepository,
} from "../helpers/fakes.js";

function serverFactory() {
  const service = new NoteDudeService({
    userId: "user-1",
    repository: new FakeNoteRepository(),
    storage: new FakeAudioSourceStore(),
    ai: new FakeAiProcessor(),
  });
  return createNoteDudeMcpServer(service);
}

function createApp(authToken: string, factory = serverFactory) {
  const app = express();
  app.use(express.json({ limit: "30mb" }));
  app.all("/mcp", createMcpHttpHandler({ authToken, createServer: factory }));
  return app;
}

const initializeRequest = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "http-test", version: "1.0.0" },
  },
};

describe("MCP HTTP boundary", () => {
  it.each([
    ["a missing token", undefined],
    ["a malformed token", "Basic abc"],
    ["the wrong bearer token", "Bearer wrong"],
  ])(
    "rejects %s before constructing a server",
    async (_name, authorization) => {
      const createServer = vi.fn(serverFactory);
      const operation = request(createApp("correct-token", createServer)).post(
        "/mcp",
      );
      if (authorization) operation.set("Authorization", authorization);

      const response = await operation.send(initializeRequest);

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: "unauthorized" });
      expect(response.headers["www-authenticate"]).toBe("Bearer");
      expect(createServer).not.toHaveBeenCalled();
    },
  );

  it("serves an authenticated stateless MCP initialization request", async () => {
    const response = await request(createApp("correct-token"))
      .post("/mcp")
      .set("Authorization", "Bearer correct-token")
      .set("Accept", "application/json, text/event-stream")
      .send(initializeRequest);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        serverInfo: { name: "notedude", version: "0.1.0" },
        capabilities: { tools: {} },
      },
    });
  });
});
