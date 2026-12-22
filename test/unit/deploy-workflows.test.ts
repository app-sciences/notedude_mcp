import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The deploy workflows must stay keyless (#55): no service account key in any form, and every
// workflow that signs in to Google asks GitHub for an OIDC token to do it with.

const dir = ".github/workflows";
const workflows = Object.fromEntries(
  readdirSync(dir)
    .filter((f) => f.endsWith(".yml"))
    .map((f) => [f, readFileSync(join(dir, f), "utf8")]),
);

describe("deploy workflows", () => {
  it("never read a service account key or a Firebase CI token", () => {
    for (const [file, text] of Object.entries(workflows)) {
      expect(text, file).not.toMatch(
        /FIREBASE_SERVICE_ACCOUNT|credentials_json|FIREBASE_TOKEN|GOOGLE_APPLICATION_CREDENTIALS/,
      );
    }
  });

  it("sign in with the current google-github-actions/auth and a service account", () => {
    const shared = workflows["_deploy.yml"];
    expect(shared).toMatch(/uses: google-github-actions\/auth@v3\b/);
    expect(shared).toMatch(
      /workload_identity_provider: \$\{\{ vars\.GCP_WIF_PROVIDER \}\}/,
    );
    expect(shared).toMatch(
      /service_account: github-deploy@\$\{\{ vars\.FIREBASE_PROJECT_ID \}\}\.iam\.gserviceaccount\.com/,
    );
  });

  it("grant id-token: write wherever the shared deploy runs", () => {
    for (const file of ["_deploy.yml", "deploy.yml", "release.yml"]) {
      expect(workflows[file], file).toMatch(/id-token: write/);
    }
  });

  it("deploy merges to dev and releases to production", () => {
    expect(workflows["deploy.yml"]).toMatch(/environment: dev\b/);
    expect(workflows["release.yml"]).toMatch(/environment: production\b/);
  });

  it("choose the sign-in domain before anything is deployed (#81)", () => {
    const shared = workflows["_deploy.yml"] ?? "";
    const chosen = shared.indexOf("node lib/auth-domain-cli.js");
    expect(chosen).toBeGreaterThan(-1);
    expect(chosen).toBeLessThan(shared.indexOf("firebase-tools deploy"));
    // A release from before the check has no such file. Rolling back to it must still work.
    expect(shared).toMatch(/\[ -f src\/auth-domain-cli\.ts \]/);
  });
});
