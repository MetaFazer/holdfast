# AI Workflow Notes

## Tools & Models Used
- Antigravity (coding) + Gemini (planning/review)

## Rules File Used
- `AGENTS.md` in repo root — locked down Postgres `SKIP LOCKED` invariants, no-Redis scope, and Swiss light-mode design tokens before writing any code.

## A Time the AI Was Wrong, How I Noticed, and What I Did
- **Context:** During Prompt 1 (architecture review), the AI proposed marking an active outage as `resolved` immediately upon the next `2xx` response, only attaching `outage_id` starting from the 3rd consecutive failure, and using `hostname + pid` as the worker fencing token.
- **What I caught:** A single `200 OK` after recovery would silently resolve an outage while earlier dead-lettered payments were still unrecovered; failures #1 and #2 would be excluded from the outage blast radius; and container PIDs are almost always `1`.
- **What I did:** Required `destination_recovered_at` separate from `resolved` (only auto-resolving once zero unrecovered deliveries remain), backfilled failures #1–2 when failure #3 opens an outage, and switched fencing to a startup UUID + `(id, locked_by, attempt_count)`.