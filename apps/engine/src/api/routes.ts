import {
  DELIVERY_STATUSES,
  DESTINATION_MOCK_MODES,
  OUTAGE_STATUSES,
  SOURCE_SLUGS,
  type DeliveryAttemptDTO,
  type DeliveryStatus,
  type EventDeliverySummaryDTO,
  type EventOverallStatus,
  type EventStatusCountsDTO,
  type OverviewDTO,
  type SourceSlug,
} from '@holdfast/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import { withTransaction, type DbPool } from '../db/pool.js';
import { ingestEvent, SourceNotFoundError } from '../ingest/service.js';
import {
  ConflictError,
  dismissOutage,
  NotFoundError,
  replayDeliveriesBulk,
  replayOutage,
  replaySingleDelivery,
} from '../replay/service.js';
import { generateSimulatedWebhook, nextSimulatorIndex } from './simulator.js';

const UUID_SCHEMA = z.string().uuid();

const CREATE_DESTINATION_SCHEMA = z.object({
  slug: z.string().min(2).max(64).regex(/^[a-z0-9-]+$/),
  name: z.string().min(1).max(120),
  target_url: z.string().url(),
  timeout_ms: z.number().int().min(500).max(30_000).optional().default(5000),
  max_concurrency: z.number().int().min(1).max(50).optional().default(4),
  mock_mode: z.enum(DESTINATION_MOCK_MODES).optional().default('none'),
  enabled: z.boolean().optional().default(true),
  subscribed_source_slugs: z.array(z.string()).default([]),
});

const PATCH_DESTINATION_SCHEMA = z.object({
  name: z.string().min(1).max(120).optional(),
  target_url: z.string().url().optional(),
  timeout_ms: z.number().int().min(500).max(30_000).optional(),
  max_concurrency: z.number().int().min(1).max(50).optional(),
  mock_mode: z.enum(DESTINATION_MOCK_MODES).optional(),
  enabled: z.boolean().optional(),
  subscribed_source_slugs: z.array(z.string()).optional(),
});

const REPLAY_OUTAGE_SCHEMA = z.object({
  rate_rps: z.number().min(1).max(100).default(10),
});

const BULK_REPLAY_SCHEMA = z.object({
  ids: z.array(z.string().uuid()).optional(),
  destination_id: z.string().uuid().optional(),
  statuses: z.array(z.enum(DELIVERY_STATUSES)).optional(),
  rate_rps: z.number().min(1).max(100).default(10),
});

const SIMULATE_SINGLE_SCHEMA = z.object({
  source: z.enum(SOURCE_SLUGS).default('stripe'),
});

const SIMULATE_BURST_SCHEMA = z.object({
  source: z.enum(SOURCE_SLUGS).default('stripe'),
  count: z.number().int().min(1).max(500).default(100),
});

function parseLimit(raw: string | undefined, fallback = 50, max = 200): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, max);
}

function parseOffset(raw: string | undefined): number {
  if (!raw) return 0;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

const DESTINATION_SELECT_SQL = `
  SELECT
    d.id,
    d.slug,
    d.name,
    d.target_url,
    d.timeout_ms,
    d.max_concurrency,
    d.health_state,
    d.consecutive_failures,
    d.mock_mode,
    d.enabled,
    d.created_at,
    d.updated_at,
    COALESCE(
      ARRAY_AGG(DISTINCT s.slug) FILTER (WHERE s.slug IS NOT NULL),
      '{}'::text[]
    ) AS subscribed_source_slugs,
    COALESCE(stats.in_flight_count, 0)::int AS in_flight_count,
    COALESCE(stats.pending_count, 0)::int AS pending_count,
    COALESCE(stats.retrying_count, 0)::int AS retrying_count,
    COALESCE(stats.dead_letter_count, 0)::int AS dead_letter_count,
    COALESCE(stats.delivered_count, 0)::int AS delivered_count
  FROM destinations d
  LEFT JOIN destination_sources ds ON ds.destination_id = d.id
  LEFT JOIN sources s ON s.id = ds.source_id
  LEFT JOIN (
    SELECT
      destination_id,
      COUNT(*) FILTER (WHERE status = 'in_flight' AND locked_until > now()) AS in_flight_count,
      COUNT(*) FILTER (WHERE status = 'pending') AS pending_count,
      COUNT(*) FILTER (WHERE status = 'retrying') AS retrying_count,
      COUNT(*) FILTER (WHERE status = 'dead_letter') AS dead_letter_count,
      COUNT(*) FILTER (WHERE status = 'delivered') AS delivered_count
    FROM deliveries
    GROUP BY destination_id
  ) stats ON stats.destination_id = d.id
`;

const OUTAGE_SELECT_SQL = `
  SELECT
    o.id,
    o.destination_id,
    d.slug AS destination_slug,
    d.name AS destination_name,
    d.health_state AS destination_health_state,
    o.status,
    o.started_at,
    o.destination_recovered_at,
    o.resolved_at,
    o.last_error_summary,
    o.replay_rate_rps,
    o.replay_started_at,
    o.replay_completed_at,
    COALESCE(stats.total_deliveries, 0)::int AS total_deliveries,
    COALESCE(stats.delivered_deliveries, 0)::int AS delivered_deliveries,
    COALESCE(stats.dead_letter_deliveries, 0)::int AS dead_letter_deliveries,
    COALESCE(stats.pending_deliveries, 0)::int AS pending_deliveries,
    COALESCE(stats.retrying_deliveries, 0)::int AS retrying_deliveries,
    COALESCE(stats.in_flight_deliveries, 0)::int AS in_flight_deliveries,
    COALESCE(stats.affected_customers_count, 0)::int AS affected_customers_count,
    COALESCE(stats.affected_amount_cents, 0)::bigint::text AS affected_amount_cents_raw,
    stats.affected_currency,
    COALESCE(stats.affected_sources, '{}'::text[]) AS affected_sources
  FROM outages o
  JOIN destinations d ON d.id = o.destination_id
  LEFT JOIN (
    SELECT
      del.outage_id,
      COUNT(*) AS total_deliveries,
      COUNT(*) FILTER (WHERE del.status = 'delivered') AS delivered_deliveries,
      COUNT(*) FILTER (WHERE del.status = 'dead_letter') AS dead_letter_deliveries,
      COUNT(*) FILTER (WHERE del.status = 'pending') AS pending_deliveries,
      COUNT(*) FILTER (WHERE del.status = 'retrying') AS retrying_deliveries,
      COUNT(*) FILTER (WHERE del.status = 'in_flight') AS in_flight_deliveries,
      COUNT(DISTINCT e.customer_email) FILTER (WHERE e.customer_email IS NOT NULL) AS affected_customers_count,
      COALESCE(SUM(e.amount_cents) FILTER (WHERE e.amount_cents IS NOT NULL), 0) AS affected_amount_cents,
      MIN(e.currency) FILTER (WHERE e.currency IS NOT NULL) AS affected_currency,
      ARRAY_AGG(DISTINCT s.slug) AS affected_sources
    FROM deliveries del
    JOIN events e ON e.id = del.event_id
    JOIN sources s ON s.id = e.source_id
    WHERE del.outage_id IS NOT NULL
    GROUP BY del.outage_id
  ) stats ON stats.outage_id = o.id
`;

function mapOutageRow(row: Record<string, unknown>): Record<string, unknown> {
  const { affected_amount_cents_raw, ...rest } = row;
  return {
    ...rest,
    affected_amount_cents:
      affected_amount_cents_raw != null ? Number(affected_amount_cents_raw) : 0,
  };
}

function mapEventRow(row: Record<string, unknown>): Record<string, unknown> {
  return {
    ...row,
    amount_cents: row['amount_cents'] != null ? Number(row['amount_cents']) : null,
  };
}

function deriveOverallStatus(deliveries: Array<{ status: DeliveryStatus }>): EventOverallStatus {
  if (deliveries.length === 0) return 'delivered';
  if (deliveries.some((d) => d.status === 'dead_letter')) return 'needs_attention';
  if (deliveries.some((d) => d.status === 'retrying')) return 'retrying';
  if (deliveries.some((d) => d.status === 'in_flight')) return 'in_flight';
  if (deliveries.some((d) => d.status === 'pending')) return 'pending';
  return 'delivered';
}

export function createApiRoutes(pool: DbPool): Hono {
  const app = new Hono();

  // --- Overview ---
  app.get('/overview', async (c) => {
    const [countsRes, destsRes, outagesRes] = await Promise.all([
      pool.query<{ status: DeliveryStatus; count: number }>(
        'SELECT status, COUNT(*)::int AS count FROM deliveries GROUP BY status',
      ),
      pool.query(`${DESTINATION_SELECT_SQL} GROUP BY d.id, stats.in_flight_count, stats.pending_count, stats.retrying_count, stats.dead_letter_count, stats.delivered_count ORDER BY d.name ASC`),
      pool.query(`${OUTAGE_SELECT_SQL} ORDER BY o.started_at DESC LIMIT 20`),
    ]);

    const delivery_counts: Record<DeliveryStatus, number> = {
      pending: 0,
      in_flight: 0,
      retrying: 0,
      delivered: 0,
      dead_letter: 0,
    };

    for (const row of countsRes.rows) {
      delivery_counts[row.status] = row.count;
    }

    const activeOutages = outagesRes.rows.filter(
      (o) => o.status === 'open' || o.status === 'replaying',
    ).length;

    const mappedOutages = outagesRes.rows.map((r) => mapOutageRow(r as Record<string, unknown>));

    const overview: OverviewDTO = {
      delivery_counts,
      active_outages_count: activeOutages,
      destinations: destsRes.rows,
      recent_outages: mappedOutages as unknown as OverviewDTO['recent_outages'],
    };

    return c.json(overview);
  });

  // --- Sources ---
  app.get('/sources', async (c) => {
    const res = await pool.query(
      'SELECT id, slug, display_name, enabled, created_at FROM sources ORDER BY slug ASC',
    );
    return c.json({ sources: res.rows });
  });

  // --- Events ---
  app.get('/events', async (c) => {
    const q = c.req.query('q')?.trim().toLowerCase() ?? '';
    const source = c.req.query('source')?.trim().toLowerCase() ?? '';
    const statusFilter = c.req.query('status')?.trim().toLowerCase() ?? 'all';
    const limit = parseLimit(c.req.query('limit'), 50);
    const offset = parseOffset(c.req.query('offset'));

    const baseConditions: string[] = [];
    const baseParams: unknown[] = [];

    if (q.length > 0) {
      baseParams.push(`%${q}%`);
      baseConditions.push(`e.search_text ILIKE $${baseParams.length}`);
    }

    if (source.length > 0 && source !== 'all') {
      baseParams.push(source);
      baseConditions.push(`s.slug = $${baseParams.length}`);
    }

    const baseWhere = baseConditions.length > 0 ? `WHERE ${baseConditions.join(' AND ')}` : '';

    // Compute real per-event status filter counts under current search + source scope
    const countsSql = `
      WITH classified AS (
        SELECT
          e.id,
          CASE
            WHEN BOOL_OR(del.status = 'dead_letter') THEN 'needs_attention'
            WHEN BOOL_OR(del.status IN ('retrying', 'pending', 'in_flight')) THEN 'retrying'
            ELSE 'delivered'
          END AS bucket
        FROM events e
        JOIN sources s ON s.id = e.source_id
        LEFT JOIN deliveries del ON del.event_id = e.id
        ${baseWhere}
        GROUP BY e.id
      )
      SELECT
        COUNT(*)::int AS all,
        COUNT(*) FILTER (WHERE bucket = 'needs_attention')::int AS needs_attention,
        COUNT(*) FILTER (WHERE bucket = 'retrying')::int AS retrying,
        COUNT(*) FILTER (WHERE bucket = 'delivered')::int AS delivered
      FROM classified
    `;

    const countsRes = await pool.query<EventStatusCountsDTO>(countsSql, baseParams);
    const counts: EventStatusCountsDTO = countsRes.rows[0] ?? {
      all: 0,
      needs_attention: 0,
      retrying: 0,
      delivered: 0,
    };

    let statusHaving = '';
    if (statusFilter === 'needs_attention') {
      statusHaving = `HAVING BOOL_OR(del.status = 'dead_letter')`;
    } else if (statusFilter === 'retrying') {
      statusHaving = `HAVING NOT COALESCE(BOOL_OR(del.status = 'dead_letter'), false) AND BOOL_OR(del.status IN ('retrying', 'pending', 'in_flight'))`;
    } else if (statusFilter === 'delivered') {
      statusHaving = `HAVING NOT COALESCE(BOOL_OR(del.status IN ('dead_letter', 'retrying', 'pending', 'in_flight')), false)`;
    }

    const listParams = [...baseParams, limit, offset];
    const eventsRes = await pool.query<Record<string, unknown>>(
      `
      SELECT
        e.id,
        e.source_id,
        s.slug AS source_slug,
        e.external_id,
        e.raw_headers,
        e.payload,
        e.event_type,
        e.customer_email,
        e.order_ref,
        e.amount_cents,
        e.currency,
        e.received_at
      FROM events e
      JOIN sources s ON s.id = e.source_id
      LEFT JOIN deliveries del ON del.event_id = e.id
      ${baseWhere}
      GROUP BY e.id, s.slug
      ${statusHaving}
      ORDER BY e.received_at DESC
      LIMIT $${listParams.length - 1} OFFSET $${listParams.length}
      `,
      listParams,
    );

    const eventIds = eventsRes.rows.map((r) => String(r['id']));
    const deliveriesByEvent = new Map<string, EventDeliverySummaryDTO[]>();

    if (eventIds.length > 0) {
      const delRes = await pool.query<EventDeliverySummaryDTO>(
        `
        SELECT
          del.id,
          del.event_id,
          del.destination_id,
          d.slug AS destination_slug,
          d.name AS destination_name,
          del.status,
          del.attempt_count,
          del.max_attempts,
          del.next_attempt_at,
          del.last_http_status,
          del.last_error_message,
          del.outage_id,
          del.delivered_at,
          del.updated_at
        FROM deliveries del
        JOIN destinations d ON d.id = del.destination_id
        WHERE del.event_id = ANY($1::uuid[])
        ORDER BY d.name ASC
        `,
        [eventIds],
      );

      for (const del of delRes.rows) {
        const list = deliveriesByEvent.get(del.event_id) ?? [];
        list.push(del);
        deliveriesByEvent.set(del.event_id, list);
      }
    }

    const events = eventsRes.rows.map((row) => {
      const id = String(row['id']);
      const deliveries = deliveriesByEvent.get(id) ?? [];
      return {
        ...mapEventRow(row),
        overall_status: deriveOverallStatus(deliveries),
        deliveries,
      };
    });

    return c.json({ events, counts, limit, offset });
  });

  app.get('/events/:id', async (c) => {
    const id = c.req.param('id');
    if (!UUID_SCHEMA.safeParse(id).success) {
      return c.json({ error: 'Invalid event ID' }, 400);
    }

    const eventRes = await pool.query<Record<string, unknown>>(
      `
      SELECT
        e.id,
        e.source_id,
        s.slug AS source_slug,
        e.external_id,
        e.raw_headers,
        e.payload,
        e.event_type,
        e.customer_email,
        e.order_ref,
        e.amount_cents,
        e.currency,
        e.received_at
      FROM events e
      JOIN sources s ON s.id = e.source_id
      WHERE e.id = $1
      `,
      [id],
    );

    const eventRow = eventRes.rows[0];
    if (!eventRow) {
      return c.json({ error: 'Event not found' }, 404);
    }

    const deliveriesRes = await pool.query<EventDeliverySummaryDTO>(
      `
      SELECT
        del.id,
        del.event_id,
        del.destination_id,
        d.slug AS destination_slug,
        d.name AS destination_name,
        del.status,
        del.attempt_count,
        del.max_attempts,
        del.next_attempt_at,
        del.last_http_status,
        del.last_error_message,
        del.outage_id,
        del.delivered_at,
        del.updated_at
      FROM deliveries del
      JOIN destinations d ON d.id = del.destination_id
      WHERE del.event_id = $1
      ORDER BY d.name ASC
      `,
      [id],
    );

    const deliveryIds = deliveriesRes.rows.map((d) => d.id);
    const attemptsByDelivery = new Map<string, DeliveryAttemptDTO[]>();

    if (deliveryIds.length > 0) {
      const attemptsRes = await pool.query<DeliveryAttemptDTO>(
        `
        SELECT
          id,
          delivery_id,
          attempt_number,
          started_at,
          duration_ms,
          http_status,
          response_body_snippet,
          error_message
        FROM delivery_attempts
        WHERE delivery_id = ANY($1::uuid[])
        ORDER BY attempt_number ASC
        `,
        [deliveryIds],
      );

      for (const att of attemptsRes.rows) {
        const list = attemptsByDelivery.get(att.delivery_id) ?? [];
        list.push(att);
        attemptsByDelivery.set(att.delivery_id, list);
      }
    }

    const deliveries = deliveriesRes.rows.map((del) => ({
      ...del,
      attempts: attemptsByDelivery.get(del.id) ?? [],
    }));

    return c.json({
      event: {
        ...mapEventRow(eventRow),
        overall_status: deriveOverallStatus(deliveries),
      },
      deliveries,
    });
  });

  // --- Deliveries ---
  app.post('/deliveries/replay', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = BULK_REPLAY_SCHEMA.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid replay request', details: parsed.error.flatten() }, 400);
    }

    try {
      const result = await replayDeliveriesBulk(pool, parsed.data);
      return c.json(result);
    } catch (err) {
      if (err instanceof ConflictError) {
        return c.json({ error: err.message }, 409);
      }
      throw err;
    }
  });

  app.get('/deliveries', async (c) => {
    const status = c.req.query('status');
    const destinationId = c.req.query('destination_id');
    const outageId = c.req.query('outage_id');
    const eventId = c.req.query('event_id');
    const limit = parseLimit(c.req.query('limit'), 50);
    const offset = parseOffset(c.req.query('offset'));

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (status) {
      if (!(DELIVERY_STATUSES as readonly string[]).includes(status)) {
        return c.json({ error: `Invalid status filter: ${status}` }, 400);
      }
      params.push(status);
      conditions.push(`del.status = $${params.length}::delivery_status`);
    }

    if (destinationId) {
      if (!UUID_SCHEMA.safeParse(destinationId).success) {
        return c.json({ error: 'Invalid destination_id' }, 400);
      }
      params.push(destinationId);
      conditions.push(`del.destination_id = $${params.length}::uuid`);
    }

    if (outageId) {
      if (!UUID_SCHEMA.safeParse(outageId).success) {
        return c.json({ error: 'Invalid outage_id' }, 400);
      }
      params.push(outageId);
      conditions.push(`del.outage_id = $${params.length}::uuid`);
    }

    if (eventId) {
      if (!UUID_SCHEMA.safeParse(eventId).success) {
        return c.json({ error: 'Invalid event_id' }, 400);
      }
      params.push(eventId);
      conditions.push(`del.event_id = $${params.length}::uuid`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit, offset);

    const res = await pool.query(
      `
      SELECT
        del.*,
        d.slug AS destination_slug,
        d.name AS destination_name,
        s.slug AS source_slug,
        e.event_type,
        e.customer_email,
        e.order_ref,
        e.amount_cents,
        e.currency
      FROM deliveries del
      JOIN destinations d ON d.id = del.destination_id
      JOIN events e ON e.id = del.event_id
      JOIN sources s ON s.id = e.source_id
      ${where}
      ORDER BY del.updated_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}
      `,
      params,
    );

    return c.json({ deliveries: res.rows, limit, offset });
  });

  app.get('/deliveries/:id', async (c) => {
    const id = c.req.param('id');
    if (!UUID_SCHEMA.safeParse(id).success) {
      return c.json({ error: 'Invalid delivery ID' }, 400);
    }

    const delRes = await pool.query(
      `
      SELECT
        del.*,
        d.slug AS destination_slug,
        d.name AS destination_name,
        s.slug AS source_slug,
        e.event_type,
        e.customer_email,
        e.order_ref,
        e.amount_cents,
        e.currency,
        e.payload,
        e.raw_headers
      FROM deliveries del
      JOIN destinations d ON d.id = del.destination_id
      JOIN events e ON e.id = del.event_id
      JOIN sources s ON s.id = e.source_id
      WHERE del.id = $1
      `,
      [id],
    );

    const delivery = delRes.rows[0];
    if (!delivery) {
      return c.json({ error: 'Delivery not found' }, 404);
    }

    const attemptsRes = await pool.query(
      `
      SELECT *
      FROM delivery_attempts
      WHERE delivery_id = $1
      ORDER BY attempt_number ASC
      `,
      [id],
    );

    return c.json({ delivery, attempts: attemptsRes.rows });
  });

  app.post('/deliveries/:id/replay', async (c) => {
    const id = c.req.param('id');
    if (!UUID_SCHEMA.safeParse(id).success) {
      return c.json({ error: 'Invalid delivery ID' }, 400);
    }

    try {
      const result = await replaySingleDelivery(pool, id);
      return c.json(result);
    } catch (err) {
      if (err instanceof NotFoundError) return c.json({ error: err.message }, 404);
      if (err instanceof ConflictError) return c.json({ error: err.message }, 409);
      throw err;
    }
  });

  // --- Destinations ---
  app.get('/destinations', async (c) => {
    const res = await pool.query(
      `${DESTINATION_SELECT_SQL}
       GROUP BY d.id, stats.in_flight_count, stats.pending_count, stats.retrying_count, stats.dead_letter_count, stats.delivered_count
       ORDER BY d.name ASC`,
    );
    return c.json({ destinations: res.rows });
  });

  app.get('/destinations/:id', async (c) => {
    const id = c.req.param('id');
    if (!UUID_SCHEMA.safeParse(id).success) {
      return c.json({ error: 'Invalid destination ID' }, 400);
    }
    const res = await pool.query(
      `${DESTINATION_SELECT_SQL}
       WHERE d.id = $1
       GROUP BY d.id, stats.in_flight_count, stats.pending_count, stats.retrying_count, stats.dead_letter_count, stats.delivered_count`,
      [id],
    );
    const dest = res.rows[0];
    if (!dest) {
      return c.json({ error: 'Destination not found' }, 404);
    }
    return c.json({ destination: dest });
  });

  app.post('/destinations', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = CREATE_DESTINATION_SCHEMA.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid destination payload', details: parsed.error.flatten() }, 400);
    }

    const input = parsed.data;
    try {
      const id = await withTransaction(pool, async (client) => {
        const res = await client.query<{ id: string }>(
          `
          INSERT INTO destinations (
            slug, name, target_url, timeout_ms, max_concurrency, mock_mode, enabled
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7)
          RETURNING id
          `,
          [
            input.slug,
            input.name,
            input.target_url,
            input.timeout_ms,
            input.max_concurrency,
            input.mock_mode,
            input.enabled,
          ],
        );
        const destId = res.rows[0]!.id;

        if (input.subscribed_source_slugs.length > 0) {
          await client.query(
            `
            INSERT INTO destination_sources (destination_id, source_id)
            SELECT $1, id FROM sources WHERE slug = ANY($2::text[])
            ON CONFLICT DO NOTHING
            `,
            [destId, input.subscribed_source_slugs],
          );
        }

        return destId;
      });

      const fetched = await pool.query(
        `${DESTINATION_SELECT_SQL}
         WHERE d.id = $1
         GROUP BY d.id, stats.in_flight_count, stats.pending_count, stats.retrying_count, stats.dead_letter_count, stats.delivered_count`,
        [id],
      );
      return c.json({ destination: fetched.rows[0] }, 201);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === '23505') {
        return c.json({ error: `Destination slug already exists: ${input.slug}` }, 409);
      }
      throw err;
    }
  });

  app.patch('/destinations/:id', async (c) => {
    const id = c.req.param('id');
    if (!UUID_SCHEMA.safeParse(id).success) {
      return c.json({ error: 'Invalid destination ID' }, 400);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = PATCH_DESTINATION_SCHEMA.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid update payload', details: parsed.error.flatten() }, 400);
    }

    const input = parsed.data;
    const updated = await withTransaction(pool, async (client) => {
      const sets: string[] = ['updated_at = now()'];
      const params: unknown[] = [id];

      if (input.name !== undefined) {
        params.push(input.name);
        sets.push(`name = $${params.length}`);
      }
      if (input.target_url !== undefined) {
        params.push(input.target_url);
        sets.push(`target_url = $${params.length}`);
      }
      if (input.timeout_ms !== undefined) {
        params.push(input.timeout_ms);
        sets.push(`timeout_ms = $${params.length}`);
      }
      if (input.max_concurrency !== undefined) {
        params.push(input.max_concurrency);
        sets.push(`max_concurrency = $${params.length}`);
      }
      if (input.mock_mode !== undefined) {
        params.push(input.mock_mode);
        sets.push(`mock_mode = $${params.length}::destination_mock_mode`);
      }
      if (input.enabled !== undefined) {
        params.push(input.enabled);
        sets.push(`enabled = $${params.length}`);
      }

      const res = await client.query(
        `UPDATE destinations SET ${sets.join(', ')} WHERE id = $1 RETURNING id`,
        params,
      );

      if (res.rowCount === 0) {
        return false;
      }

      if (input.subscribed_source_slugs !== undefined) {
        await client.query('DELETE FROM destination_sources WHERE destination_id = $1', [id]);
        if (input.subscribed_source_slugs.length > 0) {
          await client.query(
            `
            INSERT INTO destination_sources (destination_id, source_id)
            SELECT $1, id FROM sources WHERE slug = ANY($2::text[])
            ON CONFLICT DO NOTHING
            `,
            [id, input.subscribed_source_slugs],
          );
        }
      }

      return true;
    });

    if (!updated) {
      return c.json({ error: 'Destination not found' }, 404);
    }

    const fetched = await pool.query(
      `${DESTINATION_SELECT_SQL}
       WHERE d.id = $1
       GROUP BY d.id, stats.in_flight_count, stats.pending_count, stats.retrying_count, stats.dead_letter_count, stats.delivered_count`,
      [id],
    );
    return c.json({ destination: fetched.rows[0] });
  });

  // --- Outages ---
  app.get('/outages', async (c) => {
    const status = c.req.query('status');
    const destinationId = c.req.query('destination_id');

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (status) {
      if (!(OUTAGE_STATUSES as readonly string[]).includes(status)) {
        return c.json({ error: `Invalid outage status: ${status}` }, 400);
      }
      params.push(status);
      conditions.push(`o.status = $${params.length}::outage_status`);
    }

    if (destinationId) {
      if (!UUID_SCHEMA.safeParse(destinationId).success) {
        return c.json({ error: 'Invalid destination_id' }, 400);
      }
      params.push(destinationId);
      conditions.push(`o.destination_id = $${params.length}::uuid`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await pool.query<Record<string, unknown>>(
      `${OUTAGE_SELECT_SQL} ${where} ORDER BY o.started_at DESC`,
      params,
    );
    return c.json({ outages: res.rows.map(mapOutageRow) });
  });

  app.get('/outages/:id', async (c) => {
    const id = c.req.param('id');
    if (!UUID_SCHEMA.safeParse(id).success) {
      return c.json({ error: 'Invalid outage ID' }, 400);
    }

    const outageRes = await pool.query<Record<string, unknown>>(
      `${OUTAGE_SELECT_SQL} WHERE o.id = $1`,
      [id],
    );
    const outage = outageRes.rows[0];
    if (!outage) {
      return c.json({ error: 'Outage not found' }, 404);
    }

    const deliveriesRes = await pool.query(
      `
      SELECT
        del.*,
        e.event_type,
        e.customer_email,
        e.order_ref,
        e.amount_cents,
        e.currency,
        s.slug AS source_slug
      FROM deliveries del
      JOIN events e ON e.id = del.event_id
      JOIN sources s ON s.id = e.source_id
      WHERE del.outage_id = $1
      ORDER BY del.created_at ASC
      `,
      [id],
    );

    return c.json({ outage: mapOutageRow(outage), deliveries: deliveriesRes.rows });
  });

  app.post('/outages/:id/replay', async (c) => {
    const id = c.req.param('id');
    if (!UUID_SCHEMA.safeParse(id).success) {
      return c.json({ error: 'Invalid outage ID' }, 400);
    }

    const body = await c.req.json().catch(() => ({}));
    const parsed = REPLAY_OUTAGE_SCHEMA.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid replay payload', details: parsed.error.flatten() }, 400);
    }

    try {
      const result = await replayOutage(pool, id, parsed.data.rate_rps);
      return c.json(result);
    } catch (err) {
      if (err instanceof NotFoundError) return c.json({ error: err.message }, 404);
      if (err instanceof ConflictError) return c.json({ error: err.message }, 409);
      throw err;
    }
  });

  app.post('/outages/:id/dismiss', async (c) => {
    const id = c.req.param('id');
    if (!UUID_SCHEMA.safeParse(id).success) {
      return c.json({ error: 'Invalid outage ID' }, 400);
    }

    try {
      const result = await dismissOutage(pool, id);
      return c.json(result);
    } catch (err) {
      if (err instanceof NotFoundError) return c.json({ error: err.message }, 404);
      if (err instanceof ConflictError) return c.json({ error: err.message }, 409);
      throw err;
    }
  });

  // --- Simulator triggers ---
  app.post('/simulate/single', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = SIMULATE_SINGLE_SCHEMA.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid simulate payload', details: parsed.error.flatten() }, 400);
    }

    const webhook = generateSimulatedWebhook(
      parsed.data.source as SourceSlug,
      nextSimulatorIndex(),
    );
    try {
      const result = await ingestEvent(pool, webhook);
      return c.json(result, 202);
    } catch (err) {
      if (err instanceof SourceNotFoundError) return c.json({ error: err.message }, 404);
      throw err;
    }
  });

  app.post('/simulate/burst', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = SIMULATE_BURST_SCHEMA.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid burst payload', details: parsed.error.flatten() }, 400);
    }

    const { source, count } = parsed.data;
    const webhooks = Array.from({ length: count }, () =>
      generateSimulatedWebhook(source, nextSimulatorIndex()),
    );

    try {
      const results = await Promise.all(webhooks.map((w) => ingestEvent(pool, w)));
      const totalDeliveries = results.reduce((sum, r) => sum + r.deliveries_created, 0);
      return c.json(
        {
          accepted: true,
          source,
          events_accepted: results.length,
          deliveries_created: totalDeliveries,
        },
        202,
      );
    } catch (err) {
      if (err instanceof SourceNotFoundError) return c.json({ error: err.message }, 404);
      throw err;
    }
  });

  return app;
}
