import { beforeEach, describe, expect, it } from "vitest";

import type { TopicModelRequest } from "../../src/application/topics-ports.js";
import { TopicModelError } from "../../src/application/topics-ports.js";
import { TopicsBuilder } from "../../src/application/topics-builder.js";
import { PROMPT_VERSION } from "../../src/domain/topics-prompts.js";
import { MemoryTopicsStore } from "../helpers/memory-topics-store.js";
import {
  ScriptedTopicModel,
  blockIndicesIn,
  passageIdsIn,
  type Script,
} from "../helpers/scripted-topic-model.js";

// Spec: docs/specs/004-topics-worker.md (One build). Issue #57.

const UID = "user1";
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);

function passageTexts(prompt: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of prompt.matchAll(
    /<passage id="([^"]+)"[^>]*>\n([\s\S]*?)\n<\/passage>/g,
  ))
    out.set(m[1] as string, m[2] as string);
  return out;
}

function catalogIn(prompt: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of prompt.matchAll(/<topic id="([^"]+)">\ntitle: (.*)/g))
    out.set((m[2] as string).trim(), m[1] as string);
  return out;
}

/** Assigns any passage that mentions a keyword to the topic of that name, proposing it when new. */
function assignByKeyword(
  request: TopicModelRequest,
  keywords = ["Acme", "Garden"],
) {
  const catalog = catalogIn(request.prompt);
  return {
    passages: [...passageTexts(request.prompt)].map(([id, text]) => {
      const keyword = keywords.find((k) => text.includes(k));
      if (!keyword) return { id, topics: [] };
      const topicId = catalog.get(keyword);
      return topicId
        ? { id, topics: [{ topicId, primary: true, confidence: 0.9 }] }
        : {
            id,
            topics: [],
            proposed: {
              title: keyword,
              description: `${keyword} notes`,
              confidence: 0.8,
            },
          };
    }),
  };
}

/** A faithful page: one plain line per passage, citing it. */
function faithfulPage(request: TopicModelRequest) {
  const ids = passageIdsIn(request.prompt);
  return {
    summary: [
      {
        text: "What the notes say about this.",
        kind: "text",
        sources: ids.slice(0, 1),
      },
    ],
    sections: [
      {
        heading: "Notes",
        lines: ids.map((id) => ({
          text: "Mentioned in a note.",
          kind: "bullet",
          sources: [id],
        })),
      },
    ],
  };
}

function defaultScript(
  overrides: Partial<Record<TopicModelRequest["step"], Script>> = {},
): Script {
  return (request, call) => {
    const custom = overrides[request.step];
    if (custom) return custom(request, call);
    if (request.step === "assign") return assignByKeyword(request);
    if (request.step === "compile") return faithfulPage(request);
    throw new Error(`unexpected ${request.step}`);
  };
}

const words = (n: number, w: string) =>
  Array.from({ length: n }, (_, i) => `${w}${i}`).join(" ");

describe("TopicsBuilder", () => {
  let store: MemoryTopicsStore;
  let now: number;
  let ids: number;

  const builder = (
    model: ScriptedTopicModel,
    options: Partial<ConstructorParameters<typeof TopicsBuilder>[0]> = {},
  ) =>
    new TopicsBuilder({
      store,
      model,
      clock: () => now,
      excludeTag: "#private",
      dailyTokensPerUser: 1_000_000,
      dailyTokensGlobal: 10_000_000,
      newId: () => `topic${++ids}`,
      ...options,
    });

  beforeEach(() => {
    store = new MemoryTopicsStore();
    now = T0;
    ids = 0;
  });

  it("does nothing for a user who hasn't opted in, or while another build holds the lease", async () => {
    const model = new ScriptedTopicModel(defaultScript());
    store.setNote("n1", "Acme kickoff.");
    store.enqueue("n1", T0 - 1);
    store.enabled = false;
    expect((await builder(model).build(UID)).status).toBe("disabled");
    store.enabled = true;
    store.state = { ...store.state, leaseUntil: now + 1 };
    expect((await builder(model).build(UID)).status).toBe("leased");
    expect(model.calls).toHaveLength(0);
    expect(store.queue.size).toBe(1);
  });

  it("files short notes without chunking, keeps a new topic hidden until two notes back it, then compiles it", async () => {
    const model = new ScriptedTopicModel(defaultScript());
    store.setNote(
      "n1",
      "Acme kickoff call with Anna.\nBudget is $4,500.",
      T0 - 2 * DAY,
    );
    store.enqueue("n1", T0 - 5 * 60_000);

    const first = await builder(model).build(UID);
    expect(first.status).toBe("built");
    expect(model.callsFor("chunk")).toHaveLength(0);
    expect(model.callsFor("assign")).toHaveLength(1);
    expect(model.callsFor("compile")).toHaveLength(0);
    const acme = [...store.topics.values()][0]!;
    expect(acme).toMatchObject({
      title: "Acme",
      titleBy: "ai",
      status: "forming",
      passageCount: 1,
      page: null,
    });
    const p1 = [...store.passages.values()][0]!;
    expect(p1).toMatchObject({
      noteId: "n1",
      topicIds: [acme.id],
      needsAssign: false,
      archived: false,
      start: 0,
    });
    expect(p1.anchor.textHash).toBe(p1.textHash);
    expect(store.queue.size).toBe(0);
    expect(store.state).toMatchObject({
      buildStatus: "idle",
      leaseUntil: 0,
      lastBuiltAt: T0,
      tokensToday: 110,
    });

    now += 60_000;
    store.setNote("n2", "Acme contract signed.", T0 - DAY);
    store.enqueue("n2", now - 3 * 60_000);
    const second = await builder(model).build(UID);
    expect(second.topicsCompiled).toBe(1);
    const assignCall = model.callsFor("assign")[1]!;
    expect(assignCall.thinking).toBe("minimal");
    expect(passageIdsIn(assignCall.prompt)).toHaveLength(1);
    const compiled = store.topics.get(acme.id)!;
    expect(compiled).toMatchObject({
      status: "active",
      activatedAt: now,
      passageCount: 2,
      stale: false,
      model: "gemini-3.5-flash-lite",
      promptVersion: PROMPT_VERSION,
    });
    expect([...compiled.sourceNoteIds].sort()).toEqual(["n1", "n2"]);
    expect(compiled.passageRefs).toHaveLength(2);
    expect(compiled.page?.sections[0]?.lines).toHaveLength(2);
    const compileCall = model.callsFor("compile")[0]!;
    expect(compileCall.thinking).toBe("low");
    expect(compileCall.prompt.indexOf("Acme kickoff")).toBeLessThan(
      compileCall.prompt.indexOf("Acme contract"),
    );

    now += 60_000;
    store.enqueue("n2", now - 3 * 60_000);
    const callsBefore = model.calls.length;
    const third = await builder(model).build(UID);
    expect(third.status).toBe("built");
    expect(model.calls.length).toBe(callsBefore);
  });

  it("never sends a note with the exclusion tag and drops the passages it had", async () => {
    const model = new ScriptedTopicModel(defaultScript());
    store.setNote("n1", "Acme plan one.", T0 - 3 * DAY);
    store.setNote("n2", "Acme plan two.", T0 - 2 * DAY);
    store.enqueue("n1", T0 - DAY);
    store.enqueue("n2", T0 - DAY);
    await builder(model).build(UID);
    expect(store.passages.size).toBe(2);

    store.setNote(
      "n2",
      "Acme plan two, secret part. #private",
      T0 - 2 * DAY,
      T0,
    );
    store.setNote("n3", "Acme hidden thoughts #Private", T0);
    store.enqueue("n2", T0 - DAY);
    store.enqueue("n3", T0 - DAY);
    await builder(model).build(UID);
    const everything = model.calls.map((c) => c.prompt).join("\n");
    expect(everything).not.toContain("secret part");
    expect(everything).not.toContain("hidden thoughts");
    expect([...store.passages.values()].map((p) => p.noteId)).toEqual(["n1"]);
  });

  it("masks card numbers before any request", async () => {
    const model = new ScriptedTopicModel(defaultScript());
    store.setNote("n1", "Acme card 4111 1111 1111 1111 on file.", T0 - 2 * DAY);
    store.setNote("n2", "Acme second note.", T0 - DAY);
    store.enqueue("n1", T0 - DAY);
    store.enqueue("n2", T0 - DAY);
    await builder(model).build(UID);
    expect(model.callsFor("compile")).toHaveLength(1);
    for (const call of model.calls) {
      expect(call.prompt).not.toContain("4111");
    }
    expect(model.callsFor("assign")[0]!.prompt).toContain("[card number]");
  });

  it("chunks a long note once, then sends only the changed window on later edits", async () => {
    const paragraphs = [
      "Acme",
      "Acme",
      "Acme",
      "Garden",
      "Garden",
      "Garden",
    ].map((w, i) => `${w} paragraph ${i}: ${words(30, "w")}.`);
    store.setNote("long", paragraphs.join("\n\n"), T0 - DAY);
    store.enqueue("long", T0 - DAY);
    const chunk: Script = (request) => {
      const indices = blockIndicesIn(request.prompt);
      if (indices[0] === 0 && indices.length === 6) {
        return {
          groups: [
            { blocks: [0, 2], subject: "Acme part" },
            { blocks: [3, 5], subject: "Garden part" },
          ],
        };
      }
      return {
        groups: [
          { blocks: [indices[0], indices.at(-1)], subject: "Edited part" },
        ],
      };
    };
    const model = new ScriptedTopicModel(defaultScript({ chunk }));
    await builder(model).build(UID);
    expect(model.callsFor("chunk")).toHaveLength(1);
    expect(model.callsFor("chunk")[0]!.thinking).toBe("minimal");
    const firstIds = [...store.passages.values()]
      .sort((a, b) => a.start - b.start)
      .map((p) => p.id);
    expect(firstIds).toHaveLength(2);
    expect([...store.passages.values()].map((p) => p.subject).sort()).toEqual([
      "Acme part",
      "Garden part",
    ]);

    // Append a paragraph: one new block, no chunk call, only the new passage is assigned.
    store.setNote(
      "long",
      `${paragraphs.join("\n\n")}\n\nGarden addendum with more words.`,
      T0 - DAY,
      T0,
    );
    store.enqueue("long", T0 - DAY + 1);
    await builder(model).build(UID);
    expect(model.callsFor("chunk")).toHaveLength(1);
    const lastAssign = model.callsFor("assign").at(-1)!;
    expect(passageIdsIn(lastAssign.prompt)).toHaveLength(1);
    expect(lastAssign.prompt).toContain("Garden addendum");
    const afterAppend = [...store.passages.values()].sort(
      (a, b) => a.start - b.start,
    );
    expect(afterAppend.map((p) => p.id).slice(0, 2)).toEqual(firstIds);
    expect(afterAppend[2]!.subject).toBe("Garden addendum with more words.");

    // Edit inside the first passage: only its blocks are re-chunked, with read-only context after.
    const edited = [...paragraphs];
    edited[1] = `Acme paragraph 1 rewritten: ${words(30, "x")}.`;
    store.setNote(
      "long",
      `${edited.join("\n\n")}\n\nGarden addendum with more words.`,
      T0 - DAY,
      T0 + 1,
    );
    store.enqueue("long", T0 - DAY + 2);
    await builder(model).build(UID);
    const lastChunk = model.callsFor("chunk").at(-1)!;
    expect(blockIndicesIn(lastChunk.prompt)).toEqual([0, 1, 2]);
    expect(lastChunk.prompt).toContain('<block index="3" context="true">');
    const afterEdit = [...store.passages.values()].sort(
      (a, b) => a.start - b.start,
    );
    expect(afterEdit.map((p) => p.subject)).toEqual([
      "Edited part",
      "Garden part",
      "Garden addendum with more words.",
    ]);
    expect(afterEdit[1]!.id).toBe(firstIds[1]);
  });

  it("retries a bad chunk answer once, then falls back to one passage per block", async () => {
    store.setNote(
      "long",
      [0, 1, 2]
        .map((i) => `Acme paragraph ${i}: ${words(60, "w")}.`)
        .join("\n\n"),
      T0 - DAY,
    );
    store.enqueue("long", T0 - DAY);
    const model = new ScriptedTopicModel(
      defaultScript({
        chunk: () => ({ groups: [{ blocks: [0, 0], subject: "gap" }] }),
      }),
    );
    await builder(model).build(UID);
    expect(model.callsFor("chunk")).toHaveLength(2);
    expect(store.passages.size).toBe(3);
  });

  it("retries a compile whose lines invent details, and keeps the old page when every attempt fails", async () => {
    store.setNote("n1", "Acme budget is $4,500.", T0 - 2 * DAY);
    store.setNote("n2", "Acme kickoff with Anna.", T0 - DAY);
    store.enqueue("n1", T0 - DAY);
    store.enqueue("n2", T0 - DAY);
    const inventing = (request: TopicModelRequest) => {
      const page = faithfulPage(request);
      page.sections[0]!.lines[0] = {
        text: "Budget raised to $9,999.",
        kind: "bullet",
        sources: [passageIdsIn(request.prompt)[0]!],
      };
      return page;
    };
    const model: ScriptedTopicModel = new ScriptedTopicModel(
      defaultScript({
        compile: (request) =>
          model.callsFor("compile").length === 1
            ? inventing(request)
            : faithfulPage(request),
      }),
    );
    await builder(model).build(UID);
    expect(
      model.callsFor("compile").map((c) => [c.thinking, c.model ?? "main"]),
    ).toEqual([
      ["low", "main"],
      ["medium", "main"],
    ]);
    const topic = [...store.topics.values()][0]!;
    expect(topic.stale).toBe(false);
    expect(JSON.stringify(topic.page)).not.toContain("9,999");

    const alwaysInventing = new ScriptedTopicModel(
      defaultScript({ compile: inventing }),
    );
    store.setNote(
      "n2",
      "Acme kickoff with Anna, moved to Monday.",
      T0 - DAY,
      T0,
    );
    store.enqueue("n2", T0 - DAY + 5);
    const pageBefore = topic.page;
    await builder(alwaysInventing).build(UID);
    expect(
      alwaysInventing
        .callsFor("compile")
        .map((c) => [c.thinking, c.model ?? "main"]),
    ).toEqual([
      ["low", "main"],
      ["medium", "main"],
      ["low", "gemini-3.8-flash"],
    ]);
    const after = store.topics.get(topic.id)!;
    expect(after.stale).toBe(true);
    expect(after.page).toEqual(pageBefore);
  });

  it("falls back to the other model when the main one is unavailable or blocks a compile", async () => {
    store.setNote("n1", "Acme one.", T0 - 2 * DAY);
    store.setNote("n2", "Acme two.", T0 - DAY);
    store.enqueue("n1", T0 - DAY);
    store.enqueue("n2", T0 - DAY);
    const model = new ScriptedTopicModel(
      defaultScript({
        compile: (request) =>
          request.model
            ? faithfulPage(request)
            : new TopicModelError("unavailable", "503"),
      }),
    );
    await builder(model).build(UID);
    expect(model.callsFor("compile").map((c) => c.model ?? "main")).toEqual([
      "main",
      "gemini-3.8-flash",
    ]);
    expect([...store.topics.values()][0]!.page).not.toBeNull();
  });

  it("applies corrections in code without asking the model to assign again", async () => {
    const model = new ScriptedTopicModel(defaultScript());
    store.setNote("n1", "Acme one.", T0 - 3 * DAY);
    store.setNote("n2", "Acme two.", T0 - 2 * DAY);
    store.setNote("n3", "Acme three.", T0 - DAY);
    for (const id of ["n1", "n2", "n3"]) store.enqueue(id, T0 - DAY);
    await builder(model).build(UID);
    const acme = [...store.topics.values()][0]!;
    store.topics.set("other", {
      ...acme,
      id: "other",
      title: "Other",
      passageRefs: [],
      sourceNoteIds: [],
      passageCount: 0,
      inputHash: null,
      page: null,
    });
    const moved = [...store.passages.values()].find((p) => p.noteId === "n3")!;
    store.corrections = [
      {
        id: "c1",
        kind: "move",
        passageId: moved.id,
        fromTopicId: acme.id,
        toTopicId: "other",
        by: "user",
        createdAt: T0,
      },
    ];

    const assignsBefore = model.callsFor("assign").length;
    const compilesBefore = model.callsFor("compile").length;
    const result = await builder(model).build(UID);
    expect(result.status).toBe("built");
    expect(model.callsFor("assign").length).toBe(assignsBefore);
    expect(store.passages.get(moved.id)).toMatchObject({
      topicIds: ["other"],
      topics: [{ topicId: "other", primary: true, by: "user", confidence: 1 }],
    });
    expect(store.passages.get(moved.id)!.aiTopics[0]!.topicId).toBe(acme.id);
    expect(model.callsFor("compile").length - compilesBefore).toBe(2);
    expect(store.topics.get(acme.id)!.passageCount).toBe(2);
    expect(store.state.correctionsVersion).not.toBeNull();

    const quiet = await builder(model).build(UID);
    expect(quiet.status).toBe("empty");
  });

  it("locks renamed titles, retires merged and dismissed topics, and reassigns orphaned passages", async () => {
    const model = new ScriptedTopicModel(defaultScript());
    store.setNote("n1", "Acme one.", T0 - 3 * DAY);
    store.setNote("n2", "Acme two.", T0 - 2 * DAY);
    store.setNote("g1", "Garden one.", T0 - 3 * DAY);
    store.setNote("g2", "Garden two.", T0 - 2 * DAY);
    for (const id of ["n1", "n2", "g1", "g2"]) store.enqueue(id, T0 - DAY);
    await builder(model).build(UID);
    const byTitle = (t: string) =>
      [...store.topics.values()].find((x) => x.title === t)!;
    const acme = byTitle("Acme");
    const garden = byTitle("Garden");
    store.corrections = [
      {
        id: "c1",
        kind: "rename",
        topicId: acme.id,
        title: "Acme Corp",
        by: "user",
        createdAt: T0,
      },
      {
        id: "c2",
        kind: "dismiss",
        topicId: garden.id,
        title: "Garden",
        by: "user",
        createdAt: T0 + 1,
      },
    ];
    await builder(model).build(UID);
    expect(store.topics.get(acme.id)).toMatchObject({
      title: "Acme Corp",
      titleBy: "user",
    });
    expect(store.topics.get(garden.id)).toMatchObject({ status: "dismissed" });
    const lastAssign = model.callsFor("assign").at(-1)!;
    expect(lastAssign.prompt).toContain("Garden");
    expect(passageIdsIn(lastAssign.prompt)).toHaveLength(2);
    expect(
      [...store.topics.values()].filter(
        (t) => t.title === "Garden" && t.status !== "dismissed",
      ),
    ).toHaveLength(0);
  });

  it("keeps passages for the next build when an assign call fails", async () => {
    store.setNote("n1", "Acme one.", T0 - DAY);
    store.enqueue("n1", T0 - DAY);
    const failing = new ScriptedTopicModel(
      defaultScript({
        assign: () => new TopicModelError("unavailable", "down"),
      }),
    );
    const result = await builder(failing).build(UID);
    expect(result.status).toBe("built");
    expect(failing.callsFor("assign")).toHaveLength(2);
    expect([...store.passages.values()][0]).toMatchObject({
      needsAssign: true,
      topicIds: [],
    });

    const working = new ScriptedTopicModel(defaultScript());
    await builder(working).build(UID);
    expect([...store.passages.values()][0]).toMatchObject({
      needsAssign: false,
    });
    expect(store.topics.size).toBe(1);
  });

  it("deletes passages of deleted notes and AI topics left with none", async () => {
    const model = new ScriptedTopicModel(defaultScript());
    store.setNote("n1", "Acme one.", T0 - 2 * DAY);
    store.setNote("n2", "Acme two.", T0 - DAY);
    store.enqueue("n1", T0 - DAY);
    store.enqueue("n2", T0 - DAY);
    await builder(model).build(UID);
    expect(store.topics.size).toBe(1);
    store.notes.delete("n1");
    store.notes.delete("n2");
    store.enqueue("n1", T0 - DAY + 1);
    store.enqueue("n2", T0 - DAY + 1);
    await builder(model).build(UID);
    expect(store.passages.size).toBe(0);
    expect(store.topics.size).toBe(0);
  });

  it("keeps archived notes' passages but leaves them out of compiled pages", async () => {
    const model = new ScriptedTopicModel(defaultScript());
    store.setNote("n1", "Acme one.", T0 - 3 * DAY);
    store.setNote("n2", "Acme two.", T0 - 2 * DAY);
    store.setNote("n3", "Acme three.", T0 - DAY);
    for (const id of ["n1", "n2", "n3"]) store.enqueue(id, T0 - DAY);
    await builder(model).build(UID);
    store.setNote("n3", "Acme three. #archived", T0 - DAY, T0);
    store.enqueue("n3", T0 - DAY + 1);
    await builder(model).build(UID);
    const archived = [...store.passages.values()].find(
      (p) => p.noteId === "n3",
    )!;
    expect(archived.archived).toBe(true);
    const lastCompile = model.callsFor("compile").at(-1)!;
    expect(lastCompile.prompt).not.toContain("Acme three");
    const topic = [...store.topics.values()][0]!;
    expect([...topic.sourceNoteIds].sort()).toEqual(["n1", "n2"]);
  });

  it("pauses at the user's daily budget and at the global cap without touching the queue", async () => {
    const model = new ScriptedTopicModel(defaultScript());
    store.setNote("n1", "Acme one.", T0 - DAY);
    store.enqueue("n1", T0 - DAY);
    store.state = {
      ...store.state,
      tokensDay: "2026-12-20",
      tokensToday: 1_000_000,
    };
    const paused = await builder(model).build(UID);
    expect(paused.status).toBe("paused-user");
    expect(store.state).toMatchObject({
      buildStatus: "paused",
      pausedUntil: Date.UTC(2026, 11, 21),
      leaseUntil: 0,
    });
    expect(store.queue.size).toBe(1);

    store.state = {
      ...store.state,
      tokensDay: "2026-12-19",
      buildStatus: "idle",
      pausedUntil: null,
    };
    store.global.set("2026-12-20", 10_000_000);
    expect((await builder(model).build(UID)).status).toBe("paused-global");
    expect(model.calls).toHaveLength(0);
    expect(store.queue.size).toBe(1);
  });

  it("processes at most 50 notes per build, oldest change first", async () => {
    const model = new ScriptedTopicModel(defaultScript());
    for (let i = 0; i < 55; i++) {
      store.setNote(`n${i}`, `Plain note ${i}.`, T0 - DAY);
      store.enqueue(`n${i}`, T0 - DAY + (54 - i));
    }
    const result = await builder(model).build(UID);
    expect(result).toMatchObject({ notes: 50, remaining: 5 });
    expect([...store.queue.keys()].sort()).toEqual([
      "n0",
      "n1",
      "n2",
      "n3",
      "n4",
    ]);
  });

  it("marks the build failed and releases the lease when storing fails", async () => {
    const model = new ScriptedTopicModel(defaultScript());
    store.setNote("n1", "Acme one.", T0 - DAY);
    store.enqueue("n1", T0 - DAY);
    store.failApply = true;
    await expect(builder(model).build(UID)).rejects.toThrow("store down");
    expect(store.state).toMatchObject({ buildStatus: "failed", leaseUntil: 0 });
    expect(store.queue.size).toBe(1);
  });

  it("logs counts but never note text", async () => {
    const events: unknown[] = [];
    const model = new ScriptedTopicModel(defaultScript());
    store.setNote("n1", "Acme confidential plan.", T0 - 2 * DAY);
    store.setNote("n2", "Acme second.", T0 - DAY);
    store.enqueue("n1", T0 - DAY);
    store.enqueue("n2", T0 - DAY);
    await builder(model, {
      log: (event, data) => events.push({ event, data }),
    }).build(UID);
    expect(events.length).toBeGreaterThan(0);
    const logged = JSON.stringify(events);
    expect(logged).not.toContain("confidential");
    expect(logged).not.toContain("Acme");
  });

  it("stops calling the model when the budget runs out mid-build, then finishes the next day", async () => {
    const model = new ScriptedTopicModel(defaultScript());
    store.setNote("n1", "Acme one.", T0 - 2 * DAY);
    store.setNote("n2", "Acme two.", T0 - DAY);
    store.enqueue("n1", T0 - DAY);
    store.enqueue("n2", T0 - DAY);
    const result = await builder(model, { dailyTokensPerUser: 110 }).build(UID);
    expect(result).toMatchObject({
      status: "built",
      topicsCompiled: 0,
      topicsStale: 1,
      nextBuildAt: Date.UTC(2026, 11, 21),
    });
    expect(model.callsFor("compile")).toHaveLength(0);
    expect(store.state).toMatchObject({
      buildStatus: "paused",
      pausedUntil: Date.UTC(2026, 11, 21),
      tokensToday: 110,
    });
    expect([...store.topics.values()][0]).toMatchObject({
      status: "active",
      stale: true,
      page: null,
    });

    now = Date.UTC(2026, 11, 21, 0, 5);
    const nextDay = await builder(model, { dailyTokensPerUser: 110 }).build(
      UID,
    );
    expect(nextDay).toMatchObject({
      status: "built",
      topicsCompiled: 1,
      nextBuildAt: null,
    });
    expect([...store.topics.values()][0]).toMatchObject({ stale: false });
    expect(store.state).toMatchObject({
      buildStatus: "idle",
      tokensDay: "2026-12-21",
      tokensToday: 110,
    });
    expect(store.global.get("2026-12-20")).toBe(110);
    expect(store.global.get("2026-12-21")).toBe(110);
  });

  it("leaves a note queued instead of cutting it per block when the model can't be reached", async () => {
    store.setNote(
      "long",
      [0, 1, 2]
        .map((i) => `Acme paragraph ${i}: ${words(60, "w")}.`)
        .join("\n\n"),
      T0 - DAY,
    );
    store.enqueue("long", T0 - DAY);
    const model = new ScriptedTopicModel(
      defaultScript({ chunk: () => new TopicModelError("unavailable", "503") }),
    );
    const result = await builder(model).build(UID);
    expect(result).toMatchObject({
      status: "built",
      notes: 0,
      remaining: 1,
      nextBuildAt: T0 + 5 * 60_000,
    });
    expect(model.callsFor("chunk")).toHaveLength(2);
    expect(store.passages.size).toBe(0);
    expect(store.queue.size).toBe(1);
  });

  it("stops starting model calls when the build runs long and asks for another build", async () => {
    store.setNote("n1", "Acme one.", T0 - DAY);
    store.enqueue("n1", T0 - DAY);
    const model = new ScriptedTopicModel(defaultScript());
    let reads = 0;
    const slowClock = () => (reads++ === 0 ? T0 : T0 + 8 * 60_000);
    const result = await builder(model, { clock: slowClock }).build(UID);
    expect(result).toMatchObject({
      status: "built",
      notes: 1,
      nextBuildAt: T0,
    });
    expect(model.calls).toHaveLength(0);
    expect([...store.passages.values()][0]).toMatchObject({
      needsAssign: true,
    });
  });

  it("brings a dismissed topic back with its passages when the dismissal is undone", async () => {
    const model = new ScriptedTopicModel(defaultScript());
    store.setNote("g1", "Garden one.", T0 - 3 * DAY);
    store.setNote("g2", "Garden two.", T0 - 2 * DAY);
    store.enqueue("g1", T0 - DAY);
    store.enqueue("g2", T0 - DAY);
    await builder(model).build(UID);
    const garden = [...store.topics.values()][0]!;
    const dismissal = {
      id: "c1",
      kind: "dismiss" as const,
      topicId: garden.id,
      title: "Garden",
      by: "user" as const,
      createdAt: T0,
    };
    store.corrections = [dismissal];
    await builder(model).build(UID);
    expect(store.topics.get(garden.id)).toMatchObject({ status: "dismissed" });
    expect(
      [...store.passages.values()].every((p) => p.topicIds.length === 0),
    ).toBe(true);

    store.corrections = [{ ...dismissal, undoneAt: T0 + 1 }];
    const assignsBefore = model.callsFor("assign").length;
    await builder(model).build(UID);
    expect(model.callsFor("assign").length).toBe(assignsBefore);
    expect(store.topics.get(garden.id)).toMatchObject({
      status: "active",
      passageCount: 2,
      stale: false,
    });
    expect(
      [...store.passages.values()].every((p) => p.topicIds[0] === garden.id),
    ).toBe(true);
  });

  it("merges a topic into another and creates the topic a move names when the worker doesn't know it", async () => {
    const model = new ScriptedTopicModel(defaultScript());
    store.setNote("n1", "Acme one.", T0 - 3 * DAY);
    store.setNote("n2", "Acme two.", T0 - 2 * DAY);
    store.setNote("g1", "Garden one.", T0 - 3 * DAY);
    store.setNote("g2", "Garden two.", T0 - 2 * DAY);
    for (const id of ["n1", "n2", "g1", "g2"]) store.enqueue(id, T0 - DAY);
    await builder(model).build(UID);
    const byTitle = (t: string) =>
      [...store.topics.values()].find((x) => x.title === t)!;
    const acme = byTitle("Acme");
    const garden = byTitle("Garden");
    const g1 = [...store.passages.values()].find((p) => p.noteId === "g1")!;
    store.corrections = [
      {
        id: "c1",
        kind: "merge",
        topicId: garden.id,
        toTopicId: acme.id,
        by: "user",
        createdAt: T0,
      },
      {
        id: "c2",
        kind: "move",
        passageId: g1.id,
        fromTopicId: acme.id,
        toTopicId: "fresh",
        by: "user",
        createdAt: T0 + 1,
      },
      {
        id: "c3",
        kind: "rename",
        topicId: "fresh",
        title: "Backyard",
        by: "user",
        createdAt: T0 + 2,
      },
    ];
    await builder(model).build(UID);
    expect(store.topics.get(garden.id)).toMatchObject({
      status: "merged",
      mergedInto: acme.id,
    });
    expect(store.topics.get(acme.id)).toMatchObject({ passageCount: 3 });
    expect(store.topics.get("fresh")).toMatchObject({
      title: "Backyard",
      titleBy: "user",
      status: "active",
      passageCount: 1,
    });
    expect(store.passages.get(g1.id)!.topicIds).toEqual(["fresh"]);
    const freshCompile = model
      .callsFor("compile")
      .find((c) => c.prompt.startsWith("Topic: Backyard"))!;
    expect(freshCompile.prompt).toContain(`moved passage ${g1.id}`);
  });

  it("drops a waiting passage whose note gained the exclusion tag without sending it", async () => {
    store.setNote("n1", "Acme one.", T0 - DAY);
    store.enqueue("n1", T0 - DAY);
    const failing = new ScriptedTopicModel(
      defaultScript({
        assign: () => new TopicModelError("invalid-json", "bad"),
      }),
    );
    await builder(failing).build(UID);
    expect([...store.passages.values()][0]).toMatchObject({
      needsAssign: true,
    });

    store.setNote("n1", "Acme one. #private", T0 - DAY, T0);
    const model = new ScriptedTopicModel(defaultScript());
    await builder(model).build(UID);
    expect(model.calls).toHaveLength(0);
    expect(store.passages.size).toBe(0);
  });

  it("keeps a renamed topic with an empty page when its last passage goes", async () => {
    const model = new ScriptedTopicModel(defaultScript());
    store.setNote("n1", "Acme one.", T0 - 2 * DAY);
    store.setNote("n2", "Acme two.", T0 - DAY);
    store.enqueue("n1", T0 - DAY);
    store.enqueue("n2", T0 - DAY);
    await builder(model).build(UID);
    const acme = [...store.topics.values()][0]!;
    store.corrections = [
      {
        id: "c1",
        kind: "rename",
        topicId: acme.id,
        title: "Acme Corp",
        by: "user",
        createdAt: T0,
      },
    ];
    store.notes.clear();
    store.enqueue("n1", T0 - DAY + 1);
    store.enqueue("n2", T0 - DAY + 1);
    await builder(model).build(UID);
    expect(store.topics.get(acme.id)).toMatchObject({
      title: "Acme Corp",
      passageCount: 0,
      page: { summary: [], sections: [] },
    });
  });

  it("stops without retrying when the project is misconfigured", async () => {
    store.setNote("n1", "Acme one.", T0 - DAY);
    store.enqueue("n1", T0 - DAY);
    const model = new ScriptedTopicModel(
      defaultScript({
        assign: () => new TopicModelError("misconfigured", "caching on"),
      }),
    );
    const result = await builder(model).build(UID);
    expect(result).toMatchObject({
      status: "built",
      deferred: "misconfigured",
      nextBuildAt: null,
    });
    expect(model.callsFor("assign")).toHaveLength(1);
    expect([...store.passages.values()][0]).toMatchObject({
      needsAssign: true,
    });
  });

  it("compiles a big topic from its newest passages that fit, and lists every passage as a source", async () => {
    const model = new ScriptedTopicModel(defaultScript());
    for (let i = 0; i < 12; i++) {
      // About 20k characters per note, grouped into one passage by the chunk script: 7 fit in 160k.
      store.setNote(
        `n${i}`,
        `Acme part ${i}. ${"word ".repeat(4_000)}`,
        T0 - (20 - i) * DAY,
      );
      store.enqueue(`n${i}`, T0 - DAY);
    }
    const chunk: Script = (request) => {
      const indices = blockIndicesIn(request.prompt);
      return {
        groups: [
          { blocks: [indices[0], indices.at(-1)], subject: "Acme part" },
        ],
      };
    };
    const big = new ScriptedTopicModel(defaultScript({ chunk }));
    await builder(big).build(UID);
    const compile = big.callsFor("compile")[0]!;
    expect(passageIdsIn(compile.prompt)).toHaveLength(7);
    expect(compile.prompt).toContain("Acme part 5.");
    expect(compile.prompt).toContain("Acme part 11.");
    expect(compile.prompt).not.toContain("Acme part 4.");
    const topic = [...store.topics.values()][0]!;
    expect(topic.passageCount).toBe(12);
    expect(topic.updatedAt).toBe(T0);
    expect(model.calls).toHaveLength(0);
  });

  it("shows at most 200 forming topics in the catalog, newest first, and still joins older ones by title", async () => {
    for (let i = 0; i < 250; i++) {
      store.topics.set(`f${i}`, {
        id: `f${i}`,
        title: `Forming ${i}`,
        titleBy: "ai",
        description: "",
        status: "forming",
        mergedInto: null,
        page: null,
        passageRefs: [],
        sourceNoteIds: [],
        passageCount: 1,
        recentSubjects: [],
        stale: false,
        compiledAt: null,
        activatedAt: null,
        inputHash: null,
        model: null,
        provider: null,
        promptVersion: null,
        createdAt: i,
        updatedAt: i,
      });
    }
    store.setNote("n1", "About forming three.", T0 - DAY);
    store.enqueue("n1", T0 - DAY);
    const model = new ScriptedTopicModel(
      defaultScript({
        assign: (request) => ({
          passages: passageIdsIn(request.prompt).map((id) => ({
            id,
            topics: [],
            proposed: { title: "forming 3", description: "", confidence: 0.7 },
          })),
        }),
      }),
    );
    await builder(model).build(UID);
    const catalog = catalogIn(model.callsFor("assign")[0]!.prompt);
    expect(catalog.size).toBe(200);
    expect(catalog.has("Forming 249")).toBe(true);
    expect(catalog.has("Forming 3")).toBe(false);
    expect([...store.passages.values()][0]!.topicIds).toEqual(["f3"]);
    expect(store.topics.size).toBe(250);
  });
});
