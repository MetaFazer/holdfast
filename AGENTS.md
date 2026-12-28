# Holdfast — Engineering & Design Rules

## Product Context
Holdfast is a webhook durability, fan-out, and incident-triage desk for small engineering teams (built for Riya: 3-engineer online store receiving Stripe, Shopify, and GitHub webhooks across multiple internal apps).

## Stack
- Monorepo: `apps/engine` (Node.js + TypeScript + Hono + `pg` + Vitest), `apps/web` (Next.js App Router + Tailwind CSS), `packages/shared` (shared TS types).
- Database & Queue: PostgreSQL only (no Redis). Use `FOR UPDATE SKIP LOCKED` for the delivery queue.

## Non-Negotiable System Invariants
1. **Zero lost accepted events:** `POST /ingest/:sourceSlug` must insert the `events` row AND all fan-out `deliveries` rows in a single PostgreSQL transaction. Return `202 Accepted` only after commit.
2. **Crash-safe delivery:** Workers claim deliveries with a `locked_until` lease. If the worker crashes mid-HTTP call, expired leases are automatically reclaimed.
3. **Strict per-destination isolation:** Cap in-flight deliveries per destination so a slow or failing destination can never starve or delay a healthy destination.
4. **Idempotency headers:** Every outbound delivery includes `X-Holdfast-Event-Id`, `X-Holdfast-Delivery-Id`, and `X-Holdfast-Attempt`.
5. **No fake data or dead buttons:** Every count, badge, retry timer, and action must reflect real PostgreSQL state.

## Visual & UI Rules (Zero AI Slop)
- Aesthetic: Light-first Swiss flight-recorder / Braun industrial utility.
- Palette: Canvas `#F8F7F4`, surface `#FFFFFF`, 1px borders `#E5E2DC`, primary ink `#161614`, secondary `#68665E`.
- Semantic colors ONLY for state/action: Delivered `#15803D`, Retrying/Slow `#B45309`, Failing/Outage `#B91C1C`, Action/Selection `#1D4ED8`.
- Typography: Inter / Instrument Sans for UI, `JetBrains Mono` with `tabular-nums` for timestamps, latencies, HTTP codes, IDs, and JSON.
- BANNED: Purple gradients, drop-shadow glowing cards, emojis as UI icons, decorative charts, marketing buzzwords.
- Copy must be plain, concrete, and calm under incident pressure.

## Workflow Rules
- Propose plans and trade-offs before writing large files.
- Keep commits small and scoped to one working milestone.
- Write real automated tests for ingestion bursts, crash recovery, retry exhaustion, isolation, and replay.