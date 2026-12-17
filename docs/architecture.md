# Arrear Architecture: Week 1 Audit (1.0 baseline)

| | |
|---|---|
| **Audited state** | `v1.0-prototype` tag (commit `47338f3`) |
| **Date** | 2026-12-03 |
| **Scope** | Read-only review of `server/`, `client/`, `db/`, deploy config. No application code was changed. |
| **Purpose** | Main input for the Week 2 architecture decisions (see roadmap, Phase 1b and Phase 2). |

---

## 1. Summary

Arrear 1.0 is a small, clean, well-commented codebase: about 1,600 lines of server JS,
1,900 lines of React, and one SQL schema file. The layering (routes → controllers →
models/services) is consistent, and the session auth is better than most prototypes.
It already has session regeneration, bcrypt, rate limiting, actors taken from the
session, and Secure/SameSite cookies in production.

The three most important findings for 2.0:

1. **There is no detection engine.** Rules are SQL text that can only be *previewed*.
   Nothing runs a rule and writes findings. Every `flagged_items` row comes from
   `db/seed.js`, and the seeded rules query `flagged_items` itself, so they are
   circular. Patient and Revenue Intelligence both need a real rule runner, so it
   has to be built rather than extended.
2. **The rule preview endpoint gives any logged-in user read access to the whole app
   database,** including `users.password_hash`, `login_attempts` and `session`. It
   uses the app's write-capable connection pool with no statement timeout. The
   keyword filter does not prevent this. See §6.1.
   *(Fixed 2026-12-06 by the preview sandbox; see §6.1.)*
3. **The data model is single-tenant and revenue-specific.** No table has
   `organization_id`. `flagged_items` mixes generic finding fields with HCC/RAF-only
   columns. Actors are stored as free-text names, not user ids.

---

## 2. Feature inventory (what works today)

| Area | What works | Where |
|---|---|---|
| **Auth** | Email/password login, bcrypt (cost 12), Postgres-backed sessions, session regeneration on login, logout, `/me`. No public signup: accounts are created via CLI. Deactivated users are locked out on their next request. | `server/controllers/authController.js`, `server/middleware/requireAuth.js`, `db/createUser.js` |
| **Rate limiting** | 5 login attempts / 15 min per IP+email. Every attempt logged to `login_attempts`. | `server/middleware/loginRateLimiter.js` |
| **Roles** | `owner` and `analyst`. Only rule approval is role-gated (owner). | `server/middleware/requireRole.js`, `server/routes/rules.js:15` |
| **Overview dashboard** | Recovered-this-quarter, % vs prior quarter, open/awaiting counts, 12-month trend, by-program breakdown, oldest unworked flags. | `server/models/program.js:114`, `client/src/pages/OverviewPage.jsx` |
| **Flagged items worklist** | Filter by program/status/assignee/min value/age/deadline, sort, paginate, bulk approve/reject. | `server/models/flaggedItem.js:14`, `client/src/pages/FlaggedItemsPage.jsx` |
| **Item detail** | Criteria checklist (evidence), "why flagged" narrative, value-estimate breakdown, proposed coding change, merged audit trail, internal notes, disposition bar. | `server/models/flaggedItem.js:118`, `client/src/pages/ItemDetailPage.jsx` |
| **Review of items** | `POST /flagged-items/:id/review` logs the action to `review_log` and moves status if the action is a status. Reviewer comes from the session. | `server/controllers/flaggedItemsController.js:34` |
| **Internal notes** | Append-only notes per item. Author comes from the session. | `server/models/internalNote.js` |
| **Global audit log** | Union of `audit_events` + `review_log` + `internal_notes`, newest first. | `server/models/flaggedItem.js:203` |
| **Programs** | List, create (starts `paused`), toggle status, edit detection settings. The settings are stored but nothing reads them. | `server/models/program.js` |
| **Rules lifecycle** | `draft → in_review → active/archived`. Edit only in draft/in_review. Approval writes an immutable `rule_versions` row. Changes requested/rejected sends it back to draft, and notes are required. | `server/controllers/rulesController.js` |
| **Rule preview** | Runs the rule SQL (validated, wrapped in `LIMIT 50`) and returns sample rows. | `server/services/rulePreviewService.js` |
| **SQL validation** | Keyword blocklist + single-statement + must start with SELECT/WITH. | `server/services/sqlValidationService.js` |
| **LLM narration** | Builds a prompt from one flagged item and asks Ollama for a 2–4 sentence summary. Not stored. | `server/controllers/reportController.js`, `server/services/ollamaService.js` |
| **Deployment** | Render (API) + Neon (Postgres) + Cloudflare Workers static assets (UI). CORS pinned to one origin. `trust proxy` set correctly. | `render.yaml`, `client/wrangler.jsonc`, `DEPLOY.md` |
| **UI shell** | Responsive layout, collapsible sidebar, design tokens, reusable `ui/` components. | `client/src/components/` |

**Does not exist yet:** a detection/rule runner, scheduling (`detection_run_schedule`
is display text only), any ingestion path, any normalized clinical tables, tests,
migrations, linting, CI.

---

## 3. Data flow

### 3.1 Request path (every screen)

```
 Browser (React, :5173)
   │  component → hook (useFlaggedItems, useRule, ...) → services/api.js
   │  fetch(credentials: 'include'), JSON body
   ▼
 Vite dev proxy  /api → :3000         (prod: VITE_API_URL → Render, CORS 1 origin)
   ▼
 Express  server/server.js
   helmet → cors? → express.json → session (connect-pg-simple, "session" table)
   ├─ /api/health, /api/auth/*           (public)
   └─ requireAuth  (loads req.user from DB on every request)
        ├─ /api/flagged-items   ┐
        ├─ /api/programs        │ routes → controllers → models → pg Pool
        ├─ /api/rules  (+ requireRole('owner') on /:id/review)
        ├─ /api/reports ──────────────► ollamaService ──► Ollama :11434
        ├─ /api/summary         │
        └─ /api/audit-log       ┘
   ▼
 PostgreSQL (single DB, single pool, one role with full read/write)
```

*(2026-12-13, D8: `GET /api/auth/me` now goes through `requireAuth`, which loads
`req.user`, `req.membership` and `req.organization` on every request. It destroys the
session with a 401 if any of them is inactive or the session has no `organizationId`.
Login and logout stay public.)*

### 3.2 Domain lifecycle (how a finding moves today)

```
 db/seed.js (synthetic)                  Rules UI
     │ INSERT                               │ create/edit SQL (draft)
     ▼                                      ▼
 flagged_items ◄── criteria_checklist   rules ──preview──► sqlValidation ──► pool.query (LIMIT 50)
     │             audit_events            │ submit-for-review (validate)
     │                                      ▼
     │                                  in_review ──owner approves──► rule_versions (immutable)
     │                                      │                          rules.status = active
     │                                      ▼
     │                                  (nothing runs active rules: no link back to flagged_items)
     ▼
 Worklist → Detail → review (POST /review)
     │ review_log row (reviewer = req.user.full_name)
     │ flagged_items.status ∈ new | reviewed | submitted | rejected
     ▼
 Overview: live counts from flagged_items + recovery_summary (seeded separately, not derived)
```

The gap in the middle, where active rules never produce `flagged_items`, is the core
thing 2.0 has to build.

---

## 4. Current database schema

All tables use `SERIAL` ids and `TIMESTAMP` (no time zone). Schema is applied by hand
from `db/schema.sql` (`CREATE TABLE IF NOT EXISTS`, no migrations).

| Table | Purpose | Key columns / notes |
|---|---|---|
| `users` | App accounts | `email` unique, `password_hash`, `role` CHECK `owner`/`analyst`, `is_active` |
| `login_attempts` | Auth audit | `email`, `success`, `ip_address`. Written but never read. |
| `session` | Session store | Auto-created by connect-pg-simple |
| `programs` | Incentive programs (MIPS, HCC) | `rules_version` (text), plus detection settings columns |
| `rule_set_changes` | Program-level changelog | `program_id`, `version` text. Overlaps with `rule_versions`. |
| `rules` | Draft/working SQL | `program_id`, `sql_query`, `version` int, `status`, `created_by` **text** |
| `rule_versions` | Immutable finalized SQL | `rule_id`, `version` int, `finalized_by` **text**. No `UNIQUE(rule_id, version)`. |
| `rule_reviews` | Review actions on rules | `rule_id`, `reviewer` **text**, `action` CHECK |
| `flagged_items` | Findings (revenue) | `patient_ref` text, `program_id`, `status`, `rule_id`, `rule_version` int (**not** an FK to `rule_versions.id`), `rule_set_version` text, `sources` JSONB, ~12 HCC/RAF/coding columns, `assignee` **text** |
| `criteria_checklist` | Evidence rows per finding | `flagged_item_id`, `criterion`, `evidence_found`, `source_label` (free text, not linked to source records) |
| `audit_events` | System events per finding | `flagged_item_id` **NOT NULL**, so it can't record non-item events (login, rule edits, settings) |
| `internal_notes` | Comments per finding | `author` text |
| `review_log` | Review actions per finding | `reviewer` text, `action` free text (no CHECK) |
| `recovery_summary` | Monthly rollup per program | Seeded independently of `flagged_items` |

*(2026-12-13, migration 003: `organizations` and `organization_memberships` exist, and
`users.role` is deprecated in favour of `organization_memberships.role`. See D8.)*

*(2026-12-15, migration 004: `programs`, `rules`, `rule_versions`, `flagged_items`,
`criteria_checklist`, `internal_notes`, `rule_set_changes` and `audit_events` carry
`organization_id NOT NULL`, with composite foreign keys so a child can't belong to a different
organization than its parent. See D13. Since 2026-12-16 every model query is scoped by it; see
D14.)*

**Missing compared with the spec (§8):** `data_sources`, `datasets`, `import_jobs`, `patients`, `encounters`, `conditions`,
`observations`, `procedures`, `medications`, `claims`, and evidence links to source records.

---

## 5. Reuse vs. refactor

### 5.1 Reuse as-is (or nearly)

| Component | Why it's worth keeping |
|---|---|
| Session auth stack (`config/session.js`, `authController`, `requireAuth`, `authService`, `loginRateLimiter`) | Sound design: regeneration, generic errors, DB re-check per request, fail-fast on missing secret. Needs org context added, not a rewrite. |
| `requireRole` middleware | Fine pattern. Extend it to the 4 spec roles and make it org-aware. |
| Layering: routes → controllers → models/services | Consistent. New modules should follow it. |
| Rule lifecycle (`rulesController` + `rule_versions` immutability) | This is the "versioned rules + human approval" core of the product. Generalize it to care-gap rules too. |
| Review + notes + merged audit trail UX | Maps directly onto spec C4/C5 and B3. |
| `client/src/services/api.js` single fetch module, hooks-per-resource pattern | Good boundary. New modules add functions and hooks the same way. |
| `client/src/components/ui/*` (DataTable, Badge, StatCard, Card, Pagination, BulkActionBar, Toggle) and `tokens.css` | Analytics Studio and the worklists can reuse these directly. |
| `ollamaService.js` | Fine for narration. The AI Analyst will live in Python, but this stays for item reports. |
| Deploy setup (Render/Neon/Cloudflare, CORS, trust proxy) | Works. Revisit only when the Python service is added. |
| `wrapWithHardLimit` subquery approach | Right idea (cap outside the user's SQL). Keep it as one layer, with a DB-level timeout added. |

### 5.2 Refactor / extend

| Component | Change needed |
|---|---|
| `flagged_items` | Generalize into one `findings` table with a `module` column (`revenue` / `care_gap`), `organization_id`, `dataset_id`, `rule_version_id` FK, and statuses that cover the spec's B3 set. Move HCC/RAF/coding columns into a revenue detail table or JSONB. Rename now or keep the name and add columns? See Q1. |
| `criteria_checklist` | Keep as the human-readable evidence list, and add a link table (finding → source record type + id) so evidence points at real `encounters`/`observations`/`claims` rows. |
| `audit_events`, `review_log`, `internal_notes` | Make `audit_events` the general append-only log (nullable `entity_type` / `entity_id`, `actor_user_id`, `organization_id`). Review decisions can stay in `review_log` or become audit events of a given type (see Q2). Today the merge logic exists twice, in JS (`flaggedItem.getById`) and SQL (`getGlobalAuditLog`), with different labels. |
| `rule_reviews` + `review_log` | Both are "reviewer + action + notes on an entity". A single `reviews` table with `entity_type` would serve rules and findings. |
| `programs.rules_version` + `rule_set_changes` + `flagged_items.rule_set_version` | Duplicate versioning concepts that predate `rules`/`rule_versions`. Drop them in favour of `rule_versions`. |
| Actor columns (`created_by`, `reviewer`, `author`, `assignee`, `finalized_by`) | Store `user_id` FKs. Free-text names can't be joined, and they break if a name changes. |
| `users.role` | Move roles to `organization_memberships.role` (owner/analyst/reviewer/viewer). *(Part 1 done 2026-12-13, migration 003 / D8. Only owner and analyst exist so far; reviewer/viewer and dropping the column come later.)* |
| Rule format | Today a rule is raw SQL over app tables. Care-gap and revenue rules need a defined runner contract: inputs (dataset, org, period), required output columns (patient id, evidence ids), and a runner that writes findings inside a transaction. |
| `recovery_summary` | Derive it from findings + reviews, or clearly label it as an imported reporting table. |
| `sqlValidationService` | Keep it as a fast first-pass UX check. Real enforcement moves to SQLGlot parsing + allowlist + read-only role + `statement_timeout` (see §6.1). |
| `db/schema.sql` | Becomes migration #1 (baseline) in the chosen migration tool. |
| Client hard-coded synthetic names (`constants.js`, `FilterBar.jsx:13`) | Replace with `/api/users` (members of the current org). |

---

## 6. Technical debt and security concerns

Severity is for the **current hosted demo** (synthetic data). Several of these become
critical with real data.

### 6.1 SQL validation and rule preview (highest priority)

`isReadOnlyQuery` is a regex blocklist (`sqlValidationService.js:16-19`). The comments
in the code already say it is not a parser and that preview should use a SELECT-only
role. Both points still stand. Concretely:

| # | Issue | Example | Severity |
|---|---|---|---|
| S1 | **Preview can read any table.** There's no table allowlist, and the preview uses the app pool (`rulePreviewService.js:29`). Any analyst can preview any SQL. | `SELECT email, password_hash FROM users`; `SELECT * FROM login_attempts`; `SELECT * FROM session` | **High** |
| S2 | **No statement timeout.** A long query ties up a pool connection. The free-tier Neon/Render instance is easy to exhaust. | `SELECT pg_sleep(600)`; a cartesian join | **High** |
| S3 | **Side-effecting functions pass validation.** A SELECT can call functions that change state. | `SELECT setval('rules_id_seq', 1)` (future inserts collide); `SELECT pg_terminate_backend(pid) FROM pg_stat_activity` (same-role backends) | Medium–High |
| S4 | **False positives.** Words in comments or strings trip the blocklist, and so does any `;` inside a string literal. | `-- do not count …` is rejected (matches `DO`); `WHERE note LIKE '%;%'` is rejected | Low (UX) |
| S5 | Leading `/* … */` block comments aren't stripped before the SELECT/WITH check. | `/* doc */ SELECT 1` is rejected | Low |

The fix direction is already in the spec: a dedicated read-only role (`GRANT SELECT` on
allowlisted tables/views only), `SET statement_timeout` per query, parser-based
validation (SQLGlot) that checks statement type, tables, columns and functions, plus row
limits and query logging. This applies to rule preview **and** the AI Analyst. Rule
preview should not wait for Week 9.

> **Update 2026-12-06: S1–S3 fixed for rule preview** (`fix/rule-preview-sandbox`, D9).
> Preview now runs through `server/services/sqlSandbox.js`:
>
> 1. A separate LOGIN role (`arrear_sandbox` in production) whose only privileges come from the
>    group role `arrear_readonly` (migration 002): SELECT on `flagged_items` and `programs`.
>    Auth tables, sequences and file functions are denied by Postgres.
> 2. A guard query that refuses to run if the login is over-privileged. Since 2026-12-13 it
>    refuses if the login can read *any* table, view or foreign table outside the allowlist
>    (`READONLY_TABLES`: `flagged_items`, `programs`), even through a column-level or PUBLIC
>    grant, or holds any privilege on a sequence. Before that it checked only `users`, `session` and `login_attempts`.
> 3. `BEGIN READ ONLY` and `SET LOCAL statement_timeout` (5 s).
> 4. `DECLARE … CURSOR FOR <sql>` over the extended protocol: one statement only, SELECT/VALUES
>    only, and nothing appended after the analyst's text.
> 5. `sandbox_fetch_json` caps rows (50) and bytes (1 MB) inside Postgres. Every other server
>    message (errors that echo a value, notices, setting reports) is limited to 2 MB on the wire
>    (`sqlSandboxGuards.js`). Before that limit, one `SELECT repeat('x', 600000000)::int`
>    crashed the Node process.
> 6. The connection is destroyed after every preview.
>
> `isReadOnlyQuery` stays as a friendly first pass; it is not the boundary.
>
> **Why not the alternatives.** `SET ROLE` on the app connection can be undone from inside the
> query (`set_config('role','none',true)` + `query_to_xml`); we verified that leaks password
> hashes. A SECURITY DEFINER wrapper held against attacks but runs as the app role, so any
> misuse fails open.
>
> **Residual risks, accepted for the demo:**
> - Within the 5 s window, a preview can still burn resources (memory, WAL via
>   `pg_logical_emit_message`) or cancel other previews by the same role. Since 2026-12-07 each
>   user gets at most 20 previews a minute and one running at a time
>   (`middleware/previewLimits.js`, `services/previewSlots.js`). The running slot is held until
>   the database work ends, so aborting and resending can't stack queries. The counts live in
>   memory: they reset on restart and wouldn't be shared across several server instances.
> - Catalog metadata (table and column names) is readable; values are not.
> - No `organization_id` scoping of the SQL itself. Since 2026-12-15 (D13) `run()` requires the
>   caller's organization and refuses (503) unless every row of `flagged_items` and `programs`
>   belongs to it, checked in the same REPEATABLE READ snapshot the query runs in. Statistics
>   (`pg_stats`, `reltuples`) are not covered; see D13's runbook.
> - The function allowlist, column allowlists and the SQLGlot parser are still Week 9 (D7). S4/S5
>   are unchanged.

### 6.2 Authorization

| # | Issue | Where | Severity |
|---|---|---|---|
| A1 | **Any analyst can archive an active rule.** There's no role check and no status check, and archiving isn't audited. | `routes/rules.js:16`, `rulesController.js:172` | Medium |
| A2 | **No self-approval check.** An owner can author and approve their own rule. The README promises "a second reviewer". | `rulesController.js:119` | Medium |
| A3 | **Programs can be created, activated and reconfigured by any analyst.** No audit trail. | `routes/programs.js` | Medium |
| A4 | **Item review accepts any `action` string and any status transition.** For example `submitted → new`, or `new → submitted` directly (the bulk approve does exactly this, `FlaggedItemsPage.jsx:144`). `requires_second_review` is stored but never enforced. | `flaggedItemsController.js:34` | Medium |
| A5 | No org scoping anywhere. This is expected for 1.0, but every query must change when `organization_id` lands. *(Part 1 done 2026-12-15, migration 004 / D13: `organization_id` on the data tables, composite foreign keys, every insert stamped from the session, and a rule may only be created in the caller's program. Part 2 done 2026-12-16, D14: every model function takes a Scope and every read, aggregate and update by id is filtered by the session organization; another organization's id is a 404. Since 2026-12-17, D15, the API names rows only by a random public id, so ids no longer reveal how much other organizations create.)* | all models | n/a (2.0 work) |

### 6.3 Session / CSRF

| # | Issue | Severity |
|---|---|---|
| C1 | **CSRF on body-less POSTs in production.** Production cookies are `SameSite=None` (`config/session.js:33`). CORS stops another site from *reading* responses, but not from *sending* a simple form POST. Endpoints that need no JSON body still run: `POST /api/rules/:id/archive`, `/:id/submit-for-review`, `/api/auth/logout`, `/api/reports/generate/:id`. JSON endpoints are protected only because `express.json()` ignores form bodies and a JSON content type triggers preflight. That protection is accidental. Fix: require a custom header (e.g. `X-Requested-With`) or a CSRF token on all state-changing routes, or serve UI and API from the same site so cookies can be `SameSite=Lax`. **Fixed 2026-12-07:** every POST/PUT/PATCH/DELETE needs `X-Arrear-CSRF: 1` (`middleware/requireCsrfHeader.js`, mounted before all routes), and CORS allows only that header and `Content-Type` from the one `ALLOWED_ORIGIN`. | Medium |
| C2 | 7-day absolute session, no idle timeout, no "log out everywhere". Fine for a demo, but needs tightening before real users. | Low |
| C3 | `login_attempts` is written but never used (no lockout, no alerting). The rate limit is keyed per IP+email, so a single IP can spray across many accounts. | Low |
| C4 | Logout and login aren't in the audit log. The spec (§6.2) requires them. | Low |

### 6.4 Data integrity / correctness

| # | Issue | Where |
|---|---|---|
| D1 | Multi-step writes aren't transactional. Rule approval does 3 separate queries (review, version, activate), and item review does 2 (log, status). A failure partway leaves inconsistent state. Two concurrent approvals can create duplicate version numbers (no unique constraint). | `rulesController.js:148-163`, `flaggedItemsController.js:49-54` |
| D2 | `flagged_items.rule_version` is an int, not an FK to `rule_versions.id`. You can't prove which exact SQL produced a finding. | `db/schema.sql` |
| D3 | Evidence is free text (`criteria_checklist.source_label`, `sources` JSONB), not links to records. | `db/schema.sql` |
| D4 | Seed rules query `flagged_items` (circular), so preview results "prove" nothing. | `db/seed.js` RULE_DEFS |
| D5 | `npm run seed` TRUNCATEs all app tables, with no guard against running it against the hosted Neon DB. | `db/seed.js:262` |
| D6 | `TIMESTAMP` without time zone everywhere. Use `timestamptz` for new tables. | `db/schema.sql` |
| D7 | `programs.updateSettings` passes body values to SQL unvalidated (types are only caught by DB errors, which return 500). | `models/program.js:91` |

### 6.5 Robustness / performance / hygiene

- **No tests, no linter, no CI.** This is the biggest process gap. The roadmap requires
  tests for rules, ingestion and SQL validation.
- **No migration tool.** `CREATE TABLE IF NOT EXISTS` can't alter existing tables.
- `pageSize` is unbounded on `GET /api/flagged-items`. *(Done 2026-12-16, D14: capped at 100; a larger value is a 400.)*
- Item detail runs a window function over all of the organization's `flagged_items` on every view, just to compute "position N of M" (`flaggedItem.js`, the position query in `getById`). *(Since 2026-12-16, D14, it counts only the session organization's items.)* Its previous/next arrows assume ids 1..N (see D14, "Not covered"). *(Fixed 2026-12-17, D15: the same window returns the neighbouring items' public ids.)*
- The Ollama `fetch` has no timeout, and the 502 response returns `err.message` to the client (`reportController.js:39`). LLM output isn't stored, so there's no record of what text a reviewer saw.
- UI language "Approve & submit" plus a `submitted` status implies claim submission. 2.0 forbids submission, so rename the status (e.g. `approved_for_submission`) to keep the meaning honest.
- Repo weight: `Healthcare revenue recovery tool.zip` (2.6 MB) duplicates `export/*.png`. `Arrear Wireframes.html` is 534 KB. Consider removing the zip. *(Done 2026-12-07, D12: zip removed and `*.zip` ignored. It remains in git history and the `v1.0-prototype` tag.)*
- Dependency advisories. *(2026-12-10, `chore/npm-audit-fix`: the server is at 0 vulnerabilities after lockfile-only updates.)*
  The client still has two groups that need major upgrades, each to be done as its own PR:
  - **`react-router` 6 → 7.** It has 4 advisories, one of them high (a ReDoS in route matching), and React Router 6 gets no patches. Low risk here, because:
    - there's no SSR and there are no redirect loaders;
    - `matchPath` isn't called directly;
    - the post-login `navigate` only uses history state.
  - **`vite` 5 → 6+**, which also brings a fixed `esbuild`. These are dev-server-only issues and aren't in the deployed bundle.

  CI doesn't build or test the client, so each upgrade needs `npm run build` and a manual click-through.
- README describes Epic/Clarity scanning and scheduled rules as if they exist. Update it in Week 11 to describe what actually runs.

### 6.6 What's already good (keep doing this)

Actors are taken from `req.user`, not the request body. Login errors are generic.
Sessions are regenerated on login. The server fails fast on a missing
`SESSION_SECRET`. Sort columns come from an allowlist and every value is parameterized,
so no SQL injection was found in the models. CORS is pinned to one exact origin. Neon
TLS verification stays on. `.env` is gitignored. Comments explain *why*, not *what*.

---

## 7. Open questions for Week 2

> **Resolved 2026-12-04.** All of these are decided in `docs/decisions.md` (D1–D12). Kept here for context.

1. **`flagged_items` → `findings`:** rename the table (cleaner 2.0 vocabulary, but touches every query and the UI) or keep `flagged_items` and add `module`, `organization_id`, `rule_version_id` (smaller diff)? Recommendation: rename in one migration while the codebase is small.
2. **Reviews:** merge `rule_reviews` and `review_log` into one `reviews` table with `entity_type`, or keep two tables with a shared shape? And should notes stay separate from reviews?
3. **Audit log:** make `audit_events` the single append-only log for everything (logins, imports, rule edits, AI queries), with reviews also emitting an event?
4. **Rule format for care gaps:** keep "rule = SQL over normalized tables" (flexible, reuses the review/versioning flow, needs the hardened SQL sandbox) or a structured JSON criteria format interpreted in code (safer and easier to test, less flexible)?
5. **Python ↔ Express:** FastAPI on localhost called over HTTP (roadmap leaning). Does the Python service write normalized rows directly to Postgres, or return them to Express to write? This decides where the transaction and audit boundary sits.
6. **Migration tool:** node-pg-migrate (plain SQL migrations, closest to today) or Knex (adds a query builder too)?
7. **Data-source adapter:** one adapter interface (Synthea FHIR first, Clarity/CSV later) feeding the normalized layer. Agree on the interface before writing the FHIR importer?
8. **Roles:** do owner/analyst/reviewer/viewer map onto the existing two roles (owner = owner, analyst = analyst + reviewer?), or is reviewer a separate seat from day one?
9. **Fix S1–S2 and C1 now** (small, isolated PRs before Week 2 schema work), or fold them into Week 10?
10. **`recovery_summary`:** derive it from findings, or keep it as an "imported reporting rollup" with a label in the UI?
11. **Repo cleanup:** OK to delete the 2.6 MB zip that duplicates `export/`? *(Done 2026-12-07.)*
