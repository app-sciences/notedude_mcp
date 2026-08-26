import { describe, expect, it } from "vitest";

import {
  AudioInputError,
  decodeAudioInput,
  normalizeTags,
} from "../../src/domain/audio-input.js";
import {
  extractTags,
  hasExactTag,
  titleFromContent,
} from "../../src/domain/note.js";

describe("decodeAudioInput", () => {
  it("decodes byte-identical audio and sanitizes the display filename", () => {
    const original = Buffer.from([0, 1, 2, 127, 128, 254, 255]);

    const result = decodeAudioInput({
      audioBase64: original.toString("base64"),
      mimeType: "audio/mpeg",
      filename: "../../Standup.MP3",
    });

    expect(result.bytes).toEqual(original);
    expect(result.mimeType).toBe("audio/mpeg");
    expect(result.filename).toBe("Standup.MP3");
    expect(result.extension).toBe("mp3");
  });

  it("accepts unpadded base64", () => {
    const result = decodeAudioInput({
      audioBase64: "AQI",
      mimeType: "audio/wav",
    });

    expect(result.bytes).toEqual(Buffer.from([1, 2]));
    expect(result.filename).toBe("audio.wav");
  });

  it.each([
    ["empty audio", "", "audio/mpeg"],
    ["malformed base64", "not base64!", "audio/mpeg"],
    ["unsupported MIME type", "AQI=", "video/mp4"],
  ])("rejects %s", (_name, audioBase64, mimeType) => {
    expect(() => decodeAudioInput({ audioBase64, mimeType })).toThrow(
      AudioInputError,
    );
  });

  it("rejects input over the configured byte limit", () => {
    expect(() =>
      decodeAudioInput(
        {
          audioBase64: Buffer.alloc(4).toString("base64"),
          mimeType: "audio/ogg",
        },
        { maxBytes: 3 },
      ),
    ).toThrow(/at most 3 bytes/i);
  });
});

describe("tag semantics", () => {
  it("normalizes, lowercases, and de-duplicates tags", () => {
    expect(
      normalizeTags(["Work", "#work", "#Tasks-Today", "project_7"]),
    ).toEqual(["#work", "#tasks-today", "#project_7"]);
  });

  it.each(["", "#", "two words", "#bad.tag", "équipe"])(
    "rejects invalid tag %j",
    (tag) => {
      expect(() => normalizeTags([tag])).toThrow(AudioInputError);
    },
  );

  it("rejects more than 20 unique tags", () => {
    expect(() =>
      normalizeTags(Array.from({ length: 21 }, (_, index) => `tag-${index}`)),
    ).toThrow(/at most 20 tags/i);
  });

  it("extracts exact tags without partial matches", () => {
    const content = "Plan #Work, then #workshop and (#TASKS-TODAY).";

    expect(extractTags(content)).toEqual([
      "#work",
      "#workshop",
      "#tasks-today",
    ]);
    expect(hasExactTag(content, "#work")).toBe(true);
    expect(hasExactTag("Only #workshop", "#work")).toBe(false);
  });

  it("uses the first non-blank line as title", () => {
    expect(titleFromContent("\n  \nMeeting summary\nDetails")).toBe(
      "Meeting summary",
    );
    expect(titleFromContent("\n\t")).toBe("No Text Entered");
  });
});
