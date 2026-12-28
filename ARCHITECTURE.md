# Architecture — Holdfast

Holdfast uses PostgreSQL as both its system of record and its durable delivery queue (no Redis). Every state transition—from webhook acceptance to retry scheduling, outage backfill, and throttled replay—commits transactionally inside Postgres.

## Event Journey

```mermaid
flowchart LR
  P["Providers<br/>Stripe / Shopify / GitHub"] -->|"POST /ingest/:sourceSlug"| I["Ingest Route"]
  I -->|"Single TX:<br/>INSERT events +<br/>fan-out deliveries"| DB[("PostgreSQL<br/>(events, deliveries,<br/>outages, attempts)")]
  I -->|"202 Accepted<br/>(only after COMMIT)"| P
  W["Delivery Worker<br/>(poll 250ms / 10ms)"] -->|"1. Reap expired final leases<br/>2. Claim via SKIP LOCKED<br/>+ per-dest cap"| DB
  W -->|"POST + X-Holdfast-*<br/>(AbortController timeout)"| D["Destination URL<br/>(External or /mock/:slug)"]
  D -->|"2xx"| OK["Fenced TX:<br/>mark delivered,<br/>set healthy +<br/>destination_recovered_at;<br/>resolve if 0 remaining"]
  D -->|"5xx / 429 / 408 / timeout"| FAIL["Fenced TX:<br/>backoff 3→8→20→45s<br/>or dead_letter;<br/>open outage @ 3 fails<br/>+ 10m backfill"]
  OK --> DB
  FAIL --> DB
```

## Database Schema ([001_init.sql](./apps/engine/migrations/001_init.sql))

Migrations run under `pg_advisory_lock` and are tracked in `schema_migrations` (`filename`, `applied_at`). Requires PostgreSQL 14+ with `pg_trgm`.

Enums:
- `destination_health_state`: `'healthy' | 'degraded' | 'outage'`
- `destination_mock_mode`: `'none' | 'ok' | 'slow' | 'fail_500' | 'timeout' | 'flaky'`
- `delivery_status`: `'pending' | 'in_flight' | 'retrying' | 'delivered' | 'dead_letter'`
- `outage_status`: `'open' | 'replaying' | 'resolved' | 'dismissed'`

| Table | Key Columns | Purpose & Key Constraints / Indexes |
| --- | --- | --- |
| `sources` | `id`, `slug` (UNIQUE), `display_name`, `enabled`, `created_at` | Inbound webhook sources (`stripe`, `shopify`, `github`). |
| `destinations` | `id`, `slug` (UNIQUE), `name`, `target_url`, `timeout_ms` (500–30000, default `5000`), `max_concurrency` (1–50, default `4`), `health_state`, `consecutive_failures`, `mock_mode`, `enabled`, `created_at`, `updated_at` | Outbound targets with independent timeout, concurrency cap, and health state. |
| `destination_sources` | `destination_id` (FK), `source_id` (FK) | Normalized M:N subscription table driving ingest fan-out (`PRIMARY KEY (destination_id, source_id)`). |
| `events` | `id`, `source_id` (FK), `external_id`, `raw_headers` (JSONB), `payload` (JSONB), `event_type`, `customer_email`, `order_ref`, `amount_cents` (BIGINT), `currency`, `search_text`, `received_at` | Immutable accepted webhooks. Partial unique index on `(source_id, external_id) WHERE external_id IS NOT NULL`; GIN `pg_trgm` index on `search_text`; indexes on `received_at`, `customer_email`, `order_ref`. |
| `outages` | `id`, `destination_id` (FK), `status`, `started_at`, `destination_recovered_at`, `resolved_at`, `last_error_summary`, `replay_rate_rps` (1–100), `replay_started_at`, `replay_completed_at` | Auto-opened on 3 consecutive failures. Partial unique index enforces at most one active (`open` or `replaying`) outage per destination. |
| `deliveries` | `id`, `event_id` (FK), `destination_id` (FK), `status`, `attempt_count`, `max_attempts` (default `5`), `next_attempt_at`, `locked_until`, `locked_by`, `outage_id` (FK), `last_http_status`, `last_error_message`, `delivered_at`, `created_at`, `updated_at` | Durable queue + state machine. `UNIQUE (event_id, destination_id)`. Partial indexes for due rows (`pending`/`retrying`), active `in_flight` leases, expired leases, `outage_id`, and the 10-minute backfill query. |
| `delivery_attempts` | `id`, `delivery_id` (FK), `attempt_number`, `started_at`, `duration_ms`, `http_status`, `response_body_snippet`, `error_message` | Append-only audit log (`UNIQUE (delivery_id, attempt_number)`). Response bodies truncated to 2 KB. |

## Correctness & Resilience Mechanisms

### 1. Zero Lost Accepted Events
`POST /ingest/:sourceSlug` calls `ingestEvent()` in a single PostgreSQL transaction that inserts the `events` row and fans out one `pending` row in `deliveries` for every enabled subscribed destination. `202 Accepted` is returned **only after `COMMIT`**.

### 2. Crash Safety & Fencing
- **Lease-based claiming:** Each claim sets `locked_until = now() + (timeout_ms + 15000ms)` so normal slow requests never expire mid-flight, while a crashed worker's rows automatically become reclaimable after the lease expires.
- **Startup UUID worker ID:** Each `DeliveryWorker` generates `crypto.randomUUID()` at startup (avoiding container PID collisions where PID is `1`).
- **Strict outcome fencing:** Every outcome commit runs:
  ```sql
  UPDATE deliveries SET ...
  WHERE id = $1 AND locked_by = $2 AND attempt_count = $3 AND status = 'in_flight'
  ```
  If `rowCount === 0`, the transaction aborts without writing `delivery_attempts` or touching destination/outage health—preventing a slow zombie worker from overwriting a newer attempt.
- **Final-attempt reaper:** Before each claim, `reapExhaustedLeases` moves expired `in_flight` rows with `attempt_count >= max_attempts` directly to `dead_letter` (recording *"Worker lease expired during final attempt"*) instead of issuing an extra unbudgeted attempt.

### 3. Duplicate Prevention & At-Least-Once Semantics
- **Inbound dedupe:** Partial unique index `(source_id, external_id) WHERE external_id IS NOT NULL` absorbs upstream retries and returns `202` with `{ deduplicated: true }` without creating duplicate deliveries.
- **Outbound idempotency headers:** Because a crash right after receiving `200 OK` (before Postgres commit) causes a reclaim and resend, every outbound HTTP POST includes `X-Holdfast-Event-Id`, `X-Holdfast-Delivery-Id`, and `X-Holdfast-Attempt` so receivers can deduplicate safely.

### 4. Traffic Spikes, Isolation & Retry Cycle
- **Per-destination isolation (`FOR UPDATE SKIP LOCKED`):** `CLAIM_DELIVERIES_SQL` briefly locks enabled `destinations` rows with `FOR UPDATE OF d SKIP LOCKED` where `max_concurrency > active_in_flight_count`, ranks due rows per destination with `ROW_NUMBER()`, caps each destination by `available_slots`, and orders final picks round-robin (`rc.rn ASC, next_attempt_at ASC`). A slow or failing destination hitting its default cap of `4` never blocks healthy destinations.
- **Cycle-relative backoff:** Failed retryable deliveries follow `3s → 8s → 20s → 45s → dead_letter` with ±20% jitter (honoring `429 Retry-After` up to 60s). Replay bumps `max_attempts = attempt_count + 5` instead of resetting `attempt_count`, preserving contiguous `delivery_attempts` history. `computeRetryDelayMs` calculates position inside the current 5-attempt cycle from `max_attempts - attempt_count`, keeping the `3/8/20/45s` schedule intact across replays.
- **Throttled bulk replay:** `POST /api/outages/:id/replay` and `POST /api/deliveries/replay` stagger `next_attempt_at = now() + ((rn - 1) / rate_rps) * interval '1 second'` in FIFO order (`created_at ASC`). Arrival rate is capped by `rate_rps` (`1–100`, UI presets `5`/`10`/`20` req/s) while `max_concurrency` continues capping simultaneous in-flight requests.
- **Separate connection pools:** The engine isolates `ingestPool` (max 10) from `workerPool` (max 10) so worker activity does not starve inbound webhook commits.
