-- Tests for migration_144 ("Mark sold"). Run ONLY on a throwaway local
-- database with every migration applied. Everything is rolled back.
--   psql -v ON_ERROR_STOP=1 -d <local db> -f supabase/tests/migration_144_test.sql
BEGIN;
CREATE TEMP TABLE t (k text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO t (k) VALUES ('ring'), ('plain'), ('ship'), ('batch'), ('busy'), ('gone'), ('off');
INSERT INTO products (id, name, category, slug, public_id, tier, size, status, quick_ship, is_published, price_display_usd, images, created_at, published_at)
SELECT id, 'ZZTEST ' || k, 'ring', 'zz', 'zz' || left(md5(k), 8), ARRAY['Icy'], '18', CASE k WHEN 'gone' THEN 'sold' ELSE 'available' END, k = 'ship', true, 185, ARRAY['wm/a.webp'], now() - interval '101 days', now() - interval '100 days' FROM t;
INSERT INTO product_options (product_id, label, status) SELECT t.id, o.label, o.status FROM t, (VALUES ('US 7', 'available'), ('US 8', 'available'), ('US 9', 'sold')) o(label, status) WHERE k IN ('ring', 'busy');
INSERT INTO inventory_batches (id, name, goods_cost_usd) VALUES ('00000000-0000-4000-8000-000000000001', 'ZZTEST', 500);
INSERT INTO inventory_batch_items (batch_id, product_id, assigned_inventory_cost_usd) SELECT '00000000-0000-4000-8000-000000000001', id, 100 FROM t WHERE k = 'batch';
-- One size in someone's checkout protects the whole listing.
SELECT claim_checkout_holds('zz-hold-ref-000000000144', jsonb_build_array(jsonb_build_object('product_id', product_id, 'option_id', o.id)), now() + interval '30 min')
  FROM product_options o JOIN t ON t.id = o.product_id WHERE k = 'busy' AND label = 'US 7';
SELECT listing_lifecycle_apply('delist', ARRAY(SELECT id FROM t WHERE k = 'off'), gen_random_uuid(), 'test', '{}');
CREATE TEMP TABLE before AS SELECT t.k, to_jsonb(p) - 'status' AS j FROM products p JOIN t USING (id);
CREATE TEMP TABLE n AS SELECT (SELECT count(*) FROM orders) o, (SELECT count(*) FROM order_items) i;

CREATE TEMP TABLE r AS SELECT t.k, concat_ws(':', e ->> 'result', e ->> 'reason') AS got
  FROM jsonb_array_elements(listing_lifecycle_apply('mark_sold', ARRAY(SELECT id FROM t), '00000000-0000-4000-8000-000000000144', 'test', '{"note":"supplier sold it"}')) e JOIN t ON t.id = (e ->> 'id')::uuid;

DO $$
DECLARE w record; v jsonb; ids uuid[];
BEGIN
  FOR w IN SELECT * FROM (VALUES ('ring', 'done'), ('plain', 'done'), ('ship', 'skipped:owned_stock'), ('batch', 'skipped:owned_stock'),
      ('busy', 'skipped:in_checkout'), ('gone', 'skipped:sold'), ('off', 'skipped:already_delisted')) x(k, want) LOOP
    ASSERT (SELECT got FROM r WHERE k = w.k) = w.want, format('%s: got %s, want %s', w.k, (SELECT got FROM r WHERE k = w.k), w.want);
  END LOOP;
  ASSERT (SELECT bool_and(o.status = 'sold') AND count(*) = 3 FROM product_options o JOIN t ON t.id = o.product_id WHERE k = 'ring'), 'every size sold';
  ASSERT (SELECT count(*) = 1 FROM product_options o JOIN t ON t.id = o.product_id WHERE k = 'busy' AND o.status = 'sold'), 'protected sizes untouched';
  ASSERT (SELECT p.status = 'sold' AND p.is_published FROM products p JOIN t USING (id) WHERE k = 'ring'), 'sold and still public';
  ASSERT NOT EXISTS (SELECT 1 FROM products p JOIN t USING (id) JOIN before b USING (k) WHERE to_jsonb(p) - 'status' <> b.j), 'nothing else on any product changed';
  ASSERT (SELECT n.o = (SELECT count(*) FROM orders) AND n.i = (SELECT count(*) FROM order_items) FROM n), 'no order created';
  SELECT e.new_state -> 'options_marked_sold' INTO v FROM product_lifecycle_events e JOIN t ON t.id = e.product_id WHERE k = 'ring' AND action = 'mark_sold';
  ASSERT jsonb_array_length(v) = 2 AND v::text NOT LIKE '%US 9%', 'history lists only the sizes this changed';
  ASSERT (SELECT review_state = 'not_listed' FROM listing_health JOIN t USING (id) WHERE k = 'ring'), 'left the review queue';
  SELECT array_agg(id) INTO ids FROM t WHERE k = 'ring';
  ASSERT listing_lifecycle_apply('mark_sold', ids, '00000000-0000-4000-8000-000000000144', 'test', '{}') -> 0 ->> 'result' = 'already_done', 'retry does nothing';
  BEGIN
    PERFORM claim_checkout_holds('zz-hold-ref-000000000145', jsonb_build_array(jsonb_build_object('product_id', ids[1], 'option_id', NULL)), now() + interval '30 min');
    ASSERT false, 'checkout opened on a sold piece';
  EXCEPTION WHEN raise_exception THEN ASSERT SQLERRM LIKE 'PRODUCT_UNAVAILABLE:%', SQLERRM; END;
  RAISE NOTICE 'ALL PASSED';
END $$;
ROLLBACK;
