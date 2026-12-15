-- Tests for migration_148 (public API key hardening + Phase 1 follow-ups).
-- Run ONLY on a throwaway local database with every migration applied and
-- Supabase-style roles (anon, authenticated, service_role). Everything is
-- rolled back.
--   psql -v ON_ERROR_STOP=1 -d <local db> -f supabase/tests/migration_148_test.sql
BEGIN;

-- ── Fixtures ──────────────────────────────────────────────────────────────────
INSERT INTO approved_users (email, password_hash, role) VALUES ('staff@zz.test', 'hash', 'admin');
INSERT INTO email_subscribers (email, welcome_coupon_code, unsubscribe_token) VALUES ('sub@zz.test', 'WELC01', 'tok');
INSERT INTO reviews (id, order_id, order_number, customer_id, customer_name, rating, description, is_approved)
VALUES ('00000000-0000-4000-a000-000000000001', gen_random_uuid(), 'ZZ-R1', NULL, 'Happy Buyer', 5, 'Lovely', true),
       ('00000000-0000-4000-a000-000000000002', gen_random_uuid(), 'ZZ-R2', NULL, 'Hidden', 1, 'Pending', false);
INSERT INTO review_images (review_id, path) VALUES ('00000000-0000-4000-a000-000000000001', 'reviews/a.webp');
INSERT INTO products (id, name, images, inventory_type, size_detailed, is_oval, wrist_size, price_display_usd, acquisition_cost_usd)
VALUES ('00000000-0000-4000-8000-0000000000bb', 'ZZ Snapshot Bangle', ARRAY['wm/snap-1.webp', 'wm/snap-2.webp'], 'consignment', ARRAY[58, 12, 8], false, '16-17 cm', 900, 300);
INSERT INTO orders (id, order_number, customer_email, amount_total) VALUES ('00000000-0000-4000-9000-0000000000bb', 'ZZ-SNAP', 'snap@zz.test', 90000);
INSERT INTO order_items (order_id, product_id, product_name, price_usd)
VALUES ('00000000-0000-4000-9000-0000000000bb', '00000000-0000-4000-8000-0000000000bb', 'ZZ Snapshot Bangle', 900);

-- ── 1. Purchase snapshot: no internal stock field, measurements kept ─────────
DO $$
DECLARE s jsonb;
BEGIN
  SELECT product_snapshot INTO s FROM order_items WHERE order_id = '00000000-0000-4000-9000-0000000000bb';
  ASSERT s IS NOT NULL, 'snapshot taken';
  ASSERT NOT (s ? 'inventory_type'), 'inventory_type no longer snapshotted';
  ASSERT NOT (s ? 'price_display_usd') AND NOT (s ? 'acquisition_cost_usd'), 'no prices or costs in snapshot';
  ASSERT s -> 'size_detailed' = '[58, 12, 8]'::jsonb, 'dimensions kept';
  ASSERT s ->> 'wrist_size' = '16-17 cm', 'wrist size kept';
  ASSERT (SELECT price_usd FROM order_items WHERE order_id = '00000000-0000-4000-9000-0000000000bb') = 900, 'purchase price stored on the line';
END $$;

-- ── 2. Images of purchased pieces are "referenced" even after the product drops them
UPDATE products SET images = ARRAY['wm/new.webp'] WHERE id = '00000000-0000-4000-8000-0000000000bb';
DO $$
BEGIN
  ASSERT public.image_path_is_referenced('wm/snap-1.webp'), 'snapshot image protected from cleanup';
  ASSERT public.image_path_is_referenced('wm/snap-2.webp'), 'every snapshot image protected';
  ASSERT public.image_path_is_referenced('wm/new.webp'), 'live product image still referenced';
  ASSERT NOT public.image_path_is_referenced('wm/orphan.webp'), 'unreferenced image still deletable';
END $$;

-- ── 3. coupon_campaigns.customer_id exists, nullable, no data changed ──────
DO $$
BEGIN
  ASSERT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'coupon_campaigns' AND column_name = 'customer_id' AND is_nullable = 'YES'), 'customer_id column';
END $$;

-- ── 4. Public role: locked tables, column-limited reviews, no privileged RPCs
SET LOCAL ROLE anon;
DO $$
DECLARE n int;
BEGIN
  BEGIN PERFORM 1 FROM approved_users; RAISE EXCEPTION 'FAIL: anon read approved_users';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM 1 FROM email_subscribers; RAISE EXCEPTION 'FAIL: anon read email_subscribers';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM 1 FROM coupon_campaigns; RAISE EXCEPTION 'FAIL: anon read coupon_campaigns';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM 1 FROM sourcing_requests; RAISE EXCEPTION 'FAIL: anon read sourcing_requests';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM 1 FROM shipments; RAISE EXCEPTION 'FAIL: anon read shipments';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN INSERT INTO email_subscribers (email) VALUES ('evil@zz.test'); RAISE EXCEPTION 'FAIL: anon insert';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;

  -- Approved reviews stay public (displayed columns only)
  SELECT count(*) INTO n FROM (SELECT id, customer_name, rating, description FROM reviews) r;
  ASSERT n = 1, 'anon sees approved reviews only';
  BEGIN PERFORM order_id FROM reviews; RAISE EXCEPTION 'FAIL: anon read reviews.order_id';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM customer_id FROM reviews; RAISE EXCEPTION 'FAIL: anon read reviews.customer_id';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  -- review_images public policy still works (it needs reviews.id / is_approved)
  SELECT count(*) INTO n FROM review_images;
  ASSERT n = 1, 'review_images policy still evaluates for anon';

  -- SECURITY DEFINER functions are not callable with the public key
  BEGIN PERFORM public.adjust_store_credit_balance(gen_random_uuid(), 0, 'x', 'x'); RAISE EXCEPTION 'FAIL: anon executed adjust_store_credit_balance';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM public.customer_account_link(gen_random_uuid(), 'x@zz.test', true); RAISE EXCEPTION 'FAIL: anon executed customer_account_link';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  -- Ordinary invoker functions are unaffected
  ASSERT public.zz_invoker_fn() = 1, 'invoker function still callable';
END $$;
RESET ROLE;

SET LOCAL ROLE authenticated;
DO $$
BEGIN
  BEGIN PERFORM 1 FROM approved_users; RAISE EXCEPTION 'FAIL: authenticated read approved_users';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM public.adjust_store_credit_balance(gen_random_uuid(), 0, 'x', 'x'); RAISE EXCEPTION 'FAIL: authenticated executed RPC';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;

-- ── 5. Service role (the app's server) is unaffected ─────────────────────────
SET LOCAL ROLE service_role;
DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM approved_users;      ASSERT n >= 1, 'service role reads approved_users';
  SELECT count(*) INTO n FROM email_subscribers;   ASSERT n >= 1, 'service role reads email_subscribers';
  SELECT count(*) INTO n FROM reviews;             ASSERT n = 2, 'service role reads all reviews';
  ASSERT public.adjust_store_credit_balance(gen_random_uuid(), 0, 'x', 'x') = false, 'service role executes RPC';
END $$;
RESET ROLE;

-- ── 6. No financial value changed by applying the migration ─────────────────
DO $$
BEGIN
  ASSERT (SELECT price_display_usd FROM products WHERE id = '00000000-0000-4000-8000-0000000000bb') = 900, 'product price untouched';
  ASSERT (SELECT amount_total FROM orders WHERE id = '00000000-0000-4000-9000-0000000000bb') = 90000, 'order total untouched';
END $$;

\echo 'migration_148 tests passed'
ROLLBACK;
