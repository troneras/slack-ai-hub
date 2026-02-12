# Slack App Request: AI Dev Assistant

## Business Justification

### Problem

Developers frequently context-switch between Slack, IDE, terminal, and documentation when troubleshooting issues or exploring the codebase. AI coding assistants (Claude Code, Codex) run locally on individual machines with no shared access — meaning knowledge stays siloed per developer and there is no way to collaborate on AI-assisted investigations asynchronously.

### Solution

A Slack-native AI assistant that routes developer questions to Claude Code instances running on dedicated development environments. Developers @mention the bot in a designated Slack channel and receive threaded responses without leaving their workflow.

### Benefits

- **Reduced context-switching** — developers stay in Slack instead of juggling terminals
- **Shared AI access** — developers without local GPU/CLI setup can still use AI coding assistance
- **Session continuity** — follow-up messages within a thread maintain conversation context
- **Full audit trail** — all AI interactions are visible in the shared channel (IT has full visibility)
- **Access control** — membership in a Slack user group controls who can use the bot
- **Load distribution** — multiple dev environments share the workload

### Scope

- Internal-only (not exposed to customers or external users)
- Runs on internal infrastructure (on-prem or company VPN)
- Restricted to a single designated Slack channel
- Restricted to members of a designated Slack user group
- No data leaves the existing Slack workspace + Anthropic API boundary

---

## Architecture Overview

```
Slack API  ←──Socket Mode (outbound)──  Hub (internal server)
                                          ↑
                                     WebSocket (internal)
                                          ↑
                                    Worker environments
                                    (Claude Code SDK)
```

- **Socket Mode**: The hub connects outbound to Slack's servers. No inbound ports exposed to the internet. No public URL required.
- **Workers**: Connect to the hub over internal network (LAN/VPN). No external exposure.
- **No webhooks, no public endpoints.**

---

## Access Control Model

```
User @mentions bot in #ai-dev-assistant channel
  → Bot checks: is this the designated channel? (SLACK_CHANNEL_ID)
  → Bot checks: is this user in the allowed group? (SLACK_GROUP_ID)
  → If both pass: route to Claude Code worker
  → If either fails: ignore or reply with "not authorized"
```

**IT controls:**
- **Channel**: IT creates and owns the channel. Only users invited to the channel can see the bot.
- **User group**: IT creates and manages the group. Adding/removing members takes immediate effect (cached for 5 minutes on the bot side).
- **Audit**: All conversations happen in the shared channel — IT and management have full visibility.

---

## Permissions Breakdown

### OAuth Bot Scopes

| Scope | Purpose | Data Access |
|-------|---------|-------------|
| `app_mentions:read` | Receive @mention events when a user mentions the bot in the designated channel. This is the primary trigger for the bot. | Read-only. Limited to messages where the bot is explicitly @mentioned. Cannot read any other messages. |
| `channels:history` | Read messages in the designated channel. Required to receive follow-up messages in threads the bot is participating in. | Read access limited to public channels the bot has been added to. In practice, restricted to the single designated channel. |
| `channels:read` | View basic channel info (name, ID). Required for the event subscription to function. | Metadata only (channel ID, name). No message content. |
| `chat:write` | Send messages (AI responses) back to the channel as threaded replies. | Write-only. Can only post in channels where the bot has been invited. |
| `usergroups:read` | Read the member list of the designated user group to verify authorization. | Read-only. Reads group membership (user IDs). Cannot modify groups. |

### Event Subscriptions

| Event | Purpose | When Triggered |
|-------|---------|----------------|
| `app_mention` | Receive the user's question when they @mention the bot. The bot verifies the channel and user group, then routes to a Claude Code worker. | Only when a user explicitly @mentions the bot in a channel. |
| `message.channels` | Receive follow-up messages in threads where the bot is already participating. Allows multi-turn conversations within a single thread. | Only for messages in public channels the bot is a member of. Bot only processes thread replies in conversations it started. |

### What This App CANNOT Do

- Cannot read messages where it is not @mentioned (ignores all non-thread, non-mention messages)
- Cannot read private channels (no `groups:*` scopes)
- Cannot read direct messages (no `im:*` scopes)
- Cannot access files, user profiles, or workspace settings
- Cannot send messages outside the designated channel
- Cannot modify workspace configuration or user groups
- Cannot install itself on other workspaces
- Has no admin or management scopes
- Has no webhook endpoints (Socket Mode only — all connections are outbound)

---

## Data Flow

1. User @mentions the bot in `#ai-dev-assistant` → Slack sends `app_mention` event to the app
2. App verifies user is in the allowed group → rejects unauthorized users
3. App forwards the question to an internal worker over WebSocket (internal network only)
4. Worker runs Claude Code SDK, streams response back to app
5. App posts the response as a threaded reply in the channel via `chat:write`

**Data at rest**: No messages are stored by the app. All conversation history lives in Slack (governed by workspace retention policies). Worker sessions are ephemeral and expire after 24 hours.

**Data in transit**: Slack <> App communication uses Slack's Socket Mode (TLS-encrypted WebSocket initiated by the app). App <> Worker communication is over internal network WebSocket (can be upgraded to WSS if required).

---

## Infrastructure

| Component | Runs On | External Access |
|-----------|---------|-----------------|
| Hub (Bolt.js) | Internal dev server | None — outbound Socket Mode only |
| Workers | Developer machines / dev VMs | None — outbound WS to hub only |
| Admin API (port 3000) | Internal dev server | Internal network only (worker status dashboard) |

No public endpoints. No DNS records. No Cloudflare/CDN. All connections are outbound from our infrastructure.
