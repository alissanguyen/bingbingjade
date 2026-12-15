-- ════════════════════════════════════════════════════════════════════════════
-- Migration 150 — Security remediation (2026-12-15)
--
--   1. public.staff_sessions — server-side, revocable staff sessions that
--      replace the admin_session (raw ADMIN_PASSWORD) and approved_session
--      (HMAC keyed by ADMIN_PASSWORD) cookies. Service-role only.
--   2. Storage — removes every storage.objects write policy (INSERT / UPDATE /
--      DELETE / ALL) that applies to PUBLIC, anon or authenticated, including
--      migration_002's "Allow upload to product-images" / "…product-videos".
--      Also removes read/list policies for those roles on PRIVATE buckets.
--      The application never writes Storage with the public key: uploads go
--      through server routes (service role) or server-issued signed upload
--      URLs, neither of which uses these policies. Public buckets stay public
--      (public object URLs do not use RLS), so storefront images are unaffected.
--   3. Deny-by-default for FUTURE objects: tables, sequences and functions
--      created later by the postgres role in schema public are no longer
--      granted to anon / authenticated / PUBLIC automatically. A future
--      migration that really needs public access must GRANT it explicitly.
--      Existing objects are not changed by this step.
--
-- Additive and idempotent. Does not touch migrations 143, 146, 147, 148, 149,
-- orders, payments, credits, coupons or any other business data.
-- Requires migration_146 (customer_auth_rate_check, used for staff login
-- rate limits) — already applied in production.
-- Dropped policies are listed as NOTICEs; record them in the deployment log.
-- ════════════════════════════════════════════════════════════════════════════

BEGIN;

-- ── 1. Staff sessions ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.staff_sessions (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash         text        NOT NULL UNIQUE,            -- sha256 of the cookie token; the token is never stored
  staff_type         text        NOT NULL CHECK (staff_type IN ('admin', 'approved')),
  approved_user_id   uuid        REFERENCES public.approved_users (id) ON DELETE CASCADE,
  credential_version text        NOT NULL,                   -- approved_users.session_version, or keyed fingerprint of the admin credential
  user_agent         text,                                   -- coarse summary ("Chrome on macOS"), never the raw header
  created_at         timestamptz NOT NULL DEFAULT now(),
  last_seen_at       timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz NOT NULL,
  revoked_at         timestamptz,
  revoked_reason     text,
  CONSTRAINT staff_sessions_type_user CHECK (
    (staff_type = 'admin' AND approved_user_id IS NULL) OR
    (staff_type = 'approved' AND approved_user_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS staff_sessions_user_idx   ON public.staff_sessions (approved_user_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS staff_sessions_active_idx ON public.staff_sessions (expires_at) WHERE revoked_at IS NULL;

ALTER TABLE public.staff_sessions ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON public.staff_sessions FROM anon, authenticated';
  END IF;
  EXECUTE 'REVOKE ALL ON public.staff_sessions FROM PUBLIC';
  -- The server must not depend on platform default grants for this table.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON public.staff_sessions TO service_role';
  END IF;
END $$;

COMMENT ON TABLE public.staff_sessions IS
  'Server-side staff sessions (admin / partner / catalog contributor). Service role only. See lib/staff-session.ts.';

-- ── 2. Storage policies ─────────────────────────────────────────────────────
DO $$
DECLARE
  r record;
  private_buckets text[];
BEGIN
  IF to_regclass('storage.objects') IS NULL THEN
    RAISE NOTICE 'storage.objects not present — skipping storage policy step';
    RETURN;
  END IF;

  -- 2a. Any write policy for public / anon / authenticated.
  FOR r IN
    SELECT policyname, cmd, roles
      FROM pg_policies
     WHERE schemaname = 'storage' AND tablename = 'objects'
       AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
       AND roles && ARRAY['public', 'anon', 'authenticated']::name[]
  LOOP
    RAISE NOTICE 'migration_150: dropping storage write policy "%" (% for %)', r.policyname, r.cmd, r.roles;
    EXECUTE format('DROP POLICY %I ON storage.objects', r.policyname);
  END LOOP;

  -- 2b. Read / list policies for those roles that reference a PRIVATE bucket.
  SELECT coalesce(array_agg(id), '{}') INTO private_buckets FROM storage.buckets WHERE NOT public;
  FOR r IN
    SELECT p.policyname, p.qual
      FROM pg_policies p
     WHERE p.schemaname = 'storage' AND p.tablename = 'objects'
       AND p.cmd = 'SELECT'
       AND p.roles && ARRAY['public', 'anon', 'authenticated']::name[]
       AND EXISTS (SELECT 1 FROM unnest(private_buckets) b WHERE p.qual LIKE '%''' || b || '''%')
  LOOP
    RAISE NOTICE 'migration_150: dropping read policy "%" on a private bucket', r.policyname;
    EXECUTE format('DROP POLICY %I ON storage.objects', r.policyname);
  END LOOP;
END $$;

-- ── 3. Deny-by-default for future objects ───────────────────────────────────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres')
     AND pg_has_role(current_user, 'postgres', 'MEMBER') THEN
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES    FROM anon, authenticated';
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated';
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated';
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC';
    -- The server (service_role) keeps full access to future objects.
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES    TO service_role';
      EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role';
      EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO service_role';
    END IF;
  ELSE
    RAISE NOTICE 'migration_150: default privileges not changed (roles missing or insufficient privilege)';
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
