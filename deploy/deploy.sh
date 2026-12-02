#!/bin/sh
# Deploy dev.agents to c0mpute Apps (run on a box with the c0mpute CLI and the owner
# key, e.g. dev2). Accounts, runs and webhooks live in /data (SQLite), snapshotted
# every 30 s and restored on redeploy or failover. Primary on vienna2, dev2 allowed
# as a second holder. The Moshpit name dev.agents points at the app id.
#
#   sh deploy/deploy.sh
#
# Secrets come from the logicsrc vault profullstack/dev-agents--prod and are sealed
# to each holder. Set them by app NAME (secrets set under the app id are never sealed):
#   c0mpute apps secrets set dev-agents ANTHROPIC_API_KEY=... C0MPUTE_API_KEY=... \
#     DEVAGENTS_KEK=... PUBLISHER_TOKEN=... C0MPUTE_OAUTH_CLIENT_ID=... COINPAY_WEBHOOK_SECRET=...
set -eu
cd "$(dirname "$0")/.."

DEV2=12D3KooWSFxwveBjrGy4n1Djg3vpQD5aHPCXYCQHZWruffig7P4J
VIENNA2=12D3KooWS4GCJ6c46n3yN6vKTAmQ2Faqx1Yufvkhob6bJxgFtvuX

exec c0mpute apps deploy . \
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
