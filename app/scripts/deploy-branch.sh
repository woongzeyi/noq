#!/bin/sh
# Workers Builds runs this for every branch except main (its "Preview" deploy command).
# See scripts/deploy-branch.mjs and "Staging and branch sites" in the README.
set -e
exec node scripts/deploy-branch.mjs
