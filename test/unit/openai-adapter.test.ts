import { describe, expect, it, vi } from "vitest";

import { OpenAiProcessor } from "../../src/adapters/openai.js";

describe("OpenAiProcessor", () => {
  it("transcribes the original file with the configured model", async () => {
    const transcriptionsCreate = vi.fn(
      async (_input: { file: File; model: string }) => ({
        text: "  Exact transcript.  ",
      }),
    );
    const responsesCreate = vi.fn();
    const processor = new OpenAiProcessor(
      {
        audio: { transcriptions: { create: transcriptionsCreate } },
        responses: { create: responsesCreate },
      },
      {
        transcriptionModel: "transcription-model",
        summaryModel: "summary-model",
      },
    );
    const bytes = Buffer.from([0, 100, 255]);

    const result = await processor.transcribe({
      bytes,
      mimeType: "audio/mpeg",
      filename: "voice.mp3",
    });

    expect(result).toBe("Exact transcript.");
    expect(transcriptionsCreate).toHaveBeenCalledOnce();
    const request = transcriptionsCreate.mock.calls[0]?.[0];
    expect(request?.model).toBe("transcription-model");
    expect(request?.file).toBeInstanceOf(File);
    expect(request?.file.name).toBe("voice.mp3");
    expect(request?.file.type).toBe("audio/mpeg");
    expect(Buffer.from(await request!.file.arrayBuffer())).toEqual(bytes);
  });

  it("summarizes through the Responses API without changing the transcript", async () => {
    const responsesCreate = vi.fn(
      async (_input: {
        model: string;
        instructions: string;
        input: string;
      }) => ({
        output_text: "  Concise summary.  ",
      }),
    );
    const processor = new OpenAiProcessor(
      {
        audio: { transcriptions: { create: vi.fn() } },
        responses: { create: responsesCreate },
      },
      {
        transcriptionModel: "transcription-model",
        summaryModel: "summary-model",
      },
    );
    const transcript = "Speaker said to keep the original source.";

    const result = await processor.summarize(transcript);

    expect(result).toBe("Concise summary.");
    expect(responsesCreate).toHaveBeenCalledWith({
      model: "summary-model",
      instructions: expect.stringMatching(/concise NoteDude note summary/i),
      input: transcript,
    });
  });

  it.each([
    ["transcriptionModel", { transcriptionModel: "", summaryModel: "summary" }],
    ["summaryModel", { transcriptionModel: "transcription", summaryModel: "" }],
  ])("requires %s", (_name, models) => {
    expect(
      () =>
        new OpenAiProcessor(
          {
            audio: { transcriptions: { create: vi.fn() } },
            responses: { create: vi.fn() },
          },
          models,
        ),
    ).toThrow(/model/i);
  });
});
