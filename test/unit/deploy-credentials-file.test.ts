import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import * as prettier from "prettier";
import { describe, expect, it } from "vitest";

// google-github-actions/auth leaves a short-lived credentials file in the checkout for the rest
// of the deploy job (#60). The functions predeploy runs the format check over the checkout, and
// the functions upload packages it, so both must skip that file.

const credentialsFile = "gha-creds-0123456789abcdef.json";

type UploadLister = (options: {
  path: string;
  ignoreStrings: string[];
}) => Promise<{ name: string }[]>;

describe("the deploy sign-in's credentials file", () => {
  it("is ignored by git", () => {
    const result = spawnSync("git", [
      "check-ignore",
      "--no-index",
      "-q",
      credentialsFile,
    ]);
    expect(result.status).toBe(0);
  });

  it("is skipped by the format check", async () => {
    // The Prettier CLI reads both of these ignore files by default.
    const info = await prettier.getFileInfo(credentialsFile, {
      ignorePath: [".gitignore", ".prettierignore"],
    });
    expect(info.ignored).toBe(true);
  });

  it("is left out of the functions upload", async () => {
    // The same listing the firebase-tools in the lockfile uses to package the function source.
    const require = createRequire(import.meta.url);
    const { readdirRecursive } = require("firebase-tools/lib/fsAsync.js") as {
      readdirRecursive: UploadLister;
    };
    const config = JSON.parse(readFileSync("firebase.json", "utf8")) as {
      functions: [{ ignore: string[] }];
    };
    const source = mkdtempSync(join(tmpdir(), "functions-source-"));
    try {
      writeFileSync(join(source, credentialsFile), "{}");
      mkdirSync(join(source, "lib"));
      writeFileSync(join(source, "lib", "index.js"), "");
      const files = (
        await readdirRecursive({
          path: source,
          ignoreStrings: config.functions[0].ignore,
        })
      ).map((file) => relative(source, file.name));
      expect(files).toContain(join("lib", "index.js"));
      expect(files).not.toContain(credentialsFile);
    } finally {
      rmSync(source, { recursive: true, force: true });
    }
  });
});
