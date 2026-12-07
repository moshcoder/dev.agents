#!/bin/sh
# Deploy dev.agents to c0mpute Apps (run on a box with the c0mpute CLI and the owner
# key, e.g. dev2). Accounts, runs and webhooks live in /data (SQLite), snapshotted
# every 30 s and restored on redeploy or failover. Primary on vienna2, dev2 allowed
# as a second holder. The Moshpit name dev.agents points at the app id.
#
# Nothing is built here: GitHub Actions (.github/workflows/image.yml) builds the image
# and attaches a docker-save tarball to the rolling `image` release. This script
# downloads it, checks its sha256, loads it and deploys it:
#   sh deploy/deploy.sh                 # latest main
#   sh deploy/deploy.sh --pull ghcr.io/moshcoder/dev.agents@sha256:...   # once GHCR is public
#
# Secrets come from the logicsrc vault profullstack/dev-agents--prod and are sealed
# to each holder. Set them by app NAME (secrets set under the app id are never sealed):
#   c0mpute apps secrets set dev-agents ANTHROPIC_API_KEY=... C0MPUTE_API_KEY=... \
#     DEVAGENTS_KEK=... PUBLISHER_TOKEN=... C0MPUTE_OAUTH_CLIENT_ID=... COINPAY_WEBHOOK_SECRET=... \
#     GITHUB_CLIENT_ID=... GITHUB_CLIENT_SECRET=... GITHUB_APP_SLUG=...
set -eu
cd "$(dirname "$0")/.."

DEV2=12D3KooWSFxwveBjrGy4n1Djg3vpQD5aHPCXYCQHZWruffig7P4J
VIENNA2=12D3KooWS4GCJ6c46n3yN6vKTAmQ2Faqx1Yufvkhob6bJxgFtvuX

if [ "${1:-}" = "--pull" ]; then
  SRC="--pull $2"
else
  TMP=$(mktemp -d "${TMPDIR:-$HOME}/dev-agents-image.XXXXXX")
  trap 'rm -rf "$TMP"' EXIT
  BASE=https://github.com/moshcoder/dev.agents/releases/download/image
  curl -fsSL -o "$TMP/image.tar.gz" "$BASE/dev-agents-image.tar.gz"
  curl -fsSL -o "$TMP/image.sha256" "$BASE/dev-agents-image.tar.gz.sha256"
  SHA=$(curl -fsSL "$BASE/dev-agents-image.sha")
  (cd "$TMP" && sed "s#  .*#  image.tar.gz#" image.sha256 | sha256sum -c -)
  gunzip -c "$TMP/image.tar.gz" | docker load
  SRC="--image dev-agents:$SHA"
  echo "deploying dev-agents:$SHA"
fi

# shellcheck disable=SC2086
c0mpute apps deploy $SRC \
  --name dev-agents \
  --port 8080 \
  --health /health \
  --memory-mb 768 \
  --cpus 1 \
  --replicas 2 \
  --state /data \
  --snapshot-secs 30 \
  --wait-secs 300 \
  --host "$VIENNA2" \
  --host "$DEV2"
