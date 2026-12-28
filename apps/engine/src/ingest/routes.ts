import { Hono } from 'hono';
import type { DbPool } from '../db/pool.js';
import { sanitizeHeaders } from './extract.js';
import { ingestEvent, SourceNotFoundError } from './service.js';

export function createIngestRoutes(ingestPool: DbPool): Hono {
  const app = new Hono();

  app.post('/:sourceSlug', async (c) => {
    const sourceSlug = c.req.param('sourceSlug');
    let body: unknown;

    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON payload' }, 400);
    }

    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: 'Payload must be a JSON object' }, 400);
    }

    const headers = sanitizeHeaders(c.req.raw.headers);

    try {
      const result = await ingestEvent(ingestPool, {
        sourceSlug,
        headers,
        payload: body as Record<string, unknown>,
      });
      return c.json(result, 202);
    } catch (err) {
      if (err instanceof SourceNotFoundError) {
        return c.json({ error: err.message }, 404);
      }
      console.error('[ingest] failed:', err);
      return c.json({ error: 'Failed to persist webhook event' }, 500);
    }
  });

  return app;
}
