# Arrear 2.0: Architecture Decisions

Decisions made at the start of Week 2. Each entry records what was decided, why, and what it
commits us to. Background and findings: `docs/architecture.md`. If a decision changes later,
add a new entry that supersedes the old one. Don't edit history.

| # | Decision | Date |
|---|---|---|
| D1 | node-pg-migrate for migrations | 2026-12-04 |
| D2 | Rename `flagged_items` → `findings` | 2026-12-04 |
| D3 | Revenue-only columns move to `revenue_finding_details` | 2026-12-04 |
| D4 | One `reviews` table; `audit_events` is the single timeline | 2026-12-04 |
| D5 | FastAPI service writes clinical data directly | 2026-12-04 |
| D6 | All sources (incl. CSV) go through a Python `SourceAdapter` | 2026-12-04 |
| D7 | Rules are SQL with a fixed output contract | 2026-12-04 |
| D8 | Four per-org roles; no self-approval | 2026-12-04 |
| D9 | Fix preview/CSRF holes now, before schema work | 2026-12-04 |
| D10 | Vitest + Supertest + real Postgres; pytest for Python | 2026-12-04 |
| D11 | `recovery_summary` becomes a view derived from findings | 2026-12-04 |
| D12 | Delete the duplicate screenshots zip | 2026-12-04 |
| D13 | Organization data: composite keys and a transitional trigger; the sandbox refuses mixed-organization data until reads are scoped | 2026-12-15 |
| D14 | Every model function takes a Scope; another organization's id is a 404 | 2026-12-16 |
| D15 | The API names rows by a random public id; integer ids never leave the server | 2026-12-17 |

---

## D1: Migration tool: node-pg-migrate

**Decision.** Use node-pg-migrate with SQL migrations. Migration `001_baseline` is today's
`db/schema.sql`, unchanged. Existing databases (local, Neon) are marked as already at 001.

**Why.** `CREATE TABLE IF NOT EXISTS` can't alter tables, and 2.0 adds columns to every
existing table. node-pg-migrate uses the `pg` driver we already have, so models stay plain SQL.
Knex would bring a second query style.

**Consequences.** `db/schema.sql` is frozen after 001. Every schema change from then on is a
new migration. Seed and test setup run migrations first.

**Implemented 2026-12-05 (PR #4).** `schema.sql` was moved (not copied) to
`db/migrations/001_baseline.sql`, so there is one source of truth. Because every statement
uses `IF NOT EXISTS`, existing databases adopt 001 by simply running it; `--fake` isn't
needed. The baseline's Down section refuses to run. Render applies migrations in its start
command. Files are numbered (`002_...`), not timestamped.

## D2: `flagged_items` → `findings`

**Decision.** Rename the table with `ALTER TABLE ... RENAME` (keeps data). Add `module`
(`revenue` | `care_gap`), `organization_id`, `dataset_id`, and `rule_version_id`
(FK → `rule_versions.id`). Child tables' `flagged_item_id` columns become `finding_id`.

**Why.** The table will hold care gaps as well as revenue opportunities. The AI Analyst gets
table names as schema context, and clear names produce better SQL. The rename is cheapest now,
while about three server files reference it.

**Consequences.** API/UI may keep the "Flagged items" label for the revenue worklist.
`rule_version_id` replaces the int `rule_version` and the text `rule_set_version`.

## D3: Revenue-only columns → `revenue_finding_details`

**Decision.** The HCC/RAF/coding/value-estimate columns move to a 1:1 table keyed by
`finding_id`.

**Why.** Typed columns can be constrained (CHECK) and allowlisted column-by-column for the AI
Analyst. A JSONB blob can't. Leaving them on `findings` would give every care-gap row about 14
NULL columns.

**Consequences.** Care-gap-specific details, if needed later, get their own 1:1 table.

## D4: Unified reviews; single audit timeline

**Decision.**
- One `reviews` table replaces `rule_reviews` and `review_log`. It has nullable `rule_id`
  and `finding_id` FKs with `CHECK (num_nonnulls(rule_id, finding_id) = 1)`, plus
  `reviewer_user_id` and `organization_id`.
- `audit_events` becomes the single append-only log for everything (logins, imports, rule
  edits, reviews, AI queries): `entity_type`, `entity_id`, `actor_user_id`,
  `organization_id`, `event_type`, `details`. `flagged_item_id NOT NULL` goes away.
- Every review writes its audit event **in the same transaction**. The timeline UI reads
  only `audit_events`.
- `internal_notes` stays separate (discussion, not decisions).

**Why.** Real FKs on `reviews` let the database guarantee a review points at something that
exists. Audit rows must outlive what they describe, so `audit_events` deliberately uses
generic references without FKs. The two existing timeline merges (JS in `flaggedItem.getById`,
SQL in `getGlobalAuditLog`) collapse into one query.

**Consequences.** Append-only is enforced by the app having no UPDATE/DELETE path. A later
hardening step can revoke UPDATE/DELETE on `audit_events` from the app role.

## D5: Python ↔ Express: FastAPI; Python writes clinical data

**Decision.** Python services run as FastAPI, called by Express over HTTP. For ingestion:
1. Express checks permissions and creates the `import_jobs` row.
2. Express calls Python with `import_job_id`, `dataset_id`, `organization_id`.
3. Python parses, validates and writes normalized rows **in one transaction**, using an
   ingest-only DB role (INSERT on clinical tables only), and returns counts and errors.
4. Express updates the job and writes the audit event.

The Python service accepts only requests carrying a shared-secret header from Express and
never decides permissions itself.

**Why.** Ingestion is bulk work: a few hundred Synthea patients means tens of thousands of
observations. Python can batch the inserts, and the FHIR-to-table mapping lives in one
language. The AI Analyst needs a Python DB connection anyway (read-only role).

**Consequences.** Two DB roles beyond the app role: `arrear_ingest` and `arrear_readonly`.
On Render's free tier the Python service is a second public web service protected by the
shared secret (private services aren't free).

## D6: Source adapters, CSV included, live in Python

**Decision.** Every source implements one Python `SourceAdapter` that yields normalized
records plus validation issues: Synthea FHIR first, CSV second, Clarity/FHIR API someday.
Dedup, the quality report and inserts are shared code after the adapter. Express only accepts
uploads (type and size limits) and hands the file to Python.

**Why.** One validation and quality-report pipeline instead of one per language. A Clarity
adapter can be added later without touching the normalized layer.

## D7: Rules are SQL with a fixed output contract

**Decision.** Care-gap and revenue rules are SQL that must return, per row: `patient_id`,
evidence references (source table + id), and the applicable period. Rules may read only
allowlisted normalized tables, and run under the read-only role with a statement timeout.
A rule runner, not the rule, writes `findings` and evidence links, inside a transaction,
stamping `rule_version_id`.

**Why.** It reuses the 1.0 editor → preview → review → immutable version flow, which is the
product's differentiator. The SQL sandbox (parser, allowlist, read-only role, timeout) is
needed for the AI Analyst anyway, so it's built once.

**Consequences.** Every rule ships with fixture tests: load tiny synthetic patients, run,
assert exactly who is flagged and which evidence is linked. Rules can no longer read app
tables (`findings`, `users`, ...), so the circular 1.0 seed rules get rewritten.

## D8: Roles: owner / analyst / reviewer / viewer, per organization

**Decision.** Roles live on `organization_memberships.role`, not `users.role`. Backend
middleware checks role **and** organization on every route. Nobody can approve a rule they
authored (separation of duties).

**Why.** Adding roles later means re-auditing every route. Today it's a CHECK constraint and
middleware arrays. The README already promises a second reviewer, and now the code enforces it.

**Implemented, part 1, 2026-12-13 (`feature/organization-schema`).**
- **Migration 003** adds `organizations` and `organization_memberships`. It creates the
  `demo` organization and gives every existing user a membership there with their old role.
- **Login** opens the user's oldest active membership in an active organization; switching
  organizations comes later. A user with none gets the same generic 401 as a wrong password.
- **`requireAuth`** (which `/api/auth/me` also goes through) re-checks the user, the membership
  and the organization on every request.
- **`requireRole`** reads `req.membership.role`.
- **Roles.** The membership role CHECK allows only `owner` and `analyst` for now. `reviewer`
  and `viewer` will be added together with their per-route permissions, so the database can't
  hold a role that every route would treat like an analyst.
- **`users.role`** is kept, deprecated and unread, so the previous build keeps working during
  a deploy and after a code rollback. Before a code rollback, demotions and lockouts made
  through memberships must be copied onto `users` (DEPLOY.md). A later migration drops it.
- **Rollback.** 003's Down refuses to run if rolling back would let back in someone the new
  model keeps out.
- **Sandbox.** The sandbox guard now refuses any readable table outside an allowlist, instead
  of checking three named auth tables.
- **Next:** `organization_id` on the data tables (part 2: D13) and org-scoped queries (part 3: D14).

## D9: Fix preview and CSRF holes now

**Decision.** Before the 2.0 schema work, ship small, tested PRs that:
- add a statement timeout to rule preview;
- run preview under a read-only role that can't see auth tables (`users`,
  `login_attempts`, `session`);
- require a custom request header on every state-changing route (CSRF).

**Why.** The demo is publicly deployed, and any logged-in account can currently read password
hashes through preview. These fixes are also a first, small version of the D7 sandbox.

**Consequences.** DB roles are created out-of-band (passwords never committed). Grants go in
migrations. The password-less NOLOGIN group role `arrear_readonly` and its grants are created
by migration; only LOGIN roles (with passwords) are created out of band. (Otherwise every
fresh database would fail to migrate, and on Render a failed migration means the app doesn't
start.)

**Implemented 2026-12-06 (preview half, `fix/rule-preview-sandbox`).** Migration 002 creates
`arrear_readonly` (SELECT on `flagged_items` and `programs` only) and `sandbox_fetch_json`.
`server/services/sqlSandbox.js` runs preview SQL as a separate login role in a READ ONLY
transaction with a 5 s `statement_timeout`, through a cursor capped at 50 rows / 1 MB inside
Postgres, limits every server message to 2 MB on the wire (an oversized error message could
otherwise crash Node), and destroys the connection afterwards. We chose a separate LOGIN role over
`SET ROLE` on the app connection (escapable with `set_config('role','none',true)`, which we
verified leaks password hashes) and over a SECURITY DEFINER wrapper (fails open if misused).
Per-user preview limits followed on 2026-12-07 (20 per minute, one running at a time).

**Implemented 2026-12-07 (CSRF half, `fix/csrf-header`).** Every POST/PUT/PATCH/DELETE must
carry `X-Arrear-CSRF: 1` or gets 403 (`server/middleware/requireCsrfHeader.js`, mounted
before every route, so login and logout are covered and new routes are covered
automatically). An HTML form can't set a custom header, and cross-site JavaScript that tries
triggers a CORS preflight the API only approves for `ALLOWED_ORIGIN`. We chose a header over a
per-session CSRF token (extra state, no extra protection for a JSON-only API behind a
preflight) and left `Origin` checking for later. It depends on CORS never allowing a wildcard
or reflected origin, and on GET routes never changing data.

## D10: Testing: Vitest + Supertest + real Postgres; pytest

**Decision.** Vitest for server and client, Supertest for API routes, and a dedicated
`arrear_test` database migrated fresh. No DB mocks for anything that runs SQL. pytest for
Python services. GitHub Actions runs both, with a Postgres service container.

**Why.** Rules, ingestion and permissions are all SQL-shaped, and mocking the database would
test nothing that matters. The client already uses Vite, so Vitest shares its config.

## D11: `recovery_summary` → derived view

**Decision.** Replace the seeded table with a view computed from `findings` +
`revenue_finding_details` + `reviews`. The UI labels figures as **estimated** until a
confirmed-amount field exists.

**Why.** Spec C3: never present hypothetical recovered revenue as actual revenue. Today's
numbers don't trace to any finding.

## D12: Remove `Healthcare revenue recovery tool.zip`

**Decision.** Delete it. It contains exactly the four PNGs already in `export/`, and it stays
available in git history and the `v1.0-prototype` tag.

**Implemented 2026-12-07 (`chore/remove-zip`).** Verified first that all four PNGs match
`export/` byte for byte (SHA-256). `*.zip` is now in `.gitignore`. History was deliberately not
rewritten: the 2.6 MB stays in old commits, which keeps the tag and every commit id intact.

## D13: Organization data: composite keys, a transitional trigger, and an interim sandbox rule

**Decision.**
- **Migration 004** adds `organization_id INTEGER NOT NULL REFERENCES organizations(id)`, with
  **no default**, to `programs`, `rules`, `rule_versions`, `flagged_items`, `criteria_checklist`,
  `internal_notes`, `rule_set_changes` and `audit_events`. Existing rows are backfilled into
  `demo`.
- **Composite foreign keys.** Every parent link includes the organization, for example
  `rules (program_id, organization_id) → programs (id, organization_id)`. The database itself
  refuses a child row whose parent belongs to another organization, whatever the code does.
  The parents carry `UNIQUE (id, organization_id)` as the key target.
- **No column (yet)** on `rule_reviews`, `review_log` or `recovery_summary`. D4 replaces the
  first two with one `reviews` table that has its own `organization_id`, and D11 replaces
  `recovery_summary` with a view. Until then they are reached through their parent's id (rule,
  flagged item, program), and the scoped-reads PR must scope them through that parent.
- **Writes take the organization from the session** (`req.membership.organizationId`), never
  from the request body. `POST /api/rules` creates the rule only if the program is in the
  caller's organization (400 `Program not found` otherwise, the same answer as a missing
  program).
- **A transitional trigger.** `fill_legacy_organization_id()` runs BEFORE INSERT on the eight
  tables. It fills in `demo` only for an insert that leaves `organization_id` out, and only
  while `demo` is the only organization. Otherwise the insert fails like a NOT NULL violation.
  A later contract migration drops it.
- **Interim sandbox rule.** Rule preview SQL is not scoped by organization yet. So
  `sqlSandbox.run()` now requires the caller's `organizationId`. It refuses (503) unless every
  row of every allowlisted table (`flagged_items`, `programs`) belongs to that organization, or
  the table is empty. The check and the analyst's query run in one
  `REPEATABLE READ READ ONLY` transaction, so the query sees exactly the rows the check saw.

**Why.**
- *Trigger, not a DEFAULT.* Render runs migrations while the previous build is still serving,
  and that build (and a code rollback) inserts without `organization_id`. A DEFAULT would keep
  those inserts working, but it would also quietly put every future row that forgot its
  organization into `demo`, forever, even after a second organization exists. The trigger keeps
  the old build working only while guessing is safe (one organization). After that, a missing
  organization is an error, not a wrong answer. The cost is one more object for the contract
  migration to drop.
- *Composite keys, not only application checks.* An application check has to be remembered
  on every insert path, including ones not written yet (the rule runner, ingestion). The key
  can't be forgotten. The cost is a redundant unique index on three small parent tables.
- *Refuse mixed data rather than filter it.* Filtering untrusted SQL needs a mechanism the SQL
  can't switch off, such as row-level security keyed on something `set_config` can't forge,
  per-organization views, or per-organization schemas. That design deserves its own PR and
  tests. Refusing is simple, fails closed, and is exactly right while the database holds one
  organization's data, which is every deployment today.

**Known residual (accepted for now).** Postgres statistics are not covered by the check.
`pg_stats` (most common values and histogram bounds of columns the sandbox can read) and
`pg_class.reltuples` (approximate row counts) describe the whole table. While another
organization's rows exist, the sandbox refuses to run, so they can't be read. But after those
rows are deleted, the statistics still describe them: until the table is analyzed again, and,
if the table is left empty, even after that (ANALYZE of an empty table keeps the old
statistics). Runbook (DEPLOY.md, "Upgrading to migration 004"): `ANALYZE programs,
flagged_items;`, plus `pg_clear_relation_stats` / `pg_clear_attribute_stats` (Postgres 18) for a
table left empty. The real fix arrives with scoped sandbox SQL.

**Rollback.** 004's Down refuses while any organization other than `demo` exists, even one with
no data yet. `organization_id` is the only record of which rows belong to whom, so dropping it
would merge their data with `demo`'s.

**Implemented 2026-12-15 (`feature/org-data-schema`).** Reads were scoped in the next PR (D14).
The interim sandbox rule above still stands: scoping the app's own queries does nothing for
analyst SQL.

## D14: Every model function takes a Scope; another organization's id is a 404

**Decision.**
- **A Scope, not a number.** Every exported function in `server/models/` (except `user` and
  `membership`, which run before there is a session organization) takes a Scope as its first
  argument. `scopeOf(req)` makes one from `req.membership.organizationId`. `scopeFor(id)` is for
  code with no request (tests, and later the rule runner and ingestion). Models get the id with
  `organizationIdOf(scope)`, which throws for anything that isn't a Scope made by
  `server/models/scope.js`, including a look-alike `{ organizationId: 2 }`.
- **Every query names the organization.** Reads, aggregates, the "item 3 of 40" position, the
  audit feed (all three parts) and every update by id carry `organization_id = $n`. The child
  queries behind a flagged item or a rule name it too, even though the parent was already
  checked, so no query is safe only because another one ran first.
- **Tables without the column go through their parent.** `recovery_summary`, `review_log` and
  `rule_reviews` have no `organization_id` yet (D13). Reads join to the program, flagged item or
  rule and filter on its organization. Inserts are `INSERT … SELECT FROM parent WHERE id = $1 AND
  organization_id = $2`, which inserts nothing for another organization's parent.
- **Another organization's id answers exactly like a missing one:** the same status and the
  same body (404 for ids in the URL, 400 `Program not found` for `programId` in a body). A
  malformed id (`abc`, `0`, `01`, past int4) answers the same 404 instead of reaching Postgres.
- **List filters are validated** (400 for a bad value). Numbers must be numbers in range, and
  `pageSize` is capped at 100. `status`, `sort` and `order` must be one of their known values.
  `program` and `assignee` are free text, matched exactly. Every filter must be a single value
  (an array or object from the query string is a 400).

**Why.**
- *Scope object.* A plain number is easy to pass by mistake (a rule id, a user id,
  `req.params.id`), and the query would quietly run against another organization. The Scope
  makes that mistake throw. The cost is one small module and one extra argument everywhere.
- *404, not 403.* A 403 would confirm that the id exists in some other organization.
- *Scope the updates too, not only the lookup before them.* The controller's lookup already
  answers 404, but a later route might skip it. With the filter in the UPDATE itself, a skipped
  lookup means "nothing updated", never "another organization's row updated".

**Tests.** `test/server/orgScopedReads.test.js` seeds two organizations with the same shape of
data and checks exact values for every list and summary, plus an identical 404 (and no change to
any table) for every route that takes an id. A meta-test lists the routes Express has registered
and fails if one has no case, so a new route can't skip this. Every model function is checked
to refuse a missing Scope.

**Not covered.**
- Analyst SQL in rule preview: the D13 interim rule still applies.
- `users`, `organization_memberships` and `login_attempts` are read only by auth code, by user
  id or email.
- **Ids are global (accepted for now).** Every table takes its ids from one sequence shared by
  all organizations, and the API returns them. So the gaps in an organization's own ids show
  roughly how many rows other organizations created in between (never what is in them), and an
  id that is missing from an organization's own range almost certainly exists elsewhere, which
  weakens the 404-not-403 reasoning above. The fix is non-sequential public ids (a new
  migration), worth doing before a second real organization is onboarded. *(Fixed 2026-12-17,
  D15.)*
- The item page's previous/next arrows step to id − 1 and id + 1 and compare the id with
  `totalCount` (client, `ItemDetailPage.jsx`). That only works while one organization's ids are
  1..N. With a second organization the arrows would skip or land on 404s. The server should
  return the neighbouring ids. *(Fixed 2026-12-17, D15: the server returns `prevId` and
  `nextId`.)*

**Implemented 2026-12-16 (`feature/org-scoped-reads`).**

## D15: The API names rows by a random public id; integer ids never leave the server

**Decision.**
- **A random `public_id` on every row the API returns.** Migration 005 adds
  `public_id UUID NOT NULL DEFAULT gen_random_uuid()`, unique, to `programs`,
  `rule_set_changes`, `rules`, `rule_versions`, `rule_reviews`, `flagged_items`,
  `criteria_checklist`, `internal_notes` and `review_log`. `audit_events` and
  `recovery_summary` don't get one: the API never names one of their rows.
- **Integer ids stay, inside the database.** Every primary key, foreign key, join and the
  composite keys from D13 keep using them. Nothing about the schema's integrity changes.
- **Integer ids never cross the API, in either direction.** Models select explicit columns,
  never `t.*`, with the public ids in place of the integers (`fi.public_id AS id`,
  `p.public_id AS program_id`). Every id a model function takes is a public id: lookups and
  updates match `public_id` plus the organization, and inserts find their parent with
  `INSERT … SELECT … WHERE parent.public_id = $1 AND parent.organization_id = $2`, so even
  `rule_versions` and `internal_notes` (which have their own `organization_id`) insert nothing
  for another organization's parent instead of relying on the foreign key to refuse it.
- **The field names don't change.** `id`, `program_id`, `rule_id`, `flagged_item_id`,
  `programId`, `flaggedItemId` keep their names and now hold UUID strings. `organization_id`
  no longer appears in any of the API's own responses (rule preview's rows are the analyst's
  query results; see "Not covered"), and `/api/auth/me` and login drop the user's and the
  organization's integer ids (the organization keeps its name and slug).
- **One spelling per id.** `parsePublicId` (`server/controllers/params.js`) accepts only the
  canonical `8-4-4-4-12` hex form, in either case, and returns it in lower case. Anything else,
  including an integer id and the other spellings Postgres would accept (braces, no hyphens), is
  the same 404 as a missing row (400 for `programId` in a body or `program_id` in a query).
- **The item page's arrows come from the server.** `GET /api/flagged-items/:id` returns
  `prevId` and `nextId`: the neighbouring items in the organization, oldest first, with the
  internal id breaking ties, the same order as "item 3 of 40".
- **Old numeric links are not redirected.** They answer 404.

**Why.**
- *The leak.* With one sequence for all organizations, the gaps in an organization's own ids
  show how much other organizations are creating, and an id missing from its own range almost
  certainly exists in someone else's (which undercuts the 404-not-403 reasoning in D14).
  Random ids carry no order and no count.
- *A stored UUID, not encrypted integers.* Encrypting ids at the API boundary (Hashids, or a
  block cipher over the integer) needs no migration, but it needs a secret key in every
  environment, rotating that key breaks every link ever made, and a weak scheme can be reversed.
  A stored random UUID needs no secret, never changes, and Postgres checks its format.
- *Version 4, not version 7.* A v7 UUID starts with its creation time, so it sorts well in an
  index, but it tells anyone holding the id when the row was made and in what order. The
  tables are small enough that index locality doesn't matter.
- *Keep the integers.* Making the UUID the primary key would mean rewriting every foreign key
  and the composite keys from D13, for no gain in what the API exposes.
- *Keep the field names.* The client treats ids as opaque strings already, so only three spots
  changed: the arrows, and two places that converted an id with `Number()`. Renaming every field
  to `publicId` would touch every component and every test for nothing.
- *No redirect.* A redirect from `/flagged-items/12` would answer "does 12 exist?", which is
  the enumeration this removes. There are no outside users yet, so no links to keep.

**Tests.** `test/server/publicIds.test.js`:
- **No integer ids anywhere.** A meta-test calls every registered route successfully and
  fails if any `id`, `*_id` or `*Id` field anywhere in a response is not a version 4 UUID (or
  null), or if any organization id appears. A route added without a case fails it, as in D14.
- **Nothing dropped.** For each table with a public id, the response carries every column
  except `organization_id` and `public_id`, its `id` is that row's public id, and each foreign
  id is the public id of the row it points at.
- **The arrows.** Walking `nextId` from the first item visits exactly the organization's
  items, in order, with matching positions, while another organization's items interleave with
  them in both creation time and integer id.

Also: `orgScopedReads.test.js` checks that an organization's own integer ids are a 404 and
that malformed UUIDs are; `migrations.test.js` checks the backfill (distinct v4 ids), inserts
from the previous build, the unique constraint, the rollback, and the lock timeout.

**Not covered.**
- **Rule preview still shows integer ids and `organization_id`.** It returns whatever the
  analyst's SQL selects, and `arrear_readonly` can read every column of `programs` and
  `flagged_items` (a table-level grant, migration 002), so `SELECT id, organization_id FROM
  flagged_items` works. The D13 interim rule limits this to rows the caller's organization
  owns, but that is not the same as revealing nothing about anyone else:
  - the caller's own `organization_id` shows roughly how many organizations were created
    before it;
  - once another organization's rows are deleted (which D13 requires before preview works for
    anyone else), the gaps they left in the shared sequences still show in the caller's ids,
    so the caller can tell how many rows that organization had.
  This is the same kind of residue D13 already accepts for the planner statistics, and it
  predates this decision. The fix belongs with preview's real tenancy (per-organization views
  instead of the interim rule): the views expose `public_id`, not `id` or `organization_id`.
  Narrowing the grant to columns now would also work, but it is a change to `arrear_readonly`
  (a security change, CLAUDE.md) and would break rule SQL that joins on `id`, so it waits for
  the views. The meta-test in `publicIds.test.js` exempts this route for that reason.
- **Users and organizations** have no public id. The API no longer returns their integer ids,
  and nothing in it takes one. A future route that names a user or an organization (inviting a
  member, switching organization) should add one first.
- **Creation time** is still visible (`created_at` and friends), as it was before. Only the
  count and order hidden in the ids are gone.

**Implemented 2026-12-17 (`feature/public-ids`).**

