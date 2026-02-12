import { WebSocketServer } from 'ws';
import { v4 as uuid } from 'uuid';
import { parse, serialize, registeredMsg, pingMsg } from '../shared/protocol.js';
import { log } from '../shared/logger.js';

/**
 * WebSocket server that accepts worker connections.
 *
 * Lifecycle per connection:
 *   1. Worker connects
 *   2. Worker sends { type: 'register', ... }
 *   3. Hub replies { type: 'registered', workerId }
 *   4. Hub pings periodically; worker pongs with load info
 *   5. Hub sends execute/cancel; worker streams chunk/done/error
 */
export function createWsServer(port, pool, affinity, onWorkerMessage) {
  const wss = new WebSocketServer({ port });

  wss.on('listening', () => log.info('ws server listening', { port }));

  wss.on('connection', (ws) => {
    let workerId = null;

    ws.on('message', (raw) => {
      const msg = parse(raw);
      if (!msg) return;

      if (msg.type === 'register') {
        workerId = `w-${uuid().slice(0, 8)}`;
        pool.add(workerId, {
          name: msg.name,
          backend: msg.backend ?? 'claude-code',
          capabilities: msg.capabilities ?? [],
          ws,
        });
        ws.send(serialize(registeredMsg(workerId)));
        return;
      }

      if (!workerId) {
        ws.close(4001, 'must register first');
        return;
      }

      onWorkerMessage(workerId, msg);
    });

    ws.on('close', () => {
      if (workerId) pool.remove(workerId);
    });

    ws.on('error', (err) => {
      log.error('ws connection error', { workerId, error: err.message });
      if (workerId) pool.remove(workerId);
    });
  });

  // Health-check pings
  const interval = Number(process.env.HEALTH_CHECK_INTERVAL) || 30_000;
  const timeout  = Number(process.env.WORKER_TIMEOUT) || 10_000;

  const timer = setInterval(() => {
    for (const w of pool.all()) {
      if (Date.now() - w.lastPong > interval + timeout) {
        pool.markUnhealthy(w.id);
      }
      try {
        w.ws.send(serialize(pingMsg()));
      } catch {
        pool.markUnhealthy(w.id);
      }
    }
  }, interval);

  wss.on('close', () => clearInterval(timer));

  return wss;
}
