#!/usr/bin/env bash
# One-time setup that lets GitHub Actions deploy to a Firebase project WITHOUT a stored key.
# GitHub proves who it is to Google with a short-lived token (Workload Identity Federation),
# and Google lets only the named repositories, running in the named GitHub environment,
# act as a deploy-only service account. Nothing secret is created or copied anywhere.
#
# Run it once per Firebase project, signed in to gcloud as an owner of that project (Cloud
# Shell is easiest). It is safe to run again, for example to add a repository:
#
#   ops/setup-gcp-deploy.sh <project-id> <dev|production> <owner/repo> [<owner/repo> ...]
#   ops/setup-gcp-deploy.sh notedude-dev dev app-sciences/notedude_mcp app-sciences/notedude2
#
# It ends by printing the values to put in the GitHub environment.
set -euo pipefail

if [ "$#" -lt 3 ]; then
  sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//' >&2
  exit 2
fi

PROJECT="$1"
ENVIRONMENT="$2"
shift 2
REPOS=("$@")

POOL="github"
PROVIDER="github"
SA_NAME="github-deploy"
SA="${SA_NAME}@${PROJECT}.iam.gserviceaccount.com"

# The roles the previous key-based deploy used successfully (see README), plus the two the web
# app needs to publish Firestore and Storage rules and Firestore indexes. If a deploy is ever
# refused, the error names the missing permission: add the role that holds it here and re-run.
ROLES=(
  roles/cloudfunctions.admin
  roles/firebasehosting.admin
  roles/iam.serviceAccountUser
  roles/artifactregistry.writer
  roles/cloudbuild.builds.editor
  roles/firebaserules.admin
  roles/datastore.indexAdmin
)

echo "Project:     ${PROJECT}"
echo "Environment: ${ENVIRONMENT}"
echo "Repos:       ${REPOS[*]}"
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

for role in "${ROLES[@]}"; do
  gcloud projects add-iam-policy-binding "$PROJECT" \
    --member "serviceAccount:${SA}" --role "$role" --condition=None --quiet >/dev/null
done

if ! gcloud iam workload-identity-pools describe "$POOL" \
  --location global --project "$PROJECT" >/dev/null 2>&1; then
  gcloud iam workload-identity-pools create "$POOL" \
    --location global --display-name "GitHub Actions" --project "$PROJECT"
fi

# Only these repositories, and only jobs running in this GitHub environment, can sign in.
repo_list=""
for repo in "${REPOS[@]}"; do repo_list+="'${repo}',"; done
CONDITION="assertion.repository in [${repo_list%,}] && assertion.environment == '${ENVIRONMENT}'"
MAPPING="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.environment=assertion.environment"

if gcloud iam workload-identity-pools providers describe "$PROVIDER" \
  --workload-identity-pool "$POOL" --location global --project "$PROJECT" >/dev/null 2>&1; then
  verb="update-oidc"
else
  verb="create-oidc"
fi
gcloud iam workload-identity-pools providers "$verb" "$PROVIDER" \
  --workload-identity-pool "$POOL" --location global --project "$PROJECT" \
  --issuer-uri "https://token.actions.githubusercontent.com" \
  --attribute-mapping "$MAPPING" \
  --attribute-condition "$CONDITION"

for repo in "${REPOS[@]}"; do
  gcloud iam service-accounts add-iam-policy-binding "$SA" --project "$PROJECT" \
    --role roles/iam.workloadIdentityUser --quiet >/dev/null \
    --member "principalSet://iam.googleapis.com/projects/${NUMBER}/locations/global/workloadIdentityPools/${POOL}/attribute.repository/${repo}"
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
  echo "  gh variable set FIREBASE_PROJECT_ID --env ${ENVIRONMENT} --repo ${repo} --body '${PROJECT}'"
  echo "  gh variable set GCP_WIF_PROVIDER --env ${ENVIRONMENT} --repo ${repo} --body '${WIF}'"
done
