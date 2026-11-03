import { describe, expect, it } from "vitest";

import {
  NoteDudeService,
  PlanRequiredError,
} from "../../src/application/notedude-service.js";
import { NoteInputError } from "../../src/domain/note.js";
import {
  FileInputError,
  decodeFileInput,
} from "../../src/domain/file-input.js";
import {
  FakeAiProcessor,
  FakeAttachmentStore,
  FakeAudioSourceStore,
  FakeEntitlements,
  FakeNoteRepository,
} from "../helpers/fakes.js";

const png = Buffer.from([137, 80, 78, 71]);

function fixture() {
  const repository = new FakeNoteRepository();
  const attachments = new FakeAttachmentStore();
  const entitlements = new FakeEntitlements();
  const service = new NoteDudeService({
    userId: "user-1",
    repository,
    storage: new FakeAudioSourceStore(),
    attachments,
    ai: new FakeAiProcessor(),
    entitlements,
    now: () => 1_700_000_000_000,
  });
  repository.notes.push({
    id: "n1",
    content: "Trip notes #travel",
    pinned: false,
    tagPinned: false,
    createdAt: 1,
    updatedAt: 1,
    hasAudio: false,
  });
  return { service, repository, attachments, entitlements };
}

describe("attach_file", () => {
  it("stores the file at the web app's path and appends an image reference to the note", async () => {
    const { service, repository, attachments } = fixture();

    const attached = await service.attachFile({
      noteId: "n1",
      fileBase64: png.toString("base64"),
      mimeType: "image/png",
      filename: "map.png",
    });

    expect(attachments.saved).toHaveLength(1);
    const saved = attachments.saved[0]!;
    expect(saved).toMatchObject({
      userId: "user-1",
      mimeType: "image/png",
      filename: "map.png",
    });
    expect(saved.id).toMatch(/^[A-Za-z0-9]{16}$/);
    expect(saved.bytes.equals(png)).toBe(true);
    expect(attached.reference).toBe(`![map.png](attach:${saved.id})`);
    expect(repository.notes[0]!.content).toBe(
      `Trip notes #travel\n![map.png](attach:${saved.id})`,
    );
  });

  it("a non-image gets a plain reference", async () => {
    const { service, repository } = fixture();
    const attached = await service.attachFile({
      noteId: "n1",
      fileBase64: png.toString("base64"),
      mimeType: "application/pdf",
      filename: "Q3 report.pdf",
    });
    expect(attached.reference).toMatch(
      /^\[Q3 report\.pdf\]\(attach:[A-Za-z0-9]{16}\)$/,
    );
    expect(repository.notes[0]!.content).toContain(attached.reference);
  });

  it("without a note id, creates a note holding just the reference", async () => {
    const { service, repository } = fixture();
    const attached = await service.attachFile({
      fileBase64: png.toString("base64"),
      mimeType: "image/jpeg",
      filename: "a.jpg",
    });
    expect(attached.noteId).toBe("note-123");
    expect(repository.textWrites).toEqual([
      {
        noteId: "note-123",
        content: attached.reference,
        createdAt: 1_700_000_000_000,
      },
    ]);
  });

  it("accepts any file type; an unusable MIME type becomes a generic download", () => {
    expect(
      decodeFileInput({
        fileBase64: png.toString("base64"),
        mimeType: "nonsense",
      }).mimeType,
    ).toBe("application/octet-stream");
    expect(
      decodeFileInput({
        fileBase64: png.toString("base64"),
        mimeType: "Application/ZIP",
      }).mimeType,
    ).toBe("application/zip");
  });

  it("keeps a filename from breaking the link or smuggling a path", () => {
    const { filename } = decodeFileInput({
      fileBase64: png.toString("base64"),
      filename: "../../etc/a[1].png",
    });
    expect(filename).toBe("a(1).png");
  });

  it("an SVG is attached as a file, never inline", async () => {
    const { service } = fixture();
    const attached = await service.attachFile({
      fileBase64: png.toString("base64"),
      mimeType: "image/svg+xml",
      filename: "x.svg",
    });
    expect(attached.reference.startsWith("!")).toBe(false);
  });

  it("refuses files over 20 MB before storing anything", async () => {
    const { service, attachments } = fixture();
    const big = Buffer.alloc(20 * 1024 * 1024 + 1).toString("base64");
    await expect(
      service.attachFile({ noteId: "n1", fileBase64: big }),
    ).rejects.toThrow(FileInputError);
    expect(attachments.saved).toEqual([]);
  });

  it("rejects bad base64 in the file's own words", async () => {
    const { service } = fixture();
    await expect(
      service.attachFile({ fileBase64: "not base64!" }),
    ).rejects.toThrow(/file_base64/);
    await expect(service.attachFile({ fileBase64: "" })).rejects.toThrow(
      /File must not be empty/,
    );
  });

  it("is part of the paid plan", async () => {
    const { service, attachments, entitlements } = fixture();
    entitlements.paid = false;
    await expect(
      service.attachFile({ fileBase64: png.toString("base64") }),
    ).rejects.toThrow(PlanRequiredError);
    expect(attachments.saved).toEqual([]);
  });

  it("reports a missing note", async () => {
    const { service } = fixture();
    await expect(
      service.attachFile({
        noteId: "nope",
        fileBase64: png.toString("base64"),
      }),
    ).rejects.toThrow(NoteInputError);
  });

  it("will not push a note past the 100,000-character limit", async () => {
    const { service, repository } = fixture();
    repository.notes[0]!.content = "x".repeat(99_990);
    await expect(
      service.attachFile({
        noteId: "n1",
        fileBase64: png.toString("base64"),
        filename: "a.png",
        mimeType: "image/png",
      }),
    ).rejects.toThrow(/at most 100000/);
    expect(repository.notes[0]!.content).toBe("x".repeat(99_990));
  });

  it("leaves the audio tool's own messages as they were", async () => {
    const { service } = fixture();
    await expect(
      service.createAudioNote({
        audioBase64: "not base64!",
        mimeType: "audio/wav",
      }),
    ).rejects.toThrow(/audio_base64 must be valid base64/);
  });
});
