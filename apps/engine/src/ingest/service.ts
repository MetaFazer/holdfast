import type { IngestResponseDTO } from '@holdfast/shared';
import { withTransaction, type DbPool } from '../db/pool.js';
import { extractTriageFields } from './extract.js';

export class SourceNotFoundError extends Error {
  constructor(sourceSlug: string) {
    super(`Source not found or disabled: ${sourceSlug}`);
    this.name = 'SourceNotFoundError';
  }
}

export interface IngestInput {
  sourceSlug: string;
  headers: Record<string, string>;
  payload: Record<string, unknown>;
}

/**
 * Atomically inserts the accepted event AND all fan-out delivery rows in a
 * single PostgreSQL transaction. Callers MUST only return 202 Accepted after
 * this promise resolves (i.e. after COMMIT).
 */
export async function ingestEvent(
  pool: DbPool,
  input: IngestInput,
): Promise<IngestResponseDTO> {
  const sourceSlug = input.sourceSlug.toLowerCase();
  const extracted = extractTriageFields(sourceSlug, input.headers, input.payload);

  return withTransaction(pool, async (client) => {
    const sourceRes = await client.query<{ id: string }>(
      'SELECT id FROM sources WHERE slug = $1 AND enabled = true',
      [sourceSlug],
    );

    const source = sourceRes.rows[0];
    if (!source) {
      throw new SourceNotFoundError(sourceSlug);
    }

    const insertEventRes = await client.query<{ id: string }>(
      `
      INSERT INTO events (
        source_id,
        external_id,
        raw_headers,
        payload,
        event_type,
        customer_email,
        order_ref,
        amount_cents,
        currency,
        search_text
      )
      VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (source_id, external_id) WHERE external_id IS NOT NULL
      DO NOTHING
      RETURNING id
      `,
      [
        source.id,
        extracted.external_id,
        JSON.stringify(input.headers),
        JSON.stringify(input.payload),
        extracted.event_type,
        extracted.customer_email,
        extracted.order_ref,
        extracted.amount_cents,
        extracted.currency,
        extracted.search_text,
      ],
    );

    const insertedEvent = insertEventRes.rows[0];

    if (!insertedEvent) {
      const existingRes = await client.query<{ id: string }>(
        'SELECT id FROM events WHERE source_id = $1 AND external_id = $2',
        [source.id, extracted.external_id],
      );
      const existingId = existingRes.rows[0]?.id;
      if (!existingId) {
        throw new Error('Failed to locate deduplicated event after conflict');
      }
      return {
        accepted: true,
        deduplicated: true,
        event_id: existingId,
        deliveries_created: 0,
      };
    }

    const fanOutRes = await client.query<{ id: string }>(
      `
      INSERT INTO deliveries (event_id, destination_id, status, next_attempt_at)
      SELECT $1, d.id, 'pending', now()
      FROM destination_sources ds
      JOIN destinations d ON d.id = ds.destination_id
      WHERE ds.source_id = $2
        AND d.enabled = true
      RETURNING id
      `,
      [insertedEvent.id, source.id],
    );

    return {
      accepted: true,
      deduplicated: false,
      event_id: insertedEvent.id,
      deliveries_created: fanOutRes.rowCount ?? fanOutRes.rows.length,
    };
  });
}
