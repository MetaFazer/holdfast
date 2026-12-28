import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { runMigrations } from './db/migrate.js';
import { createEnginePools } from './db/pool.js';
import { seedDatabase } from './seed.js';
import { DeliveryWorker } from './worker/loop.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const pools = createEnginePools(config.databaseUrl);

  const applied = await runMigrations(pools.ingestPool);
  if (applied.length > 0) {
    console.log(`[engine] applied migrations: ${applied.join(', ')}`);
  }

  if (config.seedOnStart) {
    await seedDatabase(pools.ingestPool, config.publicUrl, { resetExisting: false });
  }

  const app = createApp(pools, config);
  const worker = new DeliveryWorker({
    pool: pools.workerPool,
    config,
  });

  const server = serve(
    {
      fetch: app.fetch,
      port: config.port,
      hostname: config.host,
    },
    (info) => {
      console.log(
        `[engine] listening on http://${config.host}:${info.port} (publicUrl=${config.publicUrl})`,
      );
      if (config.workerEnabled) {
        worker.start();
        console.log(`[engine] worker started (id=${worker.workerId})`);
      }
    },
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[engine] received ${signal}, draining...`);

    await worker.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pools.closeAll();
    console.log('[engine] shutdown complete');
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[engine] fatal startup error:', err);
  process.exit(1);
});
