import pg from 'pg';

const { Pool } = pg;

export type DbPool = pg.Pool;
export type DbClient = pg.PoolClient;

export interface EnginePools {
  ingestPool: DbPool;
  workerPool: DbPool;
  closeAll: () => Promise<void>;
}

export function createPool(connectionString: string, maxConnections = 10): DbPool {
  return new Pool({
    connectionString,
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
