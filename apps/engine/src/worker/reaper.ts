import { withTransaction, type DbPool } from '../db/pool.js';
import { applyFailureOutageState } from './outcome.js';

export interface ReapOptions {
  outageFailureThreshold: number;
  outageBackfillWindowMinutes: number;
}

/**
 * Transitions expired `in_flight` deliveries that have already exhausted their
 * `max_attempts` budget straight to `dead_letter`, recording a failure attempt
 * entry and updating destination/outage state safely.
 */
export async function reapExhaustedLeases(
  pool: DbPool,
  options: ReapOptions,
): Promise<number> {
  return withTransaction(pool, async (client) => {
    const expiredRes = await client.query<{
      id: string;
      destination_id: string;
      attempt_count: number;
    }>(
      `
      SELECT id, destination_id, attempt_count
      FROM deliveries
      WHERE status = 'in_flight'
        AND locked_until <= now()
        AND attempt_count >= max_attempts
      FOR UPDATE SKIP LOCKED
      `,
    );

    if (expiredRes.rows.length === 0) {
      return 0;
    }

    const errorMessage = 'Worker lease expired during final attempt';

    for (const row of expiredRes.rows) {
      await client.query(
        `
        UPDATE deliveries
        SET
          status = 'dead_letter',
          locked_until = NULL,
          locked_by = NULL,
          last_error_message = $2,
          updated_at = now()
        WHERE id = $1
        `,
        [row.id, errorMessage],
      );

      await client.query(
        `
        INSERT INTO delivery_attempts (
          delivery_id, attempt_number, started_at, duration_ms, http_status, response_body_snippet, error_message
        )
        VALUES ($1, $2, now(), NULL, NULL, NULL, $3)
        ON CONFLICT (delivery_id, attempt_number) DO NOTHING
        `,
        [row.id, row.attempt_count, errorMessage],
      );

      await applyFailureOutageState(client, {
        deliveryId: row.id,
        destinationId: row.destination_id,
        errorSummary: errorMessage,
        outageFailureThreshold: options.outageFailureThreshold,
        outageBackfillWindowMinutes: options.outageBackfillWindowMinutes,
      });
    }

    return expiredRes.rows.length;
  });
}
