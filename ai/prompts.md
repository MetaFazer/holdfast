# AI Workflow Notes

## Tools & Models Used
- **Antigravity** (coding & codebase edits)
- **Gemini** (architecture planning, live deploy debugging, & review)

## 1. Rules & Agent Setup (`AGENTS.md`)
- Maintained an `AGENTS.md` file in the repo root before writing application code.
- Locked down core invariants upfront: PostgreSQL `FOR UPDATE SKIP LOCKED` queue semantics, no-Redis scope, Swiss light-mode design tokens, and a ban on decorative status chrome or fake metrics.
- Pointed the coding agent back to `AGENTS.md` across build phases so refactors stayed inside those boundaries instead of introducing extra infrastructure or dashboard clutter.

## 2. Shaping the Architecture
- Used an architecture-first planning prompt before scaffolding `apps/engine` and `apps/web` to nail down the schema (`001_init.sql`), durable ingest transaction + fan-out, worker lease/fencing model, per-destination concurrency cap (`max_concurrency = 4`), cycle-relative backoff, and outage triage workflow.
- Framed the entire design around Riya's core 8 AM question (*how much revenue is stuck, which customers are affected, and how to replay without knocking over a freshly recovered server*) rather than building a generic retry table.

## 3. A Time the AI Was Wrong, How I Noticed, and What I Did

### Architecture Review Catch
- **Context:** During Prompt 1 (architecture review), the AI proposed marking an active outage as `resolved` immediately upon the next `2xx` response, only attaching `outage_id` starting from the 3rd consecutive failure, and using `hostname + pid` as the worker fencing token.
- **What I caught:** A single `200 OK` after recovery would silently resolve an outage while earlier dead-lettered payments were still unrecovered; failures #1 and #2 would be excluded from the outage blast radius; and container PIDs are typically `1`.
- **What I did:** Required `destination_recovered_at` separate from `resolved` (only auto-resolving once zero unrecovered deliveries remain), backfilled failures #1–2 when failure #3 opens an outage, and switched fencing to a startup UUID + `(id, locked_by, attempt_count)`.

### Live UI Testing Catches
- **What broke:** When I actually ran the app and triggered fake Stripe failures, `Analytics Service` showed `Disabled` in the top bar (integration tests had left it disabled and `npm run seed` didn't re-enable it), so no events were fanning out to it—yet the bottom Simulator Dock still lit up `Analytics Service: Healthy` because it only checked `mock_mode`, not `enabled`.
- **Other issues caught on the first UI pass:**
  - Every click on `Send Stripe` sent the exact same `ORD-10400` / `riya@copperline.store` / `$29.00`, so 4 failed payments showed up as `1 customer affected`.
  - In the Event Inspector, the `Raw Headers` button wrapped awkwardly onto a second row under `Replay Event` and `Copy Raw JSON`.
  - `npm install` flagged `next@15.1.6` for a security vulnerability that could block hosted deploys.
- **How I fixed it:** Had the agent update `seed.ts` to re-enable both default destinations on local reset (while keeping `resetExisting = false` on production startup so redeploys don't overwrite edits), make the simulator dock respect `enabled`, vary simulator payloads (emails, order IDs, amounts, larger JSON), move `Payload | Headers` into the JSON viewer header, and bump Next.js to a patched 15.x release.

## 4. A Prompt That Failed and How I Rewrote It
- **What went wrong:** After testing the Events page at phone width (~390px), the table clipped sideways and the Simulator Dock covered the bottom third of the screen. I asked the agent to make it responsive and collapse the dock on mobile without isolating desktop layout or SSR hydration state. After that pass, clicking `Send Stripe` stopped responding even on desktop (likely a hydration mismatch in `SimulatorDock` or `next build` overwriting `.next` while `dev:web` was still running).
- **How I fixed it:** Reverted the broken pass, stopped the running Next.js dev server so `.next` wouldn't clash, and rewrote the prompt with strict boundaries: keep the desktop table untouched inside `hidden md:block`, render a separate `md:hidden` stacked card list for mobile, leave all simulator button handlers untouched, and collapse the dock via a mount-only `useEffect` check (`window.innerWidth < 768`) instead of reading `window` during initial state.

## 5. Decisions Made Against AI / Typical Defaults
- **Postgres-only queue instead of adding Redis:** Kept the backend to a single operational dependency using PostgreSQL `FOR UPDATE SKIP LOCKED` for durable retries and per-destination concurrency isolation rather than introducing Redis/BullMQ.
- **No decorative UI chrome:** Explicitly barred static status badges, fake latency numbers, and vanity KPI cards in `AGENTS.md` so every pill, counter, and control on screen is backed by live database state.
- **No marketing landing page:** Skipped adding a hero/landing route so evaluators land directly in the live Events triage tool on load.