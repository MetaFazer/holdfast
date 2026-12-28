import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { runMigrations } from './db/migrate.js';
import { createPool, withTransaction, type DbPool } from './db/pool.js';

export interface SeedResult {
  sources: Array<{ id: string; slug: string }>;
  destinations: Array<{ id: string; slug: string; name: string }>;
}

const DEFAULT_SOURCES = [
  { slug: 'stripe', display_name: 'Stripe' },
  { slug: 'shopify', display_name: 'Shopify' },
  { slug: 'github', display_name: 'GitHub' },
] as const;

export interface SeedOptions {
  /**
   * When true (default for `npm run seed`), restores default destinations to
   * enabled + healthy + default mock_mode. Startup auto-seeding passes false so
   * production edits and disabled toggles persist across restarts.
   */
  resetExisting?: boolean;
}

export async function seedDatabase(
  pool: DbPool,
  publicUrl: string,
  options: SeedOptions = {},
): Promise<SeedResult> {
  const baseUrl = publicUrl.replace(/\/+$/, '');
  const resetExisting = options.resetExisting ?? true;

  return withTransaction(pool, async (client) => {
    const sourceRows: Array<{ id: string; slug: string }> = [];
    const sourceIdBySlug = new Map<string, string>();

    for (const source of DEFAULT_SOURCES) {
      const res = await client.query<{ id: string; slug: string }>(
        `
        INSERT INTO sources (slug, display_name, enabled)
        VALUES ($1, $2, true)
        ON CONFLICT (slug) DO UPDATE SET
          display_name = EXCLUDED.display_name,
          enabled = true
        RETURNING id, slug
        `,
        [source.slug, source.display_name],
      );
      const row = res.rows[0]!;
      sourceRows.push(row);
      sourceIdBySlug.set(row.slug, row.id);
    }

    const defaultDestinations = [
      {
        slug: 'storefront-api',
        name: 'Storefront API',
        target_url: `${baseUrl}/mock/storefront-api`,
        timeout_ms: 5000,
        max_concurrency: 4,
        mock_mode: 'ok',
        sources: ['stripe', 'shopify', 'github'],
      },
      {
        slug: 'analytics-service',
        name: 'Analytics Service',
        target_url: `${baseUrl}/mock/analytics-service`,
        timeout_ms: 5000,
        max_concurrency: 4,
        mock_mode: 'ok',
        sources: ['stripe', 'shopify'],
      },
    ] as const;

    const destinationRows: Array<{ id: string; slug: string; name: string }> = [];

    for (const dest of defaultDestinations) {
      let row: { id: string; slug: string; name: string };

      if (resetExisting) {
        const res = await client.query<{ id: string; slug: string; name: string }>(
          `
          INSERT INTO destinations (
            slug, name, target_url, timeout_ms, max_concurrency, mock_mode, enabled, health_state, consecutive_failures
          )
          VALUES ($1, $2, $3, $4, $5, $6, true, 'healthy', 0)
          ON CONFLICT (slug) DO UPDATE SET
            name = EXCLUDED.name,
            target_url = EXCLUDED.target_url,
            mock_mode = EXCLUDED.mock_mode,
            enabled = true,
            health_state = 'healthy',
            consecutive_failures = 0,
            updated_at = now()
          RETURNING id, slug, name
          `,
          [dest.slug, dest.name, dest.target_url, dest.timeout_ms, dest.max_concurrency, dest.mock_mode],
        );
        row = res.rows[0]!;
      } else {
        const insertRes = await client.query<{ id: string; slug: string; name: string }>(
          `
          INSERT INTO destinations (
            slug, name, target_url, timeout_ms, max_concurrency, mock_mode, enabled, health_state, consecutive_failures
          )
          VALUES ($1, $2, $3, $4, $5, $6, true, 'healthy', 0)
          ON CONFLICT (slug) DO NOTHING
          RETURNING id, slug, name
          `,
          [dest.slug, dest.name, dest.target_url, dest.timeout_ms, dest.max_concurrency, dest.mock_mode],
        );

        if (insertRes.rows[0]) {
          row = insertRes.rows[0];
        } else {
          const existingRes = await client.query<{ id: string; slug: string; name: string }>(
            'SELECT id, slug, name FROM destinations WHERE slug = $1',
            [dest.slug],
          );
          row = existingRes.rows[0]!;
        }
      }

      destinationRows.push(row);

      if (resetExisting) {
        for (const sourceSlug of dest.sources) {
          const sourceId = sourceIdBySlug.get(sourceSlug);
          if (!sourceId) continue;
          await client.query(
            `
            INSERT INTO destination_sources (destination_id, source_id)
            VALUES ($1, $2)
            ON CONFLICT DO NOTHING
            `,
            [row.id, sourceId],
          );
        }
      } else {
        const subCount = await client.query<{ c: number }>(
          'SELECT COUNT(*)::int AS c FROM destination_sources WHERE destination_id = $1',
          [row.id],
        );
        if ((subCount.rows[0]?.c ?? 0) === 0) {
          for (const sourceSlug of dest.sources) {
            const sourceId = sourceIdBySlug.get(sourceSlug);
            if (!sourceId) continue;
            await client.query(
              `
              INSERT INTO destination_sources (destination_id, source_id)
              VALUES ($1, $2)
              ON CONFLICT DO NOTHING
              `,
              [row.id, sourceId],
            );
          }
        }
      }
    }

    return { sources: sourceRows, destinations: destinationRows };
  });
}

const __filename = fileURLToPath(import.meta.url);
const isDirectExecution =
  process.argv[1] != null && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl, 2);
  runMigrations(pool)
    .then(() => seedDatabase(pool, config.publicUrl))
    .then((result) => {
      console.log(
        `[seed] ensured ${result.sources.length} sources and ${result.destinations.length} destinations`,
      );
    })
    .catch((err) => {
      console.error('[seed] failed:', err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
