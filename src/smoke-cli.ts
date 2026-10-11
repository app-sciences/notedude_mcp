import { runSmoke } from "./smoke.js";

const baseUrl = process.argv[2] ?? process.env.PUBLIC_BASE_URL;
if (!baseUrl) {
  console.error("Usage: npm run smoke -- https://<site>.web.app");
  process.exit(2);
}

const results = await runSmoke(baseUrl);
for (const result of results) {
  console.log(
    `${result.ok ? "PASS" : "FAIL"}  ${result.name}${result.detail ? `\n      ${result.detail}` : ""}`,
  );
}
if (results.some((result) => !result.ok)) {
  console.error(`\nSmoke test failed for ${baseUrl}.`);
  process.exit(1);
}
console.log(`\nSmoke test passed for ${baseUrl}.`);
