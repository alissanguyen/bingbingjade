-- Tests for migration_146 (customer accounts) + migration_147 (engagement).
-- Run ONLY on a throwaway local database with every migration applied.
-- Everything is rolled back.
--   psql -v ON_ERROR_STOP=1 -d <local db> -f supabase/tests/migration_146_test.sql
BEGIN;

-- ── Fixtures ──────────────────────────────────────────────────────────────────
CREATE TEMP TABLE u (k text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO u (k) VALUES ('one'), ('mixed'), ('dup'), ('ownerA'), ('intruderB'), ('fresh'), ('closed'), ('other'), ('restricted');

INSERT INTO customers (id, customer_name, customer_email, paid_order_count, number_of_orders, store_credit_balance, created_at) VALUES
  ('00000000-0000-4000-8000-000000000001', 'One Order',   'one@zz.test',          1, 1, 10.00, now() - interval '400 days'),
  ('00000000-0000-4000-8000-000000000002', 'Mixed Case',  ' Mixed@ZZ.test ',      2, 2,  0,    now() - interval '300 days'),
  ('00000000-0000-4000-8000-000000000003', 'Dup Exact',   'dup@zz.test',          1, 1,  0,    now() - interval '100 days'),
  ('00000000-0000-4000-8000-000000000004', 'Dup Upper',   'DUP@zz.test',          1, 1,  0,    now() - interval '200 days'),
  ('00000000-0000-4000-8000-000000000005', 'Claimed',     'claimed@zz.test',      1, 1,  0,    now() - interval '50 days'),
  ('00000000-0000-4000-8000-000000000006', 'Closed',      'closed@zz.test',       1, 1,  0,    now() - interval '50 days'),
  ('00000000-0000-4000-8000-000000000007', 'Other Owner', 'someone-else@zz.test', 1, 1,  0,    now() - interval '50 days'),
  ('00000000-0000-4000-8000-000000000008', 'Restricted',  'restricted@zz.test',   1, 1,  0,    now() - interval '50 days');
UPDATE customers SET auth_user_id = (SELECT id FROM u WHERE k = 'ownerA'), account_activated_at = now() - interval '10 days' WHERE id = '00000000-0000-4000-8000-000000000005';
UPDATE customers SET account_status = 'closed', account_closed_at = now() WHERE id = '00000000-0000-4000-8000-000000000006';
UPDATE customers SET account_status = 'restricted' WHERE id = '00000000-0000-4000-8000-000000000008';

INSERT INTO products (id, name, category, images, color, description, price_display_usd, imported_price_vnd, acquisition_cost_usd)
VALUES ('00000000-0000-4000-8000-0000000000aa', 'ZZ Lavender Bangle', 'bangle', ARRAY['wm/a.webp'], ARRAY['lavender'], 'Soft lavender.', 1090, 12345678, 400);

INSERT INTO orders (id, order_number, customer_id, customer_email, amount_total, order_status, discount_amount_cents, fee_breakdown, created_at) VALUES
  ('00000000-0000-4000-9000-000000000001', 'ZZ-1', '00000000-0000-4000-8000-000000000001', 'one@zz.test',        100000, 'delivered', 0, '{"shipping": 15, "tax": 10.25}', now() - interval '390 days'),
  ('00000000-0000-4000-9000-000000000002', 'ZZ-2', NULL,                                    'MIXED@zz.test',      50000,  'delivered', 1000, NULL, now() - interval '290 days'),
  ('00000000-0000-4000-9000-000000000003', 'ZZ-3', NULL,                                    'mixed@zz.test ',     20000,  'order_cancelled', 0, NULL, now() - interval '280 days'),
  ('00000000-0000-4000-9000-000000000004', 'ZZ-4', '00000000-0000-4000-8000-000000000007', 'one@zz.test',        30000,  'delivered', 0, NULL, now() - interval '200 days'),
  ('00000000-0000-4000-9000-000000000005', 'ZZ-5', NULL,                                    'claimed@zz.test',    10000,  'delivered', 0, NULL, now() - interval '20 days');
INSERT INTO order_items (order_id, product_id, product_name, price_usd, quantity) VALUES
  ('00000000-0000-4000-9000-000000000001', '00000000-0000-4000-8000-0000000000aa', 'ZZ Lavender Bangle', 1000.00, 1);

INSERT INTO store_credits (code, customer_email, customer_id, remaining_amount_cents, original_amount_cents, expires_at) VALUES
  ('ZZ-SC-1', 'one@zz.test', NULL, 2500, 2500, '2027-01-31T07:59:59.999Z'),
  ('ZZ-SC-2', 'nobody@zz.test', NULL, 900, 900, NULL);

CREATE TEMP TABLE money_before AS
  SELECT (SELECT sum(amount_total) FROM orders) AS order_total,
         (SELECT sum(price_usd) FROM order_items) AS item_total,
         (SELECT sum(remaining_amount_cents) FROM store_credits) AS sc_total,
         (SELECT string_agg(code || coalesce(expires_at::text, '-'), ',' ORDER BY code) FROM store_credits) AS sc_expiry,
         (SELECT sum(store_credit_balance) FROM customers) AS legacy_balance,
         (SELECT sum(paid_order_count) FROM customers) AS paid_counts;

DO $$
DECLARE
  r jsonb; r2 jsonb; n integer; uid uuid; cid uuid;
BEGIN
  -- 1. Historical customer with one order: claims the record, links the
  --    orphan store credit, opens a review for ZZ-4 (attached to someone else).
  uid := (SELECT id FROM u WHERE k = 'one');
  r := customer_account_link(uid, '  ONE@zz.test ');
  ASSERT r ->> 'status' = 'ok', 'one: ok';
  ASSERT (r ->> 'customer_id')::uuid = '00000000-0000-4000-8000-000000000001', 'one: claimed historical record';
  ASSERT (r ->> 'activated')::boolean AND NOT (r ->> 'created')::boolean, 'one: activated, not created';
  ASSERT (r ->> 'store_credits_linked')::int = 1, 'one: store credit linked';
  ASSERT (SELECT customer_id FROM orders WHERE order_number = 'ZZ-4') = '00000000-0000-4000-8000-000000000007', 'one: order owned by another customer NOT moved';
  ASSERT EXISTS (SELECT 1 FROM customer_link_reviews WHERE kind = 'order_linked_to_other_customer' AND dedup_key = 'order_other:00000000-0000-4000-9000-000000000004'), 'one: review opened for foreign order';

  -- Repeat activation: nothing new.
  r2 := customer_account_link(uid, 'one@zz.test');
  ASSERT r2 ->> 'customer_id' = r ->> 'customer_id', 'one: same identity on repeat';
  ASSERT NOT (r2 ->> 'activated')::boolean, 'one: second login is not an activation';
  ASSERT (r2 ->> 'store_credits_linked')::int = 0 AND (r2 ->> 'orders_linked')::int = 0, 'one: repeat links nothing';
  ASSERT (SELECT count(*) FROM audit_logs WHERE action = 'customer_account_activated' AND entity_id = r ->> 'customer_id') = 1, 'one: activation audited exactly once';
  ASSERT (SELECT count(*) FROM customer_link_reviews WHERE customer_id = (r ->> 'customer_id')::uuid) = 1, 'one: review not duplicated';

  -- 2. Inconsistent capitalization / whitespace: orphan orders get linked,
  --    including the cancelled one (it is still their order history).
  r := customer_account_link((SELECT id FROM u WHERE k = 'mixed'), 'mixed@zz.test');
  ASSERT (r ->> 'customer_id')::uuid = '00000000-0000-4000-8000-000000000002', 'mixed: matched despite case/space';
  ASSERT (r ->> 'orders_linked')::int = 2, 'mixed: both orphan orders linked';
  ASSERT (SELECT customer_email FROM customers WHERE id = '00000000-0000-4000-8000-000000000002') = ' Mixed@ZZ.test ', 'mixed: stored email not rewritten';
  ASSERT (SELECT customer_email FROM orders WHERE order_number = 'ZZ-2') = 'MIXED@zz.test', 'mixed: checkout email snapshot untouched';

  -- 3. Duplicate legacy records: exact match wins, review opened once.
  r := customer_account_link((SELECT id FROM u WHERE k = 'dup'), 'Dup@ZZ.test');
  ASSERT (r ->> 'customer_id')::uuid = '00000000-0000-4000-8000-000000000003', 'dup: exact-normalized record chosen';
  ASSERT (r ->> 'reviews_opened')::int = 1, 'dup: duplicate review opened';
  ASSERT (SELECT auth_user_id FROM customers WHERE id = '00000000-0000-4000-8000-000000000004') IS NULL, 'dup: other record left unclaimed';
  r := customer_account_link((SELECT id FROM u WHERE k = 'dup'), 'dup@zz.test');
  ASSERT (SELECT count(*) FROM customer_link_reviews WHERE dedup_key = 'duplicates:dup@zz.test') = 1, 'dup: idempotent review';

  -- 4. Already claimed by another auth account → conflict, nothing handed over.
  r := customer_account_link((SELECT id FROM u WHERE k = 'intruderB'), 'claimed@zz.test');
  ASSERT r ->> 'status' = 'conflict' AND r ->> 'customer_id' IS NULL, 'claimed: conflict';
  ASSERT (SELECT auth_user_id FROM customers WHERE id = '00000000-0000-4000-8000-000000000005') = (SELECT id FROM u WHERE k = 'ownerA'), 'claimed: ownership unchanged';
  ASSERT (SELECT customer_id FROM orders WHERE order_number = 'ZZ-5') IS NULL, 'claimed: orphan order NOT linked on conflict';
  -- The rightful owner still gets in and gets the orphan order.
  r := customer_account_link((SELECT id FROM u WHERE k = 'ownerA'), 'claimed@zz.test');
  ASSERT r ->> 'status' = 'ok' AND NOT (r ->> 'activated')::boolean, 'claimed: owner ok, not re-activated';
  ASSERT (SELECT customer_id FROM orders WHERE order_number = 'ZZ-5') = '00000000-0000-4000-8000-000000000005', 'claimed: owner gets orphan order';

  -- 5. Brand-new customer.
  r := customer_account_link((SELECT id FROM u WHERE k = 'fresh'), 'Fresh@ZZ.test');
  ASSERT (r ->> 'created')::boolean, 'fresh: created';
  SELECT id INTO cid FROM customers WHERE customer_email = 'fresh@zz.test';
  ASSERT cid = (r ->> 'customer_id')::uuid, 'fresh: stored normalized';
  ASSERT (SELECT paid_order_count = 0 AND number_of_orders = 0 AND first_paid_order_at IS NULL FROM customers WHERE id = cid), 'fresh: no purchase history invented';
  ASSERT (SELECT account_activated_at IS NOT NULL FROM customers WHERE id = cid), 'fresh: activation recorded';
  r2 := customer_account_link((SELECT id FROM u WHERE k = 'fresh'), 'fresh@zz.test');
  ASSERT r2 ->> 'customer_id' = r ->> 'customer_id' AND NOT (r2 ->> 'created')::boolean, 'fresh: no duplicate on repeat';
  ASSERT (SELECT count(*) FROM customers WHERE lower(btrim(customer_email)) = 'fresh@zz.test') = 1, 'fresh: exactly one record';

  -- 6. Closed / restricted accounts are never re-opened by a login.
  r := customer_account_link((SELECT id FROM u WHERE k = 'closed'), 'closed@zz.test');
  ASSERT r ->> 'status' = 'closed', 'closed: refused';
  ASSERT (SELECT auth_user_id IS NULL AND account_status = 'closed' FROM customers WHERE id = '00000000-0000-4000-8000-000000000006'), 'closed: not reclaimed';
  r := customer_account_link((SELECT id FROM u WHERE k = 'restricted'), 'restricted@zz.test');
  ASSERT r ->> 'status' = 'restricted', 'restricted: refused';

  -- 7. Bad input.
  BEGIN
    PERFORM customer_account_link(gen_random_uuid(), 'not-an-email');
    ASSERT false, 'invalid email must raise';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;

  -- 8. Rate limit: 2 allowed, third refused, other key unaffected.
  ASSERT customer_auth_rate_check('t', 'k1', 60, 2), 'rate 1';
  ASSERT customer_auth_rate_check('t', 'k1', 60, 2), 'rate 2';
  ASSERT NOT customer_auth_rate_check('t', 'k1', 60, 2), 'rate 3 refused';
  ASSERT customer_auth_rate_check('t', 'k2', 60, 2), 'rate other key';
END $$;

-- Financial integrity: nothing monetary moved.
DO $$
BEGIN
  ASSERT (SELECT
            b.order_total = (SELECT sum(amount_total) FROM orders)
        AND b.item_total = (SELECT sum(price_usd) FROM order_items)
        AND b.sc_total = (SELECT sum(remaining_amount_cents) FROM store_credits)
        AND b.sc_expiry = (SELECT string_agg(code || coalesce(expires_at::text, '-'), ',' ORDER BY code) FROM store_credits)
        AND b.legacy_balance = (SELECT sum(store_credit_balance) FROM customers WHERE customer_email NOT LIKE 'fresh%')
        AND b.paid_counts = (SELECT sum(paid_order_count) FROM customers)
          FROM money_before b), 'money, balances, expiries and counters unchanged';
  ASSERT (SELECT customer_id FROM store_credits WHERE code = 'ZZ-SC-2') IS NULL, 'unrelated store credit untouched';
END $$;

-- ── Product snapshot trigger ─────────────────────────────────────────────────
DO $$
DECLARE s jsonb;
BEGIN
  INSERT INTO order_items (order_id, product_id, product_name, price_usd)
  VALUES ('00000000-0000-4000-9000-000000000002', '00000000-0000-4000-8000-0000000000aa', 'ZZ Lavender Bangle', 1000.00)
  RETURNING product_snapshot INTO s;
  ASSERT s ->> 'name' = 'ZZ Lavender Bangle' AND s -> 'images' ->> 0 = 'wm/a.webp', 'snapshot has display fields';
  ASSERT NOT (s ?| ARRAY['price_display_usd', 'imported_price_vnd', 'acquisition_cost_usd', 'vendor_id', 'status']), 'snapshot never holds prices/costs/vendor';
  ASSERT (SELECT product_snapshot_source FROM order_items WHERE order_id = '00000000-0000-4000-9000-000000000002' AND product_id IS NOT NULL LIMIT 1) = 'purchase', 'labelled purchase-time';

  -- Product repriced and then deleted: the purchase record and snapshot survive.
  UPDATE products SET price_display_usd = 1500, description = 'edited later' WHERE id = '00000000-0000-4000-8000-0000000000aa';
  DELETE FROM products WHERE id = '00000000-0000-4000-8000-0000000000aa';
  ASSERT (SELECT bool_and(product_id IS NULL AND product_snapshot ->> 'name' = 'ZZ Lavender Bangle' AND price_usd = 1000.00)
            FROM order_items WHERE product_name = 'ZZ Lavender Bangle'), 'snapshot + historical price survive delete';
  ASSERT (SELECT product_snapshot ->> 'description' FROM order_items WHERE order_id = '00000000-0000-4000-9000-000000000002' AND product_name = 'ZZ Lavender Bangle') = 'Soft lavender.', 'snapshot is purchase-time, not later edits';

  -- A broken product reference never blocks an order line.
  INSERT INTO order_items (order_id, product_id, product_name, price_usd)
  VALUES ('00000000-0000-4000-9000-000000000002', NULL, 'Manual line', 5);
END $$;

-- ── Admin overview view ──────────────────────────────────────────────────────
DO $$
DECLARE v record;
BEGIN
  SELECT * INTO v FROM customer_admin_overview WHERE id = '00000000-0000-4000-8000-000000000001';
  ASSERT v.account_activated AND v.eligible_order_count = 1, 'view: activation + eligible count';
  ASSERT v.gross_merchandise_cents = 100000 AND v.tax_cents = 1025 AND v.shipping_and_fees_cents = 1500, 'view: tax and shipping kept apart from merchandise';
  SELECT * INTO v FROM customer_admin_overview WHERE id = '00000000-0000-4000-8000-000000000002';
  ASSERT v.eligible_order_count = 1, 'view: cancelled order excluded';
  ASSERT v.discount_cents = 1000, 'view: discount reported';
  SELECT * INTO v FROM customer_admin_overview WHERE id = '00000000-0000-4000-8000-000000000003';
  ASSERT v.eligible_order_count = 0 AND v.net_merchandise_cents = 0, 'view: customer without orders';
END $$;

-- ── Engagement events (migration_147) ────────────────────────────────────────
DO $$
DECLARE n integer;
BEGIN
  INSERT INTO engagement_events (event_type, anon_session_id, dedup_key) VALUES ('product_view', 'abcdefghijklmnop', 'k1');
  INSERT INTO engagement_events (event_type, anon_session_id, dedup_key) VALUES ('product_view', 'abcdefghijklmnop', 'k1') ON CONFLICT (dedup_key) DO NOTHING;
  ASSERT (SELECT count(*) FROM engagement_events WHERE dedup_key = 'k1') = 1, 'dedup key';
  BEGIN
    INSERT INTO engagement_events (event_type) VALUES ('fake_event');
    ASSERT false, 'unknown event type must fail';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO engagement_events (event_type, metadata) VALUES ('cart_add', jsonb_build_object('x', repeat('a', 2000)));
    ASSERT false, 'oversized metadata must fail';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO engagement_events (event_type, anon_session_id) VALUES ('cart_add', 'bad id with spaces');
    ASSERT false, 'malformed session id must fail';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO engagement_events (event_type, occurred_at) VALUES ('cart_add', now() - interval '120 days');
  n := purge_engagement_events(90);
  ASSERT n = 1, 'retention purge removes only old rows';
  ASSERT (SELECT count(*) FROM engagement_events) = 1, 'recent rows kept';
END $$;

-- ── Privileges: nothing is reachable with the public keys ────────────────────
DO $$
BEGIN
  ASSERT NOT has_function_privilege('anon', 'public.customer_account_link(uuid, text, boolean)', 'EXECUTE'), 'anon cannot link';
  ASSERT NOT has_function_privilege('authenticated', 'public.customer_account_link(uuid, text, boolean)', 'EXECUTE'), 'authenticated cannot link';
  ASSERT NOT has_table_privilege('anon', 'public.customer_admin_overview', 'SELECT'), 'anon cannot read overview';
  ASSERT (SELECT bool_and(relrowsecurity) FROM pg_class WHERE relname IN
          ('customer_sessions', 'customer_auth_rate_events', 'customer_link_reviews', 'customer_saved_addresses',
           'customer_account_requests', 'customer_invitations', 'engagement_events')), 'RLS on every new table';
  ASSERT NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename IN
          ('customer_sessions', 'customer_auth_rate_events', 'customer_link_reviews', 'customer_saved_addresses',
           'customer_account_requests', 'customer_invitations', 'engagement_events')), 'no policies → service role only';
END $$;

SELECT 'migration_146/147 tests passed' AS result;
ROLLBACK;
