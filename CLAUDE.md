# Arrear 2.0

Healthcare intelligence platform built on the Arrear 1.0 revenue-recovery prototype.
Four modules share one data foundation: Analytics Studio, Patient Intelligence,
Revenue Intelligence, AI Analyst.

- Product spec: `docs/product-specification.md`
- Roadmap: `docs/roadmap.md`
- Current architecture, reuse list, tech debt: `docs/architecture.md`
- Architecture decisions (D1–D12), follow these and don't re-decide: `docs/decisions.md`
- 1.0 baseline is tagged `v1.0-prototype`. Return to it if 2.0 work breaks something.

## Stack

- `client/`: React + Vite (CSS modules, all fetches go through `src/services/api.js`)
- `server/`: Node + Express, layered as routes → controllers → models / services
- PostgreSQL, migrations via node-pg-migrate (D1) in `db/migrations/`. `001_baseline` is the 1.0 schema.
- `services/` (planned): Python FastAPI, called by Express over HTTP (D5, D6)
- Ollama, used only for narration, explanations and SQL proposals
- FHIR (Synthea) is the first data source

## Non-negotiables

- Synthetic data only. Never add real patient data, PHI, Epic credentials, or real secrets to the repo.
- Findings come from deterministic rules, never from the LLM.
- Every finding stores its rule version id and links to its evidence records.
- Enforce permissions in the backend. Hiding a button in the UI is not access control.
- Every new table carries `organization_id`, and queries are scoped by it.
- No claim submission. No writes to source clinical data.
- Extend existing tables (`flagged_items`, `rule_reviews`, `review_log`, `audit_events`, ...)
  before creating new ones. Do not duplicate a concept.
- AI Analyst SQL runs under a read-only DB role, with table/column allowlists, a parser
  (SQLGlot), statement timeouts and row limits. Keyword filtering is not a security mechanism.
- Untrusted SQL (rule preview now, the rule runner and AI Analyst later) runs only through
  `server/services/sqlSandbox.js`: sandbox login role, READ ONLY, `SET LOCAL statement_timeout`,
  cursor + row/byte cap, server message size limit, connection destroyed. Never on the app pool. Any GRANT to
  `arrear_readonly` is a security change.
- Every request that changes data needs the `X-Arrear-CSRF: 1` header (`server/middleware/requireCsrfHeader.js`).
  Never add a GET route with side effects, and never loosen CORS to a wildcard or reflected origin.
- Audit logs are append-only. Actors are recorded from the session (`req.user`), never from the request body.

## Working rules

- Plan before coding. Show the plan and wait for approval before changing code.
- Read the relevant `docs/` file before changing a module.
- One feature per branch (`feature/...`, `docs/...`, `fix/...`). Keep changes small.
- Write tests with every feature, especially rules, ingestion and SQL validation.
- When there's a real trade-off, explain it and say why one option is better.
  The project owner is learning, so explain the reasoning, not only the result.
- Never commit `.env`. Never weaken a security check to get a feature working.

## Commands

- `npm install && npm start`: API on :3000 (`server/server.js` listens; the app is built in `server/app.js`) (needs `.env`; see `.env.example`)
- `npm run migrate:up` / `migrate:down` / `migrate:create -- name`: schema changes are always new
  migration files with a working Down section. Never edit an applied migration.
- `npm run seed`: runs migrations, then reseeds synthetic data. This TRUNCATEs app tables, so run it against local DBs only.
- `node db/createUser.js --email ... --password ... --name ... --role owner [--org slug]`: create an account
  and its membership (roles are per organization, D8; `--org` defaults to the only active organization)
- `npm run sandbox:login`: create/reset the local read-only login for rule preview and print the
  `.env` lines (local only; refuses when `DATABASE_URL` is set). Neon's is made by hand (DEPLOY.md).
- `cd client && npm install && npm run dev`: UI on :5173, proxies `/api` to :3000
- `npm test`: server tests (Vitest + Supertest) against a real `arrear_test` DB, rebuilt each run.
  Never mock the DB. Helpers live in `test/helpers/`. CI runs the same suite on every PR.
