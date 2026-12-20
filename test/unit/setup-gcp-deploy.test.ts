import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// Runs ops/setup-gcp-deploy.sh against a fake `gcloud` that records every call, so the roles
// and the trust it would create can be checked without a Google Cloud project (#55).

const OWNER_ID = "209941456";
const MCP_ID = "1347666639";
const WEB_ID = "1192003909";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function run(args: string[], env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "setup-gcp-"));
  dirs.push(dir);
  const log = join(dir, "gcloud.log");
  writeFileSync(log, "");
  // Nothing exists yet (every describe fails), the project number is 123, a binding for
  // FAIL_ROLE is always refused, the way gcloud refuses a role that does not exist, and a call
  // containing FLAKY is refused twice and then accepted, the way IAM refuses a grant to an
  // account created a moment ago.
  writeFileSync(
    join(dir, "gcloud"),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$GCLOUD_LOG"
case "$*" in
  "projects describe"*) echo 123 ;;
  *" describe "*) exit 1 ;;
  *"--role \${FAIL_ROLE:-none} "*) echo "role not supported" >&2; exit 1 ;;
esac
if [ -n "\${FLAKY:-}" ] && [[ "$*" == *"$FLAKY"* ]]; then
  n=$(grep -cF -- "$FLAKY" "$GCLOUD_LOG")
  if [ "$n" -le 2 ]; then echo "service account does not exist" >&2; exit 1; fi
fi
exit 0
`,
  );
  chmodSync(join(dir, "gcloud"), 0o755);
  const result = spawnSync("bash", ["ops/setup-gcp-deploy.sh", ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      ...env,
      PATH: `${dir}:${process.env.PATH}`,
      GCLOUD_LOG: log,
      RETRY_WAIT: "0",
    },
  });
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
  return { code: result.status, out: result.stdout, err: result.stderr, calls };
}

const providerCall = (calls: string[]) =>
  calls.find((c) =>
    c.startsWith("iam workload-identity-pools providers create-oidc"),
  ) ?? "";

describe("ops/setup-gcp-deploy.sh", () => {
  it("grants the deploy account every role a deploy of this service and the web app needs", () => {
    const { code, calls } = run([
      "client-david-website-agent",
      "dev",
      "notedude_mcp",
      "notedude2",
    ]);
    expect(code).toBe(0);
    const roles = calls
      .filter((c) => c.startsWith("projects add-iam-policy-binding"))
      .map((c) => /--role (\S+)/.exec(c)?.[1]);
    expect(roles).toEqual(
      expect.arrayContaining([
        "roles/cloudfunctions.admin",
        "roles/iam.serviceAccountUser",
        "roles/artifactregistry.writer",
        "roles/cloudbuild.builds.editor",
        "roles/cloudscheduler.admin",
        "roles/secretmanager.viewer",
        "roles/serviceusage.serviceUsageConsumer",
        "roles/firebasehosting.admin",
        "roles/firebaserules.admin",
        "roles/datastore.indexAdmin",
        "roles/firebasestorage.viewer",
      ]),
    );
    for (const call of calls.filter((c) =>
      c.startsWith("projects add-iam-policy-binding"),
    )) {
      expect(call).toContain(
        "serviceAccount:github-deploy@client-david-website-agent.iam.gserviceaccount.com",
      );
    }
  });

  it("trusts dev only from main, by numeric ids, plus the web app's preview environment", () => {
    const { code, calls } = run([
      "client-david-website-agent",
      "dev",
      "notedude_mcp",
      "notedude2",
    ]);
    expect(code).toBe(0);
    const provider = providerCall(calls);
    expect(provider).toContain(
      "--issuer-uri https://token.actions.githubusercontent.com",
    );
    expect(provider).toContain(
      `assertion.repository_owner_id == '${OWNER_ID}'`,
    );
    expect(provider).toContain(
      `assertion.repository_id in ['${MCP_ID}', '${WEB_ID}']`,
    );
    expect(provider).toContain(
      "(assertion.environment == 'dev' && assertion.ref == 'refs/heads/main') || assertion.environment == 'preview'",
    );
    expect(provider).not.toMatch(/assertion\.repository (==|in)/);
  });

  it("trusts production only from main, and never a preview", () => {
    const { code, calls } = run([
      "notedude-mcp",
      "production",
      "notedude_mcp",
      "notedude2",
    ]);
    expect(code).toBe(0);
    const provider = providerCall(calls);
    expect(provider).toContain(
      "assertion.environment == 'production' && assertion.ref == 'refs/heads/main'",
    );
    expect(provider).not.toContain("preview");
  });

  // GitHub refuses required reviewers on this private repository on the Free plan, so who
  // starts the release is the approval, and Google checks it by numeric account id (#62).
  it("trusts production only from runs the releasing account started", () => {
    const { code, calls } = run([
      "notedude-mcp",
      "production",
      "notedude_mcp",
      "notedude2",
    ]);
    expect(code).toBe(0);
    expect(providerCall(calls)).toContain(
      "(assertion.environment == 'production' && assertion.ref == 'refs/heads/main' && assertion.actor_id == '20212')",
    );
  });

  it("lets anyone's merge or preview deploy to dev", () => {
    const { code, calls } = run([
      "client-david-website-agent",
      "dev",
      "notedude_mcp",
      "notedude2",
    ]);
    expect(code).toBe(0);
    expect(providerCall(calls)).not.toContain("actor");
  });

  it("lets each repository act as the deploy account by its numeric id", () => {
    const { calls, out } = run([
      "notedude-mcp",
      "production",
      "app-sciences/notedude_mcp",
      "notedude2",
    ]);
    const bindings = calls.filter((c) =>
      c.startsWith("iam service-accounts add-iam-policy-binding"),
    );
    expect(bindings).toHaveLength(2);
    for (const id of [MCP_ID, WEB_ID]) {
      expect(
        bindings.some((b) =>
          b.includes(
            `principalSet://iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/github/attribute.repository_id/${id}`,
          ),
        ),
      ).toBe(true);
    }
    expect(out).toContain(
      "projects/123/locations/global/workloadIdentityPools/github/providers/github",
    );
  });

  it("refuses an unknown repository or environment before touching the project", () => {
    const unknown = run(["notedude-mcp", "production", "someone/notedude_mcp"]);
    expect(unknown.code).toBe(2);
    expect(unknown.calls).toEqual([]);
    const badEnv = run(["notedude-mcp", "staging", "notedude_mcp"]);
    expect(badEnv.code).toBe(2);
    expect(badEnv.calls).toEqual([]);
  });

  it("finishes the setup when a role is refused, then fails and names it", () => {
    const { code, err, calls } = run(
      ["client-david-website-agent", "dev", "notedude_mcp"],
      {
        FAIL_ROLE: "roles/firebasestorage.viewer",
      },
    );
    expect(providerCall(calls)).not.toBe("");
    expect(code).toBe(1);
    expect(err).toContain("roles/firebasestorage.viewer");
    expect(
      calls.filter((c) => c.includes("--role roles/firebasestorage.viewer "))
        .length,
    ).toBeGreaterThan(1);
  });

  it("retries a grant refused while a just-created account propagates", () => {
    for (const flaky of [
      "--role roles/cloudfunctions.admin ",
      `attribute.repository_id/${WEB_ID}`,
    ]) {
      const { code, err, calls } = run(
        ["client-david-website-agent", "dev", "notedude_mcp", "notedude2"],
        { FLAKY: flaky },
      );
      expect(code, err).toBe(0);
      expect(calls.filter((c) => c.includes(flaky))).toHaveLength(3);
    }
  });
});
