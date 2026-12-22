import { chooseAuthDomain } from "./auth-domain.js";

// Prints the sign-in page's authDomain, and nothing else, on stdout for _deploy.yml.
// Messages go to stderr as GitHub annotations.

function required(name: string): string {
  const value = process.env[name];
  if (value) return value;
  console.error(`::error::${name} is not set.`);
  process.exit(2);
}

const choice = await chooseAuthDomain({
  environment: required("DEPLOY_ENVIRONMENT"),
  publicBaseUrl: required("PUBLIC_BASE_URL"),
  projectId: required("FIREBASE_PROJECT_ID"),
  apiKey: required("AUTH_WEB_API_KEY"),
  override: process.env.OPT_AUTH_DOMAIN ?? "",
});
if (choice.warning) console.error(`::warning::${choice.warning}`);
if (!choice.authDomain) {
  console.error(`::error::${choice.error}`);
  process.exit(1);
}
console.error(`Sign-in uses ${choice.authDomain}.`);
console.log(choice.authDomain);
