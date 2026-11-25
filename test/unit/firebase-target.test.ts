import { describe, expect, it } from "vitest";

import { resolveFirebaseTarget } from "../../src/firebase-target.js";

describe("resolveFirebaseTarget", () => {
  it("uses the host project when no data project is configured", () => {
    expect(
      resolveFirebaseTarget({
        dataProjectId: "",
        storageBucket: "",
        hostProjectId: "notedude-mcp",
      }),
    ).toEqual({ appOptions: undefined, projectId: "notedude-mcp" });
  });

  it("falls back to an empty project id when the host project is unknown", () => {
    expect(
      resolveFirebaseTarget({ dataProjectId: "", storageBucket: "" }),
    ).toEqual({ appOptions: undefined, projectId: "" });
  });

  it("targets the data project and its bucket when configured", () => {
    expect(
      resolveFirebaseTarget({
        dataProjectId: "notedude2",
        storageBucket: "notedude2.firebasestorage.app",
        hostProjectId: "notedude-mcp",
      }),
    ).toEqual({
      appOptions: {
        projectId: "notedude2",
        storageBucket: "notedude2.firebasestorage.app",
      },
      projectId: "notedude2",
    });
  });

  it("ignores surrounding whitespace in the parameters", () => {
    expect(
      resolveFirebaseTarget({
        dataProjectId: " notedude2 ",
        storageBucket: " notedude2.appspot.com\n",
      }).appOptions,
    ).toEqual({
      projectId: "notedude2",
      storageBucket: "notedude2.appspot.com",
    });
  });

  it("requires the bucket when a data project is set", () => {
    expect(() =>
      resolveFirebaseTarget({ dataProjectId: "notedude2", storageBucket: "" }),
    ).toThrow(/NOTEDUDE_STORAGE_BUCKET/);
  });

  it("rejects a bucket without a data project", () => {
    expect(() =>
      resolveFirebaseTarget({
        dataProjectId: "",
        storageBucket: "notedude2.appspot.com",
      }),
    ).toThrow(/NOTEDUDE_DATA_PROJECT_ID/);
  });

  it.each([
    "NoteDude2",
    "nd",
    "notedude2/other",
    "-notedude2",
    "gs://notedude2",
  ])("rejects the malformed project id %s", (dataProjectId) => {
    expect(() =>
      resolveFirebaseTarget({
        dataProjectId,
        storageBucket: "notedude2.appspot.com",
      }),
    ).toThrow(/NOTEDUDE_DATA_PROJECT_ID/);
  });

  it.each([
    "gs://notedude2.appspot.com",
    "Notedude2.appspot.com",
    "a",
    "bucket/path",
  ])("rejects the malformed bucket %s", (storageBucket) => {
    expect(() =>
      resolveFirebaseTarget({ dataProjectId: "notedude2", storageBucket }),
    ).toThrow(/NOTEDUDE_STORAGE_BUCKET/);
  });
});
