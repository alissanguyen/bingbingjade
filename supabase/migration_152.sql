-- ============================================================
-- migration_152: Row-Level Security on every public table
--
-- Supabase's security advisor ("rls_disabled_in_public", email of
-- 2026-12-12) flags any table in the public schema without Row-Level
-- Security, whether or not the public API key can reach it today.
-- migration_148/149 locked the tables that were readable; this closes the
-- rest, including any a future migration forgets.
--
-- For each public table with RLS off, at the time this runs, RLS is switched
-- on with no policy: only the server (service_role, which bypasses RLS) can
-- use it. Tables that already have RLS, and their policies (products,
-- product_options, collections...), are not touched.
--
-- The production check "No public table without RLS" (security summary,
-- row 3) passes, so no table without RLS is readable with the public key:
-- the public loses no access it has today. If one were, a WARNING names it.
-- The site's server uses service_role for everything, so nothing it does
-- changes. Column-level grants (e.g. hidden product costs) are untouched.
--
-- No data is read, changed or deleted. Tables that belong to an extension or
-- that this role doesn't own are skipped with a warning, never an error.
-- Safe to run more than once. Ends with a list of any table still without
-- RLS (expected: none).
-- ============================================================

DO $$
DECLARE
  t record;
  readable boolean;
BEGIN
  FOR t IN
    SELECT c.oid, c.relname
      FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace
       AND c.relkind IN ('r', 'p')
       AND NOT c.relrowsecurity
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
     ORDER BY c.relname
  LOOP
    BEGIN
      readable := has_table_privilege('anon', t.oid, 'SELECT') OR has_table_privilege('authenticated', t.oid, 'SELECT');
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.relname);
      IF readable THEN
        RAISE WARNING 'RLS on: % (was readable with the public key; it no longer is)', t.relname;
      ELSE
        RAISE NOTICE 'RLS on: % (server only, as before)', t.relname;
      END IF;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE WARNING 'Skipped %: not owned by this role', t.relname;
    END;
  END LOOP;
END $$;

-- Expected: no rows.
SELECT c.relname AS table_still_without_rls
  FROM pg_class c
 WHERE c.relnamespace = 'public'::regnamespace
   AND c.relkind IN ('r', 'p')
   AND NOT c.relrowsecurity
   AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
 ORDER BY 1;
