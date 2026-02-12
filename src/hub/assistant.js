import { v4 as uuid } from 'uuid';
import bolt from '@slack/bolt';
const { Assistant } = bolt;
import { serialize, executeMsg, cancelMsg } from '../shared/protocol.js';
import { log } from '../shared/logger.js';

/**
 * Wire up Slack Assistant event handlers.
 *
 * Manages the thread lifecycle:
 *   threadStarted  → assign worker, set affinity
 *   userMessage    → route to worker, stream response back
 */
export function setupAssistant(app, pool, affinity, pendingRequests) {
  const assistant = new Assistant({
    threadStarted: async ({ say, setSuggestedPrompts, setTitle }) => {
      await setSuggestedPrompts({
        prompts: [
          { title: 'Code review',   message: 'Review the latest changes on my branch' },
          { title: 'Debug help',    message: 'Help me debug this error' },
          { title: 'Architecture',  message: 'Explain the architecture of this service' },
        ],
      });
      await setTitle('AI Dev Assistant');
    },

    userMessage: async ({ message, say, setStatus }) => {
      const threadTs = message.thread_ts ?? message.ts;
      const text = message.text ?? '';

      // Resolve or assign worker
      let entry = affinity.get(threadTs);
      let worker = entry ? pool.get(entry.workerId) : null;

      if (!worker || !worker.healthy) {
        // (Re)assign to least-loaded healthy worker
        worker = pool.pickLeastLoaded();
        if (!worker) {
          await say('No worker environments are available right now. Please try again later.');
          return;
        }
        const sessionId = entry?.sessionId ?? uuid();
        affinity.set(threadTs, worker.id, sessionId);
        entry = affinity.get(threadTs);

        if (!worker.healthy) {
          await say(`_Previous environment went offline. Reconnected to **${worker.name}**._`);
        }
      }

      await setStatus('Thinking...');

      const requestId = uuid();
      const isResume = !!entry.sessionId;

      // Track this pending request so we can route chunks back to Slack
      pendingRequests.set(requestId, {
        threadTs,
        channelId: message.channel,
        say,
        setStatus,
        chunks: [],
      });

      // Send to worker
      const msg = executeMsg(requestId, entry.sessionId, text, {
        maxTurns: Number(process.env.CLAUDE_MAX_TURNS) || 5,
        maxBudget: Number(process.env.CLAUDE_MAX_BUDGET) || 2,
        resume: isResume,
      });

      try {
        worker.ws.send(serialize(msg));
        worker.activeJobs++;
        log.info('execute sent', { requestId, workerId: worker.id, threadTs });
      } catch (err) {
        pendingRequests.delete(requestId);
        pool.markUnhealthy(worker.id);
        await say('Failed to reach the worker environment. Please try again.');
        log.error('execute send failed', { requestId, error: err.message });
      }
    },
  });

  app.assistant(assistant);
}

/**
 * Handle messages coming back from workers (chunk / done / error).
 *
 * Called by the WS server's onWorkerMessage callback.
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

    if (msg.type === 'error') {
      const fullText = req.chunks.length
        ? req.chunks.join('') + `\n\n_Error: ${msg.error}_`
        : `Error from worker: ${msg.error}`;
      req.say(fullText);
    } else {
      const fullText = req.chunks.join('') || '_No response from Claude._';
      req.say(fullText);
    }

    pendingRequests.delete(msg.requestId);
    log.info('request completed', { requestId: msg.requestId, type: msg.type });
  }
}
