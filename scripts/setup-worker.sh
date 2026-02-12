#!/usr/bin/env bash
# setup-worker.sh — Configure a developer machine as a slack-ai-hub worker.
#
# This script:
#   1. Installs security hooks into the user's global Claude Code settings
#   2. Generates a worker launch script that attaches all configured repos
#   3. Disables non-essential telemetry
#
# Usage:
#   ./setup-worker.sh                              # Interactive — prompts for values
#   ./setup-worker.sh --hub ws://10.1.0.43:9090 \
#                      --name dev-antonio \
#                      --repos /home/dev/work/phive,/home/dev/work/admin2
#
# The generated launch script uses Claude Code's --add-dir to give the session
# access to all repos simultaneously while keeping one as the primary CWD.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
HOOKS_DIR="$PROJECT_DIR/hooks"
CLAUDE_SETTINGS_DIR="$HOME/.claude"

# ── Parse arguments ──────────────────────────────────────────────────

HUB_URL=""
WORKER_NAME=""
REPOS=""
PRIMARY_REPO=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --hub)       HUB_URL="$2"; shift 2 ;;
    --name)      WORKER_NAME="$2"; shift 2 ;;
    --repos)     REPOS="$2"; shift 2 ;;
    --primary)   PRIMARY_REPO="$2"; shift 2 ;;
    -h|--help)
      echo "Usage: $0 [--hub WS_URL] [--name WORKER_NAME] [--repos dir1,dir2,...] [--primary dir]"
      echo ""
      echo "Options:"
      echo "  --hub       Hub WebSocket URL (e.g. ws://10.1.0.43:9090)"
      echo "  --name      Worker name (e.g. dev-antonio)"
      echo "  --repos     Comma-separated list of repo paths to give Claude access to"
      echo "  --primary   Primary repo (CWD for Claude). Defaults to first in --repos"
      exit 0
      ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done

# ── Interactive prompts for missing values ───────────────────────────

if [ -z "$HUB_URL" ]; then
  read -rp "Hub WebSocket URL [ws://localhost:9090]: " HUB_URL
  HUB_URL="${HUB_URL:-ws://localhost:9090}"
fi

if [ -z "$WORKER_NAME" ]; then
  read -rp "Worker name [$(whoami)]: " WORKER_NAME
  WORKER_NAME="${WORKER_NAME:-$(whoami)}"
fi

if [ -z "$REPOS" ]; then
  echo ""
  echo "Enter repo paths (comma-separated) that Claude should have access to."
  echo "Example: /home/dev/work/phive,/home/dev/work/admin2,/home/dev/work/docker-env-setup"
  read -rp "Repos: " REPOS
fi

if [ -z "$REPOS" ]; then
  echo "Error: at least one repo path is required."
  exit 1
fi

if [ -z "$PRIMARY_REPO" ]; then
  # Default to first repo
  PRIMARY_REPO="${REPOS%%,*}"
fi

# ── Step 1: Install security hooks ──────────────────────────────────

echo ""
echo "=== Installing security hooks ==="

mkdir -p "$CLAUDE_SETTINGS_DIR"

# Copy hook scripts
cp "$HOOKS_DIR/block-secrets-read.sh" "$CLAUDE_SETTINGS_DIR/block-secrets-read.sh"
cp "$HOOKS_DIR/scan-output.sh" "$CLAUDE_SETTINGS_DIR/scan-output.sh"
chmod +x "$CLAUDE_SETTINGS_DIR/block-secrets-read.sh"
chmod +x "$CLAUDE_SETTINGS_DIR/scan-output.sh"

# Merge hooks into user settings (preserve existing settings)
SETTINGS_FILE="$CLAUDE_SETTINGS_DIR/settings.json"

if [ -f "$SETTINGS_FILE" ]; then
  # Merge hooks into existing settings
  EXISTING=$(cat "$SETTINGS_FILE")
  echo "$EXISTING" | jq --arg bsr "$CLAUDE_SETTINGS_DIR/block-secrets-read.sh" \
                        --arg so "$CLAUDE_SETTINGS_DIR/scan-output.sh" '
    .hooks.PreToolUse = [
      {
        "matcher": "Read|Edit|Write|Bash",
        "hooks": [{ "type": "command", "command": $bsr, "timeout": 5 }]
      }
    ] + (.hooks.PreToolUse // [] | map(select(.hooks[0].command != $bsr))) |
    .hooks.PostToolUse = [
      {
        "matcher": "Bash",
        "hooks": [{ "type": "command", "command": $so, "timeout": 10 }]
      }
    ] + (.hooks.PostToolUse // [] | map(select(.hooks[0].command != $so)))
  ' > "$SETTINGS_FILE.tmp" && mv "$SETTINGS_FILE.tmp" "$SETTINGS_FILE"
else
  jq -n --arg bsr "$CLAUDE_SETTINGS_DIR/block-secrets-read.sh" \
        --arg so "$CLAUDE_SETTINGS_DIR/scan-output.sh" '{
    hooks: {
      PreToolUse: [{
        matcher: "Read|Edit|Write|Bash",
        hooks: [{ type: "command", command: $bsr, timeout: 5 }]
      }],
      PostToolUse: [{
        matcher: "Bash",
        hooks: [{ type: "command", command: $so, timeout: 10 }]
      }]
    }
  }' > "$SETTINGS_FILE"
fi

echo "  Hooks installed to $CLAUDE_SETTINGS_DIR/"
echo "  - block-secrets-read.sh (PreToolUse: blocks reads of .env, keys, credentials)"
echo "  - scan-output.sh (PostToolUse: scans Bash output for leaked secrets)"

# ── Step 2: Generate worker launch script ────────────────────────────

echo ""
echo "=== Generating worker launch script ==="

LAUNCH_SCRIPT="$PROJECT_DIR/scripts/start-worker-${WORKER_NAME}.sh"

# Build --add-dir flags for all repos except primary
IFS=',' read -ra REPO_ARRAY <<< "$REPOS"
ADD_DIR_FLAGS=""
for REPO in "${REPO_ARRAY[@]}"; do
  REPO=$(echo "$REPO" | xargs) # trim whitespace
  if [ "$REPO" != "$PRIMARY_REPO" ] && [ -n "$REPO" ]; then
    ADD_DIR_FLAGS="$ADD_DIR_FLAGS --add-dir \"$REPO\""
  fi
done

cat > "$LAUNCH_SCRIPT" << LAUNCH
#!/usr/bin/env bash
# Auto-generated worker launch script for: $WORKER_NAME
# Hub: $HUB_URL
# Primary repo: $PRIMARY_REPO
# Additional repos: $(echo "$REPOS" | tr ',' ' ')
#
# This script starts the slack-ai-hub worker process which:
#   1. Connects to the hub via WebSocket
#   2. Receives prompts from Slack users
#   3. Spawns Claude Code CLI sessions with access to all configured repos
#   4. Streams responses back to the hub

set -euo pipefail

export HUB_WS_URL="$HUB_URL"
export WORKER_NAME="$WORKER_NAME"
export WORKER_BACKEND="claude-code"
export CLAUDE_WORKING_DIR="$PRIMARY_REPO"

# Disable non-essential telemetry
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1

# Additional directories for Claude Code sessions (--add-dir)
# These are passed to the executor so each CLI invocation gets access to all repos
export CLAUDE_ADD_DIRS="$(IFS=','; echo "${REPO_ARRAY[*]}" | sed "s|$PRIMARY_REPO||;s|^,||;s|,,|,|g;s|,$||")"

echo "Starting worker '$WORKER_NAME'"
echo "  Hub:     $HUB_URL"
echo "  CWD:     $PRIMARY_REPO"
echo "  Repos:   $(echo "$REPOS" | tr ',' ' ')"
echo "  Hooks:   block-secrets-read.sh, scan-output.sh"
echo "  Telemetry: disabled"
echo ""

exec node "$PROJECT_DIR/src/worker/index.js"
LAUNCH

chmod +x "$LAUNCH_SCRIPT"
echo "  Launch script: $LAUNCH_SCRIPT"

# ── Step 3: Summary ─────────────────────────────────────────────────

echo ""
echo "=== Setup complete ==="
echo ""
echo "To start the worker:"
echo "  $LAUNCH_SCRIPT"
echo ""
echo "To verify hooks are active, start Claude Code and run /hooks"
echo ""
echo "Security hooks block:"
echo "  - Reading .env, .pem, .key, SSH keys, credentials files"
echo "  - Bash commands that dump environment variables or secrets"
echo "  - Command output containing API keys, tokens, passwords, private keys"
