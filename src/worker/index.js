import 'dotenv/config';
import { WsClient } from './ws-client.js';
import { ClaudeCodeExecutor } from './executor.js';
import { HealthTracker } from './health.js';
import { log } from '../shared/logger.js';

const health = new HealthTracker();

// Session pool: sessionId → ClaudeCodeExecutor (reused across messages in a thread)
const sessions = new Map();

const client = new WsClient(
  process.env.HUB_WS_URL ?? 'ws://localhost:9090',
  {
    name:         process.env.WORKER_NAME    ?? 'unnamed-worker',
    backend:      process.env.WORKER_BACKEND ?? 'claude-code',
    capabilities: (process.env.WORKER_CAPABILITIES ?? '').split(',').filter(Boolean),

    onExecute(msg, { sendChunk, sendDone, sendError }) {
      const { requestId, sessionId, message, opts } = msg;
      log.info('execute received', { requestId, sessionId });

      // Reuse existing executor for this session (preserves SDK session state)
      let executor = sessions.get(sessionId);
      const isResume = !!executor;

      if (!executor) {
        executor = new ClaudeCodeExecutor({
          maxTurns: opts?.maxTurns,
        });
        sessions.set(sessionId, executor);
      }

      health.track(requestId, executor);

      // Wire up events fresh for this request
      const onChunk = (text) => sendChunk(text);
      const onDone = (result) => {
        executor.removeListener('chunk', onChunk);
        executor.removeListener('done', onDone);
        executor.removeListener('error', onError);
        health.remove(requestId);

        // Update session ID if the SDK assigned a new one
        if (result.sessionId && result.sessionId !== sessionId) {
          sessions.delete(sessionId);
          sessions.set(result.sessionId, executor);
        }

        sendDone(result);
      };
      const onError = (error) => {
        executor.removeListener('chunk', onChunk);
        executor.removeListener('done', onDone);
        executor.removeListener('error', onError);
        health.remove(requestId);
        sendError(error);
      };

      executor.on('chunk', onChunk);
      executor.on('done', onDone);
      executor.on('error', onError);

      executor.start(sessionId, message, {
        resume:   isResume || opts?.resume,
        maxTurns: opts?.maxTurns,
      });
    },

    onCancel(requestId) {
      log.info('cancel received', { requestId });
      const executor = health.get(requestId);
      if (executor) {
        executor.cancel();
        health.remove(requestId);
      }
    },
  },
);

client.connect();

// Graceful shutdown
process.on('SIGTERM', () => {
  log.info('shutting down worker');
  health.cancelAll();
  process.exit(0);
});
