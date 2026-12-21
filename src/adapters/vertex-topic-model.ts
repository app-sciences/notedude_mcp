import {
  FinishReason,
  ThinkingLevel as GenAiThinkingLevel,
  type GenerateContentParameters,
  type GenerateContentResponse,
} from "@google/genai";

import {
  TopicModelError,
  type ThinkingLevel,
  type TopicModel,
  type TopicModelRequest,
  type TopicModelResult,
} from "../application/topics-ports.js";

// Gemini on Vertex AI (Google now calls it Gemini Enterprise Agent Platform) through @google/genai
// with the functions' service account. Spec: docs/specs/004-topics-worker.md (Model calls).
//
// The SDK refuses the request-level `store` and `cacheControl` options in this mode, so privacy
// rests on project settings: request-response logging is off unless someone turns it on, and
// prompt caching is turned off with the project's cacheConfig. VertexCacheGuard checks the
// latter before any note text leaves the worker.

export interface GenAiModels {
  generateContent(
    params: GenerateContentParameters,
  ): Promise<GenerateContentResponse>;
}

export interface VertexTopicModelOptions {
  readonly model: string;
  readonly fallbackModel: string;
  /** Per attempt; the SDK retries 408, 429 and 5xx answers. */
  readonly timeoutMs?: number;
  readonly retryAttempts?: number;
}

export interface CachingCheck {
  /** Throws a TopicModelError unless the project's prompt caching is off. */
  ensureCachingOff(): Promise<void>;
}

const THINKING: Record<ThinkingLevel, GenAiThinkingLevel> = {
  minimal: GenAiThinkingLevel.MINIMAL,
  low: GenAiThinkingLevel.LOW,
  medium: GenAiThinkingLevel.MEDIUM,
  high: GenAiThinkingLevel.HIGH,
};

/** Finish reasons that mean the answer was withheld, not that it ended. */
const WITHHELD = new Set<string>([
  FinishReason.SAFETY,
  FinishReason.RECITATION,
  FinishReason.LANGUAGE,
  FinishReason.BLOCKLIST,
  FinishReason.PROHIBITED_CONTENT,
  FinishReason.SPII,
  FinishReason.IMAGE_SAFETY,
  FinishReason.IMAGE_PROHIBITED_CONTENT,
]);

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_RETRY_ATTEMPTS = 3;

function statusOf(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : null;
}

/** Maps an SDK failure to a kind; the message never carries request text. */
export function toTopicModelError(error: unknown): TopicModelError {
  if (error instanceof TopicModelError) return error;
  const status = statusOf(error);
  if (status === null) {
    return new TopicModelError("unavailable", "vertex: request failed");
  }
  if (status === 408 || status === 429 || status >= 500) {
    return new TopicModelError("unavailable", `vertex: HTTP ${status}`);
  }
  if (status === 401 || status === 403 || status === 404) {
    return new TopicModelError("misconfigured", `vertex: HTTP ${status}`);
  }
  return new TopicModelError("invalid-request", `vertex: HTTP ${status}`);
}

export class VertexTopicModel implements TopicModel {
  readonly provider = "vertex-ai";
  readonly model: string;
  readonly fallbackModel: string;
  private readonly timeoutMs: number;
  private readonly retryAttempts: number;

  constructor(
    private readonly models: GenAiModels,
    private readonly caching: CachingCheck,
    options: VertexTopicModelOptions,
  ) {
    this.model = options.model.trim();
    this.fallbackModel = options.fallbackModel.trim();
    if (this.model === "" || this.fallbackModel === "") {
      throw new Error("Both Topics model identifiers are required.");
    }
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retryAttempts = options.retryAttempts ?? DEFAULT_RETRY_ATTEMPTS;
  }

  async generate(request: TopicModelRequest): Promise<TopicModelResult> {
    await this.caching.ensureCachingOff();
    const model = request.model ?? this.model;
    let response: GenerateContentResponse;
    try {
      response = await this.models.generateContent({
        model,
        contents: request.prompt,
        config: {
          systemInstruction: request.system,
          responseMimeType: "application/json",
          responseJsonSchema: request.schema,
          thinkingConfig: { thinkingLevel: THINKING[request.thinking] },
          labels: { feature: "topics", step: request.step },
          httpOptions: {
            timeout: this.timeoutMs,
            retryOptions: {
              attempts: this.retryAttempts,
              initialDelay: 2,
              maxDelay: 20,
            },
          },
        },
      });
    } catch (error) {
      throw toTopicModelError(error);
    }

    const blockReason = response.promptFeedback?.blockReason;
    if (blockReason) {
      throw new TopicModelError("blocked", `vertex: prompt ${blockReason}`);
    }
    const finishReason = response.candidates?.[0]?.finishReason;
    if (finishReason && WITHHELD.has(finishReason)) {
      throw new TopicModelError("blocked", `vertex: finish ${finishReason}`);
    }
    if (finishReason === FinishReason.MAX_TOKENS) {
      throw new TopicModelError("truncated", "vertex: finish MAX_TOKENS");
    }
    const text = response.text;
    if (text === undefined || text.trim() === "") {
      throw new TopicModelError("invalid-json", "vertex: empty answer");
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new TopicModelError("invalid-json", "vertex: answer isn't JSON");
    }
    const usage = response.usageMetadata;
    return {
      json,
      inputTokens: usage?.promptTokenCount ?? 0,
      outputTokens:
        (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
      model,
    };
  }
}

export interface CacheConfigSource {
  readonly project: string;
  readonly location: string;
  readonly getAccessToken: () => Promise<string>;
  readonly fetch?: typeof fetch;
}

/** Reads `projects/{project}/cacheConfig`; viewing it needs roles/aiplatform.user or viewer. */
export function cacheConfigReader(
  source: CacheConfigSource,
): () => Promise<unknown> {
  const host =
    source.location === "global"
      ? "aiplatform.googleapis.com"
      : `${source.location}-aiplatform.googleapis.com`;
  const url = `https://${host}/v1/projects/${encodeURIComponent(source.project)}/cacheConfig`;
  const doFetch = source.fetch ?? fetch;
  return async () => {
    let response: Response;
    try {
      const token = await source.getAccessToken();
      response = await doFetch(url, {
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch {
      throw new TopicModelError(
        "unavailable",
        "vertex: couldn't read cacheConfig",
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw new TopicModelError(
        "misconfigured",
        `vertex: cacheConfig HTTP ${response.status}`,
      );
    }
    if (!response.ok) {
      throw new TopicModelError(
        "unavailable",
        `vertex: cacheConfig HTTP ${response.status}`,
      );
    }
    const body: unknown = await response.json();
    return body;
  };
}

export const CACHE_CHECK_TTL_MS = 10 * 60_000;

/**
 * Refuses to let note text out while the project's prompt caching is on. A passing check is
 * remembered for ten minutes; a failing one is retried on the next call.
 */
export class VertexCacheGuard implements CachingCheck {
  private checkedAt: number | null = null;

  constructor(
    private readonly read: () => Promise<unknown>,
    private readonly clock: () => number = Date.now,
  ) {}

  async ensureCachingOff(): Promise<void> {
    const now = this.clock();
    if (this.checkedAt !== null && now - this.checkedAt < CACHE_CHECK_TTL_MS) {
      return;
    }
    const config = await this.read();
    const disabled =
      typeof config === "object" &&
      config !== null &&
      (config as { disableCache?: unknown }).disableCache === true;
    if (!disabled) {
      this.checkedAt = null;
      throw new TopicModelError(
        "misconfigured",
        "vertex: prompt caching is on for this project; turn it off before enabling Topics",
      );
    }
    this.checkedAt = now;
  }
}
