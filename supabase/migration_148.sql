-- ============================================================
-- migration_148: Security hardening of the public API key + customer
--                platform Phase 1 follow-ups
-- (see docs/customer-platform-architecture.md → "Production readiness review")
--
-- WHY (found in the Phase 1 production-readiness review, 2026-12-14):
-- The browser ships the public anon key. Supabase gives anon / authenticated
-- table and function privileges by default, so any table WITHOUT row level
-- security, and any SECURITY DEFINER function, is reachable by anyone with
-- that key through the REST API. A read-only probe of production showed
-- rows readable with the public key in:
--   approved_users (staff emails, roles, password hashes), email_subscribers
--   (subscriber emails, welcome codes, unsubscribe tokens), coupon_campaigns,
--   coupon_redemptions, referrals, store_credit_ledger, shipments,
--   shipment_items, shipment_events, sourcing_requests, sourcing_attempts,
--   sourcing_attempt_options, sourcing_credit_ledger, token_requests
-- and that SECURITY DEFINER functions (e.g. adjust_store_credit_balance) can
-- be executed with the public key.
--
-- WHAT THIS DOES — privileges only, plus two additive Phase 1 items:
--   1. Internal tables: ENABLE ROW LEVEL SECURITY (no policies = service role
--      only) and REVOKE ALL from anon / authenticated. The site reads every
--      one of these through the server-side service role, which bypasses
--      RLS, so nothing in the app changes. The browser's anon client only
--      reads products, product_options, campaign_events and
--      campaign_event_products (unchanged here).
--   2. reviews: the public may still read approved reviews, but only the
--      displayed columns (no order_id / customer_id).
--   3. Every SECURITY DEFINER function in schema public: EXECUTE revoked
--      from PUBLIC / anon / authenticated, granted to service_role. The app
--      calls every RPC with the service role; no browser code calls an RPC.
--   4. coupon_campaigns.customer_id (nullable): lets a personal coupon stay
--      on the customer's rewards page after an admin-approved email change.
--      Nothing reads it at checkout; code, dates, limits, discount and the
--      original customer_email are untouched.
--   5. image_path_is_referenced(): images recorded in a purchase snapshot
--      (order_items.product_snapshot) count as referenced, so cleaning up a
--      product's images never deletes the picture of a piece a customer
--      bought. No image is copied.
--   6. _customer_product_snapshot(): drops inventory_type (internal) from
--      future snapshots; adds nothing else. Existing snapshots unchanged.
--
-- No row is inserted, updated or deleted. No price, cost, total, balance,
-- coupon date or redemption is changed. Safe to re-run.
--
-- AFTER APPLYING: because staff password hashes were readable with the
-- public key, rotate every staff / partner password (see the doc).
-- ============================================================

BEGIN;

-- ── 1. Internal tables → service role only ──────────────────────────────────
DO $$
DECLARE
  t text;
  has_roles boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
                   AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated');
BEGIN
  FOREACH t IN ARRAY ARRAY[
    -- readable with the public key in production (probe, 2026-12-14)
    'approved_users', 'email_subscribers', 'coupon_campaigns', 'coupon_redemptions',
    'referrals', 'store_credit_ledger', 'shipments', 'shipment_items', 'shipment_events',
    'sourcing_requests', 'sourcing_attempts', 'sourcing_attempt_options',
    'sourcing_credit_ledger', 'token_requests',
    -- internal tables that were empty at probe time, so exposure could not be
    -- ruled out; none is read with the public key
    'acct_vendors', 'carrier_cases', 'checkout_holds', 'claim_communications',
    'claim_evidence', 'claim_financial_events', 'claim_items', 'claim_refunds',
    'claim_resolutions', 'claim_timeline_events', 'claims', 'employee_payout_items',
    'employee_payouts', 'insurance_claims', 'inventory_documents',
    'livestream_backup_buyers', 'reservation_deposit_payments', 'return_inspections',
    'return_shipments', 'returns', 'sourcing_checkout_offers', 'tax_id_reveals',
    'vendor_reimbursements', 'admin_product_financials'
  ] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
      IF has_roles THEN
        EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated', t);
      END IF;
    END IF;
  END LOOP;
END $$;

-- ── 2. reviews: approved reviews stay public, internal ids do not ───────────
-- RLS policy "Approved reviews are publicly readable" is unchanged; this only
-- narrows WHICH COLUMNS the public roles can read. The storefront reads
-- reviews with the service role; review_images' public policy needs id and
-- is_approved, which stay readable.
DO $$
BEGIN
  IF to_regclass('public.reviews') IS NOT NULL
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON public.reviews FROM anon, authenticated';
    EXECUTE 'GRANT SELECT (id, order_number, customer_name, rating, description, date_purchased,
                           date_rated, created_at, is_approved, image_path)
               ON public.reviews TO anon, authenticated';
  END IF;
END $$;

-- ── 3. SECURITY DEFINER functions → service role only ───────────────────────
DO $$
DECLARE
  f regprocedure;
  has_roles boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
                   AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated');
  has_service boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role');
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.prosecdef
       AND p.prokind = 'f'
       -- leave functions that belong to an installed extension alone
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass
                                                  AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    IF has_roles THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon, authenticated', f);
    END IF;
    IF has_service THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
    END IF;
  END LOOP;
END $$;

-- ── 4. Coupon ↔ permanent customer id (display only) ─────────────────────────
ALTER TABLE public.coupon_campaigns
  ADD COLUMN IF NOT EXISTS customer_id uuid REFERENCES public.customers (id);

CREATE INDEX IF NOT EXISTS coupon_campaigns_customer_id_idx
  ON public.coupon_campaigns (customer_id) WHERE customer_id IS NOT NULL;

COMMENT ON COLUMN public.coupon_campaigns.customer_id IS
  'Customer account the personal coupon belongs to, set only after verified ownership (admin-approved email change). Display only: checkout validation does not read it. customer_email keeps the original recipient.';

-- ── 5. Purchase-snapshot images are never "unreferenced" ────────────────────
CREATE OR REPLACE FUNCTION public.image_path_is_referenced(p_path text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM public.products            WHERE images @> ARRAY[p_path])
      OR EXISTS (SELECT 1 FROM public.product_options     WHERE images @> ARRAY[p_path])
      OR EXISTS (SELECT 1 FROM public.products            WHERE pending_data IS NOT NULL
                                                            AND pending_data->'images' ? p_path)
      OR EXISTS (SELECT 1 FROM public.listing_submissions WHERE content_snapshot->'images' ? p_path)
      -- My Jade Collection: what a customer bought keeps its pictures.
      OR EXISTS (SELECT 1 FROM public.order_items         WHERE product_snapshot IS NOT NULL
                                                            AND (product_snapshot->'images' ? p_path
                                                                 OR product_snapshot->'option'->'images' ? p_path));
$$;

REVOKE ALL ON FUNCTION public.image_path_is_referenced(text) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.image_path_is_referenced(text) FROM anon, authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.image_path_is_referenced(text) TO service_role';
  END IF;
END $$;

-- ── 6. Snapshot allowlist: customer-facing fields only ──────────────────────
-- Same as migration_146 minus inventory_type (an internal stock field).
CREATE OR REPLACE FUNCTION public._customer_product_snapshot(p_product_id uuid, p_option_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
DECLARE
  v_product jsonb;
  v_option  jsonb;
BEGIN
  IF p_product_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT jsonb_object_agg(e.key, e.value) INTO v_product
    FROM public.products p,
         LATERAL jsonb_each(to_jsonb(p)) e
   WHERE p.id = p_product_id
     AND e.key = ANY (ARRAY[
       'id', 'public_id', 'slug', 'name', 'category', 'images', 'color', 'tier',
       'origin', 'size', 'size_detailed', 'size_mm', 'is_oval', 'wrist_size',
       'description', 'blemishes'
     ]);

  IF v_product IS NULL THEN
    RETURN NULL;
  END IF;

  IF p_option_id IS NOT NULL THEN
    SELECT jsonb_object_agg(e.key, e.value) INTO v_option
      FROM public.product_options o,
           LATERAL jsonb_each(to_jsonb(o)) e
     WHERE o.id = p_option_id
       AND e.key = ANY (ARRAY['id', 'label', 'size', 'images']);
    IF v_option IS NOT NULL THEN
      v_product := v_product || jsonb_build_object('option', v_option);
    END IF;
  END IF;

  RETURN v_product || jsonb_build_object('snapshot_at', now());
END;
$$;

REVOKE ALL ON FUNCTION public._customer_product_snapshot(uuid, uuid) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public._customer_product_snapshot(uuid, uuid) FROM anon, authenticated';
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- Rollback (restores the previous exposure — not recommended):
--   ALTER TABLE public.coupon_campaigns DROP COLUMN IF EXISTS customer_id;
--   Re-run migration_138's image_path_is_referenced and migration_146's
--   _customer_product_snapshot definitions. Re-granting the public roles is
--   deliberately not scripted here.
