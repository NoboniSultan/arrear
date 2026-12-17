-- Migration 005: random public ids
--
-- Why: D15 (docs/decisions.md). Every table numbers its rows from one
-- sequence shared by all organizations. When the API hands those numbers out,
-- the gaps in one organization's own ids show how many rows other
-- organizations created in between. So the API stops using them: every row
-- it returns gets a random public_id, and only that id ever leaves the server.
--
-- The integer ids stay exactly as they are. Every foreign key, join and
-- composite key from 004 keeps using them; public_id is only how the API names
-- a row. It is a version 4 UUID (fully random): a version 7 UUID would sort
-- better in an index but encodes when the row was created.
--
-- Tables: every one whose rows the API returns. audit_events and
-- recovery_summary are not among them: the API never names one of their rows.
--
-- Deploy safety: Render runs this while the previous build is still serving.
-- That build never mentions public_id, and its inserts get the default, so
-- nothing it does can fail. ADD COLUMN with a volatile default rewrites each
-- table under an exclusive lock; the tables are small, and the lock timeout
-- below makes the migration give up rather than queue behind live traffic.

-- Up Migration

-- If this times out, nothing was changed: run the deploy again (DEPLOY.md).
SET LOCAL lock_timeout = '5s';

-- gen_random_uuid() is built into Postgres 13 and later (no extension).
ALTER TABLE programs           ADD COLUMN public_id UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE rule_set_changes   ADD COLUMN public_id UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE rules              ADD COLUMN public_id UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE rule_versions      ADD COLUMN public_id UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE rule_reviews       ADD COLUMN public_id UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE flagged_items      ADD COLUMN public_id UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE criteria_checklist ADD COLUMN public_id UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE internal_notes     ADD COLUMN public_id UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE review_log         ADD COLUMN public_id UUID NOT NULL DEFAULT gen_random_uuid();

-- A collision is astronomically unlikely, but a duplicate would make a lookup
-- ambiguous, so the database refuses one. The unique index is also what every
-- lookup by public_id uses.
ALTER TABLE programs           ADD CONSTRAINT programs_public_id_key           UNIQUE (public_id);
ALTER TABLE rule_set_changes   ADD CONSTRAINT rule_set_changes_public_id_key   UNIQUE (public_id);
ALTER TABLE rules              ADD CONSTRAINT rules_public_id_key              UNIQUE (public_id);
ALTER TABLE rule_versions      ADD CONSTRAINT rule_versions_public_id_key      UNIQUE (public_id);
ALTER TABLE rule_reviews       ADD CONSTRAINT rule_reviews_public_id_key       UNIQUE (public_id);
ALTER TABLE flagged_items      ADD CONSTRAINT flagged_items_public_id_key      UNIQUE (public_id);
ALTER TABLE criteria_checklist ADD CONSTRAINT criteria_checklist_public_id_key UNIQUE (public_id);
ALTER TABLE internal_notes     ADD CONSTRAINT internal_notes_public_id_key     UNIQUE (public_id);
ALTER TABLE review_log         ADD CONSTRAINT review_log_public_id_key         UNIQUE (public_id);

-- No GRANT to arrear_readonly: its table-level SELECT on programs and
-- flagged_items already covers the new column.

-- Down Migration

SET LOCAL lock_timeout = '5s';

-- Dropping a column drops its unique constraint too. The ids are gone for
-- good: applying 005 again gives every row a new one, so links made before
-- the rollback stop working.
ALTER TABLE programs           DROP COLUMN public_id;
ALTER TABLE rule_set_changes   DROP COLUMN public_id;
ALTER TABLE rules              DROP COLUMN public_id;
ALTER TABLE rule_versions      DROP COLUMN public_id;
ALTER TABLE rule_reviews       DROP COLUMN public_id;
ALTER TABLE flagged_items      DROP COLUMN public_id;
ALTER TABLE criteria_checklist DROP COLUMN public_id;
ALTER TABLE internal_notes     DROP COLUMN public_id;
ALTER TABLE review_log         DROP COLUMN public_id;
