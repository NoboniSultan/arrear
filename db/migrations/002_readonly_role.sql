-- Migration 002: read-only group role and result fetcher for sandboxed SQL
--
-- Why: D9 (docs/decisions.md), docs/architecture.md §6.1. Rule preview used to run
-- analyst SQL on the app's own connection: it could read users.password_hash,
-- login_attempts and session, had no timeout, and as a superuser could read server files.
--
-- This migration defines WHAT sandboxed SQL may read. WHO logs in (a LOGIN role with a
-- password) is created per environment, out of band, and joined with
-- GRANT arrear_readonly TO <login>  (see DEPLOY.md and db/sandboxLogin.js).
-- arrear_readonly has no LOGIN and no password, so nothing secret is committed.
--
-- Any new GRANT to arrear_readonly is a security change: it widens what every
-- analyst can read through rule preview.

-- Up Migration

-- 1. The group role. Roles are cluster-wide (arrear_dev and arrear_test share them), so
--    it may already exist. IF NOT EXISTS means a migrator without CREATEROLE never even
--    tries CREATE ROLE when the role exists; the inner handler covers two runs racing.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'arrear_readonly') THEN
    BEGIN
      CREATE ROLE arrear_readonly NOLOGIN NOINHERIT;
    EXCEPTION WHEN duplicate_object OR unique_violation THEN
      RAISE NOTICE 'arrear_readonly was created concurrently; reusing it';
    END;
  END IF;
END
$$;

-- 2. Fail closed if a pre-existing role has extra powers. A hand-made arrear_readonly
--    that held pg_read_all_data would let every preview read password hashes.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'arrear_readonly'
             AND (rolcanlogin OR rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolreplication)) THEN
    RAISE EXCEPTION 'arrear_readonly has LOGIN or admin attributes; fix the role by hand (see DEPLOY.md), then migrate again';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
             WHERE r.rolname = 'arrear_readonly') THEN
    RAISE EXCEPTION 'arrear_readonly is a member of another role; it must not inherit any privileges (see DEPLOY.md)';
  END IF;
END
$$;

-- 3. The allowlist. Explicit tables only. Never ON ALL TABLES, never ALTER DEFAULT
--    PRIVILEGES ... GRANT SELECT: new tables (session, future auth tables) stay
--    unreadable until a migration opts them in. No sequence grants, so nextval/setval
--    stay denied. USAGE is explicit because test/globalSetup.js recreates schema public.
GRANT USAGE ON SCHEMA public TO arrear_readonly;
GRANT SELECT ON TABLE flagged_items, programs TO arrear_readonly;

-- 4. Functions the migrating role creates from now on are not executable by PUBLIC, so
--    a future SECURITY DEFINER function can't become a side door.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- 5. Trusted fetcher: reads the analyst's cursor and caps rows AND bytes inside
--    Postgres, so an oversized value never reaches Node. SECURITY INVOKER: it runs
--    with the caller's (sandbox) privileges, never the owner's.
CREATE FUNCTION public.sandbox_fetch_json(cur refcursor, max_rows integer, max_bytes integer)
RETURNS SETOF json
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  r record;
  j json;
  total bigint := 0;
  n integer := 0;
BEGIN
  IF max_rows IS NULL OR max_rows < 1 OR max_rows > 1000 THEN
    RAISE EXCEPTION 'max_rows must be between 1 and 1000';
  END IF;
  IF max_bytes IS NULL OR max_bytes < 1 OR max_bytes > 10485760 THEN
    RAISE EXCEPTION 'max_bytes must be between 1 and 10485760';
  END IF;
  LOOP
    EXIT WHEN n >= max_rows;
    FETCH NEXT FROM cur INTO r;
    EXIT WHEN NOT FOUND;
    j := to_json(r);
    total := total + octet_length(j::text);
    IF total > max_bytes THEN
      RAISE EXCEPTION 'result is larger than % bytes', max_bytes USING ERRCODE = '54000';
    END IF;
    n := n + 1;
    RETURN NEXT j;
  END LOOP;
END
$fn$;
REVOKE ALL ON FUNCTION public.sandbox_fetch_json(refcursor, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sandbox_fetch_json(refcursor, integer, integer) TO arrear_readonly;

-- 6. No temp tables for roles other than the owner. Takes effect only if the migrator
--    owns the database or is a superuser; otherwise Postgres only WARNs (boot still
--    succeeds). READ ONLY transactions block CREATE TEMP regardless.
DO $$
BEGIN
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
END
$$;

-- Down Migration
-- Database-local undo only. The role is cluster-wide, may hold grants in another
-- database on the same server and may have login members, so it is deliberately
-- NOT dropped.
DO $$
BEGIN
  EXECUTE format('GRANT TEMPORARY ON DATABASE %I TO PUBLIC', current_database());
END
$$;
DROP FUNCTION IF EXISTS public.sandbox_fetch_json(refcursor, integer, integer);
ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
REVOKE SELECT ON TABLE flagged_items, programs FROM arrear_readonly;
REVOKE USAGE ON SCHEMA public FROM arrear_readonly;
