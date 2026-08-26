import { toFile } from "openai";

import type { AiProcessor } from "../application/ports.js";

export interface OpenAiClientPort {
  audio: {
    transcriptions: {
      create(input: {
        file: File;
        model: string;
      }): PromiseLike<{ text: string }>;
    };
  };
  responses: {
    create(input: {
      model: string;
      instructions: string;
      input: string;
    }): PromiseLike<{ output_text: string }>;
  };
}

export interface OpenAiProcessorOptions {
  transcriptionModel: string;
  summaryModel: string;
}

const SUMMARY_INSTRUCTIONS =
  "Write a concise NoteDude note summary of this audio transcript. Preserve concrete decisions, names, dates, and action items. Return only the summary.";

export class OpenAiProcessor implements AiProcessor {
  readonly transcriptionModel: string;
  readonly summaryModel: string;

  constructor(
    private readonly client: OpenAiClientPort,
    options: OpenAiProcessorOptions,
  ) {
    this.transcriptionModel = options.transcriptionModel.trim();
    this.summaryModel = options.summaryModel.trim();
    if (this.transcriptionModel === "" || this.summaryModel === "") {
      throw new Error("Both OpenAI model identifiers are required.");
    }
  }

  async transcribe(input: {
    bytes: Buffer;
    mimeType: string;
    filename: string;
  }): Promise<string> {
    const file = await toFile(input.bytes, input.filename, {
      type: input.mimeType,
    });
    const transcription = await this.client.audio.transcriptions.create({
      file,
      model: this.transcriptionModel,
    });
    return transcription.text.trim();
  }

  async summarize(transcript: string): Promise<string> {
    const response = await this.client.responses.create({
      model: this.summaryModel,
      instructions: SUMMARY_INSTRUCTIONS,
      input: transcript,
    });
    return response.output_text.trim();
  }
}
