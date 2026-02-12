#!/bin/bash
# PreToolUse hook: Block reads of files likely containing secrets.
# Receives JSON on stdin with tool_name and tool_input.

INPUT=$(cat)
TOOL=$(echo "$INPUT" | jq -r '.tool_name')

# Extract file path depending on tool
case "$TOOL" in
  Read|Edit|Write)
    FILE_PATH=$(echo "$INPUT" | jq -r '.tool_input.file_path // empty')
    ;;
  Bash)
    COMMAND=$(echo "$INPUT" | jq -r '.tool_input.command // empty')
    ;;
  *)
    exit 0
    ;;
esac

# ── File-based tools: block secret files ──

if [ -n "$FILE_PATH" ]; then
  BASENAME=$(basename "$FILE_PATH")

  BLOCKED_PATTERNS=(
    ".env"
    ".env.*"
    "*.pem"
    "*.key"
    "*.p12"
    "*.pfx"
    "*.jks"
    "id_rsa"
    "id_ed25519"
    "id_ecdsa"
    "credentials.json"
    "service-account*.json"
    "*.keystore"
    ".netrc"
    ".npmrc"
    ".pypirc"
    "composer-auth.json"
  )

  for PATTERN in "${BLOCKED_PATTERNS[@]}"; do
    # shellcheck disable=SC2254
    case "$BASENAME" in
      $PATTERN)
        jq -n --arg name "$BASENAME" '{
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: ("Blocked: file matches secret pattern (" + $name + "). Do not read, edit, or output secret files.")
          }
        }'
        exit 0
        ;;
    esac
  done

  # Block paths containing common secret directories
  case "$FILE_PATH" in
    */.ssh/*|*/.gnupg/*|*/.aws/credentials*|*/.config/gcloud/*)
      jq -n '{
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "Blocked: path is in a secrets directory. Do not access credential stores."
        }
      }'
      exit 0
      ;;
  esac
fi

# ── Bash tool: block commands that dump secrets ──

if [ -n "$COMMAND" ]; then
  # Patterns that dump environment / secret files
  BLOCKED_COMMANDS=(
    "cat.*\.env"
    "cat.*\.pem"
    "cat.*\.key"
    "cat.*id_rsa"
    "cat.*id_ed25519"
    "cat.*credentials"
    "printenv"
    "env\b"
    "echo.*\\\$.*PASSWORD"
    "echo.*\\\$.*SECRET"
    "echo.*\\\$.*TOKEN"
    "echo.*\\\$.*API_KEY"
    "aws sts"
    "aws configure"
    "gcloud auth print"
  )

  for PATTERN in "${BLOCKED_COMMANDS[@]}"; do
    if echo "$COMMAND" | grep -qiE "$PATTERN"; then
      jq -n --arg cmd "$COMMAND" '{
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: ("Blocked: command may expose secrets. Command: " + $cmd)
        }
      }'
      exit 0
    fi
  done
fi

# Allow everything else
exit 0
