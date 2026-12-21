import { describe, expect, it } from "vitest";

import {
  MAX_SPOKEN_TAG_WORDS,
  resolveSpokenTag,
  splitSpokenTag,
  tagUsage,
} from "../../src/domain/spoken-tag.js";

describe("splitSpokenTag", () => {
  it("takes everything after a trailing 'pound pound' as the tag words", () => {
    expect(
      splitSpokenTag("Call Sam about the contract pound pound tasks today"),
    ).toEqual({
      body: "Call Sam about the contract",
      words: ["tasks", "today"],
    });
  });

  it("copes with the punctuation and capitalization a transcriber adds", () => {
    expect(
      splitSpokenTag("Call Sam about the contract. Pound, pound: Tasks Today."),
    ).toEqual({
      body: "Call Sam about the contract",
      words: ["tasks", "today"],
    });
    expect(splitSpokenTag("Buy milk POUND-POUND groceries")).toEqual({
      body: "Buy milk",
      words: ["groceries"],
    });
  });

  it("uses the last marker, keeping anything before it in the body", () => {
    expect(splitSpokenTag("say pound pound a b then pound pound c d")).toEqual({
      body: "say pound pound a b then",
      words: ["c", "d"],
    });
  });

  it("folds diacritics and splits on anything that is not a letter or digit", () => {
    expect(splitSpokenTag("Note pound pound Café Q3-2026 plans")).toEqual({
      body: "Note",
      words: ["cafe", "q3", "2026", "plans"],
    });
  });

  it("returns the body empty when only the tag was spoken", () => {
    expect(splitSpokenTag("pound pound shopping")).toEqual({
      body: "",
      words: ["shopping"],
    });
  });

  it("does not treat a single 'pound', or a marker with no words, as a tag", () => {
    expect(splitSpokenTag("It weighs a pound or so")).toBeNull();
    expect(splitSpokenTag("A pound of apples and a pound of pears")).toBeNull();
    expect(splitSpokenTag("Remember this pound pound")).toBeNull();
    expect(splitSpokenTag("Remember this pound pound ...")).toBeNull();
  });

  it("does not match inside other words", () => {
    expect(splitSpokenTag("compound pound pound tag")).toEqual({
      body: "compound",
      words: ["tag"],
    });
    expect(splitSpokenTag("compoundpound poundpound tag")).toBeNull();
  });

  it("leaves text alone when the phrase is too long to be a tag", () => {
    const words = Array.from(
      { length: MAX_SPOKEN_TAG_WORDS + 1 },
      (_, i) => `w${i}`,
    );

    expect(splitSpokenTag(`note pound pound ${words.join(" ")}`)).toBeNull();
    expect(
      splitSpokenTag(
        `note pound pound ${words.slice(0, MAX_SPOKEN_TAG_WORDS).join(" ")}`,
      ),
    ).not.toBeNull();
  });
});

describe("tagUsage", () => {
  it("counts how often each tag appears across notes, lower-cased", () => {
    const usage = tagUsage([
      "Call Sam #Work #task-today",
      "Plan #work",
      "Nothing here",
    ]);

    expect(usage.get("#work")).toBe(2);
    expect(usage.get("#task-today")).toBe(1);
    expect(usage.size).toBe(2);
  });
});

describe("resolveSpokenTag", () => {
  const usage = new Map([
    ["#task-today", 5],
    ["#work", 9],
    ["#to-do", 2],
    ["#todo", 4],
    ["#q3_plans", 1],
  ]);

  it("reuses an existing tag whose words are all the spoken words", () => {
    expect(resolveSpokenTag(["q3", "plans"], usage)).toEqual({
      tag: "#q3_plans",
      existing: true,
    });
  });

  it.each([
    ["task", "#task"],
    ["task backlog", "#task"],
    ["tasks backlog", "#task"],
    ["tasks short term", "#task"],
    ["tasks inbox", "#task"],
    ["task to do", "#task-todo"],
    ["tasks todo", "#task-todo"],
    ["task today", "#task-today"],
    ["tasks today", "#task-today"],
    ["tasks to day", "#task-today"],
    ["task done", "#task-done"],
    ["tasks done", "#task-done"],
  ])("files %j under the task list %s", (spoken, tag) => {
    expect(resolveSpokenTag(spoken.split(" "), new Map()).tag).toBe(tag);
  });

  it("uses a task list's current tag even when the notes only have an older one", () => {
    expect(
      resolveSpokenTag(["tasks", "today"], new Map([["#tasks-today", 5]])),
    ).toEqual({ tag: "#task-today", existing: true });
    expect(resolveSpokenTag(["tasks", "today"], new Map())).toEqual({
      tag: "#task-today",
      existing: false,
    });
  });

  it("ignores case, hyphens, underscores and spacing when matching", () => {
    expect(resolveSpokenTag(["q3", "plans"], usage).tag).toBe("#q3_plans");
    expect(resolveSpokenTag(["q", "3", "plans"], usage).tag).toBe("#q3_plans");
  });

  it("prefers the most used tag when several share a key", () => {
    expect(resolveSpokenTag(["to", "do"], usage).tag).toBe("#todo");
  });

  it("breaks a usage tie alphabetically so the choice is stable", () => {
    const tied = new Map([
      ["#b-c", 1],
      ["#bc", 1],
    ]);

    expect(resolveSpokenTag(["b", "c"], tied).tag).toBe("#b-c");
  });

  it("creates a lowercase, hyphen-separated tag when nothing matches", () => {
    expect(resolveSpokenTag(["Grocery", "Run"], usage)).toEqual({
      tag: "#grocery-run",
      existing: false,
    });
    expect(resolveSpokenTag(["tasks"], usage).existing).toBe(false);
  });

  it("does not match a longer tag that merely contains the words", () => {
    expect(
      resolveSpokenTag(["work"], new Map([["#work-projects", 3]])),
    ).toEqual({
      tag: "#work",
      existing: false,
    });
  });
});
