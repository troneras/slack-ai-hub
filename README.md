# slack-ai-hub

A hub-and-spoke system that gives your team a shared AI coding assistant in Slack, powered by [Claude Code](https://docs.anthropic.com/en/docs/claude-code).

Users `@mention` the bot in a Slack channel and get streaming responses from Claude Code workers that have full access to your codebase. Thread replies automatically continue the same session, so Claude remembers context across the conversation.

```
Slack channel                Hub (Node.js)              Workers
 ┌──────────┐        ┌───────────────────┐       ┌──────────────┐
 │ @bot help │──────▶ │  Bolt socket mode │       │ Claude Code  │
 │  me debug │       │  ───────────────  │──ws──▶│ Agent SDK    │
 │  this...  │◀──────│  Worker pool      │       │ /workspace   │
 └──────────┘        │  Affinity map     │──ws──▶├──────────────┤
                      │  Admin API        │       │ Claude Code  │
                      └───────────────────┘       │ Agent SDK    │
                                                   └──────────────┘
```

## How it works

1. A user `@mentions` the bot in the designated Slack channel
2. The **hub** verifies the user belongs to an authorized Slack user group
3. The hub picks the least-loaded healthy **worker** and forwards the prompt over WebSocket
4. The worker runs the prompt through the **Claude Agent SDK** with access to your repo
5. Streamed text chunks flow back through the hub and into a Slack thread reply
6. Follow-up messages in the same thread resume the same Claude session (sticky sessions via affinity map)

## Features

- **Hub-and-spoke architecture** - one hub, many workers. Scale workers independently.
- **Sticky sessions** - thread replies route to the same worker/session so Claude keeps context.
- **Least-loaded routing** - new threads go to the worker with the fewest active jobs.
- **Health checks** - periodic WebSocket pings; unhealthy workers are removed from rotation.
- **Access control** - restrict usage to a specific Slack channel and user group.
- **Admin API** - `GET /workers`, `GET /stats`, `DELETE /workers/:id` for observability.
- **Graceful degradation** - hub runs without Slack tokens for testing (WS + API only).

## Quick start

### Prerequisites

- Node.js >= 20
- A Slack app with Socket Mode enabled (see [`manifest.yml`](manifest.yml) for required scopes)
- Anthropic API key for the Claude Agent SDK

### 1. Configure environment

```bash
cp .env.example .env
# Fill in your Slack tokens, channel ID, and group ID
```

### 2. Run with Docker Compose

```bash
docker compose up --build
```

This starts the hub (ports 3000 + 9090) and one worker pointing at `/workspace`.

### 3. Run locally (without Docker)

```bash
npm install

# Terminal 1 - start the hub
npm run hub

# Terminal 2 - start a worker
npm run worker
```

## Configuration

| Variable | Default | Description |
|---|---|---|
| `SLACK_BOT_TOKEN` | - | `xoxb-...` bot token |
| `SLACK_APP_TOKEN` | - | `xapp-...` app-level token for Socket Mode |
| `SLACK_SIGNING_SECRET` | - | Signing secret from Slack app settings |
| `SLACK_CHANNEL_ID` | _(any)_ | Restrict bot to a single channel |
| `SLACK_GROUP_ID` | _(any)_ | Restrict usage to members of a Slack user group |
| `WS_PORT` | `9090` | WebSocket port for worker connections |
| `API_PORT` | `3000` | HTTP admin API port |
| `SESSION_TTL` | `86400000` | Session affinity TTL in ms (default: 24h) |
| `WORKER_NAME` | - | Human-readable name for the worker |
| `WORKER_BACKEND` | `claude-code` | Backend identifier |
| `CLAUDE_MAX_TURNS` | `5` | Max agentic turns per request |
| `CLAUDE_MAX_BUDGET` | `2.00` | Max cost per request (USD) |
| `CLAUDE_WORKING_DIR` | `cwd` | Directory Claude operates in |

## Architecture

```
src/
  hub/
    app.js             # Entry point - wires Bolt, WS server, admin API
    worker-pool.js     # Worker registry with health tracking
    affinity.js        # Thread → Worker sticky session map
    ws-server.js       # WebSocket server for worker connections
    channel-handler.js # Slack @mention and thread reply handler
    assistant.js       # Slack Assistant API handler (alternative)
    api.js             # HTTP admin endpoints
  worker/
    index.js           # Entry point - connects to hub via WebSocket
    executor.js        # Runs prompts through the Claude Agent SDK
    ws-client.js       # WebSocket client with reconnect logic
    health.js          # Health reporting
  shared/
    protocol.js        # Hub ↔ Worker message format
    logger.js          # Structured logging
```

The hub and workers communicate over a simple JSON WebSocket protocol. Workers register on connect, then receive `execute` commands and stream back `chunk`/`done`/`error` responses. See [`src/shared/protocol.js`](src/shared/protocol.js) for the full message spec.

## License

MIT
