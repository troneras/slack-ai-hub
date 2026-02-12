#!/usr/bin/env bash
# Quick-start a worker that connects to a remote hub.
# Usage: ./register-worker.sh ws://hub-host:9090 my-worker-name

set -euo pipefail

HUB_URL="${1:?Usage: $0 <hub-ws-url> <worker-name>}"
WORKER_NAME="${2:?Usage: $0 <hub-ws-url> <worker-name>}"

export HUB_WS_URL="$HUB_URL"
export WORKER_NAME="$WORKER_NAME"
export WORKER_BACKEND="${WORKER_BACKEND:-claude-code}"
export CLAUDE_WORKING_DIR="${CLAUDE_WORKING_DIR:-$(pwd)}"

echo "Connecting worker '$WORKER_NAME' to $HUB_URL ..."
exec node "$(dirname "$0")/../src/worker/index.js"
