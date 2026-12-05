#!/bin/sh
# Workers Builds runs this for every branch except main (its "Preview" deploy command).
# Only the staging branch is deployed, to https://staging-jom-bina.gweetah.workers.dev. Other branches are skipped.
set -e
if [ "$WORKERS_CI_BRANCH" = "staging" ]; then
	exec npx cf previews deploy --preview-name staging
fi
echo "Branch '$WORKERS_CI_BRANCH' is not deployed. Only 'staging' (and 'main', the live site) are."
