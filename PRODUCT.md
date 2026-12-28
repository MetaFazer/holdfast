# Product — Holdfast

## The 8 AM Problem

Holdfast is built for Riya, one of three engineers running an online store that receives webhooks from Stripe, Shopify, and GitHub and fans them out to multiple internal apps (`Storefront API`, `Analytics Service`, or custom endpoints).

When an internal app goes down briefly overnight or slows to a crawl, Riya does not wake up wanting raw HTTP logs or queue internals. She needs immediate answers to four concrete questions:

1. **Did we lose anything?** Were inbound webhooks durably stored before the downstream failure?
2. **Which customers and orders are affected?** What is the real dollar and customer blast radius?
3. **Is the destination actually healthy again?** Can she safely replay without piling into a still-broken server?
4. **How do I recover without causing a second outage?** Can she replay everything affected at a controlled rate and confirm every delivery landed?

## Why Existing Tools Fall Short

- **Provider dashboards (Stripe/Shopify/GitHub):** Show retries per provider in isolation. They cannot fan out to multiple internal destinations, isolate one slow target from a healthy one, or show combined business impact across sources during a single destination outage.
- **Generic job queues / dead-letter lists:** Treat every failed webhook as an unrelated row. During a 20-minute outage, the engineer stares at dozens of individual failures with no grouping, no extracted order/customer context, and no safe rate-controlled replay.
- **Fire-and-forget replay buttons:** Clicking "Retry all" dumps every queued event onto a freshly restarted service at once, often knocking it right back over.

## What Holdfast Adds Beyond the Basics

Our unasked-for centerpiece feature is **Outage Grouping & Safe Recovery**:

- **Automatic outage opening & backfill:** After 3 consecutive outage-eligible failures (`OUTAGE_FAILURE_THRESHOLD = 3`) on a destination, Holdfast opens a single active outage and **backfills** `outage_id` onto earlier unlinked `retrying` and `dead_letter` deliveries from the last 10 minutes so failures #1 and #2 are never stranded outside the incident.
- **Business-impact extraction:** At ingest time, Holdfast extracts `event_type`, `customer_email`, `order_ref`, `amount_cents`, and `currency` (plus a lowercased `search_text` column indexed with `pg_trgm`). The Outage Banner aggregates real affected deliveries, distinct customers, total dollar amount, and sources directly from PostgreSQL.
- **Separate recovery vs. resolution:** When a destination starts returning `2xx` again, Holdfast marks the destination `healthy` and records `destination_recovered_at` on the active outage—showing *"Destination recovered — safe to replay"*—**without** resolving the outage while unrecovered or dead-lettered deliveries remain attached. An outage only auto-resolves once zero linked deliveries remain non-delivered (or when manually dismissed via `Dismiss`, transitioning to `dismissed`).
- **Throttled bulk replay (`5` / `10` / `20` req/s):** Replaying an outage (or checkbox-selected rows across the table) staggers `next_attempt_at` in FIFO order at the chosen rate while keeping the destination's `max_concurrency` cap active, protecting recovering servers from thundering herds. Live progress (`delivered / total`) updates every 2 seconds in the banner.

## Refinements Made After Testing the First Pass

Real testing of the initial UI (documented in [ai/prompts.md](./ai/prompts.md)) exposed several concrete issues that were fixed before deployment:

- **Honest disabled state & seed restoration:** After running integration tests against the local DB, `Analytics Service` showed `Disabled` in the top bar and stopped receiving fan-out, yet the Simulator Dock still highlighted it as `Healthy` because it only checked `mock_mode`. Updated `seed.ts` to restore default destinations as enabled + healthy (with `resetExisting: false` on server boot so production edits survive restarts) and updated `SimulatorDock` to display `Disabled` (or `External URL`) instead of lighting up `Healthy`.
- **Realistic, varied simulator events:** Every click on `Send Stripe` originally reused `ORD-10400` / `riya@copperline.store` / `$29.00`, causing four failed payments to report *"1 customer affected"*. Added an incrementing sequence counter across 12 sample customers, varied amounts/currencies/event types, and richer nested payloads every 4th event.
- **Cleaner Event Inspector toolbar:** `Raw Headers` wrapped onto its own second row under `Replay Event` and `Copy Raw JSON`. Locked `Replay Event` and `Copy JSON` onto one non-wrapping row and moved the `Payload | Headers` switch into the JSON viewer header next to the byte count.
- **Mobile layout without regressing desktop:** On ~390px screens, the Events table clipped sideways and the expanded Simulator Dock covered the bottom third of the viewport. After an initial responsive attempt broke desktop `Send Stripe` clicks, we reverted and re-applied changes with strict boundaries: desktop table untouched inside `hidden md:block`, a dedicated `md:hidden` stacked card list, a single horizontally scrollable filter strip on mobile, hidden `/` badge and clock below `md`, and a hydration-safe `useState(true)` + mount-only `useEffect` (`window.innerWidth < 768`) to collapse the Simulator Dock on phones.
- **Security patch before deploy:** Upgraded `next` from `15.1.6` to `15.5.31` to clear `CVE-2025-66478`.

## Design Principles Enforced

- **Zero fake data or dead buttons:** Every badge, status filter count, retry countdown, outage impact total, and toggle reads and writes real PostgreSQL state.
- **Swiss flight-recorder utility:** Light `#F8F7F4` canvas, crisp `#FFFFFF` surfaces, 1px `#E5E2DC` borders, `Inter` + `JetBrains Mono` (`tabular-nums`), and semantic colors reserved strictly for state and action (`#15803D`, `#B45309`, `#B91C1C`, `#1D4ED8`).
