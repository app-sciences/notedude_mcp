import type {
  TopicModel,
  TopicModelRequest,
  TopicModelResult,
} from "../../src/application/topics-ports.js";

export type Script = (request: TopicModelRequest, call: number) => unknown;

/** A TopicModel that answers from a script and records every request. */
export class ScriptedTopicModel implements TopicModel {
  readonly model = "gemini-3.5-flash-lite";
  readonly fallbackModel = "gemini-3.8-flash";
  readonly provider = "test";
  readonly calls: TopicModelRequest[] = [];

  constructor(private readonly script: Script) {}

  callsFor(step: TopicModelRequest["step"]): TopicModelRequest[] {
    return this.calls.filter((c) => c.step === step);
  }

  async generate(request: TopicModelRequest): Promise<TopicModelResult> {
    this.calls.push(request);
    const answer = this.script(request, this.calls.length);
    if (answer instanceof Error) throw answer;
    return {
      json: answer,
      inputTokens: 100,
      outputTokens: 10,
      model: request.model ?? this.model,
    };
  }
}

/** Pulls `<passage id="...">` ids out of a prompt, in order. */
export function passageIdsIn(prompt: string): string[] {
  return [...prompt.matchAll(/<passage id="([^"]+)"/g)].map(
    (m) => m[1] as string,
  );
}

/** Pulls `<block index="n">` indices (not context blocks) out of a chunk prompt. */
export function blockIndicesIn(prompt: string): number[] {
  return [...prompt.matchAll(/<block index="(\d+)">/g)].map((m) =>
    Number(m[1]),
  );
}
