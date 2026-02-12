import { log } from '../shared/logger.js';

/**
 * Worker registry with health tracking and load-balanced selection.
 *
 * Each entry: { id, name, backend, capabilities, ws, healthy, activeJobs, lastPong }
 */
export class WorkerPool {
  constructor() {
    this._workers = new Map();
  }

  add(id, { name, backend, capabilities, ws }) {
    this._workers.set(id, {
      id, name, backend, capabilities, ws,
      healthy: true,
      activeJobs: 0,
      lastPong: Date.now(),
    });
    log.info('worker registered', { id, name, backend });
  }

  remove(id) {
    const w = this._workers.get(id);
    if (w) {
      log.info('worker removed', { id, name: w.name });
      this._workers.delete(id);
    }
  }

  get(id) {
    return this._workers.get(id);
  }

  has(id) {
    return this._workers.has(id);
  }

  /** Pick the healthy worker with the fewest active jobs. */
  pickLeastLoaded(backend) {
    let best = null;
    for (const w of this._workers.values()) {
      if (!w.healthy) continue;
      if (backend && w.backend !== backend) continue;
      if (!best || w.activeJobs < best.activeJobs) best = w;
    }
    return best;
  }

  markHealthy(id, activeJobs) {
    const w = this._workers.get(id);
    if (!w) return;
    w.healthy = true;
    w.activeJobs = activeJobs;
    w.lastPong = Date.now();
  }

  markUnhealthy(id) {
    const w = this._workers.get(id);
    if (!w) return;
    if (w.healthy) log.warn('worker unhealthy', { id, name: w.name });
    w.healthy = false;
  }

  healthyCount() {
    let n = 0;
    for (const w of this._workers.values()) if (w.healthy) n++;
    return n;
  }

  all() {
    return [...this._workers.values()];
  }

  size() {
    return this._workers.size;
  }
}
