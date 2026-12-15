-- ============================================================
-- migration_149: Lock site_banners to the server (found after 148)
--
-- site_banners (created in the dashboard, extended by migrations 070/071/075)
-- had no row level security, so the public browser key could read AND
-- insert / update / delete it — i.e. anyone could rewrite the site banner,
-- including its call-to-action link. The site reads it through
-- /api/banner and edits it through /api/admin/banner, both with the
-- server-side service role, which bypasses RLS. Nothing in the app changes.
--
-- Privileges only. No row is changed. Safe to re-run.
-- ============================================================

BEGIN;

ALTER TABLE public.site_banners ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON public.site_banners FROM anon, authenticated';
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- Rollback (re-opens the table to the public key — not recommended):
--   ALTER TABLE public.site_banners DISABLE ROW LEVEL SECURITY;
