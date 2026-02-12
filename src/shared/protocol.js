/**
 * Hub ↔ Worker WebSocket protocol.
 *
 * Worker → Hub:
 *   register   – first message after connect
 *   pong       – reply to hub ping
 *   chunk      – streaming text fragment
 *   done       – execution finished
 *   error      – execution failed
 *
 * Hub → Worker:
 *   registered – ack with assigned workerId
 *   ping       – health probe
 *   execute    – run a prompt
 *   cancel     – abort a running request
 */

// ── Message factories (Worker → Hub) ────────────────────────────────

export function registerMsg(name, backend, capabilities = []) {
  return { type: 'register', name, backend, capabilities };
}

export function pongMsg(activeJobs) {
  return { type: 'pong', activeJobs };
}

export function chunkMsg(requestId, text) {
  return { type: 'chunk', requestId, text };
}

export function doneMsg(requestId, result = {}) {
  return { type: 'done', requestId, result };
}

export function errorMsg(requestId, error) {
  return { type: 'error', requestId, error };
}

// ── Message factories (Hub → Worker) ────────────────────────────────

export function registeredMsg(workerId) {
  return { type: 'registered', workerId };
}

export function pingMsg() {
  return { type: 'ping' };
}

export function executeMsg(requestId, sessionId, message, opts = {}) {
  return { type: 'execute', requestId, sessionId, message, opts };
}

export function cancelMsg(requestId) {
  return { type: 'cancel', requestId };
}

// ── Helpers ─────────────────────────────────────────────────────────

export function parse(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function serialize(msg) {
  return JSON.stringify(msg);
}
