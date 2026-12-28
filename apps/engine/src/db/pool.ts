import pg from 'pg';

const { Pool } = pg;

export type DbPool = pg.Pool;
export type DbClient = pg.PoolClient;

export interface EnginePools {
  ingestPool: DbPool;
  workerPool: DbPool;
  closeAll: () => Promise<void>;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'postgres']);

/**
 * Resolves PostgreSQL SSL options automatically:
 * - Explicit PGSSL=true|1 forces SSL; PGSSL=false|0 disables it.
 * - sslmode=disable disables SSL; sslmode=require|verify-*|no-verify enables it.
 * - Local Docker / loopback / *.internal private hostnames stay non-SSL.
 * - Hosted remote databases enable SSL with rejectUnauthorized controlled by
 *   PGSSL_REJECT_UNAUTHORIZED (default false for broad managed-PG compatibility).
 */
export function resolveSslConfig(
  connectionString: string,
  env: Record<string, string | undefined> = process.env,
): pg.PoolConfig['ssl'] {
  const pgssl = env['PGSSL']?.trim().toLowerCase();
  const rejectUnauthorized =
    env['PGSSL_REJECT_UNAUTHORIZED']?.trim().toLowerCase() === 'true';

  if (pgssl === 'true' || pgssl === '1') {
    return { rejectUnauthorized };
  }
  if (pgssl === 'false' || pgssl === '0') {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    return false;
  }

  const sslMode = parsed.searchParams.get('sslmode')?.toLowerCase();
  if (sslMode === 'disable') {
    return false;
  }
  if (
    sslMode === 'require' ||
    sslMode === 'no-verify' ||
    sslMode === 'verify-ca' ||
    sslMode === 'verify-full'
  ) {
    return { rejectUnauthorized: sslMode === 'verify-full' || sslMode === 'verify-ca' ? true : rejectUnauthorized };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (
    !hostname ||
    LOCAL_HOSTS.has(hostname) ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.local')
  ) {
    return false;
  }

  return { rejectUnauthorized };
}

export function createPool(connectionString: string, maxConnections = 10): DbPool {
  const ssl = resolveSslConfig(connectionString);
  return new Pool({
    connectionString,
    ssl,
    max: maxConnections,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}

export function createEnginePools(connectionString: string): EnginePools {
  const ingestPool = createPool(connectionString, 10);
  const workerPool = createPool(connectionString, 10);
  return {
    ingestPool,
    workerPool,
    closeAll: async () => {
      await Promise.all([ingestPool.end(), workerPool.end()]);
    },
  };
}

export async function withTransaction<T>(
  pool: DbPool,
  fn: (client: DbClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
