import express from 'express';
import { log } from '../shared/logger.js';

/**
 * HTTP admin API for inspecting hub state.
 */
export function createApi(port, pool, affinity) {
  const app = express();

  app.get('/workers', (_req, res) => {
    const workers = pool.all().map(({ id, name, backend, healthy, activeJobs }) => ({
      id, name, backend, healthy, activeJobs,
    }));
    res.json({ workers });
  });

  app.get('/stats', (_req, res) => {
    res.json({
      workers: pool.size(),
      healthyWorkers: pool.healthyCount(),
      activeSessions: affinity.size(),
    });
  });

  app.delete('/workers/:id', (req, res) => {
    const { id } = req.params;
    const w = pool.get(id);
    if (!w) return res.status(404).json({ error: 'not found' });
    try { w.ws.close(4000, 'removed by admin'); } catch { /* already closed */ }
    pool.remove(id);
    res.json({ removed: id });
  });

  app.listen(port, () => log.info('admin api listening', { port }));
  return app;
}
