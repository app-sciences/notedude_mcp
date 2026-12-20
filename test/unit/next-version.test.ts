import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

function next(bump: string, tags: string[]) {
  const result = spawnSync("bash", ["ops/next-version.sh", bump], {
    input: tags.join("\n"),
    encoding: "utf8",
  });
  return { out: result.stdout.trim(), code: result.status };
}

describe("ops/next-version.sh", () => {
  it("starts from v0.0.0 when there are no tags", () => {
    expect(next("minor", []).out).toBe("v0.1.0");
    expect(next("patch", []).out).toBe("v0.0.1");
    expect(next("major", []).out).toBe("v1.0.0");
  });

  it("bumps the right part and resets the ones after it", () => {
    const tags = ["v1.2.3"];
    expect(next("patch", tags).out).toBe("v1.2.4");
    expect(next("minor", tags).out).toBe("v1.3.0");
    expect(next("major", tags).out).toBe("v2.0.0");
  });

  it("compares versions numerically, not as text", () => {
    expect(next("patch", ["v1.2.9", "v1.2.10", "v1.10.0", "v1.9.0"]).out).toBe(
      "v1.10.1",
    );
  });

  it("ignores tags that are not plain release versions", () => {
    expect(
      next("patch", ["v9.9.9-rc1", "nightly", "v2.0.0", "2.5.0"]).out,
    ).toBe("v2.0.1");
  });

  it("rejects an unknown bump", () => {
    expect(next("huge", ["v1.0.0"]).code).toBe(2);
    expect(next("", []).code).toBe(2);
  });
});
