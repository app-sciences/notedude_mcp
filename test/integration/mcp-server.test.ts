import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";

import { NoteDudeService } from "../../src/application/notedude-service.js";
import { createNoteDudeMcpServer } from "../../src/mcp/server.js";
import {
  FakeAiProcessor,
  FakeAudioSourceStore,
  FakeEntitlements,
  FakeNoteRepository,
} from "../helpers/fakes.js";

describe("NoteDude MCP server", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()));
  });

  async function connect() {
    const repository = new FakeNoteRepository();
    const entitlements = new FakeEntitlements();
    repository.notes = [
      {
        id: "today-note",
        content: "Prepare demo #work #task-today",
        pinned: false,
        tagPinned: false,
        createdAt: 1,
        updatedAt: 2,
        hasAudio: false,
      },
    ];
    const service = new NoteDudeService({
      userId: "user-1",
      repository,
      storage: new FakeAudioSourceStore(),
      ai: new FakeAiProcessor(),
      entitlements,
    });
    const server = createNoteDudeMcpServer(service);
    const client = new Client({ name: "integration-test", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    closers.push(async () => {
      await Promise.all([client.close(), server.close()]);
    });
    return { client, repository, entitlements };
  }

  it("advertises exactly the nine specified tools", async () => {
    const { client } = await connect();

    const result = await client.listTools();

    expect(result.tools.map(({ name }) => name).sort()).toEqual([
      "archive_note",
      "attach_file",
      "create_audio_note",
      "create_note",
      "get_note",
      "list_notes",
      "list_notes_by_tag",
      "list_tasks_due_today",
      "update_note",
    ]);
  });

  it("reads a note, edits it with the timestamp it read, and is refused when that is stale", async () => {
    const { client } = await connect();

    const read = await client.callTool({
      name: "get_note",
      arguments: { note_id: "today-note" },
    });
    const note = (read.structuredContent as { note: { updated_at: string } })
      .note;

    const edited = await client.callTool({
      name: "update_note",
      arguments: {
        note_id: "today-note",
        content: "Prepare demo #work #task-done",
        expected_updated_at: note.updated_at,
      },
    });
    expect(edited.isError).toBeFalsy();
    expect(edited.structuredContent).toMatchObject({
      note: { id: "today-note", tags: ["#work", "#task-done"] },
    });

    // The same stale timestamp again: the note has moved on.
    const stale = await client.callTool({
      name: "update_note",
      arguments: {
        note_id: "today-note",
        content: "overwrite",
        expected_updated_at: note.updated_at,
      },
    });
    expect(stale.isError).toBe(true);
    expect(JSON.stringify(stale.content)).toMatch(/changed since you read it/);

    const bad = await client.callTool({
      name: "update_note",
      arguments: {
        note_id: "today-note",
        content: "x",
        expected_updated_at: "yesterday",
      },
    });
    expect(bad.isError).toBe(true);
  });

  it("pages list_notes with next_cursor and refuses a made-up cursor (#83)", async () => {
    const { client, repository } = await connect();
    repository.notes.push({
      id: "older-note",
      content: "Older",
      pinned: false,
      tagPinned: false,
      createdAt: 1,
      updatedAt: 1,
      hasAudio: false,
    });

    const first = await client.callTool({
      name: "list_notes",
      arguments: { limit: 1 },
    });
    expect(first.structuredContent).toMatchObject({
      notes: [{ id: "today-note" }],
      next_cursor: expect.any(String),
    });
    const cursor = (first.structuredContent as { next_cursor: string })
      .next_cursor;
    const second = await client.callTool({
      name: "list_notes",
      arguments: { limit: 1, cursor },
    });
    expect(second.structuredContent).toMatchObject({
      notes: [{ id: "older-note" }],
    });
    expect(second.structuredContent).not.toHaveProperty("next_cursor");

    const bad = await client.callTool({
      name: "list_notes",
      arguments: { cursor: "made-up" },
    });
    expect(bad.isError).toBe(true);
  });

  it("calls every list tool with structured results", async () => {
    const { client } = await connect();

    const all = await client.callTool({ name: "list_notes", arguments: {} });
    const tagged = await client.callTool({
      name: "list_notes_by_tag",
      arguments: { tag: "#work" },
    });
    const tasks = await client.callTool({
      name: "list_tasks_due_today",
      arguments: {},
    });

    for (const result of [all, tagged, tasks]) {
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        notes: [{ id: "today-note" }],
      });
    }
  });

  it("creates an audio note through MCP", async () => {
    const { client, repository } = await connect();

    const result = await client.callTool({
      name: "create_audio_note",
      arguments: {
        audio_base64: Buffer.from("audio bytes").toString("base64"),
        mime_type: "audio/mpeg",
        filename: "voice.mp3",
        tags: ["idea"],
      },
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      note_id: "note-123",
      status: "ready",
      audio_reference: expect.stringMatching(
        /^\[Recording\.mp3\]\(attach:[A-Za-z0-9]{16}\)$/,
      ),
      transcript: "Transcript from the recording.",
      summary: "Summary of the recording.",
      tags: ["#idea"],
    });
    expect(repository.completions).toHaveLength(1);
  });

  it("creates a text note with tags through MCP", async () => {
    const { client, repository } = await connect();

    const result = await client.callTool({
      name: "create_note",
      arguments: { content: "Call Sam", tags: ["Work", "task-today"] },
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      note: {
        id: "note-123",
        content: "Call Sam\n\n#work #task-today",
        title: "Call Sam",
        pinned: false,
        tag_pinned: false,
        tags: ["#work", "#task-today"],
        has_audio: false,
      },
    });
    expect(repository.textWrites).toHaveLength(1);
  });

  it("reports an empty text note as an MCP tool error with a useful message", async () => {
    const { client, repository } = await connect();

    const result = await client.callTool({
      name: "create_note",
      arguments: { content: "   " },
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.stringMatching(/content is required/i),
      }),
    ]);
    expect(repository.textWrites).toEqual([]);
  });

  it("creates an audio note from an on-device transcript alone, on any plan", async () => {
    const { client, repository, entitlements } = await connect();
    entitlements.paid = false;

    const result = await client.callTool({
      name: "create_audio_note",
      arguments: { transcript: "Call Sam", tags: ["task-today"] },
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      note_id: "note-123",
      status: "ready",
      source_uri: null,
      audio_reference: null,
      transcript: "Call Sam",
      summary: null,
      tags: ["#task-today"],
    });
    expect(repository.textWrites[0]?.content).toBe("Call Sam\n\n#task-today");
  });

  it("tells a free user to send a transcript when they send audio alone", async () => {
    const { client, repository, entitlements } = await connect();
    entitlements.paid = false;

    const result = await client.callTool({
      name: "create_audio_note",
      arguments: {
        audio_base64: Buffer.from("audio bytes").toString("base64"),
        mime_type: "audio/mpeg",
      },
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.stringMatching(/transcript/i),
      }),
    ]);
    expect(repository.processingWrites).toEqual([]);
  });

  it("asks for audio or text when neither is sent", async () => {
    const { client } = await connect();

    const result = await client.callTool({
      name: "create_audio_note",
      arguments: {},
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      expect.objectContaining({
        text: expect.stringMatching(/audio_base64.*transcript/i),
      }),
    ]);
  });

  it("reports validation failures as MCP tool errors", async () => {
    const { client } = await connect();

    const result = await client.callTool({
      name: "create_audio_note",
      arguments: { audio_base64: "not base64", mime_type: "audio/mpeg" },
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.stringMatching(/base64/i),
      }),
    ]);
  });
});
