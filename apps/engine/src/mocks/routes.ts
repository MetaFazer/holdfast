import type { DestinationMockMode } from '@holdfast/shared';
import { Hono } from 'hono';
import type { EngineConfig } from '../config.js';
import type { DbPool } from '../db/pool.js';

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createMockRoutes(pool: DbPool, config: EngineConfig): Hono {
  const app = new Hono();

  app.post('/:slug', async (c) => {
    const slug = c.req.param('slug');
    const eventId = c.req.header('x-holdfast-event-id') ?? null;
    const deliveryId = c.req.header('x-holdfast-delivery-id') ?? null;
    const attempt = c.req.header('x-holdfast-attempt') ?? null;

    const res = await pool.query<{ id: string; slug: string; name: string; mock_mode: DestinationMockMode }>(
      'SELECT id, slug, name, mock_mode FROM destinations WHERE slug = $1',
      [slug],
    );

    const dest = res.rows[0];
    if (!dest) {
      return c.json({ error: `Mock destination not found: ${slug}` }, 404);
    }

    const meta = {
      destination: dest.slug,
      mock_mode: dest.mock_mode,
      event_id: eventId,
      delivery_id: deliveryId,
      attempt,
    };

    switch (dest.mock_mode) {
      case 'none':
      case 'ok':
        return c.json({ ok: true, ...meta }, 200);

      case 'slow':
        await sleep(config.mockSlowDelayMs, c.req.raw.signal);
        return c.json({ ok: true, delayed_ms: config.mockSlowDelayMs, ...meta }, 200);

      case 'fail_500':
        return c.json({ ok: false, error: 'Simulated downstream 500 error', ...meta }, 500);

      case 'timeout':
        await sleep(config.mockTimeoutDelayMs, c.req.raw.signal);
        return c.json({ ok: false, error: 'Simulated slow timeout response', ...meta }, 504);

      case 'flaky':
        if (Math.random() < 0.5) {
          return c.json({ ok: false, error: 'Simulated flaky 503 failure', ...meta }, 503);
        }
        return c.json({ ok: true, ...meta }, 200);
    }
  });

  return app;
}
