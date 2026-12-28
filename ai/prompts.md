# AI Workflow Notes

## Tools & Models Used
- Antigravity (coding) + Gemini (planning/review)

## Rules File Used
- `AGENTS.md` in repo root — locked down Postgres `SKIP LOCKED` invariants, no-Redis scope, and Swiss light-mode design tokens before writing any code.

## A Time the AI Was Wrong, How I Noticed, and What I Did
- **Context:** During Prompt 1 (architecture review), the AI proposed marking an active outage as `resolved` immediately upon the next `2xx` response, only attaching `outage_id` starting from the 3rd consecutive failure, and using `hostname + pid` as the worker fencing token.
- **What I caught:** A single `200 OK` after recovery would silently resolve an outage while earlier dead-lettered payments were still unrecovered; failures #1 and #2 would be excluded from the outage blast radius; and container PIDs are almost always `1`.
- **What I did:** Required `destination_recovered_at` separate from `resolved` (only auto-resolving once zero unrecovered deliveries remain), backfilled failures #1–2 when failure #3 opens an outage, and switched fencing to a startup UUID + `(id, locked_by, attempt_count)`.

## Caught While Testing the Live UI (for "AI Was Wrong" & PRODUCT.md)
- **What broke:** When I actually ran the app and triggered fake Stripe failures, `Analytics Service` showed `Disabled` in the top bar (the integration tests had left it disabled and `npm run seed` didn't re-enable it), so no events were fanning out to it—yet the bottom Simulator Dock still lit up `Analytics Service: Healthy` because it only checked `mock_mode`, not `enabled`.
- **Other stuff I caught on the first UI pass:**
  - Every click on `Send Stripe` sent the exact same `ORD-10400` / `riya@copperline.store` / `$29.00`, so 4 failed payments showed up as `1 customer affected`.
  - In the Event Inspector, the `Raw Headers` button wrapped awkwardly onto a second row by itself under `Replay Event` and `Copy Raw JSON`.
  - `npm install` flagged `next@15.1.6` for a security CVE that could block Vercel deploys later.
- **How I fixed it:** Had the agent update `seed.ts` to re-enable both default destinations, make the simulator dock respect `enabled`, vary simulator payloads (emails, order IDs, amounts, larger JSON), move `Payload | Headers` into the JSON viewer header, and bump Next.js to a patched 15.x version.

## A Prompt That Failed and How I Rewrote It
- **What went wrong:** After testing the Events page at phone width (~390px), the table clipped sideways and the Simulator Dock covered the bottom third of the screen. I asked the agent to make it responsive and collapse the dock on mobile without isolating desktop layout or SSR hydration state. After that pass, clicking `Send Stripe` stopped responding even on desktop (likely a hydration mismatch in `SimulatorDock` or `next build` overwriting `.next` while `dev:web` was still running).
- **How I fixed it:** Reverted the broken pass, stopped the running Next.js dev server so `.next` wouldn't clash, and rewrote the prompt with strict boundaries: keep the desktop table untouched inside `hidden md:block`, render a separate `md:hidden` stacked card list for mobile, leave all simulator button handlers untouched, and collapse the dock via a mount-only `useEffect` check (`window.innerWidth < 768`) instead of reading `window` during initial state.

## Decisions Made Against AI / Typical Defaults
- **Postgres-only queue instead of adding Redis:** Kept the backend to a single operational dependency using PostgreSQL `FOR UPDATE SKIP LOCKED` for durable retries and per-destination concurrency isolation rather than introducing Redis/BullMQ.
- **No decorative UI chrome:** Explicitly barred static status badges, fake latency numbers, and vanity KPI cards in `AGENTS.md` so every pill, counter, and control on screen is backed by live database state.