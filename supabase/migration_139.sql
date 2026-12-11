-- ============================================================
-- migration_139: Pricing engine v2, cost snapshots, hosted-checkout holds,
--                order review flags, webhook event log
--
-- ADDITIVE ONLY. Safe to run on production while the previous app version is
-- live: no column is dropped, renamed or retyped, no existing price/cost/order
-- value is rewritten, and every new column is nullable or has a default.
--
-- 1. accounting_settings — configurable pricing buffers (the existing
--    exchange-rate settings are reused, not duplicated). The USD/VND default
--    moves from 25,000 to 25,200; an admin-customized rate is left alone.
-- 2. products — original imported cost, its currency, the exchange rates
--    applied when it was entered, the USD acquisition cost, and pricing
--    metadata. Legacy products keep NULLs here (never backfilled with invented
--    rates); imported_price_vnd is kept for every downstream reader.
-- 3. order_items — per-line acquisition cost snapshot taken at order creation.
-- 4. orders — post-authorization review flags (blacklist / first-order
--    discount warnings), whether the authorization deadline came from Stripe
--    or is an estimate, which checkout flow created the order, and a
--    release-once guard for held resources.
-- 5. checkout_holds + claim/release functions — a short atomic hold on each
--    one-of-a-kind piece while a customer is on Stripe-hosted Checkout, so two
--    customers can never both authorize the same piece.
-- 6. stripe_webhook_events — event-id log for idempotent webhook processing.
-- ============================================================

-- ── 1. Pricing settings ─────────────────────────────────────────────────────

ALTER TABLE public.accounting_settings
  ADD COLUMN IF NOT EXISTS pricing_transaction_buffer_pct    numeric(7,4) NOT NULL DEFAULT 5.0
    CHECK (pricing_transaction_buffer_pct >= 0 AND pricing_transaction_buffer_pct < 100),
  ADD COLUMN IF NOT EXISTS pricing_insurance_buffer_pct      numeric(7,4) NOT NULL DEFAULT 3.5
    CHECK (pricing_insurance_buffer_pct >= 0 AND pricing_insurance_buffer_pct < 100),
  ADD COLUMN IF NOT EXISTS pricing_tax_processing_buffer_pct numeric(7,4) NOT NULL DEFAULT 0.5
    CHECK (pricing_tax_processing_buffer_pct >= 0 AND pricing_tax_processing_buffer_pct < 100);

ALTER TABLE public.accounting_settings ALTER COLUMN vnd_per_usd SET DEFAULT 25200;

-- Only moves the untouched old default; a deliberately configured rate stays.
-- This rate only pre-fills NEW purchases/products — every saved purchase and
-- product keeps the rate it was recorded with.
UPDATE public.accounting_settings SET vnd_per_usd = 25200 WHERE vnd_per_usd = 25000;

-- ── 2. Product cost & pricing metadata ──────────────────────────────────────

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS imported_amount            numeric(20,4)
    CHECK (imported_amount IS NULL OR imported_amount > 0),
  ADD COLUMN IF NOT EXISTS imported_currency          text
    CHECK (imported_currency IS NULL OR imported_currency IN ('VND', 'CNY')),
  ADD COLUMN IF NOT EXISTS exchange_rate_vnd_per_usd  numeric(14,6)
    CHECK (exchange_rate_vnd_per_usd IS NULL OR exchange_rate_vnd_per_usd > 0),
  ADD COLUMN IF NOT EXISTS exchange_rate_cny_per_usd  numeric(14,6)
    CHECK (exchange_rate_cny_per_usd IS NULL OR exchange_rate_cny_per_usd > 0),
  ADD COLUMN IF NOT EXISTS acquisition_cost_usd       numeric(14,2)
    CHECK (acquisition_cost_usd IS NULL OR acquisition_cost_usd >= 0),
  ADD COLUMN IF NOT EXISTS cost_recorded_at           timestamptz,
  -- 'v2_2026_12' = saved price equals the formula suggestion; 'manual' = typed
  -- or edited by the admin; NULL = legacy listing (never recalculated).
  ADD COLUMN IF NOT EXISTS pricing_model_version      text,
  ADD COLUMN IF NOT EXISTS pricing_markup_multiplier  numeric(5,2),
  ADD COLUMN IF NOT EXISTS pricing_buffer_pct         numeric(7,4);

COMMENT ON COLUMN public.products.imported_amount IS
  'Original imported cost in imported_currency. NULL on legacy products (cost only in imported_price_vnd).';
COMMENT ON COLUMN public.products.acquisition_cost_usd IS
  'USD acquisition cost converted directly from imported_amount at the rate saved on this row. Changing it never rewrites order_items.unit_cost_cents.';

-- ── 3. Order line cost snapshot ─────────────────────────────────────────────

ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS unit_cost_cents integer CHECK (unit_cost_cents IS NULL OR unit_cost_cents >= 0),
  ADD COLUMN IF NOT EXISTS cost_basis      text
    CHECK (cost_basis IS NULL OR cost_basis IN ('acquisition_cost_usd', 'legacy_vnd_estimate', 'none'));

COMMENT ON COLUMN public.order_items.cost_basis IS
  'acquisition_cost_usd = saved product cost; legacy_vnd_estimate = imported_price_vnd ÷ legacy VND_PER_USD_RATE (flag for optional review); none = no cost recorded.';

-- ── 4. Order review + authorization metadata ────────────────────────────────

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS review_flags                     jsonb,
  ADD COLUMN IF NOT EXISTS review_checked_at                timestamptz,
  ADD COLUMN IF NOT EXISTS review_acknowledged_at           timestamptz,
  ADD COLUMN IF NOT EXISTS review_acknowledged_by           text,
  ADD COLUMN IF NOT EXISTS authorization_expires_at_source  text
    CHECK (authorization_expires_at_source IS NULL OR authorization_expires_at_source IN ('stripe', 'estimated')),
  ADD COLUMN IF NOT EXISTS checkout_flow                    text,
  -- Set once when an uncaptured order's held resources (piece, store credit,
  -- coupon/referral redemption) are released — guards against releasing twice
  -- when both a Stripe expiry webhook and an admin release run.
  ADD COLUMN IF NOT EXISTS resources_released_at            timestamptz;

CREATE INDEX IF NOT EXISTS orders_review_flagged_idx
  ON public.orders ((review_flags ->> 'severity'))
  WHERE review_flags IS NOT NULL;

-- ── 5. Checkout holds ───────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.checkout_holds (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id        uuid        NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  -- '' for products without options, so the unique key covers both cases.
  option_key        text        NOT NULL DEFAULT '',
  hold_ref          text        NOT NULL,         -- per-browser checkout reference
  stripe_session_id text,
  expires_at        timestamptz NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (product_id, option_key)
);

CREATE INDEX IF NOT EXISTS checkout_holds_ref_idx ON public.checkout_holds (hold_ref);
CREATE INDEX IF NOT EXISTS checkout_holds_session_idx ON public.checkout_holds (stripe_session_id);

ALTER TABLE public.checkout_holds ENABLE ROW LEVEL SECURITY;
-- Service role only (no policies → anon/auth roles have no access).

-- Claim every item in one transaction. p_items: [{"product_id": uuid, "option_id": uuid|null}, ...]
-- Expired holds are taken over; a live hold owned by another ref raises
-- CHECKOUT_HOLD_CONFLICT:<product_id> and rolls back every claim in this call.
-- Returns the Stripe session ids of this ref's earlier holds (so the caller
-- can expire those older Checkout Sessions — one open session per piece).
CREATE OR REPLACE FUNCTION public.claim_checkout_holds(
  p_hold_ref   text,
  p_items      jsonb,
  p_expires_at timestamptz
) RETURNS text[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  item         jsonb;
  v_product    uuid;
  v_option_key text;
  v_existing   public.checkout_holds%ROWTYPE;
  v_prior      text[] := '{}';
BEGIN
  FOR item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_product    := (item ->> 'product_id')::uuid;
    v_option_key := COALESCE(item ->> 'option_id', '');

    SELECT * INTO v_existing FROM public.checkout_holds
      WHERE product_id = v_product AND option_key = v_option_key
      FOR UPDATE;

    IF FOUND THEN
      IF v_existing.hold_ref <> p_hold_ref AND v_existing.expires_at > now() THEN
        RAISE EXCEPTION 'CHECKOUT_HOLD_CONFLICT:%', v_product;
      END IF;
      IF v_existing.hold_ref = p_hold_ref AND v_existing.stripe_session_id IS NOT NULL THEN
        v_prior := array_append(v_prior, v_existing.stripe_session_id);
      END IF;
      UPDATE public.checkout_holds
        SET hold_ref = p_hold_ref, stripe_session_id = NULL, expires_at = p_expires_at, created_at = now()
        WHERE id = v_existing.id;
    ELSE
      INSERT INTO public.checkout_holds (product_id, option_key, hold_ref, expires_at)
        VALUES (v_product, v_option_key, p_hold_ref, p_expires_at);
    END IF;
  END LOOP;

  RETURN (SELECT COALESCE(array_agg(DISTINCT s), '{}') FROM unnest(v_prior) s);
END;
$$;

REVOKE ALL ON FUNCTION public.claim_checkout_holds(text, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;

-- ── 6. Webhook event log ────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.stripe_webhook_events (
  id            text        PRIMARY KEY,           -- Stripe event id (evt_…)
  type          text        NOT NULL,
  status        text        NOT NULL DEFAULT 'processing'
                  CHECK (status IN ('processing', 'processed', 'failed')),
  attempts      integer     NOT NULL DEFAULT 1,
  last_error    text,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz
);

ALTER TABLE public.stripe_webhook_events ENABLE ROW LEVEL SECURITY;

-- ── Rollback (manual, only if this release is abandoned) ────────────────────
-- Every object above is additive; the previous app version ignores them.
-- DROP FUNCTION IF EXISTS public.claim_checkout_holds(text, jsonb, timestamptz);
-- DROP TABLE IF EXISTS public.checkout_holds;
-- DROP TABLE IF EXISTS public.stripe_webhook_events;
-- (Product/order/order_item columns can simply be left in place.)
