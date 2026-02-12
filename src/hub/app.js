import 'dotenv/config';
import bolt from '@slack/bolt';
const { App } = bolt;
import { WorkerPool } from './worker-pool.js';
import { AffinityMap } from './affinity.js';
import { createWsServer } from './ws-server.js';
import { createApi } from './api.js';
import { setupChannelHandler, handleWorkerResponse } from './channel-handler.js';
import { log } from '../shared/logger.js';

const pool     = new WorkerPool();
const affinity = new AffinityMap(Number(process.env.SESSION_TTL) || 86_400_000);

// Pending request map: requestId → { threadTs, channelId, client, thinkingTs, chunks }
const pendingRequests = new Map();

// ── WebSocket server for workers ────────────────────────────────────

const wsPort = Number(process.env.WS_PORT) || 9090;

createWsServer(wsPort, pool, affinity, (workerId, msg) => {
  handleWorkerResponse(workerId, msg, pool, pendingRequests);
});

// ── HTTP admin API ──────────────────────────────────────────────────

const apiPort = Number(process.env.API_PORT) || 3000;
createApi(apiPort, pool, affinity);

// ── Periodic cleanup ────────────────────────────────────────────────

setInterval(() => affinity.cleanup(), 3_600_000);

// ── Slack Bolt (Socket Mode) ────────────────────────────────────────

const hasSlackTokens = process.env.SLACK_BOT_TOKEN
  && process.env.SLACK_APP_TOKEN
  && !process.env.SLACK_BOT_TOKEN.includes('changeme')
  && !process.env.SLACK_APP_TOKEN.includes('changeme')
  && process.env.SLACK_BOT_TOKEN.startsWith('xoxb-')
  && process.env.SLACK_APP_TOKEN.startsWith('xapp-');

if (hasSlackTokens) {
  const app = new App({
    token:          process.env.SLACK_BOT_TOKEN,
    appToken:       process.env.SLACK_APP_TOKEN,
    signingSecret:  process.env.SLACK_SIGNING_SECRET,
    socketMode:     true,
  });

  setupChannelHandler(app, pool, affinity, pendingRequests);

  (async () => {
    await app.start();
    log.info('hub started', {
      wsPort,
      apiPort,
      slack: true,
      channel: process.env.SLACK_CHANNEL_ID ?? 'any',
      group: process.env.SLACK_GROUP_ID ?? 'none (all users allowed)',
    });
  })();
} else {
  log.warn('slack tokens not configured — running WS server + admin API only');
  log.info('hub started', { wsPort, apiPort, slack: false });
}
