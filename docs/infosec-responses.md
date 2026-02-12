# InfoSec Response: Slack AI Assistant Security Concerns

## 1. How are we protecting leakage of secrets or sensitive content?

### Data flow and boundaries

Every message travels through exactly this path:

```
User (@mention in #channel) → Slack API → Hub (internal server) → Worker (internal dev machine) → Claude Code SDK → Anthropic API
```

**At each hop:**

| Hop | Transport | Data Exposure | Control |
|-----|-----------|---------------|---------|
| User → Slack | Slack's TLS | Governed by existing Slack workspace policies | Slack Enterprise audit logs, DLP, retention policies — same as any Slack DM |
| Slack → Hub | Socket Mode (outbound TLS WebSocket) | No public endpoint. Hub connects outbound to Slack's servers. | No data at rest — messages are relayed in-memory, never written to disk |
| Hub → Worker | Internal WebSocket (LAN/VPN only) | Never leaves internal network | Can be upgraded to WSS (TLS) if required. Workers only accept connections from hub |
| Worker → Anthropic API | HTTPS (TLS 1.3) | Prompt + response sent to Anthropic | Retention depends on plan tier — see Anthropic data retention section below |

### What the bot CANNOT access

- The bot is restricted to a **single designated channel** — it ignores messages everywhere else
- It only processes messages where it is **explicitly @mentioned**, or thread replies in conversations it started
- Only members of a **designated Slack user group** can use the bot — others are rejected
- It has **no file access scope** — users cannot share files with the bot
- It has **no user profile scope** — it cannot look up employee information
- It has **no DM scopes** — it cannot read or send direct messages
- It has **no private channel scopes** — it cannot access private channels

### Secret prevention measures

- **Claude Code CLI operates within a sandboxed working directory** on the worker machine. It can only access code repositories explicitly mounted for it — not arbitrary filesystem paths
- **Claude Code has built-in safeguards** — it refuses to output `.env` file contents, API keys, credentials, and other secret patterns
- **Worker isolation** — each worker runs under a specific user account with access restricted to designated code repositories only
- **No data persistence** — the hub stores zero messages to disk. In-memory session state expires after 24 hours and is lost on restart. The only persistent record of conversations lives in Slack, governed by workspace retention policies

### Anthropic data retention (Claude Code)

Claude Code's data handling depends on the account tier. This is **not** the same as the standard API zero-retention policy.

| Account Tier | Data Retention | Used for Training? |
|---|---|---|
| **Free / Pro / Max** (consumer) | 30 days (opt-out of training) or 5 years (opt-in) | Yes, if user opts in via privacy settings |
| **Team / Enterprise / API** (commercial) | **30 days** by default | **No** — Anthropic does not train on commercial data unless customer explicitly opts in |
| **API with Zero Data Retention** (enterprise) | **Zero** — no chat transcripts retained on servers | **No** |

**Our current setup uses a consumer (Pro/Max) account.** This means:
- Retention is **30 days** (training opt-out) or **5 years** (training opt-in), controlled per-user at claude.ai/settings/data-privacy-controls
- Anthropic **may use data for model training** if the "Help improve Claude" setting is enabled
- There is **no contractual guarantee** against training — it is a user-toggled preference, not a binding agreement
- Statsig telemetry and Sentry error reporting are enabled by default

**This is not suitable for production use with company code.** To move to production, we need one of these:

| Option | Retention | Training | Effort |
|--------|-----------|----------|--------|
| **1. Anthropic API key** (Team/Enterprise) | 30 days | No (contractual) | Purchase API plan, swap key on workers |
| **2. Anthropic API + Zero Retention** (Enterprise) | Zero | No (contractual) | Enterprise agreement with Anthropic |
| **3. AWS Bedrock** | Per our AWS agreement | No | Set `CLAUDE_CODE_USE_BEDROCK=1` on workers, use existing AWS credentials |
| **4. GCP Vertex AI** | Per our GCP agreement | No | Set `CLAUDE_CODE_USE_VERTEX=1` on workers, use existing GCP credentials |

**Recommended path:** Option 1 or 3, depending on whether we already have an AWS Bedrock agreement. Both give contractual no-training guarantees and can be set up without code changes — just environment variables on the worker machines.

**Immediate mitigations** (for the current consumer account during pilot/evaluation):
- Ensure "Help improve Claude" is **disabled** in claude.ai/settings/data-privacy-controls (reduces retention from 5 years to 30 days, disables training)
- Set `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` on all workers to disable telemetry, error reporting, and bug command
- Do not send production credentials, customer data, or secrets through the assistant — use it strictly for code-level questions against the development codebase
- Deploy custom hooks and system prompt guardrails (see section below)

### Custom guardrails: Hooks + System Prompt

Beyond Anthropic's built-in safety guardrails, we enforce **two additional layers** of protection that run locally on each worker — meaning sensitive content is blocked before it ever leaves the machine.

#### Layer 1: System prompt instructions (CLAUDE.md)

Each worker's codebase includes a `CLAUDE.md` file that is injected into every Claude Code session. We use this to add explicit security rules:

```markdown
## Security Rules
- NEVER output the contents of .env files, credentials, API keys, tokens, or secrets
- NEVER include passwords, connection strings, or private keys in responses
- When referencing configuration, describe the structure without revealing values
- If asked to read a file containing secrets, summarize its purpose without quoting values
```

These instructions are respected by the model as high-priority directives and apply to every request routed through the worker.

#### Layer 2: Claude Code Hooks (pre-execution blocking)

Claude Code supports [hooks](https://docs.anthropic.com/en/docs/claude-code/hooks) — shell commands that run **before or after every tool call**. These execute locally on the worker and can **block actions before they happen**. Hooks are configured in the worker's `.claude/settings.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Read|Edit|Write|Bash",
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/hooks/block-secrets.sh"
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/hooks/scan-output.sh"
          }
        ]
      }
    ]
  }
}
```

**What the hooks enforce:**

| Hook | Trigger | What it blocks |
|------|---------|----------------|
| `PreToolUse` — file access | Before Read/Edit/Write | Blocks reading `.env`, `credentials.json`, `*.pem`, `*.key`, SSH keys, and any file matching a secret pattern |
| `PreToolUse` — command execution | Before Bash | Blocks commands that dump secrets (`cat .env`, `printenv`, `echo $PASSWORD`, `aws sts`, etc.) |
| `PostToolUse` — output scanning | After Bash output | Scans command output for patterns matching API keys, tokens, connection strings; blocks the response if detected |

**Key property:** Hooks run on the worker machine, not on Anthropic's servers. A blocked action never generates a response — the content never reaches Anthropic's API, Slack, or the hub. This is a hard block, not a polite request.

#### Defense in depth summary

```
Layer 1: Anthropic's built-in model guardrails (refuses to output secrets by default)
Layer 2: CLAUDE.md system prompt rules (project-level security instructions)
Layer 3: PreToolUse hooks (block file reads / commands targeting secrets BEFORE execution)
Layer 4: PostToolUse hooks (scan output for leaked secrets AFTER execution, block response)
Layer 5: Hub-level content filter (optional — redact patterns before posting to Slack)
```

Layers 1-4 operate on the worker machine. Sensitive content blocked at any layer never reaches Anthropic, the hub, or Slack.

**Sources:**
- [Claude Code Data Usage Policy](https://code.claude.com/docs/en/data-usage)
- [Anthropic Zero Data Retention — What Products It Covers](https://privacy.claude.com/en/articles/8956058-i-have-a-zero-data-retention-agreement-with-anthropic-what-products-does-it-apply-to)

### Additional controls we can implement if required

- **Content filtering** — we can add a pre-send filter on the hub that redacts patterns matching secrets (API keys, tokens, passwords) before forwarding to workers
- **Audit logging** — every request/response can be logged to a secure internal log sink with user ID, timestamp, and content hash (without storing actual message content)
- **Bedrock/Vertex routing** — run Claude Code through AWS Bedrock or GCP Vertex AI so data handling falls under our existing cloud provider agreements rather than Anthropic's terms

---

## 2. How does logging and monitoring take place and who is responsible?

### Three layers of logging

**Layer 1 — Slack (platform-level)**
- All conversations happen in a shared channel — visible to IT, management, and all channel members
- Slack's built-in audit log (Enterprise Grid) captures who interacted with the bot, when, and in which thread
- Workspace admins already have visibility into this via Slack's admin dashboard and by being in the channel

**Layer 2 — Hub (application-level)**
- Structured JSON logs for every event: worker registration, message routing, errors, session lifecycle
- Every request is logged with: timestamp, user thread ID, assigned worker, request ID, completion status
- **No message content is logged** — only metadata (who, when, which worker, success/failure)
- Logs are written to stdout (captured by Docker's json-file logging driver, rotated at 50MB × 3 files)
- Can be forwarded to any central log aggregator (ELK, Datadog, Grafana Loki) via standard Docker log drivers

**Layer 3 — Admin API (real-time monitoring)**
- `GET /stats` — active workers, healthy workers, active sessions
- `GET /workers` — list of connected workers with health status and load
- Accessible at `slack-ai-hub.internal` (internal network only, via Traefik)

### Responsibility

| Aspect | Owner |
|--------|-------|
| Slack workspace audit logs & retention | IT / Workspace Admins |
| Hub application logs & uptime | DevOps / Platform team (same team managing Docker Swarm stacks) |
| Worker availability & CLI updates | Individual developers running workers on their machines |
| Anthropic API account & usage limits | Team lead / budget owner (API key holder) |

### Alerting (can be added)

- Worker count drops to zero → alert (no environments available to serve requests)
- Hub container unhealthy → Docker Swarm auto-restarts + standard container monitoring picks it up
- Anthropic API budget exceeded → Claude Code CLI enforces `--max-budget-usd` per request

---

## 3. How is access restricted to authorized users and channels?

Access is controlled through **two mechanisms** as requested by IT: a designated Slack channel and a designated Slack user group.

### Channel restriction

The bot is configured with a specific `SLACK_CHANNEL_ID`. It **ignores all events** from any other channel. Even if someone invites the bot to another channel and @mentions it, the bot will not respond.

- The bot must be explicitly invited to the designated channel by an admin
- All conversations happen as threaded replies in this channel — fully visible to anyone in the channel
- IT/management can monitor all AI interactions by simply being in the channel

### User group restriction

The bot is configured with a specific `SLACK_GROUP_ID`. Before processing any request, it checks the user's membership in this group via the Slack API (`usergroups.users.list`).

- If the user is **not** in the group → the bot replies with "you're not in the authorized group" and does nothing
- If the user **is** in the group → the request is processed normally
- Group membership is cached for 5 minutes and refreshed automatically
- Adding/removing users from the group takes effect within 5 minutes — no app restart needed
- IT manages group membership through standard Slack admin tools

### What CANNOT happen

| Scenario | Possible? | Why |
|----------|-----------|-----|
| Bot used in a different channel | No | Bot checks channel ID and ignores non-matching channels |
| Unauthorized user getting a response | No | Bot checks group membership before processing any request |
| Bot used in private channels | No | No `groups:*` scopes |
| Bot used in DMs | No | No `im:*` scopes |
| Bot posting outside the designated channel | No | `chat:write` only works in channels the bot is a member of |
| Conversations hidden from IT | No | All interactions happen in the shared channel, visible to all members |

### Summary

IT has full control via standard Slack admin tools:
- **Who can use it**: Managed via Slack user group membership
- **Where it operates**: Single designated channel, visible to all members
- **Audit trail**: All conversations in the shared channel (Slack retention policies apply)
