import { describe, expect, it } from "vitest";

import { NoteDudeService } from "../../src/application/notedude-service.js";
import { createNoteDudeMcpServer } from "../../src/mcp/server.js";
import { RateLimitError } from "../../src/rate-limit.js";
import {
  FakeAiProcessor,
  FakeEntitlements,
  FakeAudioSourceStore,
  FakeNoteRepository,
} from "../helpers/fakes.js";

const audio = {
  audioBase64: Buffer.from("abc").toString("base64"),
  mimeType: "audio/mpeg",
};

function fixture(gate: () => Promise<void>) {
  const storage = new FakeAudioSourceStore();
  const ai = new FakeAiProcessor();
  const repository = new FakeNoteRepository();
  const service = new NoteDudeService({
    userId: "user-1",
    repository,
    storage,
    ai,
    entitlements: new FakeEntitlements(),
    audioNoteGate: gate,
  });
  return { service, storage, ai, repository };
}

describe("audio note quota", () => {
  it("stops before storing audio or calling the AI when the quota is spent", async () => {
    const { service, storage, ai } = fixture(async () => {
      throw new RateLimitError(3600);
    });

    await expect(service.createAudioNote(audio)).rejects.toBeInstanceOf(
      RateLimitError,
    );

    expect(storage.saved).toEqual([]);
    expect(ai.transcribedBytes).toBeUndefined();
  });

  it("does not spend quota on input that fails validation", async () => {
    let calls = 0;
    const { service } = fixture(async () => {
      calls += 1;
    });

    await expect(
      service.createAudioNote({ audioBase64: "!!", mimeType: "audio/mpeg" }),
    ).rejects.toThrow();

    expect(calls).toBe(0);
  });

  it("spends one unit per accepted request", async () => {
    let calls = 0;
    const { service } = fixture(async () => {
      calls += 1;
    });
    await service.createAudioNote(audio);
    expect(calls).toBe(1);
  });

  it("reports the limit to the MCP client as a tool error", async () => {
    const { service } = fixture(async () => {
      throw new RateLimitError(7200);
    });
    const server = createNoteDudeMcpServer(service);
    const { Client } =
      await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } =
      await import("@modelcontextprotocol/sdk/inMemory.js");
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "1" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const result = await client.callTool({
      name: "create_audio_note",
      arguments: { audio_base64: audio.audioBase64, mime_type: audio.mimeType },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("limit");
    expect(JSON.stringify(result.content)).toContain("2 hours");
    await client.close();
  });
});
