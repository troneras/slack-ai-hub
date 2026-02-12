#!/bin/bash
# PostToolUse hook: Scan Bash command output for leaked secrets.
# If a secret pattern is found, block the response from reaching the model context.

INPUT=$(cat)
TOOL=$(echo "$INPUT" | jq -r '.tool_name')

# Only scan Bash output
if [ "$TOOL" != "Bash" ]; then
  exit 0
fi

OUTPUT=$(echo "$INPUT" | jq -r '.tool_response // empty')

# Nothing to scan
if [ -z "$OUTPUT" ]; then
  exit 0
fi

# ── Secret patterns (regex) ──
# Each pattern is a rough heuristic — false positives are acceptable (safe > sorry)

PATTERNS=(
  # AWS keys
  "AKIA[0-9A-Z]{16}"
  # Generic API keys (long hex/base64 strings prefixed by common names)
  "(api[_-]?key|api[_-]?secret|access[_-]?token|auth[_-]?token|secret[_-]?key)[[:space:]]*[:=][[:space:]]*['\"]?[a-zA-Z0-9_/+.=-]{20,}"
  # JWT tokens
  "eyJ[a-zA-Z0-9_-]{10,}\.eyJ[a-zA-Z0-9_-]{10,}"
  # Private key blocks
  "BEGIN.*(RSA |EC |DSA |OPENSSH )?PRIVATE KEY"
  # Connection strings with passwords
  "(mysql|postgres|mongodb|redis|amqp)://[^:]+:[^@]+@"
  # Slack tokens
  "xox[bpras]-[0-9a-zA-Z-]+"
  # GitHub tokens
  "(ghp|gho|ghu|ghs|ghr)_[a-zA-Z0-9]{36,}"
  # Generic password assignments
  "(password|passwd|pwd)[[:space:]]*[:=][[:space:]]*['\"]?[^[:space:]'\"]{8,}"
)

for PATTERN in "${PATTERNS[@]}"; do
  if echo "$OUTPUT" | grep -qiE -- "$PATTERN"; then
    jq -n '{
      decision: "block",
      reason: "Hook blocked: command output contains a pattern matching a secret (API key, token, password, or private key). The output has been suppressed. Do not attempt to retrieve or display this content."
    }'
    exit 0
  fi
done

# Clean output
exit 0
