-- Migration 003: organizations and memberships; roles move to memberships
--
-- Why: D8 (docs/decisions.md). A user's role belongs to their membership in an
-- organization, not to the user, and the backend checks role AND organization.
-- This migration only adds identity: which users belong to which organization,
-- with which role. organization_id on the data tables (programs, rules,
-- flagged_items, ...) comes in the next migration, together with the queries
-- that scope by it.
--
-- users.role is deliberately KEPT (expand/contract). Render runs migrations
-- while the previous build is still serving, and that build reads users.role;
-- a code rollback would read it too. Nothing in the new code reads or writes
-- it, and a later migration drops it. Accounts created by the new code get its
-- default ('analyst'). Old code ignores memberships entirely, so a demotion or
-- deactivation made through memberships after this migration is invisible to
-- it: DEPLOY.md says what to run before rolling the code back.

-- Up Migration

-- The tenant root. Its own id is the organization id, so it has no
-- organization_id column.
CREATE TABLE organizations (
    id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name TEXT NOT NULL CHECK (btrim(name) <> ''),
    -- Stable, URL-safe handle, e.g. for db/createUser.js --org.
    slug TEXT NOT NULL UNIQUE
        CHECK (char_length(slug) <= 63 AND slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per (organization, user). The role CHECK lists only the roles the
-- app's routes understand today; reviewer and viewer arrive together with
-- their per-route permissions, so the database can never hold a role that
-- every route would silently treat like an analyst.
CREATE TABLE organization_memberships (
    id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    organization_id INTEGER NOT NULL REFERENCES organizations(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    role TEXT NOT NULL CHECK (role IN ('owner', 'analyst')),
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (organization_id, user_id)
);
-- Login looks memberships up by user; the UNIQUE index already serves lookups
-- by organization.
CREATE INDEX idx_organization_memberships_user_id ON organization_memberships(user_id);

-- Every existing database (local dev, Neon) holds one organization's data.
INSERT INTO organizations (name, slug) VALUES ('Arrear Demo Organization', 'demo');

-- Every existing user keeps their role, now as a membership. Deactivated users
-- get a membership too: requireAuth checks users.is_active separately, so they
-- stay locked out.
INSERT INTO organization_memberships (organization_id, user_id, role)
SELECT o.id, u.id, u.role
  FROM users u
 CROSS JOIN organizations o
 WHERE o.slug = 'demo'
 ORDER BY u.id;

COMMENT ON COLUMN users.role IS
  'DEPRECATED (D8): roles live in organization_memberships.role. Nothing in the app reads this column; a later migration drops it.';

-- No GRANT to arrear_readonly: sandboxed SQL must never read memberships.

-- Down Migration
-- Code from before this migration authorizes from users.role and
-- users.is_active only. Rolling back is therefore refused whenever it would
-- let someone back in that this migration's model keeps out, because the
-- information that keeps them out would be dropped with these tables.
DO $$
DECLARE
  problem TEXT;
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM organizations WHERE slug <> 'demo')
      THEN 'an organization other than "demo" exists'
    WHEN EXISTS (SELECT 1 FROM organizations WHERE NOT is_active)
      THEN 'the "demo" organization is deactivated'
    WHEN EXISTS (SELECT 1 FROM organization_memberships WHERE NOT is_active)
      THEN 'a membership is deactivated'
    WHEN EXISTS (SELECT 1 FROM users u
                  WHERE u.is_active
                    AND NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.user_id = u.id))
      THEN 'an active user has no membership'
  END INTO problem;

  IF problem IS NOT NULL THEN
    RAISE EXCEPTION 'Refusing to roll back 003_organizations: %. Rolling back would drop that information and let those users log in again. Resolve it by hand first (for example UPDATE users SET is_active = false for the affected users, then remove the extra organizations and memberships).', problem;
  END IF;
END
$$;

-- Memberships are the source of truth since 003; carry any role change back
-- (a demotion must not be undone by the rollback).
UPDATE users u
   SET role = m.role
  FROM organization_memberships m
 WHERE m.user_id = u.id;

COMMENT ON COLUMN users.role IS NULL;
DROP TABLE organization_memberships;
DROP TABLE organizations;
