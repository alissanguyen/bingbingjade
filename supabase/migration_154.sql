-- migration_154: Custom sourcing payments use an authorization hold
--
-- Every custom-sourcing payment is now authorized at checkout and captured by
-- an admin, like Sourced for You product orders:
--
--   * Initial sourcing deposit: the hold lives on sourcing_requests. The
--     sourcing credit is only created once the admin captures it.
--       payment_status: awaiting_payment → authorized → paid
--                                        ↘ authorization_released
--
--   * Final purchase (offer checkout or admin private checkout link): creates
--     a real held order in Orders admin (order_type 'custom'). The sourcing
--     records are linked to it and settled when the order is captured or
--     released.
--       sourcing_checkout_offers.status: pending_checkout → authorized → paid
--                                                         ↘ canceled
--
-- Additive and idempotent. Existing rows are unchanged.

-- ── 1. Deposit hold on sourcing_requests ─────────────────────────────────────
ALTER TABLE public.sourcing_requests
  DROP CONSTRAINT IF EXISTS sourcing_requests_payment_status_check;
ALTER TABLE public.sourcing_requests
  ADD CONSTRAINT sourcing_requests_payment_status_check
    CHECK (payment_status IN (
      'awaiting_payment', 'authorized', 'paid', 'authorization_released', 'refunded', 'expired'
    ));

ALTER TABLE public.sourcing_requests
  ADD COLUMN IF NOT EXISTS deposit_authorized_at              timestamptz,
  ADD COLUMN IF NOT EXISTS deposit_authorization_expires_at   timestamptz,
  ADD COLUMN IF NOT EXISTS deposit_capture_payment_method     text,
  ADD COLUMN IF NOT EXISTS deposit_authorization_released_at  timestamptz,
  -- The held order created by this request's final purchase (offer or
  -- private link). orders.sourcing_request_id alone can't tell it apart from
  -- a regular product order that merely spent this request's credit.
  ADD COLUMN IF NOT EXISTS purchase_order_id uuid REFERENCES public.orders(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS sourcing_requests_purchase_order_id_idx
  ON public.sourcing_requests(purchase_order_id) WHERE purchase_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS sourcing_requests_stripe_payment_intent_id_idx
  ON public.sourcing_requests(stripe_payment_intent_id) WHERE stripe_payment_intent_id IS NOT NULL;

-- ── 2. Request status while its final purchase is held ───────────────────────
-- 'purchase_authorized': the customer paid (card authorized) for a sourced
-- piece; we're confirming it with the vendor before capturing.
ALTER TABLE public.sourcing_requests
  DROP CONSTRAINT IF EXISTS sourcing_requests_sourcing_status_check;
ALTER TABLE public.sourcing_requests
  ADD CONSTRAINT sourcing_requests_sourcing_status_check
    CHECK (sourcing_status IN (
      'queued', 'in_progress', 'awaiting_response', 'responded', 'accepted', 'options_sent',
      'accepted_pending_checkout', 'checkout_expired', 'purchase_authorized', 'fulfilled', 'cancelled', 'closed'
    ));

-- ── 3. Offer checkout → held order ────────────────────────────────────────────
ALTER TABLE public.sourcing_checkout_offers
  DROP CONSTRAINT IF EXISTS sourcing_checkout_offers_status_check;
ALTER TABLE public.sourcing_checkout_offers
  ADD CONSTRAINT sourcing_checkout_offers_status_check
    CHECK (status IN ('pending_checkout', 'authorized', 'paid', 'expired', 'canceled'));

ALTER TABLE public.sourcing_checkout_offers
  ADD COLUMN IF NOT EXISTS order_id uuid REFERENCES public.orders(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS sourcing_checkout_offers_order_id_idx
  ON public.sourcing_checkout_offers(order_id) WHERE order_id IS NOT NULL;
