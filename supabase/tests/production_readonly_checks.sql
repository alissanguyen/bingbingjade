-- ============================================================
-- READ-ONLY production verification for the customer platform (Phase 1)
-- and the public-API-key hardening (migrations 143, 146, 147, 148).
--
-- Every statement is a SELECT. Nothing is written. Paste sections into the
-- Supabase SQL editor one at a time and compare with "Expect".
-- Results contain table/column/function NAMES and counts — no customer data.
-- ============================================================

-- ── A. Migrations present ───────────────────────────────────────────────────
-- Expect: every row has present = true (148 rows only after migration 148).
SELECT 'customers.auth_user_id (146)' AS item, EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='customers' AND column_name='auth_user_id') AS present
UNION ALL SELECT 'orders.placed_by_customer_id (146)', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='orders' AND column_name='placed_by_customer_id')
UNION ALL SELECT 'order_items.product_snapshot (146)', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='order_items' AND column_name='product_snapshot')
UNION ALL SELECT 'customer_account_link() (146)', to_regprocedure('public.customer_account_link(uuid,text,boolean)') IS NOT NULL
UNION ALL SELECT 'snapshot trigger (146)', EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='order_items_product_snapshot' AND NOT tgisinternal)
UNION ALL SELECT 'engagement_events (147)', to_regclass('public.engagement_events') IS NOT NULL
UNION ALL SELECT 'coupon_campaigns.customer_id (148)', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='coupon_campaigns' AND column_name='customer_id')
UNION ALL SELECT 'image_path_is_referenced checks snapshots (148)', pg_get_functiondef('public.image_path_is_referenced(text)'::regprocedure) LIKE '%order_items%';

-- ── B. Migration 143: product cost protection ───────────────────────────────
-- Expect: every row public_can_read = false.
SELECT c.relname AS table_name, a.attname AS column_name,
       has_column_privilege('anon', c.oid, a.attname, 'SELECT') AS public_can_read,
       has_column_privilege('authenticated', c.oid, a.attname, 'SELECT') AS signed_in_can_read
  FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
 WHERE c.oid IN ('public.products'::regclass, 'public.product_options'::regclass)
   AND a.attname ~ '(cost|vendor|imported|exchange_rate|base_price|markup|buffer|pricing|sourcing_notes|inventory_batch|pending_data|created_by|rejection|combo_of)'
 ORDER BY 1, 2;

-- Expect: exactly the public storefront columns listed in migration_143.
SELECT c.relname AS table_name, string_agg(a.attname, ', ' ORDER BY a.attnum) AS public_columns
  FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
 WHERE c.oid IN ('public.products'::regclass, 'public.product_options'::regclass)
   AND has_column_privilege('anon', c.oid, a.attname, 'SELECT')
 GROUP BY 1;

-- ── C. Tables the public key can read at all ────────────────────────────────
-- A table is exposed when anon has SELECT and RLS is off (or a policy lets anon in).
-- Expect after 148: rls_enabled = true everywhere. Rows with anon_policies
-- should be only storefront tables (products, product_options, reviews,
-- review_images, collections*, campaign_event*, bundle_rules).
SELECT c.relname AS table_name,
       c.relrowsecurity AS rls_enabled,
       has_table_privilege('anon', c.oid, 'SELECT') AS anon_select_grant,
       (SELECT string_agg(p.policyname, '; ') FROM pg_policies p
         WHERE p.schemaname = 'public' AND p.tablename = c.relname AND p.cmd IN ('SELECT', 'ALL')
           AND (p.roles && ARRAY['public', 'anon']::name[]) AND coalesce(p.qual, 'true') <> 'false') AS anon_policies
  FROM pg_class c
 WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
   AND has_table_privilege('anon', c.oid, 'SELECT')
   AND (NOT c.relrowsecurity
        OR EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname
                    AND p.cmd IN ('SELECT', 'ALL') AND (p.roles && ARRAY['public', 'anon']::name[])
                    AND coalesce(p.qual, 'true') <> 'false'))
 ORDER BY rls_enabled, table_name;

-- Expect: zero rows (no table without RLS that the public key can read).
SELECT c.relname AS exposed_table_without_rls
  FROM pg_class c
 WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
   AND NOT c.relrowsecurity
   AND (has_table_privilege('anon', c.oid, 'SELECT') OR has_table_privilege('authenticated', c.oid, 'SELECT'));

-- ── D. Views and materialized views readable by the public key ──────────────
-- Views run with their owner's rights unless security_invoker is set.
-- Expect: zero rows.
SELECT c.relname AS view_name, c.relkind, c.reloptions
  FROM pg_class c
 WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('v', 'm')
   AND (has_table_privilege('anon', c.oid, 'SELECT') OR has_table_privilege('authenticated', c.oid, 'SELECT'));

-- ── E. Privileged (SECURITY DEFINER) functions callable with the public key ─
-- Expect: zero rows after 148.
SELECT p.oid::regprocedure AS function,
       has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_can_call,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') AS signed_in_can_call
  FROM pg_proc p
 WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef
   AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE'));

-- Expect: every row service_role_can_call = true (the app's server needs these).
SELECT p.oid::regprocedure AS function, has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_can_call
  FROM pg_proc p
 WHERE p.oid IN (to_regprocedure('public.customer_account_link(uuid,text,boolean)'),
                 to_regprocedure('public.customer_auth_rate_check(text,text,integer,integer)'),
                 to_regprocedure('public.purge_engagement_events(integer)'),
                 to_regprocedure('public.adjust_store_credit_balance(uuid,integer,text,text)'),
                 to_regprocedure('public.next_order_number()'));

-- ── F. Sensitive columns readable with the public key, anywhere ─────────────
-- Expect: zero rows.
SELECT c.relname AS table_name, a.attname AS column_name
  FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
 WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm')
   AND has_column_privilege('anon', c.oid, a.attname, 'SELECT')
   AND (NOT c.relrowsecurity OR c.relkind IN ('v', 'm')
        OR EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname
                    AND p.cmd IN ('SELECT', 'ALL') AND (p.roles && ARRAY['public', 'anon']::name[])
                    AND coalesce(p.qual, 'true') <> 'false'))
   AND a.attname ~ '(password|token|secret|email|phone|address|cost|vendor|supplier|margin|profit|cogs|acquisition|imported|exchange_rate|notes|stripe|payout|allocation|tax_id|customer_id)'
 ORDER BY 1, 2;

-- ── G. Storage buckets (public buckets serve files to anyone with the URL) ──
-- Expect: only image/video buckets meant for the storefront are public.
SELECT id, public FROM storage.buckets ORDER BY public DESC, id;

-- Storage policies. Expect: no INSERT/UPDATE/DELETE policy open to public/anon.
-- (migration_002 created "Allow upload to product-images/-videos" for everyone;
-- the app uploads through the server or signed upload URLs, which do not need them.)
SELECT policyname, cmd, roles, qual, with_check
  FROM pg_policies WHERE schemaname = 'storage' ORDER BY cmd, policyname;

-- ── H. Customer identity integrity (counts only) ────────────────────────────
-- Expect: duplicate_email_groups = 0 today; orders_attached_to_other_email small and explained.
SELECT
  (SELECT count(*) FROM (SELECT lower(btrim(customer_email)) FROM public.customers GROUP BY 1 HAVING count(*) > 1) d) AS duplicate_email_groups,
  (SELECT count(*) FROM public.customers WHERE customer_email <> lower(btrim(customer_email)))                     AS non_normalized_emails,
  (SELECT count(*) FROM public.customers WHERE auth_user_id IS NOT NULL)                                           AS activated_accounts,
  (SELECT count(*) FROM public.customers WHERE account_status <> 'active')                                         AS restricted_or_closed,
  (SELECT count(*) FROM public.orders WHERE customer_id IS NULL)                                                   AS orders_without_customer,
  (SELECT count(*) FROM public.orders o JOIN public.customers c ON c.id = o.customer_id
     WHERE o.customer_email IS NOT NULL AND lower(btrim(o.customer_email)) <> lower(btrim(c.customer_email)))      AS orders_attached_to_other_email,
  (SELECT count(*) FROM public.orders WHERE placed_by_customer_id IS NOT NULL)                                     AS orders_placed_signed_in,
  (SELECT count(*) FROM public.orders WHERE placed_by_customer_id IS NOT NULL AND placed_by_customer_id <> customer_id) AS signed_in_orders_for_other_email,
  (SELECT count(*) FROM public.customer_link_reviews WHERE status = 'open')                                        AS open_identity_reviews,
  (SELECT count(*) FROM public.customer_sessions WHERE revoked_at IS NULL AND expires_at > now())                  AS live_sessions;

-- Sessions that should not be live (closed/restricted accounts). Expect: 0.
SELECT count(*) AS live_sessions_on_inactive_accounts
  FROM public.customer_sessions s JOIN public.customers c ON c.id = s.customer_id
 WHERE s.revoked_at IS NULL AND s.expires_at > now() AND c.account_status <> 'active';

-- ── I. Purchase snapshots ───────────────────────────────────────────────────
-- Expect: after the first post-deploy order, newest_purchase_snapshot is recent;
-- snapshots_with_prices = 0; snapshots_with_inventory_type only on rows taken before 148.
SELECT
  count(*) FILTER (WHERE product_snapshot_source = 'purchase')                                  AS purchase_snapshots,
  count(*) FILTER (WHERE product_snapshot_source = 'backfill')                                  AS backfill_snapshots,
  count(*) FILTER (WHERE product_snapshot IS NULL)                                              AS without_snapshot,
  max(created_at) FILTER (WHERE product_snapshot_source = 'purchase')                           AS newest_purchase_snapshot,
  count(*) FILTER (WHERE product_snapshot::text ~ '"[a-z_]*(price|cost)[a-z_]*"\s*:')            AS snapshots_with_prices,
  count(*) FILTER (WHERE product_snapshot ? 'inventory_type')                                   AS snapshots_with_inventory_type
  FROM public.order_items;

-- ── J. Engagement + retention ───────────────────────────────────────────────
-- Expect: events_older_than_retention = 0 once the daily cron has run.
SELECT count(*) AS events_total,
       count(*) FILTER (WHERE occurred_at < now() - interval '90 days') AS events_older_than_retention,
       count(*) FILTER (WHERE customer_id IS NOT NULL) AS events_with_customer
  FROM public.engagement_events;

-- ── K. Invitations ──────────────────────────────────────────────────────────
-- Expect: 0 sent until you deliberately send; stuck_sending = 0.
SELECT status, count(*) AS n,
       count(*) FILTER (WHERE status = 'sending' AND created_at < now() - interval '15 minutes') AS stuck_sending
  FROM public.customer_invitations GROUP BY status;
