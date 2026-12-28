import 'dotenv/config';

export interface EngineConfig {
  databaseUrl: string;
  host: string;
  port: number;
  publicUrl: string;
  corsOrigin: string;
  workerEnabled: boolean;
  seedOnStart: boolean;
  workerPollIntervalMs: number;
  workerBatchSize: number;
  workerLeaseBufferMs: number;
  outageFailureThreshold: number;
  outageBackfillWindowMinutes: number;
  maxResponseSnippetBytes: number;
  mockSlowDelayMs: number;
  mockTimeoutDelayMs: number;
}

function parseIntEnv(key: string, fallback: number): number {
  const raw = process.env[key];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseBoolEnv(key: string, fallback: boolean): boolean {
  const raw = process.env[key];
  if (!raw) return fallback;
  return raw.toLowerCase() === 'true' || raw === '1';
}

export function loadConfig(overrides: Partial<EngineConfig> = {}): EngineConfig {
  const port =
    overrides.port ??
    (process.env['PORT'] ? parseIntEnv('PORT', 4000) : parseIntEnv('ENGINE_PORT', 4000));
  const host = overrides.host ?? process.env['HOST'] ?? '0.0.0.0';
  return {
    databaseUrl:
      overrides.databaseUrl ??
      process.env['DATABASE_URL'] ??
      'postgresql://holdfast:holdfast@localhost:5433/holdfast',
    host,
    port,
    publicUrl:
      overrides.publicUrl ??
      process.env['ENGINE_PUBLIC_URL'] ??
      `http://localhost:${port}`,
    corsOrigin:
      overrides.corsOrigin ??
      process.env['CORS_ORIGIN'] ??
      'http://localhost:3000,http://127.0.0.1:3000',
    workerEnabled: overrides.workerEnabled ?? parseBoolEnv('WORKER_ENABLED', true),
    seedOnStart: overrides.seedOnStart ?? parseBoolEnv('SEED_ON_START', true),
    workerPollIntervalMs:
      overrides.workerPollIntervalMs ?? parseIntEnv('WORKER_POLL_INTERVAL_MS', 250),
    workerBatchSize: overrides.workerBatchSize ?? parseIntEnv('WORKER_BATCH_SIZE', 20),
    workerLeaseBufferMs:
      overrides.workerLeaseBufferMs ?? parseIntEnv('WORKER_LEASE_BUFFER_MS', 15_000),
    outageFailureThreshold:
      overrides.outageFailureThreshold ?? parseIntEnv('OUTAGE_FAILURE_THRESHOLD', 3),
    outageBackfillWindowMinutes:
      overrides.outageBackfillWindowMinutes ??
      parseIntEnv('OUTAGE_BACKFILL_WINDOW_MINUTES', 10),
    maxResponseSnippetBytes:
      overrides.maxResponseSnippetBytes ?? parseIntEnv('MAX_RESPONSE_SNIPPET_BYTES', 2048),
    mockSlowDelayMs: overrides.mockSlowDelayMs ?? parseIntEnv('MOCK_SLOW_DELAY_MS', 2000),
    mockTimeoutDelayMs:
      overrides.mockTimeoutDelayMs ?? parseIntEnv('MOCK_TIMEOUT_DELAY_MS', 10_000),
  };
}
