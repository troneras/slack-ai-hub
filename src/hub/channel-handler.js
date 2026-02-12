import { v4 as uuid } from 'uuid';
import { serialize, executeMsg } from '../shared/protocol.js';
import { log } from '../shared/logger.js';

const ALLOWED_CHANNEL = process.env.SLACK_CHANNEL_ID;
const ALLOWED_GROUP   = process.env.SLACK_GROUP_ID;

/**
 * Cache of allowed user IDs (from the Slack user group).
 * Refreshed every 5 minutes to pick up membership changes.
 */
let allowedUsers = new Set();
let lastFetch = 0;
const CACHE_TTL = 5 * 60 * 1000;

async function refreshAllowedUsers(client) {
  if (!ALLOWED_GROUP) return;
  if (Date.now() - lastFetch < CACHE_TTL) return;

  try {
    const result = await client.usergroups.users.list({ usergroup: ALLOWED_GROUP });
    allowedUsers = new Set(result.users);
    lastFetch = Date.now();
    log.info('refreshed allowed users', { count: allowedUsers.size, group: ALLOWED_GROUP });
  } catch (err) {
    log.error('failed to refresh user group', { error: err.message });
  }
}

function isUserAllowed(userId) {
  if (!ALLOWED_GROUP) return true;        // no group configured → allow all
  return allowedUsers.has(userId);
}

function isAllowedChannel(channelId) {
  if (!ALLOWED_CHANNEL) return true;      // no channel configured → allow all
  return channelId === ALLOWED_CHANNEL;
}

/**
 * Wire up channel-based event handlers.
 *
 * Flow:
 *   1. User @mentions the bot in the designated channel
 *   2. Bot verifies user is in the allowed group
 *   3. Bot replies in a thread
 *   4. Follow-up messages in the thread continue the same session
 */
export function setupChannelHandler(app, pool, affinity, pendingRequests) {

  // ── @mention in channel ──────────────────────────────────────────
  app.event('app_mention', async ({ event, client }) => {
    const { channel, user, ts, thread_ts, text } = event;

    if (!isAllowedChannel(channel)) {
      log.warn('mention in non-allowed channel', { channel, user });
      return;
    }

    await refreshAllowedUsers(client);
    if (!isUserAllowed(user)) {
      await client.chat.postMessage({
        channel,
        thread_ts: thread_ts ?? ts,
        text: `Sorry <@${user}>, you're not in the authorized group for this assistant.`,
      });
      return;
    }

    await routeMessage(client, pool, affinity, pendingRequests, {
      channel,
      user,
      threadTs: thread_ts ?? ts,
      text: stripMention(text),
    });
  });

  // ── Follow-up messages in an existing thread ─────────────────────
  app.event('message', async ({ event, client }) => {
    // Only handle thread replies in the allowed channel
    if (event.subtype) return;                          // ignore edits, joins, etc.
    if (!event.thread_ts) return;                       // ignore top-level messages
    if (event.bot_id) return;                           // ignore our own replies
    if (!isAllowedChannel(event.channel)) return;

    // Only handle threads we're already participating in
    const entry = affinity.get(event.thread_ts);
    if (!entry) return;

    await refreshAllowedUsers(client);
    if (!isUserAllowed(event.user)) return;

    await routeMessage(client, pool, affinity, pendingRequests, {
      channel: event.channel,
      user: event.user,
      threadTs: event.thread_ts,
      text: stripMention(event.text ?? ''),
    });
  });
}

/**
 * Route a message to a worker and stream the response back.
 */
async function routeMessage(client, pool, affinity, pendingRequests, { channel, user, threadTs, text }) {
  if (!text.trim()) return;

  // Post a "thinking" indicator
  const thinking = await client.chat.postMessage({
    channel,
    thread_ts: threadTs,
    text: ':hourglass_flowing_sand: _Thinking..._',
  });

  // Resolve or assign worker
  let entry = affinity.get(threadTs);
  let worker = entry ? pool.get(entry.workerId) : null;

  if (!worker || !worker.healthy) {
    worker = pool.pickLeastLoaded();
    if (!worker) {
      await client.chat.update({
        channel,
        ts: thinking.ts,
        text: 'No worker environments are available right now. Please try again later.',
      });
      return;
    }
    const sessionId = entry?.sessionId ?? uuid();
    affinity.set(threadTs, worker.id, sessionId);
    entry = affinity.get(threadTs);
  }

  const requestId = uuid();
  const isResume = !!entry.sessionId;

  // Track pending request so worker responses route back to this thread
  pendingRequests.set(requestId, {
    threadTs,
    channelId: channel,
    thinkingTs: thinking.ts,
    client,
    chunks: [],
  });

  const msg = executeMsg(requestId, entry.sessionId, text, {
    maxTurns: Number(process.env.CLAUDE_MAX_TURNS) || 5,
    maxBudget: Number(process.env.CLAUDE_MAX_BUDGET) || 2,
    resume: isResume,
  });

  try {
    worker.ws.send(serialize(msg));
    worker.activeJobs++;
    log.info('execute sent', { requestId, workerId: worker.id, threadTs, user });
  } catch (err) {
    pendingRequests.delete(requestId);
    pool.markUnhealthy(worker.id);
    await client.chat.update({
      channel,
      ts: thinking.ts,
      text: 'Failed to reach the worker environment. Please try again.',
    });
    log.error('execute send failed', { requestId, error: err.message });
  }
}

/**
 * Handle messages coming back from workers (chunk / done / error).
 */
export function handleWorkerResponse(workerId, msg, pool, pendingRequests) {
  if (msg.type === 'pong') {
    pool.markHealthy(workerId, msg.activeJobs ?? 0);
    return;
  }

  const req = pendingRequests.get(msg.requestId);
  if (!req) return;

  if (msg.type === 'chunk') {
    req.chunks.push(msg.text);
    return;
  }

  if (msg.type === 'done' || msg.type === 'error') {
    const worker = pool.get(workerId);
    if (worker) worker.activeJobs = Math.max(0, worker.activeJobs - 1);

    let fullText;
    if (msg.type === 'error') {
      fullText = req.chunks.length
        ? req.chunks.join('') + `\n\n_Error: ${msg.error}_`
        : `Error from worker: ${msg.error}`;
    } else {
      fullText = req.chunks.join('') || '_No response from Claude._';
    }

    // Replace the "thinking" message with the actual response
    req.client.chat.update({
      channel: req.channelId,
      ts: req.thinkingTs,
      text: fullText,
    }).catch((err) => {
      // If update fails (message too old, etc.), post a new message
      log.warn('chat.update failed, posting new message', { error: err.message });
      req.client.chat.postMessage({
        channel: req.channelId,
        thread_ts: req.threadTs,
        text: fullText,
      }).catch((e) => log.error('fallback post failed', { error: e.message }));
    });

    pendingRequests.delete(msg.requestId);
    log.info('request completed', { requestId: msg.requestId, type: msg.type });
  }
}

/**
 * Strip the @mention from the message text so Claude gets a clean prompt.
 * Slack sends mentions as `<@U12345>` in the text.
 */
function stripMention(text) {
  return text.replace(/<@[A-Z0-9]+>/g, '').trim();
}
