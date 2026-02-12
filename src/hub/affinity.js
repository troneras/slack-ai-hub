import { log } from '../shared/logger.js';

/**
 * Thread → Worker sticky-session map with TTL-based expiry.
 *
 * Key:   Slack thread_ts (unique per assistant thread)
 * Value: { workerId, sessionId, createdAt }
 */
export class AffinityMap {
  constructor(ttlMs = 86_400_000) {
    this._map = new Map();
    this._ttl = ttlMs;
  }

  set(threadTs, workerId, sessionId) {
    this._map.set(threadTs, { workerId, sessionId, createdAt: Date.now() });
    log.debug('affinity set', { threadTs, workerId, sessionId });
  }

  get(threadTs) {
    const entry = this._map.get(threadTs);
    if (!entry) return null;
    if (Date.now() - entry.createdAt > this._ttl) {
      this._map.delete(threadTs);
      return null;
    }
    return entry;
  }

  remove(threadTs) {
    this._map.delete(threadTs);
  }

  /** Remove entries older than TTL. */
  cleanup() {
    const now = Date.now();
    let removed = 0;
    for (const [k, v] of this._map) {
      if (now - v.createdAt > this._ttl) {
        this._map.delete(k);
        removed++;
      }
    }
    if (removed) log.info('affinity cleanup', { removed, remaining: this._map.size });
  }

  size() {
    return this._map.size;
  }
}
