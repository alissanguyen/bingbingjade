\set ON_ERROR_STOP 1
BEGIN;
-- helper: expect permission/RLS failure
CREATE OR REPLACE FUNCTION pg_temp.expect_denied(sql text, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN EXECUTE sql; EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok denied: %', label; RETURN;
    WHEN others THEN IF SQLSTATE = '42501' THEN RAISE NOTICE 'ok denied: %', label; RETURN; END IF; RAISE; END;
  RAISE EXCEPTION 'NOT denied: %', label;
END $$;
GRANT EXECUTE ON FUNCTION pg_temp.expect_denied(text,text) TO anon, authenticated;

-- 1. staff_sessions is invisible to anon / authenticated
INSERT INTO public.staff_sessions (token_hash, staff_type, credential_version, expires_at) VALUES ('h1','admin','v', now() + interval '1 day');
SET LOCAL ROLE anon;
SELECT pg_temp.expect_denied('SELECT * FROM public.staff_sessions', 'anon select staff_sessions');
SELECT pg_temp.expect_denied($q$INSERT INTO public.staff_sessions (token_hash, staff_type, credential_version, expires_at) VALUES ('x','admin','v', now())$q$, 'anon insert staff_sessions');
RESET ROLE; SET LOCAL ROLE authenticated;
SELECT pg_temp.expect_denied('SELECT * FROM public.staff_sessions', 'authenticated select staff_sessions');
SELECT pg_temp.expect_denied($q$UPDATE public.staff_sessions SET revoked_at = NULL$q$, 'authenticated update staff_sessions');
RESET ROLE; SET LOCAL ROLE service_role;
DO $$ BEGIN IF (SELECT count(*) FROM public.staff_sessions) < 1 THEN RAISE EXCEPTION 'service_role cannot read staff_sessions'; END IF; END $$;
RESET ROLE;

-- 2. constraint: admin rows have no user, approved rows need one
DO $$ BEGIN
  BEGIN INSERT INTO public.staff_sessions (token_hash, staff_type, credential_version, expires_at) VALUES ('h2','approved','0', now());
    RAISE EXCEPTION 'approved session without user accepted';
  EXCEPTION WHEN check_violation THEN RAISE NOTICE 'ok: approved session requires user'; END;
END $$;

-- 3. storage: anon / authenticated cannot upload, overwrite or delete; public read of public bucket kept
SET LOCAL ROLE anon;
SELECT pg_temp.expect_denied($q$INSERT INTO storage.objects (bucket_id, name) VALUES ('product-images','evil.html')$q$, 'anon upload product-images');
SELECT pg_temp.expect_denied($q$INSERT INTO storage.objects (bucket_id, name) VALUES ('product-videos','evil.mp4')$q$, 'anon upload product-videos');
DO $$ DECLARE n int; BEGIN
  UPDATE storage.objects SET name = 'overwritten' WHERE bucket_id = 'product-images'; GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'anon overwrote % objects', n; END IF;
  DELETE FROM storage.objects; GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'anon deleted % objects', n; END IF;
  IF (SELECT count(*) FROM storage.objects WHERE bucket_id = 'claim-evidence') <> 0 THEN RAISE EXCEPTION 'anon can see private bucket'; END IF;
  IF (SELECT count(*) FROM storage.objects WHERE bucket_id = 'product-images') <> 1 THEN RAISE EXCEPTION 'public bucket read broken'; END IF;
  RAISE NOTICE 'ok: anon cannot overwrite/delete; private bucket hidden; public bucket readable';
END $$;
RESET ROLE; SET LOCAL ROLE authenticated;
SELECT pg_temp.expect_denied($q$INSERT INTO storage.objects (bucket_id, name) VALUES ('jade-images','x.jpg')$q$, 'customer upload jade-images');
RESET ROLE; SET LOCAL ROLE service_role;
INSERT INTO storage.objects (bucket_id, name) VALUES ('jade-images','server-upload.jpg');
RESET ROLE;
DO $$ BEGIN RAISE NOTICE 'ok: service_role upload works'; END $$;

-- 4. deny-by-default for objects created after migration 150
CREATE TABLE public.future_table_m150 (id int);
CREATE FUNCTION public.future_fn_m150() RETURNS int LANGUAGE sql AS 'select 1';
DO $$ BEGIN
  IF has_table_privilege('anon', 'public.future_table_m150', 'SELECT') OR has_table_privilege('authenticated', 'public.future_table_m150', 'INSERT') THEN
    RAISE EXCEPTION 'future table granted to anon/authenticated'; END IF;
  IF NOT has_table_privilege('service_role', 'public.future_table_m150', 'SELECT,INSERT,UPDATE,DELETE') THEN
    RAISE EXCEPTION 'future table not granted to service_role'; END IF;
  IF has_function_privilege('anon', 'public.future_fn_m150()', 'EXECUTE') OR has_function_privilege('authenticated', 'public.future_fn_m150()', 'EXECUTE') THEN
    RAISE EXCEPTION 'future function executable by anon/authenticated'; END IF;
  IF NOT has_function_privilege('service_role', 'public.future_fn_m150()', 'EXECUTE') THEN
    RAISE EXCEPTION 'future function not executable by service_role'; END IF;
  RAISE NOTICE 'ok: future tables/functions deny-by-default, service_role keeps access';
END $$;

-- 5. earlier protections still in place (148/149)
DO $$ BEGIN
  IF has_table_privilege('anon', 'public.approved_users', 'SELECT') THEN RAISE EXCEPTION 'approved_users readable by anon'; END IF;
  RAISE NOTICE 'ok: approved_users still locked';
END $$;
ROLLBACK;
\echo 'migration_150 tests passed'
