import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { createApiRoutes } from './api/routes.js';
import type { EngineConfig } from './config.js';
import type { EnginePools } from './db/pool.js';
import { createIngestRoutes } from './ingest/routes.js';
import { createMockRoutes } from './mocks/routes.js';

export function createApp(pools: EnginePools, config: EngineConfig): Hono {
  const app = new Hono();

  app.use(
    '/api/*',
    cors({
      origin: config.corsOrigin === '*' ? '*' : config.corsOrigin.split(',').map((s) => s.trim()),
      allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: ['Content-Type'],
    }),
  );

  app.get('/health', async (c) => {
    try {
      await pools.ingestPool.query('SELECT 1');
      return c.json({ status: 'ok', service: 'holdfast-engine' });
    } catch {
      return c.json({ status: 'error', service: 'holdfast-engine' }, 503);
    }
  });

  app.route('/ingest', createIngestRoutes(pools.ingestPool));
  app.route('/mock', createMockRoutes(pools.workerPool, config));
  app.route('/api', createApiRoutes(pools.ingestPool));

  app.onError((err, c) => {
    console.error('[engine] unhandled error:', err);
    return c.json({ error: 'Internal server error' }, 500);
  });

  return app;
}
