-- migration_153 tests — run against a LOCAL / isolated database only.
-- Everything happens inside one transaction that is rolled back.
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/migration_153_test.sql
\set ON_ERROR_STOP 1
BEGIN;

-- Fixtures ------------------------------------------------------------------
-- c1, c2: genuine customers. t1: designated test account.
INSERT INTO public.customers (id, customer_name, customer_email, account_status, is_test_account) VALUES
  ('00000000-0000-0000-0000-0000000001c1', 'Ann', 'ann@example.test', 'active', false),
  ('00000000-0000-0000-0000-0000000001c2', 'Bo',  'bo@example.test',  'active', false),
  ('00000000-0000-0000-0000-0000000001f1', 'Tess','tess@example.test','active', true);
INSERT INTO public.products (id, name, category, status, is_published) VALUES
  ('00000000-0000-0000-0000-0000000001a1', 'R1 bangle', 'bangle', 'available', true),
  ('00000000-0000-0000-0000-0000000001a2', 'R2 bangle', 'bangle', 'available', true);

-- 1. Defaults: existing rows are genuine; no one is a test account by default
DO $$ BEGIN
  IF (SELECT column_default FROM information_schema.columns WHERE table_name = 'customers' AND column_name = 'is_test_account') <> 'false' THEN
    RAISE EXCEPTION 'is_test_account must default to false'; END IF;
  IF (SELECT column_default FROM information_schema.columns WHERE table_name = 'engagement_events' AND column_name = 'is_test') <> 'false'
     OR (SELECT column_default FROM information_schema.columns WHERE table_name = 'cart_interest' AND column_name = 'is_test') <> 'false' THEN
    RAISE EXCEPTION 'is_test must default to false'; END IF;
  RAISE NOTICE 'ok: defaults are genuine (false)';
END $$;

-- 2. Permissions ------------------------------------------------------------
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['product_engagement_stats_test','product_affinity_test','engagement_aggregation_runs_test'] LOOP
    IF has_table_privilege('anon', 'public.' || t, 'SELECT') OR has_table_privilege('authenticated', 'public.' || t, 'SELECT')
       OR has_table_privilege('anon', 'public.' || t, 'INSERT') OR has_table_privilege('authenticated', 'public.' || t, 'UPDATE') THEN
      RAISE EXCEPTION 'table % exposed to anon/authenticated', t; END IF;
    IF NOT has_table_privilege('service_role', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE') THEN
      RAISE EXCEPTION 'service_role lacks access to %', t; END IF;
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass) THEN
      RAISE EXCEPTION 'RLS off on %', t; END IF;
  END LOOP;
  IF has_function_privilege('anon', 'public.refresh_product_engagement_stats_test(text, jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.refresh_product_engagement_stats_test(text, jsonb)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.refresh_product_engagement_stats(text, jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'aggregation functions executable by the public'; END IF;
  RAISE NOTICE 'ok: test tables and functions are server-only';
END $$;

-- 3. Activity ---------------------------------------------------------------
-- R1: 3 genuine visitors + 4 test visitors view it; genuine c1 saves it,
--     test account t1 saves it; 1 genuine cart, 3 test carts (one by t1).
-- R2: viewed only by the test account, flagged is_test = false (as if
--     recorded on production before the account was designated).
DO $$ DECLARE i int; BEGIN
  FOR i IN 1..3 LOOP
    INSERT INTO public.engagement_events (event_type, product_id, visitor_id, occurred_at)
    VALUES ('product_view', '00000000-0000-0000-0000-0000000001a1', 'genuinevisitor0000' || i, now() - interval '1 hour');
  END LOOP;
  FOR i IN 1..4 LOOP
    INSERT INTO public.engagement_events (event_type, product_id, visitor_id, occurred_at, is_test)
    VALUES ('product_view', '00000000-0000-0000-0000-0000000001a1', 'testvisitor000000' || i, now() - interval '1 hour', true);
  END LOOP;
  FOR i IN 1..3 LOOP
    INSERT INTO public.engagement_events (event_type, product_id, customer_id, occurred_at)
    VALUES ('product_view', '00000000-0000-0000-0000-0000000001a2', '00000000-0000-0000-0000-0000000001f1', now() - make_interval(hours => i));
  END LOOP;
END $$;
INSERT INTO public.customer_saved_products (customer_id, product_id) VALUES
  ('00000000-0000-0000-0000-0000000001c1', '00000000-0000-0000-0000-0000000001a1'),
  ('00000000-0000-0000-0000-0000000001f1', '00000000-0000-0000-0000-0000000001a1');
INSERT INTO public.cart_interest (shopper_key, product_id, customer_id, last_activity_at, is_test) VALUES
  ('v:genuinevisitor00001', '00000000-0000-0000-0000-0000000001a1', NULL, now() - interval '1 hour', false),
  ('v:testvisitor0000001',  '00000000-0000-0000-0000-0000000001a1', NULL, now() - interval '1 hour', true),
  ('v:testvisitor0000002',  '00000000-0000-0000-0000-0000000001a1', NULL, now() - interval '1 hour', true),
  ('c:00000000-0000-0000-0000-0000000001f1', '00000000-0000-0000-0000-0000000001a1', '00000000-0000-0000-0000-0000000001f1', now() - interval '1 hour', true);

-- Snapshot the public tables (other fixtures may exist in this database).
CREATE TEMP TABLE _before_runs AS SELECT count(*) AS n FROM public.engagement_aggregation_runs;

-- 4. Test aggregation writes ONLY test tables, from ONLY test activity ------
SELECT public.refresh_product_engagement_stats_test('manual', '{}'::jsonb);
DO $$ DECLARE s record; BEGIN
  IF EXISTS (SELECT 1 FROM public.product_engagement_stats WHERE product_id IN
             ('00000000-0000-0000-0000-0000000001a1', '00000000-0000-0000-0000-0000000001a2')) THEN
    RAISE EXCEPTION 'test aggregation wrote to the public stats table'; END IF;
  IF (SELECT count(*) FROM public.engagement_aggregation_runs) <> (SELECT n FROM _before_runs) THEN
    RAISE EXCEPTION 'test aggregation recorded a public run'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.engagement_aggregation_runs_test WHERE status = 'ok') THEN
    RAISE EXCEPTION 'test run not recorded'; END IF;
  SELECT * INTO s FROM public.product_engagement_stats_test WHERE product_id = '00000000-0000-0000-0000-0000000001a1';
  IF s.views_24h <> 4 THEN RAISE EXCEPTION 'test R1 views = % (want the 4 test visitors only)', s.views_24h; END IF;
  IF s.active_saves <> 1 THEN RAISE EXCEPTION 'test R1 saves = % (want the test account only)', s.active_saves; END IF;
  IF s.active_carts <> 3 THEN RAISE EXCEPTION 'test R1 carts = % (want 3 test carts)', s.active_carts; END IF;
  -- R2's events are unflagged but by a test account: test scope, never public.
  IF (SELECT views_24h FROM public.product_engagement_stats_test WHERE product_id = '00000000-0000-0000-0000-0000000001a2') <> 1 THEN
    RAISE EXCEPTION 'test-account events missing from test stats'; END IF;
  RAISE NOTICE 'ok: test aggregation isolated to test tables and test activity';
END $$;

-- 5. Public aggregation ignores all test activity ---------------------------
SELECT public.refresh_product_engagement_stats('manual', '{}'::jsonb);
DO $$ DECLARE s record; BEGIN
  SELECT * INTO s FROM public.product_engagement_stats WHERE product_id = '00000000-0000-0000-0000-0000000001a1';
  IF s.views_24h <> 3 THEN RAISE EXCEPTION 'public R1 views = % (want 3 genuine)', s.views_24h; END IF;
  IF s.active_saves <> 1 THEN RAISE EXCEPTION 'public R1 saves = % (want genuine c1 only)', s.active_saves; END IF;
  IF s.active_carts <> 1 THEN RAISE EXCEPTION 'public R1 carts = % (want 1 genuine)', s.active_carts; END IF;
  IF EXISTS (SELECT 1 FROM public.product_engagement_stats WHERE product_id = '00000000-0000-0000-0000-0000000001a2') THEN
    RAISE EXCEPTION 'test account activity reached public stats'; END IF;
  -- The test tables are untouched by the public run.
  IF (SELECT views_24h FROM public.product_engagement_stats_test WHERE product_id = '00000000-0000-0000-0000-0000000001a1') <> 4 THEN
    RAISE EXCEPTION 'public run changed test stats'; END IF;
  RAISE NOTICE 'ok: public statistics exclude test events, test carts and test accounts';
END $$;

-- 6. Removing a designation affects only engagement, never business rows ---
UPDATE public.customers SET is_test_account = false WHERE id = '00000000-0000-0000-0000-0000000001f1';
SELECT public.refresh_product_engagement_stats('manual', '{}'::jsonb);
DO $$ BEGIN
  -- Unflagged events by the former test account now count publicly; events
  -- flagged is_test at write time never do.
  IF (SELECT views_24h FROM public.product_engagement_stats WHERE product_id = '00000000-0000-0000-0000-0000000001a1') <> 3 THEN
    RAISE EXCEPTION 'flagged test events leaked after undesignation'; END IF;
  RAISE NOTICE 'ok: events flagged at write time stay test-only';
END $$;

ROLLBACK;
\echo 'migration_153 tests passed'
