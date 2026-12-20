import {
  ApiError,
  FinishReason,
  GenerateContentResponse,
  ThinkingLevel,
  type GenerateContentParameters,
} from "@google/genai";
import { describe, expect, it, vi } from "vitest";

import {
  CACHE_CHECK_TTL_MS,
  VertexCacheGuard,
  VertexTopicModel,
  cacheConfigReader,
  toTopicModelError,
} from "../../src/adapters/vertex-topic-model.js";
import {
  TopicModelError,
  type TopicModelRequest,
} from "../../src/application/topics-ports.js";

// Spec: docs/specs/004-topics-worker.md (Model calls). Issue #57.

const REQUEST: TopicModelRequest = {
  step: "compile",
  system: "system text",
  prompt: '<passage id="p1">Budget is $4,500.</passage>',
  schema: { type: "object" },
  thinking: "low",
};

function answer(
  text: string | null,
  extra: Partial<GenerateContentResponse> = {},
): GenerateContentResponse {
  return Object.assign(new GenerateContentResponse(), {
    candidates: [
      {
        content: { role: "model", parts: text === null ? [] : [{ text }] },
        finishReason: FinishReason.STOP,
      },
    ],
    usageMetadata: {
      promptTokenCount: 120,
      candidatesTokenCount: 30,
      thoughtsTokenCount: 50,
    },
    ...extra,
  });
}

const cachingOff = { ensureCachingOff: async () => undefined };

function modelWith(
  reply: (
    params: GenerateContentParameters,
  ) => GenerateContentResponse | Promise<GenerateContentResponse>,
  caching = cachingOff,
) {
  const generateContent = vi.fn(async (params: GenerateContentParameters) =>
    reply(params),
  );
  const model = new VertexTopicModel({ generateContent }, caching, {
    model: " gemini-3.5-flash-lite ",
    fallbackModel: "gemini-3.8-flash",
  });
  return { model, generateContent };
}

describe("VertexTopicModel", () => {
  it("asks for JSON against the step's schema with the step's thinking level and labels", async () => {
    const { model, generateContent } = modelWith(() =>
      answer('{"summary":[],"sections":[]}'),
    );
    const result = await model.generate(REQUEST);
    expect(result).toEqual({
      json: { summary: [], sections: [] },
      inputTokens: 120,
      outputTokens: 80,
      model: "gemini-3.5-flash-lite",
    });
    const params = generateContent.mock.calls[0]![0];
    expect(params.model).toBe("gemini-3.5-flash-lite");
    expect(params.contents).toBe(REQUEST.prompt);
    expect(params.config).toMatchObject({
      systemInstruction: "system text",
      responseMimeType: "application/json",
      responseJsonSchema: { type: "object" },
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      labels: { feature: "topics", step: "compile" },
      httpOptions: { timeout: 120_000, retryOptions: { attempts: 3 } },
    });
    // The SDK throws on these in Vertex AI mode; privacy is a project setting there.
    expect(params.config).not.toHaveProperty("store");
    expect(params.config).not.toHaveProperty("cacheControl");
    expect(model.provider).toBe("vertex-ai");
  });

  it("uses the requested model and maps every thinking level", async () => {
    const { model, generateContent } = modelWith(() => answer("{}"));
    for (const thinking of ["minimal", "low", "medium", "high"] as const) {
      await model.generate({ ...REQUEST, thinking, model: "gemini-3.8-flash" });
    }
    expect(
      generateContent.mock.calls.map((c) => [
        c[0].model,
        c[0].config?.thinkingConfig?.thinkingLevel,
      ]),
    ).toEqual([
      ["gemini-3.8-flash", ThinkingLevel.MINIMAL],
      ["gemini-3.8-flash", ThinkingLevel.LOW],
      ["gemini-3.8-flash", ThinkingLevel.MEDIUM],
      ["gemini-3.8-flash", ThinkingLevel.HIGH],
    ]);
  });

  it("refuses to send anything while the caching check fails", async () => {
    const caching = {
      ensureCachingOff: async () => {
        throw new TopicModelError("misconfigured", "caching on");
      },
    };
    const { model, generateContent } = modelWith(() => answer("{}"), caching);
    await expect(model.generate(REQUEST)).rejects.toMatchObject({
      kind: "misconfigured",
    });
    expect(generateContent).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a blocked prompt",
      answer("{}", {
        promptFeedback: { blockReason: "PROHIBITED_CONTENT" as never },
      }),
      "blocked",
    ],
    [
      "a withheld answer",
      answer("{}", { candidates: [{ finishReason: FinishReason.SPII }] }),
      "blocked",
    ],
    [
      "a cut-off answer",
      answer('{"a":', {
        candidates: [
          {
            content: { parts: [{ text: '{"a":' }] },
            finishReason: FinishReason.MAX_TOKENS,
          },
        ],
      }),
      "truncated",
    ],
    ["an empty answer", answer(null), "invalid-json"],
    [
      "prose instead of JSON",
      answer("Sure! Here is the page."),
      "invalid-json",
    ],
  ])("raises a typed error for %s", async (_name, response, kind) => {
    const { model } = modelWith(() => response);
    await expect(model.generate(REQUEST)).rejects.toMatchObject({ kind });
  });

  it("counts missing usage as zero", async () => {
    const { model } = modelWith(() => answer("{}", { usageMetadata: {} }));
    expect(await model.generate(REQUEST)).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
    });
  });

  it("maps transport and HTTP failures without echoing the request", async () => {
    const { model } = modelWith(() => {
      throw new ApiError({
        message: `bad request: ${REQUEST.prompt}`,
        status: 400,
      });
    });
    const error = await model.generate(REQUEST).catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: "invalid-request" });
    expect(String((error as Error).message)).not.toContain("4,500");

    expect(
      toTopicModelError(new ApiError({ message: "x", status: 429 })).kind,
    ).toBe("unavailable");
    expect(
      toTopicModelError(new ApiError({ message: "x", status: 503 })).kind,
    ).toBe("unavailable");
    expect(
      toTopicModelError(new ApiError({ message: "x", status: 408 })).kind,
    ).toBe("unavailable");
    expect(
      toTopicModelError(new ApiError({ message: "x", status: 403 })).kind,
    ).toBe("misconfigured");
    expect(
      toTopicModelError(new ApiError({ message: "x", status: 404 })).kind,
    ).toBe("misconfigured");
    expect(toTopicModelError(new TypeError("fetch failed")).kind).toBe(
      "unavailable",
    );
    expect(toTopicModelError("odd").kind).toBe("unavailable");
    const typed = new TopicModelError("blocked", "already typed");
    expect(toTopicModelError(typed)).toBe(typed);
  });

  it("requires both model ids", () => {
    expect(
      () =>
        new VertexTopicModel({ generateContent: vi.fn() }, cachingOff, {
          model: " ",
          fallbackModel: "x",
        }),
    ).toThrow();
  });
});

describe("VertexCacheGuard", () => {
  it("passes only when caching is disabled, and remembers a pass for ten minutes", async () => {
    let now = 1_000;
    const read = vi.fn(async (): Promise<unknown> => ({
      name: "projects/p/cacheConfig",
      disableCache: true,
    }));
    const guard = new VertexCacheGuard(read, () => now);
    await guard.ensureCachingOff();
    now += CACHE_CHECK_TTL_MS - 1;
    await guard.ensureCachingOff();
    expect(read).toHaveBeenCalledTimes(1);
    now += 1;
    await guard.ensureCachingOff();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ name: "projects/p/cacheConfig" }],
    [{ disableCache: false }],
    [null],
    ["true"],
  ])("refuses when the config is %j", async (config) => {
    const guard = new VertexCacheGuard(
      async () => config,
      () => 0,
    );
    await expect(guard.ensureCachingOff()).rejects.toMatchObject({
      kind: "misconfigured",
    });
  });
});

describe("cacheConfigReader", () => {
  const ok = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status });

  it("reads the regional endpoint with the service account's token", async () => {
    const fetchFn = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        ok({ disableCache: true }),
    );
    const read = cacheConfigReader({
      project: "notedude-dev",
      location: "us-central1",
      getAccessToken: async () => "token-1",
      fetch: fetchFn,
    });
    expect(await read()).toEqual({ disableCache: true });
    expect(fetchFn.mock.calls[0]![0]).toBe(
      "https://us-central1-aiplatform.googleapis.com/v1/projects/notedude-dev/cacheConfig",
    );
    expect(fetchFn.mock.calls[0]![1]).toMatchObject({
      headers: { Authorization: "Bearer token-1" },
    });
  });

  it("uses the global host for the global location", async () => {
    const fetchFn = vi.fn(async (_url: string | URL | Request) => ok({}));
    await cacheConfigReader({
      project: "p",
      location: "global",
      getAccessToken: async () => "t",
      fetch: fetchFn,
    })();
    expect(fetchFn.mock.calls[0]![0]).toBe(
      "https://aiplatform.googleapis.com/v1/projects/p/cacheConfig",
    );
  });

  it("calls a permission error misconfigured and anything else unavailable", async () => {
    const reader = (response: () => Promise<Response>) =>
      cacheConfigReader({
        project: "p",
        location: "us-central1",
        getAccessToken: async () => "t",
        fetch: response,
      });
    await expect(reader(async () => ok({}, 403))()).rejects.toMatchObject({
      kind: "misconfigured",
    });
    await expect(reader(async () => ok({}, 500))()).rejects.toMatchObject({
      kind: "unavailable",
    });
    await expect(
      reader(async () => Promise.reject(new TypeError("offline")))(),
    ).rejects.toMatchObject({ kind: "unavailable" });
    const noToken = cacheConfigReader({
      project: "p",
      location: "us-central1",
      getAccessToken: async () => Promise.reject(new Error("no creds")),
    });
    await expect(noToken()).rejects.toMatchObject({ kind: "unavailable" });
  });
});
