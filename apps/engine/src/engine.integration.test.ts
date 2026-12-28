import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { loadConfig, type EngineConfig } from './config.js';
import { runMigrations } from './db/migrate.js';
import { createEnginePools, type EnginePools } from './db/pool.js';
import { seedDatabase } from './seed.js';
import { claimDeliveries } from './worker/claim.js';
import { DeliveryWorker } from './worker/loop.js';
import { commitDeliveryOutcome } from './worker/outcome.js';
import { reapExhaustedLeases } from './worker/reaper.js';

const TEST_DB_URL =
  process.env['TEST_DATABASE_URL'] ??
  process.env['DATABASE_URL'] ??
  'postgresql://holdfast:holdfast@localhost:5433/holdfast';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Holdfast engine integration tests', () => {
  let pools: EnginePools;
  let config: EngineConfig;
  let storefrontId: string;
  let analyticsId: string;

  beforeAll(async () => {
    config = loadConfig({
      databaseUrl: TEST_DB_URL,
      port: 4999,
      publicUrl: 'http://localhost:4999',
      workerEnabled: false,
      workerPollIntervalMs: 25,
      workerBatchSize: 20,
      workerLeaseBufferMs: 15_000,
      outageFailureThreshold: 3,
      outageBackfillWindowMinutes: 10,
    });

    pools = createEnginePools(TEST_DB_URL);
    await runMigrations(pools.ingestPool);
  });

  beforeEach(async () => {
    await pools.ingestPool.query(`
      TRUNCATE TABLE
        delivery_attempts,
        deliveries,
        outages,
        events,
        destination_sources,
        destinations,
        sources
      RESTART IDENTITY CASCADE
    `);

    const seeded = await seedDatabase(pools.ingestPool, config.publicUrl);
    storefrontId = seeded.destinations.find((d) => d.slug === 'storefront-api')!.id;
    analyticsId = seeded.destinations.find((d) => d.slug === 'analytics-service')!.id;
  });

  afterAll(async () => {
    await pools.closeAll();
  });

  it('1. ingests a 100-event burst with zero loss and sends idempotency headers', async () => {
    const app = createApp(pools, config);
    const seenHeaders: Array<Record<string, string | null>> = [];

    const mockFetch: typeof fetch = async (_url, init) => {
      const h = new Headers(init?.headers);
      seenHeaders.push({
        eventId: h.get('x-holdfast-event-id'),
        deliveryId: h.get('x-holdfast-delivery-id'),
        attempt: h.get('x-holdfast-attempt'),
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const requests = Array.from({ length: 100 }, (_, i) =>
      app.request('/ingest/stripe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: `evt_burst_${i}`,
          type: 'payment_intent.succeeded',
          data: {
            object: {
              id: `pi_${i}`,
              amount: 1000 + i,
              currency: 'usd',
              receipt_email: `user${i}@example.com`,
              metadata: { order_ref: `ORD-${i}` },
            },
          },
        }),
      }),
    );

    const responses = await Promise.all(requests);
    expect(responses.every((r) => r.status === 202)).toBe(true);

    const eventCount = await pools.ingestPool.query<{ c: number }>('SELECT COUNT(*)::int AS c FROM events');
    const delCount = await pools.ingestPool.query<{ c: number }>('SELECT COUNT(*)::int AS c FROM deliveries');
    expect(eventCount.rows[0]?.c).toBe(100);
    // Stripe fans out to both Storefront API and Analytics Service
    expect(delCount.rows[0]?.c).toBe(200);

    const worker = new DeliveryWorker({
      pool: pools.workerPool,
      config,
      fetchImpl: mockFetch,
    });

    for (let i = 0; i < 60; i++) {
      const claimed = await worker.tick();
      await worker.waitForIdle();
      const doneRes = await pools.ingestPool.query<{ c: number }>(
        "SELECT COUNT(*)::int AS c FROM deliveries WHERE status = 'delivered'",
      );
      if (doneRes.rows[0]?.c === 200) break;
      if (claimed === 0) await sleep(20);
    }

    const delivered = await pools.ingestPool.query<{ c: number }>(
      "SELECT COUNT(*)::int AS c FROM deliveries WHERE status = 'delivered'",
    );
    expect(delivered.rows[0]?.c).toBe(200);
    expect(seenHeaders.length).toBe(200);
    expect(seenHeaders.every((h) => h.eventId && h.deliveryId && h.attempt === '1')).toBe(true);
  });

  it('2. auto-recovers from a short outage (< 3 consecutive failures) without opening an outage', async () => {
    const app = createApp(pools, config);
    // Isolate test to Storefront API only
    await pools.ingestPool.query('UPDATE destinations SET enabled = false WHERE id = $1', [analyticsId]);

    let callCount = 0;
    const mockFetch: typeof fetch = async () => {
      callCount++;
      if (callCount <= 2) {
        return new Response('boom', { status: 500 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const res = await app.request('/ingest/stripe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'evt_short_outage', type: 'charge.succeeded', data: { object: {} } }),
    });
    expect(res.status).toBe(202);

    const worker = new DeliveryWorker({
      pool: pools.workerPool,
      config,
      fetchImpl: mockFetch,
      random: () => 0.5,
    });

    // Attempt 1 -> 500 (degraded)
    await worker.tick();
    await worker.waitForIdle();
    let dest = await pools.ingestPool.query<{ health_state: string; consecutive_failures: number }>(
      'SELECT health_state, consecutive_failures FROM destinations WHERE id = $1',
      [storefrontId],
    );
    expect(dest.rows[0]?.health_state).toBe('degraded');
    expect(dest.rows[0]?.consecutive_failures).toBe(1);

    // Fast-forward retry window
    await pools.ingestPool.query('UPDATE deliveries SET next_attempt_at = now()');
    await worker.tick();
    await worker.waitForIdle();
    dest = await pools.ingestPool.query(
      'SELECT health_state, consecutive_failures FROM destinations WHERE id = $1',
      [storefrontId],
    );
    expect(dest.rows[0]?.health_state).toBe('degraded');
    expect(dest.rows[0]?.consecutive_failures).toBe(2);

    // Fast-forward again -> Attempt 3 returns 200 OK
    await pools.ingestPool.query('UPDATE deliveries SET next_attempt_at = now()');
    await worker.tick();
    await worker.waitForIdle();

    dest = await pools.ingestPool.query(
      'SELECT health_state, consecutive_failures FROM destinations WHERE id = $1',
      [storefrontId],
    );
    expect(dest.rows[0]?.health_state).toBe('healthy');
    expect(dest.rows[0]?.consecutive_failures).toBe(0);

    const outageCount = await pools.ingestPool.query<{ c: number }>('SELECT COUNT(*)::int AS c FROM outages');
    expect(outageCount.rows[0]?.c).toBe(0);

    const del = await pools.ingestPool.query<{ status: string; attempt_count: number }>(
      'SELECT status, attempt_count FROM deliveries',
    );
    expect(del.rows[0]).toEqual({ status: 'delivered', attempt_count: 3 });
  });

  it('3. opens outage on failure #3, backfills earlier 2 failures, keeps open on probe 200 with destination_recovered_at, and resolves after throttled replay', async () => {
    const app = createApp(pools, config);
    await pools.ingestPool.query('UPDATE destinations SET enabled = false WHERE id = $1', [analyticsId]);

    let shouldFail = true;
    const mockFetch: typeof fetch = async () => {
      if (shouldFail) return new Response('down', { status: 500 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    // Ingest 3 events that will fail consecutively
    for (let i = 1; i <= 3; i++) {
      await app.request('/ingest/stripe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: `evt_outage_${i}`, type: 'invoice.paid', data: { object: {} } }),
      });
    }

    const worker = new DeliveryWorker({
      pool: pools.workerPool,
      config,
      fetchImpl: mockFetch,
      random: () => 0.5,
    });

    await worker.tick();
    await worker.waitForIdle();

    // Outage should be open and ALL 3 failures (including #1 and #2 via backfill) linked to it
    const outagesRes = await pools.ingestPool.query<{
      id: string;
      status: string;
      destination_recovered_at: string | null;
      resolved_at: string | null;
    }>('SELECT id, status, destination_recovered_at, resolved_at FROM outages');
    expect(outagesRes.rows.length).toBe(1);
    const outageId = outagesRes.rows[0]!.id;
    expect(outagesRes.rows[0]!.status).toBe('open');
    expect(outagesRes.rows[0]!.destination_recovered_at).toBeNull();

    const linkedRes = await pools.ingestPool.query<{ c: number }>(
      'SELECT COUNT(*)::int AS c FROM deliveries WHERE outage_id = $1',
      [outageId],
    );
    expect(linkedRes.rows[0]?.c).toBe(3);

    // Simulate all 3 exhausting into dead_letter
    await pools.ingestPool.query(
      `UPDATE deliveries SET status = 'dead_letter', attempt_count = 5, max_attempts = 5 WHERE outage_id = $1`,
      [outageId],
    );

    // Destination recovers and a NEW unrelated event succeeds with 200
    shouldFail = false;
    await app.request('/ingest/stripe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'evt_probe_ok', type: 'charge.succeeded', data: { object: {} } }),
    });

    await worker.tick();
    await worker.waitForIdle();

    const destAfterProbe = await pools.ingestPool.query<{ health_state: string; consecutive_failures: number }>(
      'SELECT health_state, consecutive_failures FROM destinations WHERE id = $1',
      [storefrontId],
    );
    expect(destAfterProbe.rows[0]).toEqual({ health_state: 'healthy', consecutive_failures: 0 });

    // Crucial invariant: outage MUST stay 'open' with destination_recovered_at set!
    const outageAfterProbe = await pools.ingestPool.query<{
      status: string;
      destination_recovered_at: string | null;
      resolved_at: string | null;
    }>('SELECT status, destination_recovered_at, resolved_at FROM outages WHERE id = $1', [outageId]);
    expect(outageAfterProbe.rows[0]?.status).toBe('open');
    expect(outageAfterProbe.rows[0]?.destination_recovered_at).not.toBeNull();
    expect(outageAfterProbe.rows[0]?.resolved_at).toBeNull();

    // Trigger throttled bulk replay at 10 req/sec via REST API
    const replayRes = await app.request(`/api/outages/${outageId}/replay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rate_rps: 10 }),
    });
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as { scheduled_count: number; rate_rps: number };
    expect(replayBody.scheduled_count).toBe(3);
    expect(replayBody.rate_rps).toBe(10);

    // Verify staggered next_attempt_at (~100ms spacing) and bumped max_attempts (5 + 5 = 10)
    const scheduled = await pools.ingestPool.query<{
      next_attempt_at: Date;
      max_attempts: number;
      attempt_count: number;
    }>(
      'SELECT next_attempt_at, max_attempts, attempt_count FROM deliveries WHERE outage_id = $1 ORDER BY next_attempt_at ASC',
      [outageId],
    );
    expect(scheduled.rows.every((r) => r.attempt_count === 5 && r.max_attempts === 10)).toBe(true);
    const gap01 = scheduled.rows[1]!.next_attempt_at.getTime() - scheduled.rows[0]!.next_attempt_at.getTime();
    const gap12 = scheduled.rows[2]!.next_attempt_at.getTime() - scheduled.rows[1]!.next_attempt_at.getTime();
    expect(gap01).toBeGreaterThanOrEqual(80);
    expect(gap01).toBeLessThanOrEqual(130);
    expect(gap12).toBeGreaterThanOrEqual(80);
    expect(gap12).toBeLessThanOrEqual(130);

    // Drain throttled replay
    for (let i = 0; i < 20; i++) {
      await worker.tick();
      await worker.waitForIdle();
      const rem = await pools.ingestPool.query<{ c: number }>(
        "SELECT COUNT(*)::int AS c FROM deliveries WHERE outage_id = $1 AND status != 'delivered'",
        [outageId],
      );
      if (rem.rows[0]?.c === 0) break;
      await sleep(40);
    }

    const finalOutage = await pools.ingestPool.query<{
      status: string;
      resolved_at: string | null;
      replay_completed_at: string | null;
    }>('SELECT status, resolved_at, replay_completed_at FROM outages WHERE id = $1', [outageId]);
    expect(finalOutage.rows[0]?.status).toBe('resolved');
    expect(finalOutage.rows[0]?.resolved_at).not.toBeNull();
    expect(finalOutage.rows[0]?.replay_completed_at).not.toBeNull();
  });

  it('4. isolates a slow destination so it never blocks a healthy destination', async () => {
    const app = createApp(pools, config);
    await pools.ingestPool.query('UPDATE destinations SET max_concurrency = 1 WHERE id = $1', [storefrontId]);
    await pools.ingestPool.query('UPDATE destinations SET max_concurrency = 5 WHERE id = $1', [analyticsId]);

    const slowInFlight = { current: 0, maxObserved: 0 };
    const healthyCompletedAt: number[] = [];
    const slowCompletedAt: number[] = [];

    const mockFetch: typeof fetch = async (url) => {
      const target = String(url);
      if (target.includes('storefront-api')) {
        slowInFlight.current++;
        slowInFlight.maxObserved = Math.max(slowInFlight.maxObserved, slowInFlight.current);
        await sleep(300);
        slowInFlight.current--;
        slowCompletedAt.push(Date.now());
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      await sleep(10);
      healthyCompletedAt.push(Date.now());
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    for (let i = 0; i < 4; i++) {
      await app.request('/ingest/stripe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: `evt_iso_${i}`, type: 'charge.succeeded', data: { object: {} } }),
      });
    }

    const start = Date.now();
    const worker = new DeliveryWorker({
      pool: pools.workerPool,
      config,
      fetchImpl: mockFetch,
    });

    worker.start();
    for (let i = 0; i < 60; i++) {
      if (healthyCompletedAt.length === 4 && slowCompletedAt.length === 4) break;
      await sleep(50);
    }
    await worker.stop();

    expect(healthyCompletedAt.length).toBe(4);
    expect(slowCompletedAt.length).toBe(4);
    // Strict concurrency cap enforced
    expect(slowInFlight.maxObserved).toBe(1);
    // All 4 healthy deliveries must finish well before the 4 serialized slow deliveries (~1200ms)
    const lastHealthyElapsed = Math.max(...healthyCompletedAt) - start;
    const lastSlowElapsed = Math.max(...slowCompletedAt) - start;
    expect(lastHealthyElapsed).toBeLessThan(lastSlowElapsed - 500);
  });

  it('5. reclaims expired leases, fences out stale workers, and reaps final-attempt crashes', async () => {
    const app = createApp(pools, config);
    await pools.ingestPool.query('UPDATE destinations SET enabled = false WHERE id = $1', [analyticsId]);

    await app.request('/ingest/stripe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'evt_crash_1', type: 'charge.succeeded', data: { object: {} } }),
    });

    // Worker A claims delivery, then crashes (lease expires)
    const claimA = await claimDeliveries(pools.workerPool, {
      batchSize: 5,
      workerId: '11111111-1111-4111-8111-111111111111',
      leaseBufferMs: 15_000,
    });
    expect(claimA.length).toBe(1);
    expect(claimA[0]!.attempt_count).toBe(1);

    await pools.ingestPool.query(
      "UPDATE deliveries SET locked_until = now() - interval '5 seconds' WHERE id = $1",
      [claimA[0]!.id],
    );

    // Worker B reclaims the expired lease -> attempt_count becomes 2
    const claimB = await claimDeliveries(pools.workerPool, {
      batchSize: 5,
      workerId: '22222222-2222-4222-8222-222222222222',
      leaseBufferMs: 15_000,
    });
    expect(claimB.length).toBe(1);
    expect(claimB[0]!.id).toBe(claimA[0]!.id);
    expect(claimB[0]!.attempt_count).toBe(2);

    // Stale Worker A wakes up and tries to commit -> MUST be fenced out!
    const staleCommit = await commitDeliveryOutcome(
      pools.workerPool,
      claimA[0]!,
      '11111111-1111-4111-8111-111111111111',
      {
        startedAt: new Date(),
        durationMs: 50,
        httpStatus: 200,
        responseBodySnippet: '{"ok":true}',
        errorMessage: null,
        retryAfterMs: null,
        succeeded: true,
        retryable: false,
        countsTowardOutage: false,
      },
      { outageFailureThreshold: 3, outageBackfillWindowMinutes: 10 },
    );
    expect(staleCommit.applied).toBe(false);

    // Confirm delivery is still in_flight under Worker B and no attempt was logged by A
    const attemptsAfterStale = await pools.ingestPool.query<{ c: number }>(
      'SELECT COUNT(*)::int AS c FROM delivery_attempts WHERE delivery_id = $1',
      [claimA[0]!.id],
    );
    expect(attemptsAfterStale.rows[0]?.c).toBe(0);

    // Simulate final-attempt lease expiry (attempt_count = max_attempts = 5)
    await pools.ingestPool.query(
      `UPDATE deliveries
       SET attempt_count = 5, max_attempts = 5, locked_until = now() - interval '5 seconds'
       WHERE id = $1`,
      [claimB[0]!.id],
    );

    const reaped = await reapExhaustedLeases(pools.workerPool, {
      outageFailureThreshold: 3,
      outageBackfillWindowMinutes: 10,
    });
    expect(reaped).toBe(1);

    const finalDel = await pools.ingestPool.query<{ status: string; last_error_message: string }>(
      'SELECT status, last_error_message FROM deliveries WHERE id = $1',
      [claimB[0]!.id],
    );
    expect(finalDel.rows[0]?.status).toBe('dead_letter');
    expect(finalDel.rows[0]?.last_error_message).toContain('lease expired');
  });

  it('6. supports standalone single/bulk replay, outage dismiss, and event search_text', async () => {
    const app = createApp(pools, config);
    await pools.ingestPool.query('UPDATE destinations SET enabled = false WHERE id = $1', [analyticsId]);

    const ingestRes = await app.request('/ingest/stripe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'evt_search_99',
        type: 'payment_intent.succeeded',
        data: {
          object: {
            amount: 4200,
            currency: 'usd',
            receipt_email: 'needle@copperline.store',
            metadata: { order_ref: 'ORD-NEEDLE' },
          },
        },
      }),
    });
    expect(ingestRes.status).toBe(202);

    const searchRes = await app.request('/api/events?q=ord-needle');
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as { events: Array<{ external_id: string }> };
    expect(searchBody.events.length).toBe(1);
    expect(searchBody.events[0]?.external_id).toBe('evt_search_99');

    // Put delivery into dead_letter manually, then test single replay
    const delRow = await pools.ingestPool.query<{ id: string }>(
      `UPDATE deliveries SET status = 'dead_letter', attempt_count = 5, max_attempts = 5 RETURNING id`,
    );
    const deliveryId = delRow.rows[0]!.id;

    const singleReplay = await app.request(`/api/deliveries/${deliveryId}/replay`, { method: 'POST' });
    expect(singleReplay.status).toBe(200);
    const singleBody = (await singleReplay.json()) as { status: string; max_attempts: number };
    expect(singleBody).toEqual({ delivery_id: deliveryId, status: 'pending', max_attempts: 10 });

    // Bulk replay by IDs
    await pools.ingestPool.query("UPDATE deliveries SET status = 'dead_letter', attempt_count = 10, max_attempts = 10");
    const bulkReplay = await app.request('/api/deliveries/replay', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [deliveryId], rate_rps: 5 }),
    });
    expect(bulkReplay.status).toBe(200);
    expect((await bulkReplay.json()) as { scheduled_count: number }).toEqual({
      scheduled_count: 1,
      rate_rps: 5,
    });

    // Test outage dismiss endpoint
    const outageInsert = await pools.ingestPool.query<{ id: string }>(
      `INSERT INTO outages (destination_id, status, last_error_summary) VALUES ($1, 'open', 'HTTP 500') RETURNING id`,
      [storefrontId],
    );
    const dismissRes = await app.request(`/api/outages/${outageInsert.rows[0]!.id}/dismiss`, {
      method: 'POST',
    });
    expect(dismissRes.status).toBe(200);
    expect(await dismissRes.json()).toEqual({ id: outageInsert.rows[0]!.id, status: 'dismissed' });
  });
});
