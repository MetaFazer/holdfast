import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.js';
import { createPool, type DbPool } from './pool.js';

// Arbitrary stable 64-bit key for Holdfast schema migrations
const MIGRATION_ADVISORY_LOCK_KEY = '7482910384729105';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

export async function runMigrations(
  pool: DbPool,
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];

  try {
    await client.query('SELECT pg_advisory_lock($1::bigint)', [MIGRATION_ADVISORY_LOCK_KEY]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const existingResult = await client.query<{ filename: string }>(
      'SELECT filename FROM schema_migrations ORDER BY filename ASC',
    );
    const alreadyApplied = new Set(existingResult.rows.map((r) => r.filename));

    const entries = await fs.readdir(migrationsDir);
    const sqlFiles = entries.filter((f) => f.endsWith('.sql')).sort();

    for (const file of sqlFiles) {
      if (alreadyApplied.has(file)) {
        continue;
      }

      const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    return applied;
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1::bigint)', [MIGRATION_ADVISORY_LOCK_KEY]);
    } catch {
      // Connection may already be broken; Postgres releases session advisory locks on disconnect
    }
    client.release();
  }
}

const isDirectExecution =
  process.argv[1] != null && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl, 2);
  runMigrations(pool)
    .then((applied) => {
      if (applied.length === 0) {
        console.log('[migrate] database already up to date');
      } else {
        console.log(`[migrate] applied: ${applied.join(', ')}`);
      }
    })
    .catch((err) => {
      console.error('[migrate] failed:', err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
