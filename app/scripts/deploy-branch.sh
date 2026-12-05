#!/bin/sh
# Workers Builds runs this for every branch except main (its "Preview" deploy command).
# Each branch gets its own site at https://<branch>-jom-bina.gweetah.workers.dev;
# `staging` is https://staging-jom-bina.gweetah.workers.dev. See "Staging and branch sites" in the README.
set -e
exec npx cf previews deploy
