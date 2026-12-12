-- ============================================================
-- migration_140: 10% pricing buffer, preserved base selling prices,
--                order-line pricing snapshots, legacy price migration log
--
-- ADDITIVE ONLY. No price, cost, order or accounting value is rewritten by
-- running this file. Every new column is nullable or has a default, and the
-- previous app version ignores all of it.
--
-- 1. accounting_settings — 4th pricing buffer (contingency, default 1%), so
--    the default total becomes 5 + 3.5 + 0.5 + 1 = 10%.
-- 2. products / product_options — the base selling price behind each saved
--    retail price (regular and sale, independently), where it came from, the
--    buffer configuration it was priced with, and migration markers.
-- 3. order_items — pricing snapshot taken when an order line is created:
--    the applicable retail (regular / sale / option) price, its base selling
--    price, allocated merchandise discount, actual and adjusted merchandise.
--    NULL on every existing line = "priced before the embedded-buffer model":
--    adjusted revenue equals actual revenue for those lines.
-- 4. product_price_migration_runs / _items — audit log of the one-time
--    legacy price migration, plus apply/rollback functions that re-check
--    every safety condition under a row lock at execution time.
--
-- Nothing in this file migrates a price. The migration runs only from
-- scripts/legacy-price-migration.ts in --execute mode, after review.
-- ============================================================

-- ── 1. Contingency buffer ───────────────────────────────────────────────────

ALTER TABLE public.accounting_settings
  ADD COLUMN IF NOT EXISTS pricing_contingency_buffer_pct numeric(7,4) NOT NULL DEFAULT 1.0
    CHECK (pricing_contingency_buffer_pct >= 0 AND pricing_contingency_buffer_pct < 100);

-- ── 2. Base selling price metadata ──────────────────────────────────────────

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS base_price_usd                  numeric(12,2)
    CHECK (base_price_usd IS NULL OR base_price_usd > 0),
  ADD COLUMN IF NOT EXISTS base_price_source               text
    CHECK (base_price_source IS NULL OR base_price_source IN ('legacy_preserved', 'formula', 'explicit', 'derived')),
  ADD COLUMN IF NOT EXISTS sale_base_price_usd             numeric(12,2)
    CHECK (sale_base_price_usd IS NULL OR sale_base_price_usd > 0),
  ADD COLUMN IF NOT EXISTS sale_base_price_source          text
    CHECK (sale_base_price_source IS NULL OR sale_base_price_source IN ('legacy_preserved', 'formula', 'explicit', 'derived')),
  -- {transactionPct, insurancePct, taxProcessingPct, contingencyPct} the price was built with.
  ADD COLUMN IF NOT EXISTS pricing_buffer_breakdown        jsonb,
  ADD COLUMN IF NOT EXISTS pricing_rounding_adjustment_usd numeric(12,2),
  ADD COLUMN IF NOT EXISTS pricing_migrated_at             timestamptz,
  ADD COLUMN IF NOT EXISTS pricing_migration_run_id        uuid;

COMMENT ON COLUMN public.products.base_price_usd IS
  'Intended merchandise proceeds before internal pricing buffers for price_display_usd. NULL = legacy listing with no embedded buffer (base = retail).';
COMMENT ON COLUMN public.products.sale_base_price_usd IS
  'Base selling price behind sale_price_usd, preserved independently of the regular base.';
COMMENT ON COLUMN public.products.pricing_model_version IS
  'v3_2026_12 = current formula (10% buffer by default); v2_2026_12 = earlier 9% formula; legacy_buffered_v3 = legacy price re-priced once by the legacy migration; manual = typed by admin; NULL = legacy listing never re-priced.';

ALTER TABLE public.product_options
  ADD COLUMN IF NOT EXISTS base_price_usd         numeric(12,2)
    CHECK (base_price_usd IS NULL OR base_price_usd > 0),
  ADD COLUMN IF NOT EXISTS base_price_source      text
    CHECK (base_price_source IS NULL OR base_price_source IN ('legacy_preserved', 'formula', 'explicit', 'derived')),
  ADD COLUMN IF NOT EXISTS sale_base_price_usd    numeric(12,2)
    CHECK (sale_base_price_usd IS NULL OR sale_base_price_usd > 0),
  ADD COLUMN IF NOT EXISTS pricing_migrated_at    timestamptz,
  ADD COLUMN IF NOT EXISTS pricing_migration_run_id uuid;

-- ── 3. Order-line pricing snapshot ──────────────────────────────────────────

ALTER TABLE public.order_items
  -- Regular / sale / option price that applied before event or coupon discounts.
  ADD COLUMN IF NOT EXISTS pricing_retail_price_usd   numeric(12,2),
  -- Base selling price behind that retail price (sale base when sold on sale).
  ADD COLUMN IF NOT EXISTS pricing_base_price_usd     numeric(12,2),
  -- embedded_buffer = price includes a buffer (base < retail);
  -- no_buffer       = legacy price, base = retail;
  -- unknown         = no product link / price at creation.
  ADD COLUMN IF NOT EXISTS pricing_basis              text
    CHECK (pricing_basis IS NULL OR pricing_basis IN ('embedded_buffer', 'no_buffer', 'unknown')),
  ADD COLUMN IF NOT EXISTS pricing_model_version      text,
  ADD COLUMN IF NOT EXISTS pricing_buffer_pct         numeric(7,4),
  ADD COLUMN IF NOT EXISTS pricing_buffer_breakdown   jsonb,
  -- Expected at order creation (recognition still follows capture/refunds):
  ADD COLUMN IF NOT EXISTS merchandise_discount_cents integer CHECK (merchandise_discount_cents IS NULL OR merchandise_discount_cents >= 0),
  ADD COLUMN IF NOT EXISTS merchandise_net_cents      integer CHECK (merchandise_net_cents IS NULL OR merchandise_net_cents >= 0),
  ADD COLUMN IF NOT EXISTS adjusted_merchandise_cents integer CHECK (adjusted_merchandise_cents IS NULL OR adjusted_merchandise_cents >= 0);

COMMENT ON COLUMN public.order_items.pricing_base_price_usd IS
  'Snapshot at order creation. Adjusted merchandise revenue = actual merchandise revenue × pricing_base_price_usd / pricing_retail_price_usd. NULL on lines created before migration_140 (adjusted = actual).';

-- ── 4. Legacy price migration log ───────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.product_price_migration_runs (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  kind          text        NOT NULL CHECK (kind IN ('execute', 'rollback')),
  buffer_pct    numeric(7,4) NOT NULL,
  buffer_breakdown jsonb    NOT NULL,
  model_version text        NOT NULL,
  rounding      text        NOT NULL DEFAULT 'ceil_to_5',
  status        text        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed')),
  counts        jsonb,
  notes         text,
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);

CREATE TABLE IF NOT EXISTS public.product_price_migration_items (
  id                     uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id                 uuid        NOT NULL REFERENCES public.product_price_migration_runs(id),
  product_id             uuid        NOT NULL,
  product_option_id      uuid,
  status                 text        NOT NULL CHECK (status IN ('applied', 'skipped', 'rolled_back', 'rollback_skipped')),
  reason                 text,
  original_price_usd     numeric(12,2),
  original_sale_price_usd numeric(12,2),
  base_price_usd         numeric(12,2),
  sale_base_price_usd    numeric(12,2),
  new_price_usd          numeric(12,2),
  new_sale_price_usd     numeric(12,2),
  original_model_version text,
  new_model_version      text,
  created_at             timestamptz NOT NULL DEFAULT now(),
  rolled_back_at         timestamptz,
  rollback_run_id        uuid
);

CREATE INDEX IF NOT EXISTS product_price_migration_items_run_idx ON public.product_price_migration_items (run_id);
-- At most one live (applied, not rolled back) migration per product / option.
CREATE UNIQUE INDEX IF NOT EXISTS product_price_migration_items_once_idx
  ON public.product_price_migration_items (product_id, COALESCE(product_option_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE status = 'applied';

ALTER TABLE public.product_price_migration_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.product_price_migration_items ENABLE ROW LEVEL SECURITY;
-- Service role only (no policies).

-- Why a product cannot be migrated right now (NULL = safe). Re-evaluated
-- under the row lock at execution time, so a sale, reservation, checkout or
-- edit that happened after the dry run always wins.
CREATE OR REPLACE FUNCTION public.legacy_price_migration_blocker(p_product_id uuid)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
DECLARE
  p public.products%ROWTYPE;
BEGIN
  SELECT * INTO p FROM public.products WHERE id = p_product_id;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF p.status = 'sold' THEN RETURN 'sold'; END IF;
  IF p.status NOT IN ('available', 'on_sale', 'archived') THEN RETURN 'status_' || p.status; END IF;
  IF p.pricing_migrated_at IS NOT NULL THEN RETURN 'already_migrated'; END IF;
  IF p.pricing_model_version IS NOT NULL THEN RETURN 'not_legacy_' || p.pricing_model_version; END IF;
  IF p.base_price_usd IS NOT NULL OR p.sale_base_price_usd IS NOT NULL THEN RETURN 'has_base_price'; END IF;
  IF p.reserved_until IS NOT NULL AND p.reserved_until > now() THEN RETURN 'reserved'; END IF;
  IF p.reserved_livestream_item_id IS NOT NULL THEN RETURN 'livestream_reserved'; END IF;
  IF p.pending_data IS NOT NULL THEN RETURN 'pending_partner_edit'; END IF;
  IF p.listing_status IS NOT NULL AND p.listing_status <> 'PUBLISHED' THEN RETURN 'employee_listing_' || lower(p.listing_status); END IF;
  -- Any order that is not cancelled (paid, authorized or pending) — sold or in progress.
  IF EXISTS (
    SELECT 1 FROM public.order_items oi JOIN public.orders o ON o.id = oi.order_id
    WHERE oi.product_id = p_product_id AND o.order_status IS DISTINCT FROM 'order_cancelled'
  ) THEN RETURN 'has_order'; END IF;
  -- A sold option (even one sold off-platform with no order) means part of
  -- this listing is sold: leave the whole listing for manual review.
  IF EXISTS (SELECT 1 FROM public.product_options po WHERE po.product_id = p_product_id AND po.status = 'sold') THEN
    RETURN 'has_sold_option';
  END IF;
  IF EXISTS (SELECT 1 FROM public.livestream_items li WHERE li.product_id = p_product_id AND li.status = 'paid') THEN
    RETURN 'livestream_paid';
  END IF;
  IF EXISTS (SELECT 1 FROM public.checkout_holds h WHERE h.product_id = p_product_id AND h.expires_at > now()) THEN
    RETURN 'checkout_hold';
  END IF;
  IF EXISTS (SELECT 1 FROM public.product_reservations r WHERE r.product_id = p_product_id AND r.cancelled_at IS NULL AND (r.expires_at > now() OR r.deposit_paid)) THEN
    RETURN 'reservation';
  END IF;
  IF EXISTS (SELECT 1 FROM public.livestream_items li WHERE li.product_id = p_product_id AND li.status = 'checkout_sent') THEN
    RETURN 'livestream_checkout';
  END IF;
  -- Inventory record disposed (damaged / lost / written off / returned).
  IF EXISTS (SELECT 1 FROM public.inventory_batch_items bi WHERE bi.product_id = p_product_id AND bi.disposition IS NOT NULL) THEN
    RETURN 'inventory_disposed';
  END IF;
  IF EXISTS (SELECT 1 FROM public.product_options po WHERE po.product_id = p_product_id AND (po.base_price_usd IS NOT NULL OR po.pricing_migrated_at IS NOT NULL)) THEN
    RETURN 'option_already_priced';
  END IF;
  RETURN NULL;
END;
$$;

-- Apply one batch. p_items: [{product_id, original_price, original_sale_price|null,
--   new_price, new_sale_price|null, rounding_adjustment,
--   options: [{option_id, original_price, new_price}]}]
-- Each item is its own subtransaction: it applies fully or not at all.
-- Returns [{product_id, status, reason}].
CREATE OR REPLACE FUNCTION public.apply_legacy_price_migration(p_run_id uuid, p_items jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  run        public.product_price_migration_runs%ROWTYPE;
  item       jsonb;
  opt        jsonb;
  v_pid      uuid;
  v_keep     numeric;
  v_blocker  text;
  v_cur      public.products%ROWTYPE;
  v_ocur     public.product_options%ROWTYPE;
  v_orig     numeric;
  v_osale    numeric;
  v_new      numeric;
  v_nsale    numeric;
  v_out      jsonb := '[]'::jsonb;
BEGIN
  SELECT * INTO run FROM public.product_price_migration_runs WHERE id = p_run_id AND kind = 'execute' FOR UPDATE;
  IF NOT FOUND OR run.status <> 'running' THEN RAISE EXCEPTION 'MIGRATION_RUN_NOT_RUNNING'; END IF;
  v_keep := 1 - run.buffer_pct / 100;

  FOR item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_pid   := (item ->> 'product_id')::uuid;
    v_orig  := (item ->> 'original_price')::numeric;
    v_osale := NULLIF(item ->> 'original_sale_price', '')::numeric;
    v_new   := (item ->> 'new_price')::numeric;
    v_nsale := NULLIF(item ->> 'new_sale_price', '')::numeric;
    BEGIN
      SELECT * INTO v_cur FROM public.products WHERE id = v_pid FOR UPDATE;
      v_blocker := public.legacy_price_migration_blocker(v_pid);
      IF v_blocker IS NULL AND v_cur.price_display_usd IS DISTINCT FROM v_orig THEN v_blocker := 'price_changed_since_dry_run'; END IF;
      IF v_blocker IS NULL AND v_cur.sale_price_usd IS DISTINCT FROM v_osale THEN v_blocker := 'sale_price_changed_since_dry_run'; END IF;
      -- Independent arithmetic check: a multiple of $5, never below base ÷ (1 − buffer), less than $5 above it.
      IF v_blocker IS NULL AND (v_new % 5 <> 0 OR v_new < v_orig / v_keep OR v_new - v_orig / v_keep >= 5) THEN v_blocker := 'price_check_failed'; END IF;
      IF v_blocker IS NULL AND v_osale IS NOT NULL AND (v_nsale IS NULL OR v_nsale % 5 <> 0 OR v_nsale < v_osale / v_keep OR v_nsale - v_osale / v_keep >= 5) THEN v_blocker := 'sale_price_check_failed'; END IF;
      IF v_blocker IS NULL AND v_nsale IS NOT NULL AND v_nsale >= v_new THEN v_blocker := 'sale_not_below_regular'; END IF;
      IF v_blocker IS NOT NULL THEN RAISE EXCEPTION 'SKIP:%', v_blocker; END IF;

      UPDATE public.products SET
        price_display_usd               = v_new,
        sale_price_usd                  = v_nsale,
        base_price_usd                  = v_orig,
        base_price_source               = 'legacy_preserved',
        sale_base_price_usd             = v_osale,
        sale_base_price_source          = CASE WHEN v_osale IS NULL THEN NULL ELSE 'legacy_preserved' END,
        pricing_model_version           = run.model_version,
        pricing_buffer_pct              = run.buffer_pct,
        pricing_buffer_breakdown        = run.buffer_breakdown,
        pricing_rounding_adjustment_usd = NULLIF(item ->> 'rounding_adjustment', '')::numeric,
        pricing_migrated_at             = now(),
        pricing_migration_run_id        = p_run_id
      WHERE id = v_pid;

      INSERT INTO public.product_price_migration_items
        (run_id, product_id, status, original_price_usd, original_sale_price_usd, base_price_usd, sale_base_price_usd,
         new_price_usd, new_sale_price_usd, original_model_version, new_model_version)
      VALUES (p_run_id, v_pid, 'applied', v_orig, v_osale, v_orig, v_osale, v_new, v_nsale, NULL, run.model_version);

      FOR opt IN SELECT * FROM jsonb_array_elements(COALESCE(item -> 'options', '[]'::jsonb)) LOOP
        SELECT * INTO v_ocur FROM public.product_options WHERE id = (opt ->> 'option_id')::uuid AND product_id = v_pid FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'SKIP:option_missing'; END IF;
        IF v_ocur.status = 'sold' THEN RAISE EXCEPTION 'SKIP:option_sold'; END IF;
        IF v_ocur.pricing_migrated_at IS NOT NULL OR v_ocur.base_price_usd IS NOT NULL THEN RAISE EXCEPTION 'SKIP:option_already_priced'; END IF;
        IF v_ocur.price_usd IS DISTINCT FROM (opt ->> 'original_price')::numeric THEN RAISE EXCEPTION 'SKIP:option_price_changed_since_dry_run'; END IF;
        IF (opt ->> 'new_price')::numeric % 5 <> 0
           OR (opt ->> 'new_price')::numeric < v_ocur.price_usd / v_keep
           OR (opt ->> 'new_price')::numeric - v_ocur.price_usd / v_keep >= 5 THEN RAISE EXCEPTION 'SKIP:option_price_check_failed'; END IF;
        UPDATE public.product_options SET
          price_usd                = (opt ->> 'new_price')::numeric,
          base_price_usd           = v_ocur.price_usd,
          base_price_source        = 'legacy_preserved',
          pricing_migrated_at      = now(),
          pricing_migration_run_id = p_run_id
        WHERE id = v_ocur.id;
        INSERT INTO public.product_price_migration_items
          (run_id, product_id, product_option_id, status, original_price_usd, base_price_usd, new_price_usd, new_model_version)
        VALUES (p_run_id, v_pid, v_ocur.id, 'applied', v_ocur.price_usd, v_ocur.price_usd, (opt ->> 'new_price')::numeric, run.model_version);
      END LOOP;

      v_out := v_out || jsonb_build_object('product_id', v_pid, 'status', 'applied');
    EXCEPTION WHEN OTHERS THEN
      -- Everything this item changed is rolled back to the savepoint.
      v_out := v_out || jsonb_build_object('product_id', v_pid, 'status', 'skipped',
        'reason', CASE WHEN SQLERRM LIKE 'SKIP:%' THEN substr(SQLERRM, 6) ELSE 'error: ' || SQLERRM END);
      INSERT INTO public.product_price_migration_items (run_id, product_id, status, reason, original_price_usd, original_sale_price_usd, new_price_usd, new_sale_price_usd)
      VALUES (p_run_id, v_pid, 'skipped', CASE WHEN SQLERRM LIKE 'SKIP:%' THEN substr(SQLERRM, 6) ELSE 'error: ' || SQLERRM END, v_orig, v_osale, v_new, v_nsale);
    END;
  END LOOP;
  RETURN v_out;
END;
$$;

-- Roll back an execute run. A product (or option) is restored only when it
-- still carries exactly the migrated prices from that run and is not sold;
-- anything changed by hand since, or sold since, is left alone and reported.
CREATE OR REPLACE FUNCTION public.rollback_legacy_price_migration(p_execute_run_id uuid, p_rollback_run_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  it     public.product_price_migration_items%ROWTYPE;
  v_cur  public.products%ROWTYPE;
  v_ocur public.product_options%ROWTYPE;
  v_reason text;
  v_out  jsonb := '[]'::jsonb;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.product_price_migration_runs WHERE id = p_rollback_run_id AND kind = 'rollback' AND status = 'running') THEN
    RAISE EXCEPTION 'ROLLBACK_RUN_NOT_RUNNING';
  END IF;

  -- Options first, then their products.
  FOR it IN SELECT * FROM public.product_price_migration_items
            WHERE run_id = p_execute_run_id AND status = 'applied'
            ORDER BY (product_option_id IS NULL), product_id
            FOR UPDATE LOOP
    v_reason := NULL;
    IF it.product_option_id IS NOT NULL THEN
      SELECT * INTO v_ocur FROM public.product_options WHERE id = it.product_option_id FOR UPDATE;
      IF NOT FOUND THEN v_reason := 'option_missing';
      ELSIF v_ocur.status = 'sold' THEN v_reason := 'option_sold_since_migration';
      ELSIF EXISTS (SELECT 1 FROM public.products p WHERE p.id = it.product_id AND p.status = 'sold') THEN v_reason := 'product_sold_since_migration';
      ELSIF EXISTS (SELECT 1 FROM public.order_items oi JOIN public.orders o ON o.id = oi.order_id
                    WHERE oi.product_id = it.product_id AND o.order_status IS DISTINCT FROM 'order_cancelled'
                      AND o.created_at >= it.created_at) THEN v_reason := 'ordered_since_migration';
      ELSIF v_ocur.pricing_migration_run_id IS DISTINCT FROM p_execute_run_id OR v_ocur.price_usd IS DISTINCT FROM it.new_price_usd THEN v_reason := 'option_changed_since_migration';
      END IF;
      IF v_reason IS NULL THEN
        UPDATE public.product_options SET price_usd = it.original_price_usd, base_price_usd = NULL, base_price_source = NULL,
          pricing_migrated_at = NULL, pricing_migration_run_id = NULL WHERE id = it.product_option_id;
      END IF;
    ELSE
      SELECT * INTO v_cur FROM public.products WHERE id = it.product_id FOR UPDATE;
      IF NOT FOUND THEN v_reason := 'product_missing';
      ELSIF v_cur.status = 'sold' THEN v_reason := 'sold_since_migration';
      ELSIF EXISTS (SELECT 1 FROM public.order_items oi JOIN public.orders o ON o.id = oi.order_id
                    WHERE oi.product_id = it.product_id AND o.order_status IS DISTINCT FROM 'order_cancelled'
                      AND o.created_at >= it.created_at) THEN v_reason := 'ordered_since_migration';
      ELSIF v_cur.pricing_migration_run_id IS DISTINCT FROM p_execute_run_id
         OR v_cur.price_display_usd IS DISTINCT FROM it.new_price_usd
         OR v_cur.sale_price_usd IS DISTINCT FROM it.new_sale_price_usd THEN v_reason := 'changed_since_migration';
      END IF;
      IF v_reason IS NULL THEN
        UPDATE public.products SET
          price_display_usd = it.original_price_usd, sale_price_usd = it.original_sale_price_usd,
          base_price_usd = NULL, base_price_source = NULL, sale_base_price_usd = NULL, sale_base_price_source = NULL,
          pricing_model_version = it.original_model_version, pricing_buffer_pct = NULL, pricing_buffer_breakdown = NULL,
          pricing_rounding_adjustment_usd = NULL, pricing_migrated_at = NULL, pricing_migration_run_id = NULL
        WHERE id = it.product_id;
      END IF;
    END IF;

    UPDATE public.product_price_migration_items
      SET status = CASE WHEN v_reason IS NULL THEN 'rolled_back' ELSE 'rollback_skipped' END,
          reason = COALESCE(v_reason, reason), rolled_back_at = now(), rollback_run_id = p_rollback_run_id
      WHERE id = it.id;
    v_out := v_out || jsonb_build_object('product_id', it.product_id, 'option_id', it.product_option_id,
      'status', CASE WHEN v_reason IS NULL THEN 'rolled_back' ELSE 'rollback_skipped' END, 'reason', v_reason);
  END LOOP;
  RETURN v_out;
END;
$$;

REVOKE ALL ON FUNCTION public.legacy_price_migration_blocker(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.apply_legacy_price_migration(uuid, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rollback_legacy_price_migration(uuid, uuid) FROM PUBLIC, anon, authenticated;

-- ── Rollback of this migration file (manual, only if the release is abandoned) ──
-- Run scripts/legacy-price-migration.ts --rollback for any executed run FIRST.
-- DROP FUNCTION IF EXISTS public.rollback_legacy_price_migration(uuid, uuid);
-- DROP FUNCTION IF EXISTS public.apply_legacy_price_migration(uuid, jsonb);
-- DROP FUNCTION IF EXISTS public.legacy_price_migration_blocker(uuid);
-- DROP TABLE IF EXISTS public.product_price_migration_items;
-- DROP TABLE IF EXISTS public.product_price_migration_runs;
-- (Column additions can be left in place; the previous app version ignores them.)
