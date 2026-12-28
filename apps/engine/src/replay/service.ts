import { RETRY_CYCLE_SIZE, type DeliveryStatus } from '@holdfast/shared';
import { withTransaction, type DbPool } from '../db/pool.js';

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

export interface ReplayOutageResult {
  outage_id: string;
  scheduled_count: number;
  rate_rps: number;
  estimated_duration_seconds: number;
}

/**
 * Throttled bulk replay for all non-delivered, non-in-flight deliveries linked
 * to an outage. Staggers `next_attempt_at` at `1 / rateRps` intervals in FIFO
 * order and bumps `max_attempts = attempt_count + RETRY_CYCLE_SIZE` so attempt
 * history and the 3s/8s/20s/45s cycle remain intact.
 */
export async function replayOutage(
  pool: DbPool,
  outageId: string,
  rateRps: number,
): Promise<ReplayOutageResult> {
  const clampedRate = Math.min(Math.max(Math.round(rateRps), 1), 100);

  return withTransaction(pool, async (client) => {
    const outageRes = await client.query<{ id: string; status: string }>(
      'SELECT id, status FROM outages WHERE id = $1 FOR UPDATE',
      [outageId],
    );

    const outage = outageRes.rows[0];
    if (!outage) {
      throw new NotFoundError(`Outage not found: ${outageId}`);
    }

    if (outage.status === 'resolved' || outage.status === 'dismissed') {
      throw new ConflictError(`Cannot replay an outage with status '${outage.status}'`);
    }

    const scheduledRes = await client.query<{ id: string }>(
      `
      WITH ranked AS (
        SELECT
          id,
          ROW_NUMBER() OVER (ORDER BY created_at ASC, id ASC) AS rn
        FROM deliveries
        WHERE outage_id = $1
          AND status IN ('dead_letter', 'retrying', 'pending')
      )
      UPDATE deliveries d
      SET
        status          = 'pending',
        max_attempts    = d.attempt_count + $3,
        next_attempt_at = now() + ((r.rn - 1)::double precision / $2::double precision) * interval '1 second',
        locked_until    = NULL,
        locked_by       = NULL,
        updated_at      = now()
      FROM ranked r
      WHERE d.id = r.id
      RETURNING d.id
      `,
      [outageId, clampedRate, RETRY_CYCLE_SIZE],
    );

    const scheduledCount = scheduledRes.rowCount ?? scheduledRes.rows.length;

    await client.query(
      `
      UPDATE outages
      SET
        status            = 'replaying',
        replay_rate_rps   = $2,
        replay_started_at = now(),
        replay_completed_at = NULL
      WHERE id = $1
      `,
      [outageId, clampedRate],
    );

    return {
      outage_id: outageId,
      scheduled_count: scheduledCount,
      rate_rps: clampedRate,
      estimated_duration_seconds:
        scheduledCount > 1 ? Number(((scheduledCount - 1) / clampedRate).toFixed(2)) : 0,
    };
  });
}

export async function dismissOutage(pool: DbPool, outageId: string): Promise<{ id: string; status: 'dismissed' }> {
  return withTransaction(pool, async (client) => {
    const res = await client.query<{ id: string; status: string }>(
      'SELECT id, status FROM outages WHERE id = $1 FOR UPDATE',
      [outageId],
    );
    const outage = res.rows[0];
    if (!outage) {
      throw new NotFoundError(`Outage not found: ${outageId}`);
    }
    if (outage.status === 'resolved' || outage.status === 'dismissed') {
      throw new ConflictError(`Outage is already '${outage.status}'`);
    }

    await client.query(
      `
      UPDATE outages
      SET
        status      = 'dismissed',
        resolved_at = now()
      WHERE id = $1
      `,
      [outageId],
    );

    return { id: outageId, status: 'dismissed' };
  });
}

/**
 * Replays a single delivery outside (or inside) an outage while preserving
 * attempt history and keeping the 5-attempt backoff cycle intact.
 */
export async function replaySingleDelivery(
  pool: DbPool,
  deliveryId: string,
): Promise<{ delivery_id: string; status: 'pending'; max_attempts: number }> {
  return withTransaction(pool, async (client) => {
    const existingRes = await client.query<{ id: string; status: DeliveryStatus }>(
      'SELECT id, status FROM deliveries WHERE id = $1 FOR UPDATE',
      [deliveryId],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundError(`Delivery not found: ${deliveryId}`);
    }
    if (existing.status === 'in_flight') {
      throw new ConflictError('Cannot replay a delivery that is currently in_flight');
    }

    const updateRes = await client.query<{ id: string; max_attempts: number }>(
      `
      UPDATE deliveries
      SET
        status          = 'pending',
        max_attempts    = attempt_count + $2,
        next_attempt_at = now(),
        locked_until    = NULL,
        locked_by       = NULL,
        updated_at      = now()
      WHERE id = $1
      RETURNING id, max_attempts
      `,
      [deliveryId, RETRY_CYCLE_SIZE],
    );

    const updated = updateRes.rows[0]!;
    return {
      delivery_id: updated.id,
      status: 'pending',
      max_attempts: updated.max_attempts,
    };
  });
}

export interface BulkDeliveryReplayInput {
  ids?: string[];
  destination_id?: string;
  statuses?: DeliveryStatus[];
  rate_rps?: number;
}

/**
 * Standalone bulk replay endpoint for failures outside (or across) outages.
 */
export async function replayDeliveriesBulk(
  pool: DbPool,
  input: BulkDeliveryReplayInput,
): Promise<{ scheduled_count: number; rate_rps: number }> {
  const rateRps = Math.min(Math.max(Math.round(input.rate_rps ?? 10), 1), 100);
  const statuses: DeliveryStatus[] =
    input.statuses && input.statuses.length > 0 ? input.statuses : ['dead_letter', 'retrying'];

  const hasIds = Array.isArray(input.ids) && input.ids.length > 0;

  if (!hasIds && !input.destination_id) {
    throw new ConflictError('Provide either ids[] or destination_id for bulk replay');
  }

  return withTransaction(pool, async (client) => {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (hasIds) {
      params.push(input.ids);
      conditions.push(`id = ANY($${params.length}::uuid[])`);
      conditions.push(`status != 'in_flight'`);
    } else {
      params.push(statuses);
      conditions.push(`status = ANY($${params.length}::delivery_status[])`);
    }

    if (input.destination_id) {
      params.push(input.destination_id);
      conditions.push(`destination_id = $${params.length}::uuid`);
    }

    params.push(rateRps);
    const rateParam = `$${params.length}::double precision`;

    params.push(RETRY_CYCLE_SIZE);
    const cycleParam = `$${params.length}::int`;

    const res = await client.query<{ id: string }>(
      `
      WITH ranked AS (
        SELECT
          id,
          ROW_NUMBER() OVER (ORDER BY created_at ASC, id ASC) AS rn
        FROM deliveries
        WHERE ${conditions.join(' AND ')}
      )
      UPDATE deliveries d
      SET
        status          = 'pending',
        max_attempts    = d.attempt_count + ${cycleParam},
        next_attempt_at = now() + ((r.rn - 1)::double precision / ${rateParam}) * interval '1 second',
        locked_until    = NULL,
        locked_by       = NULL,
        updated_at      = now()
      FROM ranked r
      WHERE d.id = r.id
      RETURNING d.id
      `,
      params,
    );

    return {
      scheduled_count: res.rowCount ?? res.rows.length,
      rate_rps: rateRps,
    };
  });
}
