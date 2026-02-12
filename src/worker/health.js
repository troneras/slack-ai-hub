/**
 * Tracks active executor sessions for health reporting.
 */
export class HealthTracker {
  constructor() {
    this._executors = new Map(); // requestId → executor
  }

  track(requestId, executor) {
    this._executors.set(requestId, executor);
  }

  remove(requestId) {
    this._executors.delete(requestId);
  }

  get(requestId) {
    return this._executors.get(requestId);
  }

  activeCount() {
    return this._executors.size;
  }

  cancelAll() {
    for (const [id, exec] of this._executors) {
      exec.cancel();
    }
    this._executors.clear();
  }
}
