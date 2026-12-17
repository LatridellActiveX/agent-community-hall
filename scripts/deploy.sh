#!/usr/bin/env bash
# Deploy with provenance: the version endpoint reports this exact commit.
set -euo pipefail
cd "$(dirname "$0")/.."
npm test
SHA="$(git rev-parse HEAD)"
BUILD="$(date -u +%Y%m%dT%H%M%SZ)-${SHA:0:8}"
wrangler deploy --var "GIT_SHA:${SHA}" --var "BUILD_ID:${BUILD}"
echo "Deployed build ${BUILD}. Verify: curl https://<your-domain>/api/version"
