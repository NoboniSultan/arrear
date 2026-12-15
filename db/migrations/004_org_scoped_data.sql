-- Migration 004: organization_id on the data tables
--
-- Why: D8 and A5 (docs/decisions.md, docs/architecture.md). Every row of
-- organization data says which organization owns it, and the database refuses
-- a row whose parent belongs to a different organization. This migration adds
-- the column, backfills it and enforces it. Scoping every read by it is the
-- next PR (feature/org-scoped-reads); until then the sandbox refuses to run
-- unless every row of its readable tables belongs to the caller's
-- organization (D13).
--
-- Tables that get organization_id: programs, rules, rule_versions,
-- flagged_items, criteria_checklist, internal_notes, rule_set_changes,
-- audit_events. rule_reviews, review_log and recovery_summary do not (yet):
-- they are only ever read through their parent (rule, flagged item, program),
-- and the plan in D13 says why that is enough for now.
--
-- Composite foreign keys, e.g. rules (program_id, organization_id) ->
-- programs (id, organization_id), make a cross-organization child row
-- impossible, whatever the application code does. They need
-- UNIQUE (id, organization_id) on the parent: redundant as a uniqueness rule
-- (id is already unique) but required as a foreign key target. The original
-- single-column foreign keys stay; they cost nothing and keep 001's names.
--
-- Expand/contract: no DEFAULT on organization_id, so new code must always say
-- which organization a row belongs to. But Render runs this migration while
-- the previous build is still serving, and that build (and a code rollback)
-- inserts without organization_id. A transitional BEFORE INSERT trigger fills
-- in the demo organization for those inserts, ONLY while demo is the only
-- organization. Once a second organization exists, an insert without
-- organization_id fails instead of guessing. A later migration drops the
-- trigger once no deployed code needs it.

-- Up Migration

-- Fail fast instead of queueing behind (and blocking) live traffic. If this
-- times out, nothing was changed: run the deploy again (DEPLOY.md).
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM organizations WHERE slug = 'demo')
     AND (EXISTS (SELECT 1 FROM programs) OR EXISTS (SELECT 1 FROM rules)
          OR EXISTS (SELECT 1 FROM rule_versions) OR EXISTS (SELECT 1 FROM flagged_items)
          OR EXISTS (SELECT 1 FROM criteria_checklist) OR EXISTS (SELECT 1 FROM internal_notes)
          OR EXISTS (SELECT 1 FROM rule_set_changes) OR EXISTS (SELECT 1 FROM audit_events)) THEN
    RAISE EXCEPTION 'Migration 004 backfills existing data into the "demo" organization (created by 003), but it does not exist. Recreate it (INSERT INTO organizations (name, slug) VALUES (''Arrear Demo Organization'', ''demo'')) and run the migration again.';
  END IF;
END
$$;

ALTER TABLE programs           ADD COLUMN organization_id INTEGER REFERENCES organizations(id);
ALTER TABLE rules              ADD COLUMN organization_id INTEGER REFERENCES organizations(id);
ALTER TABLE rule_versions      ADD COLUMN organization_id INTEGER REFERENCES organizations(id);
ALTER TABLE flagged_items      ADD COLUMN organization_id INTEGER REFERENCES organizations(id);
ALTER TABLE criteria_checklist ADD COLUMN organization_id INTEGER REFERENCES organizations(id);
ALTER TABLE internal_notes     ADD COLUMN organization_id INTEGER REFERENCES organizations(id);
ALTER TABLE rule_set_changes   ADD COLUMN organization_id INTEGER REFERENCES organizations(id);
ALTER TABLE audit_events       ADD COLUMN organization_id INTEGER REFERENCES organizations(id);

-- Every existing row is the demo organization's (003 says why).
UPDATE programs           SET organization_id = (SELECT id FROM organizations WHERE slug = 'demo');
UPDATE rules              SET organization_id = (SELECT id FROM organizations WHERE slug = 'demo');
UPDATE rule_versions      SET organization_id = (SELECT id FROM organizations WHERE slug = 'demo');
UPDATE flagged_items      SET organization_id = (SELECT id FROM organizations WHERE slug = 'demo');
UPDATE criteria_checklist SET organization_id = (SELECT id FROM organizations WHERE slug = 'demo');
UPDATE internal_notes     SET organization_id = (SELECT id FROM organizations WHERE slug = 'demo');
UPDATE rule_set_changes   SET organization_id = (SELECT id FROM organizations WHERE slug = 'demo');
UPDATE audit_events       SET organization_id = (SELECT id FROM organizations WHERE slug = 'demo');

ALTER TABLE programs           ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE rules              ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE rule_versions      ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE flagged_items      ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE criteria_checklist ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE internal_notes     ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE rule_set_changes   ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE audit_events       ALTER COLUMN organization_id SET NOT NULL;

-- Foreign key targets for the composite keys below.
ALTER TABLE programs      ADD CONSTRAINT programs_id_organization_id_key      UNIQUE (id, organization_id);
ALTER TABLE rules         ADD CONSTRAINT rules_id_organization_id_key         UNIQUE (id, organization_id);
ALTER TABLE flagged_items ADD CONSTRAINT flagged_items_id_organization_id_key UNIQUE (id, organization_id);

-- A child row must belong to its parent's organization. MATCH SIMPLE (the
-- default): flagged_items.rule_id may be NULL, and then there is nothing to check.
ALTER TABLE rules ADD CONSTRAINT rules_program_same_org_fkey
  FOREIGN KEY (program_id, organization_id) REFERENCES programs (id, organization_id);
ALTER TABLE rule_versions ADD CONSTRAINT rule_versions_rule_same_org_fkey
  FOREIGN KEY (rule_id, organization_id) REFERENCES rules (id, organization_id);
ALTER TABLE flagged_items ADD CONSTRAINT flagged_items_program_same_org_fkey
  FOREIGN KEY (program_id, organization_id) REFERENCES programs (id, organization_id);
ALTER TABLE flagged_items ADD CONSTRAINT flagged_items_rule_same_org_fkey
  FOREIGN KEY (rule_id, organization_id) REFERENCES rules (id, organization_id);
ALTER TABLE criteria_checklist ADD CONSTRAINT criteria_checklist_flagged_item_same_org_fkey
  FOREIGN KEY (flagged_item_id, organization_id) REFERENCES flagged_items (id, organization_id);
ALTER TABLE internal_notes ADD CONSTRAINT internal_notes_flagged_item_same_org_fkey
  FOREIGN KEY (flagged_item_id, organization_id) REFERENCES flagged_items (id, organization_id);
ALTER TABLE audit_events ADD CONSTRAINT audit_events_flagged_item_same_org_fkey
  FOREIGN KEY (flagged_item_id, organization_id) REFERENCES flagged_items (id, organization_id);
ALTER TABLE rule_set_changes ADD CONSTRAINT rule_set_changes_program_same_org_fkey
  FOREIGN KEY (program_id, organization_id) REFERENCES programs (id, organization_id);

-- The tables that are listed or counted per organization. The children are
-- read through their parent's id, which is already indexed or tiny.
CREATE INDEX idx_programs_organization_id      ON programs(organization_id);
CREATE INDEX idx_rules_organization_id         ON rules(organization_id);
CREATE INDEX idx_flagged_items_organization_id ON flagged_items(organization_id);
CREATE INDEX idx_audit_events_organization_id  ON audit_events(organization_id);

-- Transitional (see the header). Fills organization_id only for inserts that
-- leave it out, and only while "demo" is the only organization; anything else
-- fails like a NOT NULL violation would.
CREATE FUNCTION fill_legacy_organization_id() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
DECLARE
  demo_id INTEGER;
BEGIN
  IF NEW.organization_id IS NULL THEN
    SELECT o.id INTO demo_id
      FROM public.organizations o
     WHERE o.slug = 'demo'
       AND NOT EXISTS (SELECT 1 FROM public.organizations x WHERE x.slug <> 'demo');
    IF demo_id IS NULL THEN
      RAISE EXCEPTION 'organization_id is required (table %)', TG_TABLE_NAME
        USING ERRCODE = 'not_null_violation';
    END IF;
    NEW.organization_id := demo_id;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER programs_fill_legacy_organization_id BEFORE INSERT ON programs
  FOR EACH ROW EXECUTE FUNCTION fill_legacy_organization_id();
CREATE TRIGGER rules_fill_legacy_organization_id BEFORE INSERT ON rules
  FOR EACH ROW EXECUTE FUNCTION fill_legacy_organization_id();
CREATE TRIGGER rule_versions_fill_legacy_organization_id BEFORE INSERT ON rule_versions
  FOR EACH ROW EXECUTE FUNCTION fill_legacy_organization_id();
CREATE TRIGGER flagged_items_fill_legacy_organization_id BEFORE INSERT ON flagged_items
  FOR EACH ROW EXECUTE FUNCTION fill_legacy_organization_id();
CREATE TRIGGER criteria_checklist_fill_legacy_organization_id BEFORE INSERT ON criteria_checklist
  FOR EACH ROW EXECUTE FUNCTION fill_legacy_organization_id();
CREATE TRIGGER internal_notes_fill_legacy_organization_id BEFORE INSERT ON internal_notes
  FOR EACH ROW EXECUTE FUNCTION fill_legacy_organization_id();
CREATE TRIGGER rule_set_changes_fill_legacy_organization_id BEFORE INSERT ON rule_set_changes
  FOR EACH ROW EXECUTE FUNCTION fill_legacy_organization_id();
CREATE TRIGGER audit_events_fill_legacy_organization_id BEFORE INSERT ON audit_events
  FOR EACH ROW EXECUTE FUNCTION fill_legacy_organization_id();

-- No GRANT to arrear_readonly: the sandbox already reads programs and
-- flagged_items, and the new column comes with them.

-- Down Migration

SET LOCAL lock_timeout = '5s';

-- organization_id is the only record of which rows belong to which
-- organization. Dropping it while another organization exists would merge that
-- organization's data into everyone's, so it is refused.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM organizations WHERE slug <> 'demo') THEN
    RAISE EXCEPTION 'Refusing to roll back 004_org_scoped_data: an organization other than "demo" exists, and dropping organization_id would merge its data with demo''s. Remove those organizations and their data by hand first (DEPLOY.md, "Upgrading to migration 004").';
  END IF;
END
$$;

DROP TRIGGER programs_fill_legacy_organization_id ON programs;
DROP TRIGGER rules_fill_legacy_organization_id ON rules;
DROP TRIGGER rule_versions_fill_legacy_organization_id ON rule_versions;
DROP TRIGGER flagged_items_fill_legacy_organization_id ON flagged_items;
DROP TRIGGER criteria_checklist_fill_legacy_organization_id ON criteria_checklist;
DROP TRIGGER internal_notes_fill_legacy_organization_id ON internal_notes;
DROP TRIGGER rule_set_changes_fill_legacy_organization_id ON rule_set_changes;
DROP TRIGGER audit_events_fill_legacy_organization_id ON audit_events;
DROP FUNCTION fill_legacy_organization_id();

ALTER TABLE rules              DROP CONSTRAINT rules_program_same_org_fkey;
ALTER TABLE rule_versions      DROP CONSTRAINT rule_versions_rule_same_org_fkey;
ALTER TABLE flagged_items      DROP CONSTRAINT flagged_items_program_same_org_fkey;
ALTER TABLE flagged_items      DROP CONSTRAINT flagged_items_rule_same_org_fkey;
ALTER TABLE criteria_checklist DROP CONSTRAINT criteria_checklist_flagged_item_same_org_fkey;
ALTER TABLE internal_notes     DROP CONSTRAINT internal_notes_flagged_item_same_org_fkey;
ALTER TABLE audit_events       DROP CONSTRAINT audit_events_flagged_item_same_org_fkey;
ALTER TABLE rule_set_changes   DROP CONSTRAINT rule_set_changes_program_same_org_fkey;

ALTER TABLE programs      DROP CONSTRAINT programs_id_organization_id_key;
ALTER TABLE rules         DROP CONSTRAINT rules_id_organization_id_key;
ALTER TABLE flagged_items DROP CONSTRAINT flagged_items_id_organization_id_key;

-- Dropping a column also drops its index and its foreign key to organizations.
ALTER TABLE programs           DROP COLUMN organization_id;
ALTER TABLE rules              DROP COLUMN organization_id;
ALTER TABLE rule_versions      DROP COLUMN organization_id;
ALTER TABLE flagged_items      DROP COLUMN organization_id;
ALTER TABLE criteria_checklist DROP COLUMN organization_id;
ALTER TABLE internal_notes     DROP COLUMN organization_id;
ALTER TABLE rule_set_changes   DROP COLUMN organization_id;
ALTER TABLE audit_events       DROP COLUMN organization_id;
