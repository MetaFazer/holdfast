-- Holdfast Initial Schema
-- Requires PostgreSQL 14+

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Enums
DO $$ BEGIN
  CREATE TYPE destination_health_state AS ENUM ('healthy', 'degraded', 'outage');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE destination_mock_mode AS ENUM ('none', 'ok', 'slow', 'fail_500', 'timeout', 'flaky');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE delivery_status AS ENUM ('pending', 'in_flight', 'retrying', 'delivered', 'dead_letter');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE outage_status AS ENUM ('open', 'replaying', 'resolved', 'dismissed');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 1. Sources (Stripe, Shopify, GitHub)
CREATE TABLE IF NOT EXISTS sources (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug         TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  enabled      BOOLEAN NOT NULL DEFAULT true,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Destinations
CREATE TABLE IF NOT EXISTS destinations (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug                 TEXT NOT NULL UNIQUE,
  name                 TEXT NOT NULL,
  target_url           TEXT NOT NULL,
  timeout_ms           INT NOT NULL DEFAULT 5000 CHECK (timeout_ms BETWEEN 500 AND 30000),
  max_concurrency      INT NOT NULL DEFAULT 4    CHECK (max_concurrency BETWEEN 1 AND 50),
  health_state         destination_health_state NOT NULL DEFAULT 'healthy',
  consecutive_failures INT NOT NULL DEFAULT 0    CHECK (consecutive_failures >= 0),
  mock_mode            destination_mock_mode    NOT NULL DEFAULT 'none',
  enabled              BOOLEAN NOT NULL DEFAULT true,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Normalized source <-> destination subscription join table
CREATE TABLE IF NOT EXISTS destination_sources (
  destination_id UUID NOT NULL REFERENCES destinations(id) ON DELETE CASCADE,
  source_id      UUID NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  PRIMARY KEY (destination_id, source_id)
);

CREATE INDEX IF NOT EXISTS idx_dest_sources_source
  ON destination_sources (source_id);

-- 3. Events (immutable accepted inbound webhooks)
CREATE TABLE IF NOT EXISTS events (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id      UUID NOT NULL REFERENCES sources(id),
  external_id    TEXT,
  raw_headers    JSONB NOT NULL,
  payload        JSONB NOT NULL,
  event_type     TEXT NOT NULL,
  customer_email TEXT,
  order_ref      TEXT,
  amount_cents   BIGINT,
  currency       TEXT,
  search_text    TEXT NOT NULL DEFAULT '',
  received_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_events_source_external
  ON events (source_id, external_id)
  WHERE external_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_events_received_at
  ON events (received_at DESC);

CREATE INDEX IF NOT EXISTS idx_events_triage_email
  ON events (customer_email)
  WHERE customer_email IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_events_triage_order
  ON events (order_ref)
  WHERE order_ref IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_events_search_text_trgm
  ON events USING GIN (search_text gin_trgm_ops);

-- 4. Outages (auto-opens at 3 consecutive failures on a destination)
CREATE TABLE IF NOT EXISTS outages (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  destination_id           UUID NOT NULL REFERENCES destinations(id),
  status                   outage_status NOT NULL DEFAULT 'open',
  started_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  destination_recovered_at TIMESTAMPTZ,
  resolved_at              TIMESTAMPTZ,
  last_error_summary       TEXT,
  replay_rate_rps          INT CHECK (replay_rate_rps IS NULL OR replay_rate_rps BETWEEN 1 AND 100),
  replay_started_at        TIMESTAMPTZ,
  replay_completed_at      TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_outages_one_active_per_dest
  ON outages (destination_id)
  WHERE status IN ('open', 'replaying');

CREATE INDEX IF NOT EXISTS idx_outages_dest_started
  ON outages (destination_id, started_at DESC);

-- 5. Deliveries (queue + state machine)
CREATE TABLE IF NOT EXISTS deliveries (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id           UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  destination_id     UUID NOT NULL REFERENCES destinations(id),
  status             delivery_status NOT NULL DEFAULT 'pending',
  attempt_count      INT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts       INT NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  next_attempt_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_until       TIMESTAMPTZ,
  locked_by          TEXT,
  outage_id          UUID REFERENCES outages(id),
  last_http_status   INT,
  last_error_message TEXT,
  delivered_at       TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (event_id, destination_id)
);

CREATE INDEX IF NOT EXISTS idx_deliveries_due
  ON deliveries (destination_id, next_attempt_at, created_at)
  WHERE status IN ('pending', 'retrying');

CREATE INDEX IF NOT EXISTS idx_deliveries_in_flight
  ON deliveries (destination_id, locked_until)
  WHERE status = 'in_flight';

CREATE INDEX IF NOT EXISTS idx_deliveries_expired_lease
  ON deliveries (locked_until)
  WHERE status = 'in_flight';

CREATE INDEX IF NOT EXISTS idx_deliveries_outage
  ON deliveries (outage_id, status)
  WHERE outage_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_deliveries_backfill
  ON deliveries (destination_id, updated_at DESC)
  WHERE outage_id IS NULL AND status IN ('retrying', 'dead_letter');

CREATE INDEX IF NOT EXISTS idx_deliveries_status_updated
  ON deliveries (status, updated_at DESC);

-- 6. Delivery Attempts (append-only audit log)
CREATE TABLE IF NOT EXISTS delivery_attempts (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id           UUID NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  attempt_number        INT NOT NULL,
  started_at            TIMESTAMPTZ NOT NULL,
  duration_ms           INT,
  http_status           INT,
  response_body_snippet TEXT,
  error_message         TEXT,
  UNIQUE (delivery_id, attempt_number)
);

CREATE INDEX IF NOT EXISTS idx_attempts_delivery
  ON delivery_attempts (delivery_id, attempt_number);
