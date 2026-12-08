# LEADer API quick reference

Use dedicated MCP tools first. The generic `leader_api` takes method, path, optional query and JSON body. It is for authenticated workspace operations, not account credentials or cron. Do not guess required fields; inspect the repository API contract or ask if unclear.

- GET /api/dashboard, /api/ops/overview, /api/operations, /api/nav/counts: daily state and health.
- GET /api/ops/candidates: status, lane, missionId, q, minScore, workspace, sort, limit, offset. GET /api/ops/candidates/:id: evidence.
- GET/POST /api/discovery/candidates/reset: preview/confirmed owner-only permanent reset of candidate history and feedback, with a separate explicit linked-deal deletion choice.
- GET/POST/PATCH /api/discovery/runs, GET /api/discovery/runs/:id; GET/POST /api/discovery/lanes; PATCH /api/discovery/candidates/:id; POST /api/discovery/candidates/bulk.
- GET/POST /api/deals and GET/PATCH/DELETE /api/deals/:id; /api/deals/:id/contacted; /api/deals/workflow-actions. Do not mark contacted unless actual contact is verified.
- /api/accounts, /api/people, /api/touchpoints, /api/tasks, /api/conversion-assets (and versions): CRM. GET /api/tasks accepts dealId and status; PATCH /api/tasks uses an id and permitted patch.
- /api/sources, /api/opportunities, /api/lists, /api/watchlist, /api/saved-searches: source and pipeline management.
- /api/workflows/run, /api/workflows/presets, /api/workflows/preview: workflow configuration and runs.
- /api/settings, /api/usage, /api/calibration, /api/alerts: masked config, accounting, scoring and alerts.
- /api/discover/search, /api/discover/save, /api/discover/save-source, /api/discover/feedback, /api/discover/import, /api/import/leads, /api/import/community, /api/export: source and import/export workflows.
- POST /api/ai: AI drafts; /api/agent, /api/score, /api/embeddings/backfill: configured AI operations.

See the authoritative [API contracts](https://github.com/Flyvendedk799/LEADer/blob/main/docs/API.md) and route validators in the repository for exact supported methods and payloads.
