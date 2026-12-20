#!/usr/bin/env bash
# One-time setup that lets GitHub Actions deploy to a Firebase project WITHOUT a stored key.
# GitHub proves who it is to Google with a short-lived token (Workload Identity Federation),
# and Google lets only the named repositories, running in this project's GitHub environment
# on main, act as a deploy-only service account. Nothing secret is created or copied anywhere.
#
# Run it once per Firebase project, signed in to gcloud as an owner of that project (Cloud
# Shell is easiest). It is safe to run again, for example to add a repository:
#
#   ops/setup-gcp-deploy.sh <project-id> <dev|production> <repo> [<repo> ...]
#   ops/setup-gcp-deploy.sh client-david-website-agent dev notedude_mcp notedude2
#   ops/setup-gcp-deploy.sh notedude-mcp production notedude_mcp notedude2
#
# It ends by printing the values to put in each repository's GitHub environment.
set -euo pipefail

usage() {
  sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//' >&2
  exit 2
}

[ "$#" -ge 3 ] || usage

PROJECT="$1"
ENVIRONMENT="$2"
shift 2

# Google matches the token's numeric ids, never names: a deleted repository or organization
# name can be registered again by someone else, an id cannot be reused. To allow another
# repository, add it here (its id: gh api repos/app-sciences/<repo> --jq .id).
OWNER="app-sciences"
OWNER_ID="209941456"
# Production accepts only runs this account started (appsciences, by numeric id): GitHub offers
# required reviewers on a private repository only on GitHub Enterprise, so starting "Release to
# production" is the approval, and Google refuses a release anyone else starts (#62).
RELEASER_ID="20212"
repo_id() {
  case "$1" in
    notedude_mcp) echo 1347666639 ;;
    notedude2) echo 1192003909 ;;
    *) return 1 ;;
  esac
}

case "$ENVIRONMENT" in
  # dev also accepts the web app's pull request previews, which deploy from any branch to
  # short-lived preview channels.
  dev) TRUST="(assertion.environment == 'dev' && assertion.ref == 'refs/heads/main') || assertion.environment == 'preview'" ;;
  production) TRUST="assertion.environment == 'production' && assertion.ref == 'refs/heads/main' && assertion.actor_id == '${RELEASER_ID}'" ;;
  *)
    echo "Environment must be dev or production, not '${ENVIRONMENT}'." >&2
    exit 2
    ;;
esac

REPOS=()
IDS=()
for arg in "$@"; do
  name="${arg#"${OWNER}/"}"
  if [ "$name" = "$arg" ] && [ "${arg#*/}" != "$arg" ]; then
    echo "Only ${OWNER} repositories are known, not '${arg}'." >&2
    exit 2
  fi
  if ! id="$(repo_id "$name")"; then
    echo "Unknown repository '${arg}'. Add its numeric id to repo_id() in $0." >&2
    exit 2
  fi
  REPOS+=("$name")
  IDS+=("$id")
done

POOL="github"
PROVIDER="github"
SA_NAME="github-deploy"
SA="${SA_NAME}@${PROJECT}.iam.gserviceaccount.com"

# What a deploy of the MCP service (functions, hosting) and of the web app (hosting, Firestore
# and Storage rules, Firestore indexes) uses, and no more. If a deploy is ever refused, its error
# names the missing permission: add the role that holds it here and run this again.
ROLES=(
  roles/cloudfunctions.admin              # create and update functions, set their invoker
  roles/iam.serviceAccountUser            # run functions as the runtime service account
  roles/artifactregistry.writer           # function container images
  roles/cloudbuild.builds.editor          # function builds
  roles/cloudscheduler.admin              # the attachment sweep's schedule, read every deploy
  roles/secretmanager.viewer              # the CLI reads OPENAI_API_KEY's latest version
  roles/serviceusage.serviceUsageConsumer # the CLI checks required APIs on every deploy
  roles/firebasehosting.admin             # both sites, and the web app's preview channels
  roles/firebaserules.admin               # the web app's Firestore and Storage rules
  roles/datastore.indexAdmin              # the web app's Firestore indexes
  roles/firebasestorage.viewer            # the default bucket the Storage rules apply to
)

echo "Project:      ${PROJECT}"
echo "Environment:  ${ENVIRONMENT}"
echo "Repositories: ${REPOS[*]}"
echo

gcloud services enable \
  iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com \
  cloudresourcemanager.googleapis.com serviceusage.googleapis.com \
  --project "$PROJECT"

NUMBER="$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')"

if ! gcloud iam service-accounts describe "$SA" --project "$PROJECT" >/dev/null 2>&1; then
  gcloud iam service-accounts create "$SA_NAME" \
    --display-name "GitHub Actions deploy" --project "$PROJECT"
fi

# IAM can refuse a grant to an account created a moment ago, until the account has propagated.
# Retry a refused grant for about a minute before treating it as refused.
retry() {
  local attempt
  for attempt in 1 2 3 4 5 6; do
    if "$@"; then return 0; fi
    [ "$attempt" -lt 6 ] && sleep "${RETRY_WAIT:-10}"
  done
  return 1
}

# Grant every role before giving up on any, so one refused role does not leave the rest of the
# setup undone. The refused ones are listed at the end.
refused=()
for role in "${ROLES[@]}"; do
  if ! retry gcloud projects add-iam-policy-binding "$PROJECT" \
    --member "serviceAccount:${SA}" --role "$role" --condition=None --quiet >/dev/null; then
    refused+=("$role")
  fi
done

if ! gcloud iam workload-identity-pools describe "$POOL" \
  --location global --project "$PROJECT" >/dev/null 2>&1; then
  gcloud iam workload-identity-pools create "$POOL" \
    --location global --display-name "GitHub Actions" --project "$PROJECT"
fi

id_list=""
for id in "${IDS[@]}"; do id_list+="'${id}', "; done
CONDITION="assertion.repository_owner_id == '${OWNER_ID}' && assertion.repository_id in [${id_list%, }] && (${TRUST})"
MAPPING="google.subject=assertion.sub,attribute.repository_id=assertion.repository_id,attribute.repository=assertion.repository,attribute.environment=assertion.environment,attribute.ref=assertion.ref"

if gcloud iam workload-identity-pools providers describe "$PROVIDER" \
  --workload-identity-pool "$POOL" --location global --project "$PROJECT" >/dev/null 2>&1; then
  verb="update-oidc"
else
  verb="create-oidc"
fi
gcloud iam workload-identity-pools providers "$verb" "$PROVIDER" \
  --workload-identity-pool "$POOL" --location global --project "$PROJECT" \
  --display-name "GitHub Actions" \
  --issuer-uri "https://token.actions.githubusercontent.com" \
  --attribute-mapping "$MAPPING" \
  --attribute-condition "$CONDITION"

for id in "${IDS[@]}"; do
  retry gcloud iam service-accounts add-iam-policy-binding "$SA" --project "$PROJECT" \
    --role roles/iam.workloadIdentityUser --quiet \
    --member "principalSet://iam.googleapis.com/projects/${NUMBER}/locations/global/workloadIdentityPools/${POOL}/attribute.repository_id/${id}"
done

WIF="projects/${NUMBER}/locations/global/workloadIdentityPools/${POOL}/providers/${PROVIDER}"
echo
echo "Done. Put these in the GitHub environment '${ENVIRONMENT}' of each repository:"
echo
echo "  FIREBASE_PROJECT_ID = ${PROJECT}"
echo "  GCP_WIF_PROVIDER    = ${WIF}"
echo
echo "or, with the gh CLI signed in:"
for repo in "${REPOS[@]}"; do
  envs=("$ENVIRONMENT")
  if [ "$ENVIRONMENT" = dev ] && [ "$repo" = notedude2 ]; then envs+=(preview); fi
  for env in "${envs[@]}"; do
    echo "  gh variable set FIREBASE_PROJECT_ID --env ${env} --repo ${OWNER}/${repo} --body '${PROJECT}'"
    echo "  gh variable set GCP_WIF_PROVIDER --env ${env} --repo ${OWNER}/${repo} --body '${WIF}'"
  done
done

if [ "${#refused[@]}" -gt 0 ]; then
  echo >&2
  echo "These roles were NOT granted (see the errors above): ${refused[*]}" >&2
  echo "Grant them in the Cloud console (IAM) to ${SA}, or fix the list and run this again." >&2
  exit 1
fi
