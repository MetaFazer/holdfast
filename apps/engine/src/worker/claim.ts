import type { DbPool } from '../db/pool.js';

export interface ClaimedDelivery {
  id: string;
  event_id: string;
  destination_id: string;
  attempt_count: number;
  max_attempts: number;
  outage_id: string | null;
  locked_until: string;
  // Hydrated for dispatch
  destination_slug: string;
  target_url: string;
  timeout_ms: number;
  event_type: string;
  source_slug: string;
  payload: Record<string, unknown>;
}

/**
 * Claims up to `batchSize` due deliveries (or expired in_flight leases with
 * remaining attempt budget) using FOR UPDATE SKIP LOCKED while strictly
 * enforcing each destination's `max_concurrency` across all worker instances.
 */
export const CLAIM_DELIVERIES_SQL = `
WITH locked_dests AS (
  SELECT
    d.id AS destination_id,
    d.timeout_ms,
    d.max_concurrency - (
      SELECT COUNT(*)::int
      FROM deliveries inf
      WHERE inf.destination_id = d.id
        AND inf.status = 'in_flight'
        AND inf.locked_until > now()
    ) AS available_slots
  FROM destinations d
  WHERE d.enabled = true
    AND d.max_concurrency > (
      SELECT COUNT(*)::int
      FROM deliveries inf
      WHERE inf.destination_id = d.id
        AND inf.status = 'in_flight'
        AND inf.locked_until > now()
    )
  ORDER BY d.id
  FOR UPDATE OF d SKIP LOCKED
),
ranked_candidates AS (
  SELECT
    del.id,
    del.next_attempt_at,
    del.created_at,
    ld.timeout_ms,
    ROW_NUMBER() OVER (
      PARTITION BY del.destination_id
      ORDER BY del.next_attempt_at ASC, del.created_at ASC
    ) AS rn,
    ld.available_slots
  FROM deliveries del
  JOIN locked_dests ld ON ld.destination_id = del.destination_id
  WHERE (
    (del.status IN ('pending', 'retrying') AND del.next_attempt_at <= now())
    OR (
      del.status = 'in_flight'
      AND del.locked_until <= now()
      AND del.attempt_count < del.max_attempts
    )
  )
),
claimable AS (
  SELECT
    del.id,
    rc.timeout_ms
  FROM deliveries del
  JOIN ranked_candidates rc ON rc.id = del.id
  WHERE rc.rn <= rc.available_slots
  ORDER BY rc.rn ASC, rc.next_attempt_at ASC, rc.created_at ASC
  LIMIT $1
  FOR UPDATE OF del SKIP LOCKED
),
updated AS (
  UPDATE deliveries d
  SET
    status        = 'in_flight',
    attempt_count = d.attempt_count + 1,
    locked_by     = $2,
    locked_until  = now() + make_interval(secs => (c.timeout_ms + $3) / 1000.0),
    updated_at    = now()
  FROM claimable c
  WHERE d.id = c.id
  RETURNING
    d.id,
    d.event_id,
    d.destination_id,
    d.attempt_count,
    d.max_attempts,
    d.outage_id,
    d.locked_until
)
SELECT
  u.id,
  u.event_id,
  u.destination_id,
  u.attempt_count,
  u.max_attempts,
  u.outage_id,
  u.locked_until,
  dest.slug AS destination_slug,
  dest.target_url,
  dest.timeout_ms,
  ev.event_type,
  src.slug AS source_slug,
  ev.payload
FROM updated u
JOIN destinations dest ON dest.id = u.destination_id
JOIN events ev ON ev.id = u.event_id
JOIN sources src ON src.id = ev.source_id
`;

export async function claimDeliveries(
  pool: DbPool,
  params: {
    batchSize: number;
    workerId: string;
    leaseBufferMs: number;
  },
): Promise<ClaimedDelivery[]> {
  const res = await pool.query<ClaimedDelivery>(CLAIM_DELIVERIES_SQL, [
    params.batchSize,
    params.workerId,
    params.leaseBufferMs,
  ]);
  return res.rows;
}
