-- Tests for migration_142 (product lifecycle). Run ONLY on a throwaway local
-- database with every migration applied. Everything is rolled back.
--   psql -v ON_ERROR_STOP=1 -d <local db> -f supabase/tests/migration_142_test.sql
BEGIN;
UPDATE listing_review_settings SET default_interval_days = 60, price_tiers_enabled = false, refresh_interval_days = 90;

CREATE TEMP TABLE t (k text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
CREATE FUNCTION pg_temp.mk(p_k text, p_age int, p_status text DEFAULT 'available', p_ship boolean DEFAULT false, p_pub boolean DEFAULT true, p_price numeric DEFAULT 1000, p_sale numeric DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO t (k) VALUES (p_k) RETURNING id INTO v;
  INSERT INTO products (id, name, category, slug, public_id, tier, size, status, quick_ship, is_published, price_display_usd, sale_price_usd, images, created_at, published_at)
  VALUES (v, 'ZZTEST ' || p_k, 'bangle', 'zz', 'zz' || left(md5(p_k), 8), ARRAY['Icy'], '56', p_status, p_ship, p_pub, p_price, p_sale, ARRAY['wm/a.webp','wm/b.webp'],
          now() - make_interval(days => p_age + 1), now() - make_interval(days => p_age));
  RETURN v;
END $$;
CREATE FUNCTION pg_temp.id(p_k text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM t WHERE k = p_k $$;
CREATE FUNCTION pg_temp.state(p_k text) RETURNS text LANGUAGE sql AS $$ SELECT review_state FROM listing_health WHERE id = pg_temp.id(p_k) $$;
CREATE FUNCTION pg_temp.act(p_action text, p_keys text[], p_params jsonb DEFAULT '{}', p_op uuid DEFAULT gen_random_uuid()) RETURNS jsonb LANGUAGE sql AS $$
  SELECT listing_lifecycle_apply(p_action, ARRAY(SELECT id FROM t WHERE k = ANY (p_keys)), p_op, 'test', p_params) $$;
CREATE FUNCTION pg_temp.res(p jsonb, p_k text) RETURNS text LANGUAGE sql AS $$
  SELECT concat_ws(':', e ->> 'result', e ->> 'reason') FROM jsonb_array_elements(p) e WHERE (e ->> 'id')::uuid = pg_temp.id(p_k) $$;
CREATE FUNCTION pg_temp.eq(p_label text, p_got anyelement, p_want anyelement) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'FAIL %: got %, want %', p_label, p_got, p_want; END IF;
  RAISE NOTICE 'ok  %', p_label;
END $$;

SELECT pg_temp.mk('s61', 61), pg_temp.mk('s61sale', 61, 'on_sale', false, true, 1000, 800), pg_temp.mk('s59', 59), pg_temp.mk('ship200', 200, 'available', true),
       pg_temp.mk('sold200', 200, 'sold'), pg_temp.mk('draft200', 200, 'available', false, false), pg_temp.mk('arch200', 200, 'archived'),
       pg_temp.mk('hi100', 100, 'available', false, true, 12000), pg_temp.mk('ship20', 20, 'available', true), pg_temp.mk('ship120', 120, 'available', true),
       pg_temp.mk('prot', 100), pg_temp.mk('prot2', 100), pg_temp.mk('prot3', 100), pg_temp.mk('prot4', 100), pg_temp.mk('lapsed', 100), pg_temp.mk('done', 100);

-- 1–5: eligibility
SELECT pg_temp.eq('1 sourced 61d is due', pg_temp.state('s61'), 'due'), pg_temp.eq('2 on-sale 61d is due', pg_temp.state('s61sale'), 'due'),
       pg_temp.eq('3 59d is not due', pg_temp.state('s59'), 'current'), pg_temp.eq('4 Ship Now 200d is excluded', pg_temp.state('ship200'), 'ship_now'),
       pg_temp.eq('5 sold is excluded', pg_temp.state('sold200'), 'not_listed'), pg_temp.eq('draft is excluded', pg_temp.state('draft200'), 'not_listed'),
       pg_temp.eq('archived is excluded', pg_temp.state('arch200'), 'not_listed');
-- A physical piece whose Ship Now toggle is off still never enters the queue.
UPDATE products SET inventory_type = 'available_now' WHERE id = pg_temp.id('s61');
SELECT pg_temp.eq('mislabelled physical piece is excluded', pg_temp.state('s61'), 'ship_now');
UPDATE products SET inventory_type = NULL WHERE id = pg_temp.id('s61');

-- 6–7: ordinary edits don't touch the timer
UPDATE products SET price_display_usd = 1500, name = 'ZZTEST edited', description = 'x', images = ARRAY['wm/c.webp'], status = 'on_sale', sale_price_usd = 900, is_clearance = true, renewed_at = now() WHERE id = pg_temp.id('s61');
SELECT pg_temp.eq('6/7 price edit, sale, renew keep it due', pg_temp.state('s61'), 'due');

-- Policy tiers: regular price decides, never the sale price
SELECT pg_temp.eq('tiers off: 60 days for all', (SELECT review_interval_days FROM listing_health WHERE id = pg_temp.id('hi100')), 60);
UPDATE listing_review_settings SET price_tiers_enabled = true;
UPDATE products SET status = 'on_sale', sale_price_usd = 1500 WHERE id = pg_temp.id('hi100');
SELECT pg_temp.eq('tiers on: $12k is 120 days even at a $1.5k sale price', (SELECT review_interval_days FROM listing_health WHERE id = pg_temp.id('hi100')), 120),
       pg_temp.eq('tiers on: not due at 100 days', pg_temp.state('hi100'), 'current');
UPDATE listing_review_settings SET price_tiers_enabled = false;

-- 8–9: confirm, snooze, exempt
SELECT pg_temp.eq('9 snooze', pg_temp.res(pg_temp.act('snooze', ARRAY['s61'], jsonb_build_object('until', now() + interval '7 days')), 's61'), 'done');
SELECT pg_temp.eq('9 snoozed', pg_temp.state('s61'), 'snoozed'),
       pg_temp.eq('9 snooze is not a confirmation', (SELECT last_availability_confirmed_at FROM product_listing_state WHERE product_id = pg_temp.id('s61')), NULL::timestamptz);
SELECT pg_temp.eq('8 confirm', pg_temp.res(pg_temp.act('confirm', ARRAY['s61']), 's61'), 'done');
SELECT pg_temp.eq('8 timer restarts', pg_temp.state('s61'), 'current'),
       pg_temp.eq('8 price and sale kept', (SELECT price_display_usd::text || '/' || sale_price_usd || '/' || status FROM products WHERE id = pg_temp.id('s61')), '1500.00/900.00/on_sale');
SELECT pg_temp.eq('exempt', pg_temp.res(pg_temp.act('exempt', ARRAY['hi100'], '{"note":"owner piece"}'), 'hi100'), 'done');
SELECT pg_temp.eq('exempt leaves the queue', pg_temp.state('hi100'), 'exempt');
SELECT pg_temp.eq('unexempt', pg_temp.res(pg_temp.act('unexempt', ARRAY['hi100']), 'hi100'), 'done');
SELECT pg_temp.eq('unexempt returns', pg_temp.state('hi100'), 'due');
SELECT pg_temp.eq('Ship Now cannot be confirmed', pg_temp.res(pg_temp.act('confirm', ARRAY['ship200']), 'ship200'), 'skipped:ship_now');

-- 10–13, 21: delist and relist keep everything else
INSERT INTO inventory_batches (id, name, goods_cost_usd) VALUES ('00000000-0000-4000-8000-000000000001', 'ZZTEST', 500);
INSERT INTO inventory_batch_items (batch_id, product_id, assigned_inventory_cost_usd) VALUES ('00000000-0000-4000-8000-000000000001', pg_temp.id('s61sale'), 123.45);
CREATE TEMP TABLE snap AS SELECT to_jsonb(p) - 'is_published' AS j FROM products p WHERE id = pg_temp.id('s61sale');
CREATE TEMP TABLE money AS SELECT (SELECT count(*) FROM orders) o, (SELECT count(*) FROM order_items) oi, (SELECT count(*) FROM product_costs) pc, (SELECT sum(assigned_inventory_cost_usd) FROM inventory_batch_items) c, (SELECT count(*) FROM inventory_batch_items) n;
SELECT pg_temp.eq('10 delist', pg_temp.res(pg_temp.act('delist', ARRAY['s61sale'], '{"reason":"supplier_sold","note":"gone"}'), 's61sale'), 'done');
SELECT pg_temp.eq('10 not published', (SELECT is_published FROM products WHERE id = pg_temp.id('s61sale')), false),
       pg_temp.eq('11 nothing else on the product changed', (SELECT to_jsonb(p) - 'is_published' FROM products p WHERE id = pg_temp.id('s61sale')), (SELECT j FROM snap)),
       pg_temp.eq('12/20/21 no order, cost, batch or revenue change', (SELECT row((SELECT count(*) FROM orders), (SELECT count(*) FROM order_items), (SELECT count(*) FROM product_costs), (SELECT sum(assigned_inventory_cost_usd) FROM inventory_batch_items), (SELECT count(*) FROM inventory_batch_items))::text), (SELECT row(m.*)::text FROM money m)),
       pg_temp.eq('12 still in its batch', (SELECT batch_name FROM listing_health WHERE id = pg_temp.id('s61sale')), 'ZZTEST');
DO $$ BEGIN
  UPDATE products SET is_published = true WHERE id = pg_temp.id('s61sale');
  RAISE EXCEPTION 'FAIL: delisted piece was republished directly';
EXCEPTION WHEN check_violation THEN RAISE NOTICE 'ok  republishing around relist is refused'; END $$;
DO $$ BEGIN
  PERFORM claim_checkout_holds('zz-hold-ref-000000000001', jsonb_build_array(jsonb_build_object('product_id', pg_temp.id('s61sale'), 'option_id', NULL)), now() + interval '30 min');
  RAISE EXCEPTION 'FAIL: checkout opened on a delisted piece';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM LIKE 'PRODUCT_UNAVAILABLE:%' THEN RAISE NOTICE 'ok  15 delisted piece cannot enter checkout'; ELSE RAISE; END IF; END $$;
SELECT pg_temp.eq('13 relist needs confirmation', pg_temp.res(pg_temp.act('relist', ARRAY['s61sale']), 's61sale'), 'skipped:needs_confirmation');
SELECT pg_temp.eq('13 relist', pg_temp.res(pg_temp.act('relist', ARRAY['s61sale'], '{"confirmed_available":true}'), 's61sale'), 'done');
SELECT pg_temp.eq('13 same row, id, URL and dates', (SELECT to_jsonb(p) - 'is_published' FROM products p WHERE id = pg_temp.id('s61sale')), (SELECT j FROM snap)),
       pg_temp.eq('13 relist counts as a confirmation', pg_temp.state('s61sale'), 'current'),
       pg_temp.eq('13 public again', (SELECT lifecycle FROM listing_health WHERE id = pg_temp.id('s61sale')), 'listed');

-- 14, 16: protections, mixed selection
INSERT INTO product_reservations (product_id, reservation_code_hash, expires_at) VALUES (pg_temp.id('prot'), 'x', now() + interval '1 day');
SELECT claim_checkout_holds('zz-hold-ref-000000000002', jsonb_build_array(jsonb_build_object('product_id', pg_temp.id('prot2'), 'option_id', NULL)), now() + interval '30 min');
INSERT INTO orders (id, order_number, order_status, capture_status, source) VALUES ('00000000-0000-4000-8000-0000000000a1', 'ZZ1', 'awaiting_vendor_confirmation', 'authorized', 'stripe'), ('00000000-0000-4000-8000-0000000000a2', 'ZZ2', 'order_cancelled', 'authorization_canceled', 'stripe'), ('00000000-0000-4000-8000-0000000000a3', 'ZZ3', 'delivered', 'captured', 'stripe');
INSERT INTO order_items (order_id, product_id, product_name, price_usd) VALUES ('00000000-0000-4000-8000-0000000000a1', pg_temp.id('prot3'), 'x', 1), ('00000000-0000-4000-8000-0000000000a2', pg_temp.id('lapsed'), 'x', 1), ('00000000-0000-4000-8000-0000000000a3', pg_temp.id('done'), 'x', 1);
INSERT INTO livestreams (id, title) VALUES ('00000000-0000-4000-8000-0000000000b1', 'ZZ');
INSERT INTO livestream_items (livestream_id, code, product_id, title_snapshot, price, status, checkout_active, checkout_expires_at) VALUES ('00000000-0000-4000-8000-0000000000b1', 'A1', pg_temp.id('prot4'), 'x', 1, 'checkout_sent', true, now() + interval '1 hour');
CREATE TEMP TABLE r1 AS SELECT pg_temp.act('delist', ARRAY['prot', 'prot2', 'prot3', 'prot4', 'lapsed', 'sold200', 'draft200', 's59'], '{}', '00000000-0000-4000-8000-0000000000c1') AS j;
SELECT pg_temp.eq('14 reservation', pg_temp.res(j, 'prot'), 'skipped:reserved'), pg_temp.eq('14 open checkout', pg_temp.res(j, 'prot2'), 'skipped:in_checkout'),
       pg_temp.eq('14 authorized payment', pg_temp.res(j, 'prot3'), 'skipped:payment_authorized'), pg_temp.eq('14 livestream claim', pg_temp.res(j, 'prot4'), 'skipped:livestream_claim'),
       pg_temp.eq('cancelled order does not protect', pg_temp.res(j, 'lapsed'), 'done'), pg_temp.eq('16 sold skipped', pg_temp.res(j, 'sold200'), 'skipped:sold'),
       pg_temp.eq('16 draft skipped', pg_temp.res(j, 'draft200'), 'skipped:draft'), pg_temp.eq('16 eligible ones still done', pg_temp.res(j, 's59'), 'done') FROM r1;
SELECT pg_temp.eq('protected is its own state', pg_temp.state('prot3'), 'protected');
SELECT pg_temp.eq('retry of the same operation does nothing', pg_temp.res(pg_temp.act('delist', ARRAY['lapsed'], '{}', '00000000-0000-4000-8000-0000000000c1'), 'lapsed'), 'already_done');
SELECT pg_temp.eq('retry logged once', (SELECT count(*) FROM product_lifecycle_events WHERE product_id = pg_temp.id('lapsed')), 1::bigint);

-- 17: filter selection = every page of the queue
SELECT pg_temp.eq('17 select-all equals the queue total',
  (listing_lifecycle_preview('confirm', NULL, '{"view":"due"}', '{}') ->> 'selected')::int, (listing_health_page('{"view":"due"}', 'most_overdue', 10, 0) ->> 'total')::int);
SELECT pg_temp.eq('17 pages never overlap or miss', (SELECT count(DISTINCT r ->> 'id') FROM generate_series(0, 2000, 50) o, jsonb_array_elements(listing_health_page('{"view":"due"}', 'price_desc', 50, o) -> 'rows') r), (listing_health_page('{"view":"due"}', 'most_overdue', 1, 0) ->> 'total')::bigint);

-- 18: refresh moves placement only
CREATE TEMP TABLE rsnap AS SELECT to_jsonb(p) - 'renewed_at' - 'effective_date' AS j FROM products p WHERE id = pg_temp.id('ship200');
SELECT pg_temp.eq('18 refresh due', (SELECT refresh_due FROM listing_health WHERE id = pg_temp.id('ship200')), true), pg_temp.eq('18 not due at 20d', (SELECT refresh_due FROM listing_health WHERE id = pg_temp.id('ship20')), false);
CREATE TEMP TABLE r2 AS SELECT pg_temp.act('refresh', ARRAY['ship200', 'ship120', 'done', 'sold200']) AS j;
SELECT pg_temp.eq('18 refresh', pg_temp.res(j, 'ship200'), 'done'), pg_temp.eq('18 sourced skipped', pg_temp.res(j, 'done'), 'skipped:sourced'), pg_temp.eq('18 sold skipped', pg_temp.res(j, 'sold200'), 'skipped:sold') FROM r2;
SELECT pg_temp.eq('18 only placement changed', (SELECT to_jsonb(p) - 'renewed_at' - 'effective_date' FROM products p WHERE id = pg_temp.id('ship200')), (SELECT j FROM rsnap)),
       pg_temp.eq('18 moves above a newer listing', (SELECT effective_date FROM products WHERE id = pg_temp.id('ship200')) > (SELECT effective_date FROM products WHERE id = pg_temp.id('ship20')), true),
       pg_temp.eq('18 refreshed pieces keep their order', (SELECT effective_date FROM products WHERE id = pg_temp.id('ship120')) > (SELECT effective_date FROM products WHERE id = pg_temp.id('ship200')), true);
SELECT pg_temp.eq('18 double click is harmless', pg_temp.res(pg_temp.act('refresh', ARRAY['ship200']), 'ship200'), 'skipped:recently_refreshed');

-- 19: filter counts equal real filtered totals
SELECT pg_temp.eq('19 available', (storefront_facet_counts(ARRAY['bangle']) -> 'status' ->> 'available')::bigint, (SELECT count(*) FROM products WHERE is_published AND category = 'bangle' AND status = 'available')),
       pg_temp.eq('19 ship now', (storefront_facet_counts(NULL) -> 'shipping' ->> 'ship_now')::bigint, (SELECT count(*) FROM products WHERE is_published AND status <> 'archived' AND quick_ship));

-- History and access
DO $$ BEGIN DELETE FROM product_lifecycle_events; RAISE EXCEPTION 'FAIL: history deleted';
EXCEPTION WHEN raise_exception THEN IF SQLERRM LIKE '%append-only%' THEN RAISE NOTICE 'ok  history is append-only'; ELSE RAISE; END IF; END $$;
SELECT pg_temp.eq('anon has no access: ' || x, has_table_privilege('anon', x, 'SELECT'), false) FROM unnest(ARRAY['listing_health', 'product_listing_state', 'product_lifecycle_events', 'listing_review_settings']) x;
SELECT pg_temp.eq('anon cannot call ' || p.proname, has_function_privilege('anon', p.oid, 'EXECUTE'), false) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'listing\_%';
ROLLBACK;
