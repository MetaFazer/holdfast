# Holdfast

Webhook durability, fan-out, and incident-triage desk for small engineering teams receiving Stripe, Shopify, and GitHub webhooks across multiple internal services.

Built as an npm workspaces monorepo with a PostgreSQL-only queue (`FOR UPDATE SKIP LOCKED`, no Redis).

## Live Deployment

- **Web UI:** https://holdfastweb-production.up.railway.app
- **Engine API & Worker:** https://holdfastengine-production.up.railway.app
- **Engine Health Check:** https://holdfastengine-production.up.railway.app/health

## Standout Features

Beyond durable ingest and fan-out, Holdfast adds incident-triage and reliability tooling built specifically for small teams handling real outages:

- **Automatic Outage Grouping & 10-Minute Backfill:** After **3 consecutive outage-eligible failures** on a destination, Holdfast groups failures into a single actionable Outage Banner instead of a noisy log, and automatically backfills unlinked `retrying`/`dead_letter` deliveries from the previous **10 minutes** so the very first drops count toward incident metrics.
- **Business-Impact Extraction:** Parses incoming webhook payloads to surface **total dollars at risk** and **unique affected customer counts** directly in the outage banner, making blast radius immediately readable.
- **Smart Recovery (No Premature Resolution):** When a recovering destination starts returning `2xx` on a new live webhook, Holdfast records `destination_recovered_at` and resumes live delivery right away while keeping the outage `open` until the missed backlog is actually replayed.
- **Throttled Bulk Replay (`5` / `10` / `20 req/s`):** Drains failed backlogs at configurable rates so a freshly recovered service isn't slammed by an instant retry storm, then auto-resolves the outage once all linked deliveries succeed. Also supports standalone single/bulk replay and outage `dismiss`.
- **Per-Destination Isolation & Crash-Safe Worker Fencing:** Runs purely on PostgreSQL (no Redis/broker dependency) using `FOR UPDATE SKIP LOCKED` leases, per-destination concurrency limits, cycle-relative backoff with `Retry-After` capping, expired-lease reclaim with a final-attempt reaper, and **random startup-UUID fencing tokens** on `(id, locked_by, attempt_count)` so slow targets don't block healthy ones and stale workers can't overwrite newer attempts.
- **Outbound Idempotency Headers:** Every outbound delivery carries `X-Holdfast-Event-Id`, `X-Holdfast-Delivery-Id`, and `X-Holdfast-Attempt` so downstream handlers can deduplicate retries cleanly.
- **Trigram Event Search (`pg_trgm`):** Indexes `events.search_text` with a PostgreSQL GIN trigram index for fast partial-match search across ingested webhook history.
- **Selective Routing & Live `curl` Snippets (`/destinations`):** Each destination subscribes only to the event sources it needs (for example, `Storefront API` vs. `Analytics Service`), paired with copy-ready `curl` commands pointed at the configured engine URL.
- **Built-In Simulator Dock (`Burst 100 Events`):** Toggle mock destinations between `Healthy`, `Slow`, `Failing`, and `Down`, trigger individual Stripe/Shopify/GitHub webhooks, and fire **100-event bursts** directly from the dashboard to test fan-out isolation and recovery under load.
- **Event Inspector:** Click any event row to inspect the full delivery attempt timeline alongside raw **`Payload | Headers`**.
- **Mobile-Responsive Triage UI:** Switches event tables to stacked cards and collapses the Simulator Dock on narrow viewports so outages can be inspected and triaged from a phone.

## Tech Stack

- **Monorepo:** npm workspaces (`packages/shared`, `apps/engine`, `apps/web`)
- **Backend Engine (`apps/engine`):** Node.js 22, TypeScript, Hono, `@hono/node-server`, `pg`, Zod, Vitest, `tsx`
- **Frontend (`apps/web`):** Next.js `15.5.31` (App Router), React 19, Tailwind CSS `3.4`, `lucide-react`, Inter + JetBrains Mono (`tabular-nums`)
- **Shared Package (`packages/shared`):** Shared TypeScript enums, DTO types, and retry cycle math (`@holdfast/shared`)
- **Database & Queue:** PostgreSQL 16 (`pg_trgm` extension for `events.search_text` GIN trigram search, `FOR UPDATE SKIP LOCKED` delivery queue, advisory-locked migrations)

## Repository Layout

```text
holdfast/
├── packages/shared/       # Shared enums, DTOs, retry backoff math
├── apps/engine/           # Hono ingest/API server, /mock receivers, SKIP LOCKED worker, migrations, seed
├── apps/web/              # Next.js triage desk (Events, Event Inspector, Simulator Dock, Destinations)
├── ai/
│   ├── PROMPTS.md         # Curated AI workflow reflections and verbatim prompts
│   ├── paxel-report.pdf   # Isolated Holdfast Paxel analysis report
│   └── sessions/          # Raw, unedited coding session transcripts
├── PRODUCT.md             # Problem statement, triage workflow, and product design
├── ARCHITECTURE.md        # System diagram, database schema, and failure-mode invariants
├── AGENTS.md              # Engineering invariants and UI design rules
└── docker-compose.yml     # Local PostgreSQL 16 container on host port 5433
```

## Documentation

- [PRODUCT.md](./PRODUCT.md) — User problem, outage-triage workflow, and product decisions
- [ARCHITECTURE.md](./ARCHITECTURE.md) — Event lifecycle, schema, `SKIP LOCKED` concurrency, and fencing design
- [AGENTS.md](./AGENTS.md) — Engineering invariants and UI rules enforced during development
- [ai/PROMPTS.md](./ai/PROMPTS.md) — 5-section AI workflow reflections and verbatim prompts
- [ai/paxel-report.pdf](./ai/paxel-report.pdf) — Paxel report generated from the isolated Holdfast session
- [ai/sessions/](./ai/sessions/) — Raw coding session transcripts

## Local Setup

### Prerequisites
- Node.js `>= 20` (Dockerfile uses Node 22)
- Docker Desktop (for local PostgreSQL)

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
```

> Local Docker Postgres maps host port **`5433`** to container port `5432` to avoid colliding with an existing local Postgres installation on `5432`.

### 3. Start PostgreSQL, migrate, and seed

```bash
docker compose up -d postgres
npm run migrate
npm run seed
```

`npm run seed` ensures the `stripe`, `shopify`, and `github` sources plus two default mock destinations (`Storefront API` and `Analytics Service`) are present, enabled, healthy, and subscribed. On server startup, the engine also runs migrations and an idempotent seed (`resetExisting: false`) so edited or disabled destinations are preserved across restarts.

### 4. Run dev servers

```bash
# Terminal 1 — Engine API + delivery worker (http://localhost:4000)
npm run dev:engine

# Terminal 2 — Web triage desk (http://localhost:3000)
npm run dev:web
```

Use the collapsible **Simulator Dock** at the bottom of the Events screen to toggle `Storefront API` / `Analytics Service` between `Healthy`, `Slow`, `Failing`, and `Down`, trigger `Send Stripe` / `Send Shopify` / `Send GitHub`, or fire `Burst 100 Events`.

## Environment Variables

Values below come directly from [.env.example](./.env.example), [config.ts](./apps/engine/src/config.ts), [pool.ts](./apps/engine/src/db/pool.ts), and [api.ts](./apps/web/src/lib/api.ts).

### Engine (`apps/engine`)

| Variable | Default | Description |
| --- | --- | --- |
| `DATABASE_URL` | `postgresql://holdfast:holdfast@localhost:5433/holdfast` | Primary PostgreSQL connection string used by ingest, API, worker, migrate, and seed. |
| `TEST_DATABASE_URL` | Falls back to `DATABASE_URL` | Connection string used by Vitest integration tests (tables are truncated before each test). |
| `PGSSL` | auto | Optional SSL override (`true`/`1` forces SSL, `false`/`0` disables it). Auto-enabled for remote hosted URLs; stays off for `localhost`, `127.0.0.1`, `::1`, `postgres`, `*.internal`, and `*.local`. |
| `PGSSL_REJECT_UNAUTHORIZED` | `false` | Set to `true` to enforce TLS certificate verification on SSL connections (also enforced for `sslmode=verify-ca` / `verify-full`). |
| `HOST` | `0.0.0.0` | Network interface the HTTP server binds to. |
| `PORT` | `ENGINE_PORT` or `4000` | HTTP listen port (takes precedence over `ENGINE_PORT` for Railway/Fly). |
| `ENGINE_PORT` | `4000` | Fallback local port when `PORT` is unset. |
| `ENGINE_PUBLIC_URL` | `http://localhost:<port>` | Base URL used by `seed.ts` to build default `/mock/:slug` destination URLs. |
| `CORS_ORIGIN` | `http://localhost:3000,http://127.0.0.1:3000` | Comma-separated allowed origins (or `*`) for `/api/*` routes. Trailing slashes are trimmed. |
| `WORKER_ENABLED` | `true` | Starts the background `SKIP LOCKED` delivery worker loop inside the engine process. |
| `SEED_ON_START` | `true` | Runs idempotent startup seeding (`resetExisting: false`) after migrations on engine boot. |
| `WORKER_POLL_INTERVAL_MS` | `250` | Idle delay between worker poll ticks when no deliveries are claimed. |
| `WORKER_BATCH_SIZE` | `20` | Maximum deliveries claimed per worker tick across all destinations. |
| `WORKER_LEASE_BUFFER_MS` | `15000` | Extra milliseconds added on top of each destination's `timeout_ms` to compute `locked_until`. |
| `OUTAGE_FAILURE_THRESHOLD` | `3` | Consecutive outage-eligible failures required to open an outage on a destination. |
| `OUTAGE_BACKFILL_WINDOW_MINUTES` | `10` | Lookback window used to backfill earlier unlinked `retrying`/`dead_letter` deliveries when an outage opens. |
| `MAX_RESPONSE_SNIPPET_BYTES` | `2048` | UTF-8 byte cap for stored `delivery_attempts.response_body_snippet`. |
| `MOCK_SLOW_DELAY_MS` | `2000` | Artificial response delay for built-in `/mock/:slug` endpoints in `slow` mode. |
| `MOCK_TIMEOUT_DELAY_MS` | `10000` | Artificial response delay for built-in `/mock/:slug` endpoints in `timeout` mode. |

### Frontend (`apps/web`)

| Variable | Default | Description |
| --- | --- | --- |
| `NEXT_PUBLIC_API_URL` | Falls back to `NEXT_PUBLIC_ENGINE_URL` or `http://localhost:4000` | Base URL used for all browser API calls and for rendering `/ingest/*` URLs and `curl` snippets on `/destinations`. |
| `NEXT_PUBLIC_ENGINE_URL` | `http://localhost:4000` | Legacy fallback alias for `NEXT_PUBLIC_API_URL`. |

## Testing & Verification

```bash
# Typecheck all workspaces (@holdfast/shared, @holdfast/engine, @holdfast/web)
npm run typecheck

# Unit tests only (no PostgreSQL required — 10 tests in shared.unit.test.ts)
# Covers backoff cycle math, Retry-After capping, triage field extraction, and SSL resolution
npm run test:unit

# Full test suite (unit + 6 PostgreSQL integration tests in engine.integration.test.ts)
# Requires PostgreSQL running; truncates all tables before each integration test!
npm test

# Production build (engine only, or all workspaces)
npm run build:engine
npm run build
```

The integration suite verifies:
1. 100-event concurrent ingest burst with zero loss and outbound `X-Holdfast-*` headers
2. Short outage auto-recovery (`< 3` consecutive failures) without opening an outage
3. Full outage opening on failure #3, 10-minute backfill of failures #1–#2, keeping the outage `open` on a probe `200` with `destination_recovered_at`, throttled replay at `10/sec`, and auto-resolution once all linked deliveries succeed
4. Strict per-destination isolation (`max_concurrency = 1` slow target does not block a healthy target)
5. Expired lease reclaim, stale worker fencing rejection on `(id, locked_by, attempt_count)`, and final-attempt lease reaper
6. Standalone single/bulk delivery replay, outage dismiss, and `events.search_text` search

## Deployment Notes

- **Engine (`apps/engine/Dockerfile`):** Builds from the monorepo root context, runs `node apps/engine/dist/index.js` on `0.0.0.0:$PORT`, includes a Node `/health` `HEALTHCHECK`, and applies migrations + idempotent seed on startup. Root convenience script: `npm run start:engine`.
- **Web (`apps/web`):** Configured with `transpilePackages: ["@holdfast/shared"]`. Set `NEXT_PUBLIC_API_URL` to the deployed engine URL.

## Known Limitations

- **No authentication or multi-tenancy:** There is no login, RBAC, API key protection on `/api/*`, or HMAC webhook signature verification on `/ingest/:sourceSlug`. Any caller with the URL can ingest or replay events.
- **Co-located mock receivers:** Built-in `/mock/:slug` endpoints run inside the same Hono server process as the ingest API and delivery worker rather than as separate external services.
- **Polling worker instead of `LISTEN/NOTIFY`:** The worker polls PostgreSQL every `250ms` when idle (and `10ms` while draining batches), which adds minor idle query load and up to ~250ms pickup latency compared to event-driven wakeups.
- **Single-process engine deployment:** Ingest, API, and worker currently share one Node process, and the UI polls `/api/overview`, `/api/events`, and `/api/events/:id` every 2 seconds (no WebSockets/SSE).
- **Hosted runtime limits:** Deployed on Railway trial tier; cold/sleep behavior, memory, and database retention limits apply, and there is no automated retention/archival job for old `events` JSONB payloads or `delivery_attempts` rows yet.
- **Partial replay cancellation:** Once an outage or bulk replay is scheduled via `next_attempt_at`, there is no dedicated pause/cancel endpoint—only `dismiss` (which closes the outage record without deleting scheduled deliveries).