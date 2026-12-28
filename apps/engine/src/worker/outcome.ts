import { computeRetryDelayMs } from '@holdfast/shared';
import { withTransaction, type DbClient, type DbPool } from '../db/pool.js';
import type { ClaimedDelivery } from './claim.js';
import type { DispatchResult } from './dispatcher.js';

export interface OutcomeOptions {
  outageFailureThreshold: number;
  outageBackfillWindowMinutes: number;
  random?: () => number;
}

export interface OutcomeCommitResult {
  applied: boolean;
  newStatus?: 'delivered' | 'retrying' | 'dead_letter';
  outageId?: string | null;
}

/**
 * Shared helper to update destination health, open/update outages, and backfill
 * earlier failed deliveries from the configured lookback window when failure #N
 * opens an outage.
 */
export async function applyFailureOutageState(
  client: DbClient,
  params: {
    deliveryId: string;
    destinationId: string;
    errorSummary: string;
    outageFailureThreshold: number;
    outageBackfillWindowMinutes: number;
  },
): Promise<string | null> {
  const destRes = await client.query<{ consecutive_failures: number }>(
    `
    UPDATE destinations
    SET
      consecutive_failures = consecutive_failures + 1,
      health_state = CASE
        WHEN consecutive_failures + 1 >= $2 THEN 'outage'::destination_health_state
        ELSE 'degraded'::destination_health_state
      END,
      updated_at = now()
    WHERE id = $1
    RETURNING consecutive_failures
    `,
    [params.destinationId, params.outageFailureThreshold],
  );

  const consecutiveFailures = destRes.rows[0]?.consecutive_failures ?? 0;

  if (consecutiveFailures >= params.outageFailureThreshold) {
    const outageRes = await client.query<{ id: string }>(
      `
      INSERT INTO outages (destination_id, status, started_at, last_error_summary)
      VALUES ($1, 'open', now(), $2)
      ON CONFLICT (destination_id) WHERE status IN ('open', 'replaying')
      DO UPDATE SET
        status = 'open',
        destination_recovered_at = NULL,
        last_error_summary = EXCLUDED.last_error_summary
      RETURNING id
      `,
      [params.destinationId, params.errorSummary],
    );

    const outageId = outageRes.rows[0]!.id;

    // Attach this failing delivery to the outage
    await client.query(
      'UPDATE deliveries SET outage_id = $2 WHERE id = $1 AND outage_id IS NULL',
      [params.deliveryId, outageId],
    );

    // Backfill earlier failed deliveries (e.g. failures #1 and #2) from the last 10 mins
    await client.query(
      `
      UPDATE deliveries
      SET outage_id = $1
      WHERE destination_id = $2
        AND outage_id IS NULL
        AND status IN ('retrying', 'dead_letter')
        AND updated_at >= now() - make_interval(mins => $3)
      `,
      [outageId, params.destinationId, params.outageBackfillWindowMinutes],
    );

    return outageId;
  }

  // Below threshold, but if an active outage is already open/replaying, attach
  // this delivery and clear destination_recovered_at since failures resumed.
  const activeRes = await client.query<{ id: string }>(
    `
    UPDATE outages
    SET
      destination_recovered_at = NULL,
      last_error_summary = $2
    WHERE destination_id = $1
      AND status IN ('open', 'replaying')
    RETURNING id
    `,
    [params.destinationId, params.errorSummary],
  );

  const activeOutageId = activeRes.rows[0]?.id ?? null;
  if (activeOutageId) {
    await client.query(
      'UPDATE deliveries SET outage_id = $2 WHERE id = $1 AND outage_id IS NULL',
      [params.deliveryId, activeOutageId],
    );
  }

  return activeOutageId;
}

/**
 * Commits a delivery outcome using strict fencing on:
 *   id + locked_by + attempt_count + status = 'in_flight'
 * If a slow old worker wakes up after its lease was reclaimed by another worker,
 * 0 rows match and nothing (not even delivery_attempts or destination health)
 * is modified.
 */
export async function commitDeliveryOutcome(
  pool: DbPool,
  delivery: ClaimedDelivery,
  workerId: string,
  result: DispatchResult,
  options: OutcomeOptions,
): Promise<OutcomeCommitResult> {
  return withTransaction(pool, async (client) => {
    if (result.succeeded) {
      const updateRes = await client.query<{ outage_id: string | null }>(
        `
        UPDATE deliveries
        SET
          status             = 'delivered',
          locked_until       = NULL,
          locked_by          = NULL,
          last_http_status   = $4,
          last_error_message = NULL,
          delivered_at       = now(),
          updated_at         = now()
        WHERE id = $1
          AND locked_by = $2
          AND attempt_count = $3
          AND status = 'in_flight'
        RETURNING outage_id
        `,
        [delivery.id, workerId, delivery.attempt_count, result.httpStatus],
      );

      if (updateRes.rowCount === 0) {
        return { applied: false };
      }

      const linkedOutageId = updateRes.rows[0]?.outage_id ?? null;

      await client.query(
        `
        INSERT INTO delivery_attempts (
          delivery_id, attempt_number, started_at, duration_ms, http_status, response_body_snippet, error_message
        )
        VALUES ($1, $2, $3, $4, $5, $6, NULL)
        ON CONFLICT (delivery_id, attempt_number) DO NOTHING
        `,
        [
          delivery.id,
          delivery.attempt_count,
          result.startedAt.toISOString(),
          result.durationMs,
          result.httpStatus,
          result.responseBodySnippet,
        ],
      );

      // Mark destination healthy immediately on 2xx
      await client.query(
        `
        UPDATE destinations
        SET
          consecutive_failures = 0,
          health_state = 'healthy',
          updated_at = now()
        WHERE id = $1
        `,
        [delivery.destination_id],
      );

      // Record destination_recovered_at on any active outage WITHOUT resolving it
      // while unrecovered/dead-lettered deliveries remain attached.
      const activeOutageRes = await client.query<{ id: string }>(
        `
        UPDATE outages
        SET destination_recovered_at = COALESCE(destination_recovered_at, now())
        WHERE destination_id = $1
          AND status IN ('open', 'replaying')
        RETURNING id
        `,
        [delivery.destination_id],
      );

      const candidateOutageIds = new Set<string>();
      if (linkedOutageId) candidateOutageIds.add(linkedOutageId);
      for (const row of activeOutageRes.rows) {
        candidateOutageIds.add(row.id);
      }

      for (const outageId of candidateOutageIds) {
        const remainingRes = await client.query<{ remaining: number }>(
          `
          SELECT COUNT(*)::int AS remaining
          FROM deliveries
          WHERE outage_id = $1
            AND status != 'delivered'
          `,
          [outageId],
        );

        if ((remainingRes.rows[0]?.remaining ?? 0) === 0) {
          await client.query(
            `
            UPDATE outages
            SET
              status = 'resolved',
              resolved_at = COALESCE(resolved_at, now()),
              destination_recovered_at = COALESCE(destination_recovered_at, now()),
              replay_completed_at = CASE
                WHEN status = 'replaying' THEN COALESCE(replay_completed_at, now())
                ELSE replay_completed_at
              END
            WHERE id = $1
              AND status IN ('open', 'replaying')
            `,
            [outageId],
          );
        }
      }

      return { applied: true, newStatus: 'delivered', outageId: linkedOutageId };
    }

    // Failure path
    const delayMs = result.retryable
      ? computeRetryDelayMs(delivery.attempt_count, delivery.max_attempts, {
          random: options.random,
          retryAfterMs: result.retryAfterMs,
        })
      : null;

    const newStatus: 'retrying' | 'dead_letter' = delayMs != null ? 'retrying' : 'dead_letter';

    const updateRes = await client.query<{ outage_id: string | null }>(
      `
      UPDATE deliveries
      SET
        status             = $4::delivery_status,
        next_attempt_at    = CASE
          WHEN $5::double precision IS NOT NULL
            THEN now() + make_interval(secs => $5::double precision / 1000.0)
          ELSE next_attempt_at
        END,
        locked_until       = NULL,
        locked_by          = NULL,
        last_http_status   = $6,
        last_error_message = $7,
        updated_at         = now()
      WHERE id = $1
        AND locked_by = $2
        AND attempt_count = $3
        AND status = 'in_flight'
      RETURNING outage_id
      `,
      [
        delivery.id,
        workerId,
        delivery.attempt_count,
        newStatus,
        delayMs,
        result.httpStatus,
        result.errorMessage,
      ],
    );

    if (updateRes.rowCount === 0) {
      return { applied: false };
    }

    await client.query(
      `
      INSERT INTO delivery_attempts (
        delivery_id, attempt_number, started_at, duration_ms, http_status, response_body_snippet, error_message
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (delivery_id, attempt_number) DO NOTHING
      `,
      [
        delivery.id,
        delivery.attempt_count,
        result.startedAt.toISOString(),
        result.durationMs,
        result.httpStatus,
        result.responseBodySnippet,
        result.errorMessage,
      ],
    );

    let outageId = updateRes.rows[0]?.outage_id ?? null;

    if (result.countsTowardOutage) {
      const errorSummary = result.errorMessage ?? `HTTP ${result.httpStatus ?? 'error'}`;
      outageId = await applyFailureOutageState(client, {
        deliveryId: delivery.id,
        destinationId: delivery.destination_id,
        errorSummary,
        outageFailureThreshold: options.outageFailureThreshold,
        outageBackfillWindowMinutes: options.outageBackfillWindowMinutes,
      });
    }

    return { applied: true, newStatus, outageId };
  });
}
