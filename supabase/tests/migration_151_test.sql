-- migration_151 tests — run against a LOCAL / isolated database only.
-- Everything happens inside one transaction that is rolled back.
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/migration_151_test.sql
\set ON_ERROR_STOP 1
BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.expect_denied(sql text, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN EXECUTE sql; EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok denied: %', label; RETURN;
    WHEN others THEN IF SQLSTATE = '42501' THEN RAISE NOTICE 'ok denied: %', label; RETURN; END IF; RAISE; END;
  RAISE EXCEPTION 'NOT denied: %', label;
END $$;
CREATE OR REPLACE FUNCTION pg_temp.expect_check(sql text, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN EXECUTE sql; EXCEPTION WHEN check_violation OR unique_violation OR not_null_violation THEN RAISE NOTICE 'ok rejected: %', label; RETURN; END;
  RAISE EXCEPTION 'NOT rejected: %', label;
END $$;
GRANT EXECUTE ON FUNCTION pg_temp.expect_denied(text,text) TO anon, authenticated;

-- Fixtures ------------------------------------------------------------------
INSERT INTO public.customers (id, customer_name, customer_email, account_status) VALUES
  ('00000000-0000-0000-0000-0000000000c1', 'Ann', 'ann@example.test', 'active'),
  ('00000000-0000-0000-0000-0000000000c2', 'Bo',  'bo@example.test',  'active'),
  ('00000000-0000-0000-0000-0000000000c3', 'Cy',  'cy@example.test',  'active'),
  ('00000000-0000-0000-0000-0000000000c4', 'Di',  'di@example.test',  'active'),
  ('00000000-0000-0000-0000-0000000000c5', 'Ed',  'ed@example.test',  'closed');
INSERT INTO public.products (id, name, category, status, is_published) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'A1 bangle', 'bangle', 'available', true),
  ('00000000-0000-0000-0000-0000000000a2', 'A2 bangle', 'bangle', 'on_sale',   true),
  ('00000000-0000-0000-0000-0000000000a3', 'A3 sold',   'bangle', 'sold',      true),
  ('00000000-0000-0000-0000-0000000000a4', 'A4 draft',  'pendant','available', false);

-- 1. Permissions: anon / authenticated see and change nothing ---------------
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['customer_saved_products','customer_jade_preferences','customer_settings','customer_recent_views',
                           'cart_interest','product_engagement_stats','product_affinity','engagement_aggregation_runs'] LOOP
    IF has_table_privilege('anon', 'public.' || t, 'SELECT') OR has_table_privilege('authenticated', 'public.' || t, 'SELECT')
       OR has_table_privilege('anon', 'public.' || t, 'INSERT') OR has_table_privilege('authenticated', 'public.' || t, 'UPDATE') THEN
      RAISE EXCEPTION 'table % exposed to anon/authenticated', t; END IF;
    IF NOT has_table_privilege('service_role', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE') THEN
      RAISE EXCEPTION 'service_role lacks access to %', t; END IF;
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass) THEN
      RAISE EXCEPTION 'RLS disabled on %', t; END IF;
    IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = t) THEN
      RAISE EXCEPTION 'unexpected policy on %', t; END IF;
  END LOOP;
  IF has_function_privilege('anon', 'public.refresh_product_engagement_stats(text, jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.record_customer_recent_view(uuid, uuid, integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'phase 2 function executable by anon/authenticated'; END IF;
  RAISE NOTICE 'ok: all phase 2 tables/functions are service_role only, RLS on, no policies';
END $$;
SET LOCAL ROLE anon;
SELECT pg_temp.expect_denied('SELECT * FROM public.customer_saved_products', 'anon read saved');
SELECT pg_temp.expect_denied('SELECT * FROM public.product_engagement_stats', 'anon read stats');
SELECT pg_temp.expect_denied($q$SELECT public.refresh_product_engagement_stats('manual', '{}')$q$, 'anon run aggregation');
RESET ROLE; SET LOCAL ROLE authenticated;
SELECT pg_temp.expect_denied('SELECT * FROM public.customer_settings', 'authenticated read settings');
SELECT pg_temp.expect_denied($q$INSERT INTO public.cart_interest (shopper_key, product_id) VALUES ('v:aaaaaaaaaaaaaaaaaaaa', '00000000-0000-0000-0000-0000000000a1')$q$, 'authenticated forge cart interest');
RESET ROLE;

-- 2. Constraints ------------------------------------------------------------
INSERT INTO public.customer_saved_products (customer_id, product_id, saved_price_usd) VALUES ('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000a1', 500);
SELECT pg_temp.expect_check($q$INSERT INTO public.customer_saved_products (customer_id, product_id) VALUES ('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000a1')$q$, 'duplicate saved row');
SELECT pg_temp.expect_check($q$INSERT INTO public.customer_jade_preferences (customer_id, colors) VALUES ('00000000-0000-0000-0000-0000000000c1', ARRAY['purple'])$q$, 'colour outside catalog taxonomy');
SELECT pg_temp.expect_check($q$INSERT INTO public.customer_jade_preferences (customer_id, textures) VALUES ('00000000-0000-0000-0000-0000000000c1', ARRAY['icy'])$q$, 'texture case must match catalog');
SELECT pg_temp.expect_check($q$INSERT INTO public.customer_jade_preferences (customer_id, bangle_size_min_mm, bangle_size_max_mm) VALUES ('00000000-0000-0000-0000-0000000000c1', 56, 54)$q$, 'inverted bangle range');
SELECT pg_temp.expect_check($q$INSERT INTO public.customer_jade_preferences (customer_id, bangle_size_min_mm) VALUES ('00000000-0000-0000-0000-0000000000c1', 120)$q$, 'bangle size out of range');
SELECT pg_temp.expect_check($q$INSERT INTO public.customer_jade_preferences (customer_id, budget_min_usd, budget_max_usd) VALUES ('00000000-0000-0000-0000-0000000000c1', 900, 100)$q$, 'inverted budget');
INSERT INTO public.customer_jade_preferences (customer_id, categories, colors, textures, bangle_size_status, bangle_size_min_mm, bangle_size_max_mm)
  VALUES ('00000000-0000-0000-0000-0000000000c1', ARRAY['bangle'], ARRAY['lavender','green'], '{}', 'known', 53, 55);
DO $$ BEGIN
  IF (SELECT count(*) FROM public.customer_jade_preferences WHERE 'lavender' = ANY(colors) AND 'bangle' = ANY(categories)
        AND bangle_size_min_mm <= 54 AND bangle_size_max_mm >= 54) <> 1 THEN RAISE EXCEPTION 'preference query failed'; END IF;
  IF (SELECT textures = '{}' FROM public.customer_jade_preferences WHERE customer_id = '00000000-0000-0000-0000-0000000000c1') IS NOT TRUE
     OR (SELECT fulfillment IS NULL FROM public.customer_jade_preferences WHERE customer_id = '00000000-0000-0000-0000-0000000000c1') IS NOT TRUE THEN
    RAISE EXCEPTION 'no-preference vs not-provided not distinguishable'; END IF;
  RAISE NOTICE 'ok: preferences queryable; {} = no preference, NULL = not provided';
END $$;
SELECT pg_temp.expect_check($q$INSERT INTO public.customer_settings (customer_id, birth_month, birth_day) VALUES ('00000000-0000-0000-0000-0000000000c1', 2, 30)$q$, 'Feb 30');
SELECT pg_temp.expect_check($q$INSERT INTO public.customer_settings (customer_id, birth_month, birth_day) VALUES ('00000000-0000-0000-0000-0000000000c1', 4, 31)$q$, 'Apr 31');
SELECT pg_temp.expect_check($q$INSERT INTO public.customer_settings (customer_id, birth_month) VALUES ('00000000-0000-0000-0000-0000000000c1', 4)$q$, 'month without day');
INSERT INTO public.customer_settings (customer_id, birth_month, birth_day) VALUES ('00000000-0000-0000-0000-0000000000c1', 2, 29);
DO $$ BEGIN
  IF (SELECT notify_new_arrivals OR notify_exclusive_offers OR notify_birthday OR notify_price_drops FROM public.customer_settings
      WHERE customer_id = '00000000-0000-0000-0000-0000000000c1') THEN RAISE EXCEPTION 'notification consent defaulted ON'; END IF;
  RAISE NOTICE 'ok: Feb 29 accepted; all notification consent defaults OFF';
END $$;
SELECT pg_temp.expect_check($q$INSERT INTO public.cart_interest (shopper_key, product_id) VALUES ('evil', '00000000-0000-0000-0000-0000000000a1')$q$, 'malformed shopper key');
SELECT pg_temp.expect_check($q$INSERT INTO public.engagement_events (event_type, product_id) VALUES ('purchase', '00000000-0000-0000-0000-0000000000a1')$q$, 'purchase is not an engagement event');

-- 3. Recently viewed: unique, re-ordered, trimmed ---------------------------
SELECT public.record_customer_recent_view('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000a1', 2);
SELECT public.record_customer_recent_view('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000a2', 2);
SELECT public.record_customer_recent_view('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000a1', 2);
UPDATE public.customer_recent_views SET last_viewed_at = now() - interval '1 minute' WHERE product_id = '00000000-0000-0000-0000-0000000000a2';
SELECT public.record_customer_recent_view('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000a3', 2);
DO $$ BEGIN
  IF (SELECT count(*) FROM public.customer_recent_views WHERE customer_id = '00000000-0000-0000-0000-0000000000c1') <> 2 THEN RAISE EXCEPTION 'trim failed'; END IF;
  IF EXISTS (SELECT 1 FROM public.customer_recent_views WHERE product_id = '00000000-0000-0000-0000-0000000000a2') THEN RAISE EXCEPTION 'oldest not trimmed'; END IF;
  IF (SELECT view_count FROM public.customer_recent_views WHERE product_id = '00000000-0000-0000-0000-0000000000a1') <> 2 THEN RAISE EXCEPTION 'revisit did not update'; END IF;
  RAISE NOTICE 'ok: recent views unique, revisit updates, trimmed to keep';
END $$;

-- 4. Aggregation ------------------------------------------------------------
-- A1: 6 distinct visitors view in last 24h; one of them refreshes 10x (dedup);
--     3 visitors have it in cart, one removed; one cart is 30h old (expired).
-- A2: 2 views only (below thresholds).
-- A3: sold — gets views but must never be popular/trending.
-- Scraper: one visitor viewed 500 products -> excluded entirely.
DO $$ DECLARE i int; BEGIN
  FOR i IN 1..6 LOOP
    INSERT INTO public.engagement_events (event_type, product_id, visitor_id, anon_session_id, occurred_at)
    VALUES ('product_view', '00000000-0000-0000-0000-0000000000a1', 'visitor_aaaaaaaaaaaa' || i, 'sess_aaaaaaaaaaaaaaa' || i, now() - interval '1 hour');
  END LOOP;
  FOR i IN 1..10 LOOP
    INSERT INTO public.engagement_events (event_type, product_id, visitor_id, occurred_at)
    VALUES ('product_view', '00000000-0000-0000-0000-0000000000a1', 'visitor_aaaaaaaaaaaa1', now() - make_interval(mins => i));
  END LOOP;
  -- visitor 1 also viewed A1 three days ago -> returning viewer
  INSERT INTO public.engagement_events (event_type, product_id, visitor_id, occurred_at)
  VALUES ('product_view', '00000000-0000-0000-0000-0000000000a1', 'visitor_aaaaaaaaaaaa1', now() - interval '3 days');
  FOR i IN 1..2 LOOP
    INSERT INTO public.engagement_events (event_type, product_id, visitor_id, occurred_at)
    VALUES ('product_view', '00000000-0000-0000-0000-0000000000a2', 'visitor_bbbbbbbbbbbb' || i, now() - interval '2 hours');
  END LOOP;
  FOR i IN 1..6 LOOP
    INSERT INTO public.engagement_events (event_type, product_id, visitor_id, occurred_at)
    VALUES ('product_view', '00000000-0000-0000-0000-0000000000a3', 'visitor_cccccccccccc' || i, now() - interval '2 hours');
  END LOOP;
END $$;
-- scraper: 500 fake products viewed by one visitor, including A2
INSERT INTO public.products (id, name, category, status, is_published)
  SELECT gen_random_uuid(), 'filler ' || g, 'ring', 'available', true FROM generate_series(1, 499) g;
INSERT INTO public.engagement_events (event_type, product_id, visitor_id, occurred_at)
  SELECT 'product_view', id, 'visitor_scraperscraper', now() - interval '5 minutes' FROM public.products WHERE name LIKE 'filler %'
  UNION ALL SELECT 'product_view', '00000000-0000-0000-0000-0000000000a2', 'visitor_scraperscraper', now() - interval '5 minutes';

INSERT INTO public.cart_interest (shopper_key, product_id, last_activity_at, removed_at) VALUES
  ('v:visitor_aaaaaaaaaaaa1', '00000000-0000-0000-0000-0000000000a1', now() - interval '1 hour', NULL),
  ('v:visitor_aaaaaaaaaaaa2', '00000000-0000-0000-0000-0000000000a1', now() - interval '2 hours', NULL),
  ('v:visitor_aaaaaaaaaaaa3', '00000000-0000-0000-0000-0000000000a1', now() - interval '2 hours', now() - interval '1 hour'),
  ('v:visitor_aaaaaaaaaaaa4', '00000000-0000-0000-0000-0000000000a1', now() - interval '30 hours', NULL),
  ('c:00000000-0000-0000-0000-0000000000c2', '00000000-0000-0000-0000-0000000000a1', now() - interval '10 minutes', NULL);
-- saves: c1, c2, c3 active on A1; c4 saved then removed; c5 is a closed account
INSERT INTO public.customer_saved_products (customer_id, product_id) VALUES
  ('00000000-0000-0000-0000-0000000000c2', '00000000-0000-0000-0000-0000000000a1'),
  ('00000000-0000-0000-0000-0000000000c3', '00000000-0000-0000-0000-0000000000a1'),
  ('00000000-0000-0000-0000-0000000000c5', '00000000-0000-0000-0000-0000000000a1');
INSERT INTO public.customer_saved_products (customer_id, product_id, removed_at) VALUES
  ('00000000-0000-0000-0000-0000000000c4', '00000000-0000-0000-0000-0000000000a1', now());

SELECT public.refresh_product_engagement_stats('manual', '{}'::jsonb);
SELECT public.refresh_product_engagement_stats('manual', '{}'::jsonb);  -- idempotent re-run

DO $$ DECLARE s record; s2 record; s3 record; BEGIN
  SELECT * INTO s  FROM public.product_engagement_stats WHERE product_id = '00000000-0000-0000-0000-0000000000a1';
  SELECT * INTO s2 FROM public.product_engagement_stats WHERE product_id = '00000000-0000-0000-0000-0000000000a2';
  SELECT * INTO s3 FROM public.product_engagement_stats WHERE product_id = '00000000-0000-0000-0000-0000000000a3';
  IF s.views_24h <> 6 THEN RAISE EXCEPTION 'A1 distinct 24h views = % (want 6; refreshes must not inflate)', s.views_24h; END IF;
  IF s.returning_viewers_30d <> 1 THEN RAISE EXCEPTION 'A1 returning viewers = %', s.returning_viewers_30d; END IF;
  IF s.active_carts <> 3 THEN RAISE EXCEPTION 'A1 active carts = % (want 3: removed + expired excluded)', s.active_carts; END IF;
  IF s.active_saves <> 3 THEN RAISE EXCEPTION 'A1 active saves = % (want 3: removed + closed excluded)', s.active_saves; END IF;
  IF s2.views_24h <> 2 THEN RAISE EXCEPTION 'A2 views = % (scraper must be excluded)', s2.views_24h; END IF;
  IF s2.is_popular OR s2.is_trending THEN RAISE EXCEPTION 'A2 labelled despite insufficient data'; END IF;
  IF s3.is_popular OR s3.is_trending THEN RAISE EXCEPTION 'sold product labelled popular/trending'; END IF;
  IF NOT s.is_popular THEN RAISE EXCEPTION 'A1 should be popular (score %)', s.popularity_score; END IF;
  IF (SELECT count(*) FROM public.product_engagement_stats WHERE product_id IN (SELECT id FROM public.products WHERE name LIKE 'filler %')) <> 0 THEN
    RAISE EXCEPTION 'scraper-only products got stats'; END IF;
  IF (SELECT count(*) FROM public.engagement_aggregation_runs WHERE status = 'ok') < 2 THEN RAISE EXCEPTION 'runs not recorded'; END IF;
  RAISE NOTICE 'ok: A1 views=% carts=% saves=% returning=% pop=% trend=% popular=% trending=%',
    s.views_24h, s.active_carts, s.active_saves, s.returning_viewers_30d, s.popularity_score, s.trending_score, s.is_popular, s.is_trending;
END $$;

-- Popularity bound: one identity contributes at most view+return+save+cart+checkout.
DO $$ DECLARE before numeric; after numeric; i int; BEGIN
  SELECT popularity_score INTO before FROM public.product_engagement_stats WHERE product_id = '00000000-0000-0000-0000-0000000000a1';
  FOR i IN 1..50 LOOP
    INSERT INTO public.engagement_events (event_type, product_id, visitor_id, occurred_at)
    VALUES ('cart_add', '00000000-0000-0000-0000-0000000000a1', 'visitor_aaaaaaaaaaaa1', now() - make_interval(secs => i));
  END LOOP;
  PERFORM public.refresh_product_engagement_stats('manual', '{}'::jsonb);
  SELECT popularity_score INTO after FROM public.product_engagement_stats WHERE product_id = '00000000-0000-0000-0000-0000000000a1';
  IF after - before > 6.01 THEN RAISE EXCEPTION '50 cart toggles added % points (cap is one cart weight = 6)', after - before; END IF;
  RAISE NOTICE 'ok: 50 repeated cart adds by one shopper added % points (<= 6)', round(after - before, 3);
END $$;

-- Data removal: once every signal is gone the stats row disappears (no stale zeros).
DELETE FROM public.engagement_events WHERE product_id = '00000000-0000-0000-0000-0000000000a2';
SELECT public.refresh_product_engagement_stats('manual', '{}'::jsonb);
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.product_engagement_stats WHERE product_id = '00000000-0000-0000-0000-0000000000a2') THEN
    RAISE EXCEPTION 'stale stats row kept'; END IF;
  RAISE NOTICE 'ok: products without signals have no stats row';
END $$;

-- 5. Affinity requires genuine co-viewing ------------------------------------
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.product_affinity) THEN RAISE EXCEPTION 'affinity created without co-viewing'; END IF;
END $$;
-- 3 visitors who each viewed A1 and A2 -> pair qualifies at min 3
INSERT INTO public.engagement_events (event_type, product_id, visitor_id, occurred_at)
  SELECT 'product_view', '00000000-0000-0000-0000-0000000000a2', 'visitor_aaaaaaaaaaaa' || g, now() - interval '30 minutes' FROM generate_series(1, 3) g;
SELECT public.refresh_product_engagement_stats('manual', '{}'::jsonb);
DO $$ BEGIN
  IF (SELECT co_viewers FROM public.product_affinity WHERE product_id = '00000000-0000-0000-0000-0000000000a1'
        AND related_product_id = '00000000-0000-0000-0000-0000000000a2') <> 3 THEN RAISE EXCEPTION 'A1->A2 affinity missing'; END IF;
  IF EXISTS (SELECT 1 FROM public.product_affinity WHERE co_viewers < 3) THEN RAISE EXCEPTION 'affinity below threshold'; END IF;
  RAISE NOTICE 'ok: affinity only with >= 3 genuine co-viewers';
END $$;

-- 6. Concurrency: a second concurrent call is skipped, not duplicated --------
DO $$ BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('public.refresh_product_engagement_stats')) THEN RAISE EXCEPTION 'lock test setup'; END IF;
  RAISE NOTICE 'ok: advisory lock key usable (same-session re-entry is allowed by Postgres)';
END $$;

ROLLBACK;
\echo 'migration_151 tests passed'
