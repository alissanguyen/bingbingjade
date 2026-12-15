-- ============================================================
-- migration_146: Customer accounts — Phase 1 identity foundation
-- (see docs/customer-platform-architecture.md)
--
-- ADDITIVE ONLY. Nothing here deletes or rewrites an existing value:
--   * customers gains nullable / defaulted account columns. The existing
--     customers.id stays the permanent customer identifier; customer_email,
--     counters, status, store_credit_balance, referral_code are untouched.
--   * orders gains placed_by_customer_id (who was signed in at checkout).
--     orders.customer_id keeps its meaning (business customer resolved from
--     the checkout email by lib/orders.ts upsertCustomer) and is only ever
--     filled in where it is NULL, by customer_account_link() after the
--     customer has proven ownership of the email via OTP.
--   * order_items gains product_snapshot — a purchase-time copy of the
--     customer-facing product fields, taken by a BEFORE INSERT trigger so the
--     "My Jade Collection" survives later product edits or deletion. The
--     trigger never raises: a snapshot failure can never block an order.
--   * New tables (all RLS-enabled with NO policies = service-role only, the
--     same pattern as customers / store_credits / rewards_tokens):
--       customer_sessions, customer_auth_rate_events, customer_link_reviews,
--       customer_saved_addresses, customer_account_requests,
--       customer_invitations
--
-- No order totals, prices, coupon dates, reward balances or ledger rows are
-- read-modify-written by this migration. The only data writes are:
--   * order_items.product_snapshot backfill for rows where it is NULL and the
--     product still exists (source = 'backfill', i.e. CURRENT product data,
--     labelled as such so it is never presented as purchase-time data).
--
-- Safe to re-run: every statement is IF NOT EXISTS / OR REPLACE / guarded.
-- Rollback: see "Rollback" in docs/customer-platform-architecture.md.
-- ============================================================

-- ── 1. customers: account columns ────────────────────────────────────────────
ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS auth_user_id         uuid,
  ADD COLUMN IF NOT EXISTS account_status       text NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS account_activated_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_login_at        timestamptz,
  ADD COLUMN IF NOT EXISTS account_closed_at    timestamptz,
  ADD COLUMN IF NOT EXISTS first_name           text,
  ADD COLUMN IF NOT EXISTS last_name            text,
  ADD COLUMN IF NOT EXISTS profile_phone        text,
  ADD COLUMN IF NOT EXISTS profile_updated_at   timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.customers'::regclass
       AND conname = 'customers_account_status_check'
  ) THEN
    ALTER TABLE public.customers
      ADD CONSTRAINT customers_account_status_check
      CHECK (account_status IN ('active', 'restricted', 'closed'));
  END IF;
END $$;

-- One customer record per auth account.
CREATE UNIQUE INDEX IF NOT EXISTS customers_auth_user_id_key
  ON public.customers (auth_user_id) WHERE auth_user_id IS NOT NULL;

-- Normalized-email lookups (the established rule is trim + lowercase, see
-- lib/discount.ts normalizeEmail). Historic rows may not be normalized.
CREATE INDEX IF NOT EXISTS customers_email_normalized_idx
  ON public.customers (lower(btrim(customer_email)));

CREATE INDEX IF NOT EXISTS customers_account_activated_idx
  ON public.customers (account_activated_at) WHERE account_activated_at IS NOT NULL;

-- ── 2. orders: who was signed in when the order was placed ──────────────────
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS placed_by_customer_id uuid REFERENCES public.customers (id);

CREATE INDEX IF NOT EXISTS orders_placed_by_customer_idx
  ON public.orders (placed_by_customer_id) WHERE placed_by_customer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS orders_customer_email_normalized_idx
  ON public.orders (lower(btrim(customer_email))) WHERE customer_email IS NOT NULL;

CREATE INDEX IF NOT EXISTS store_credits_email_normalized_idx
  ON public.store_credits (lower(btrim(customer_email)));

-- ── 3. order_items: purchase-time product snapshot ──────────────────────────
ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS product_snapshot        jsonb,
  ADD COLUMN IF NOT EXISTS product_snapshot_source text;

-- Customer-facing product fields ONLY. Never prices, costs, vendor, notes.
-- Built from to_jsonb(row) filtered by an allowlist so a column that does
-- not exist in some environment is simply absent instead of an error.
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
       'description', 'blemishes', 'inventory_type'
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

CREATE OR REPLACE FUNCTION public._order_items_product_snapshot()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.product_snapshot IS NULL AND NEW.product_id IS NOT NULL THEN
    BEGIN
      NEW.product_snapshot := public._customer_product_snapshot(NEW.product_id, NEW.product_option_id);
      IF NEW.product_snapshot IS NOT NULL THEN
        NEW.product_snapshot_source := 'purchase';
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- Never block an order because a display snapshot failed.
      NEW.product_snapshot := NULL;
    END;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS order_items_product_snapshot ON public.order_items;
CREATE TRIGGER order_items_product_snapshot
  BEFORE INSERT ON public.order_items
  FOR EACH ROW EXECUTE FUNCTION public._order_items_product_snapshot();

-- Backfill: current product data, explicitly labelled 'backfill' (NOT
-- purchase-time). Only rows still lacking a snapshot; idempotent.
UPDATE public.order_items oi
   SET product_snapshot        = public._customer_product_snapshot(oi.product_id, oi.product_option_id),
       product_snapshot_source = 'backfill'
 WHERE oi.product_snapshot IS NULL
   AND oi.product_id IS NOT NULL
   AND EXISTS (SELECT 1 FROM public.products p WHERE p.id = oi.product_id);

-- ── 4. Customer sessions (our own session; Supabase Auth only proves email) ──
CREATE TABLE IF NOT EXISTS public.customer_sessions (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id        uuid        NOT NULL REFERENCES public.customers (id) ON DELETE CASCADE,
  auth_user_id       uuid        NOT NULL,
  token_hash         text        NOT NULL UNIQUE,   -- sha256 of the cookie token; the token itself is never stored
  created_at         timestamptz NOT NULL DEFAULT now(),
  last_seen_at       timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz NOT NULL,
  revoked_at         timestamptz,
  revoke_reason      text,
  user_agent_summary text                           -- truncated, for the customer's own "active sessions" context only
);

CREATE INDEX IF NOT EXISTS customer_sessions_customer_idx ON public.customer_sessions (customer_id);
CREATE INDEX IF NOT EXISTS customer_sessions_expires_idx  ON public.customer_sessions (expires_at);
ALTER TABLE public.customer_sessions ENABLE ROW LEVEL SECURITY;

-- ── 5. Server-side auth rate limiting (hashed identifiers only) ─────────────
CREATE TABLE IF NOT EXISTS public.customer_auth_rate_events (
  id         bigserial   PRIMARY KEY,
  bucket     text        NOT NULL,   -- e.g. otp_send_email, otp_send_ip, otp_verify_email, otp_verify_ip
  key_hash   text        NOT NULL,   -- HMAC of the email / IP — never the raw value
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS customer_auth_rate_events_lookup_idx
  ON public.customer_auth_rate_events (bucket, key_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS customer_auth_rate_events_created_idx
  ON public.customer_auth_rate_events (created_at);
ALTER TABLE public.customer_auth_rate_events ENABLE ROW LEVEL SECURITY;

-- Atomically record an attempt and report whether it is within the limit.
-- Serialized per (bucket, key) so concurrent requests cannot both slip under.
CREATE OR REPLACE FUNCTION public.customer_auth_rate_check(
  p_bucket         text,
  p_key_hash       text,
  p_window_seconds integer,
  p_max            integer
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('cust_rate:' || p_bucket || ':' || p_key_hash, 0));

  SELECT count(*) INTO v_count
    FROM public.customer_auth_rate_events
   WHERE bucket = p_bucket
     AND key_hash = p_key_hash
     AND created_at > now() - make_interval(secs => p_window_seconds);

  IF v_count >= p_max THEN
    RETURN false;
  END IF;

  INSERT INTO public.customer_auth_rate_events (bucket, key_hash) VALUES (p_bucket, p_key_hash);
  RETURN true;
END;
$$;

-- ── 6. Linking / ownership review queue (admin-only) ────────────────────────
CREATE TABLE IF NOT EXISTS public.customer_link_reviews (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  kind            text        NOT NULL CHECK (kind IN (
                                'duplicate_customer_records',     -- several customers rows share one normalized email
                                'already_claimed',                -- the email's customer record belongs to another auth account
                                'order_linked_to_other_customer', -- an order with this checkout email is attached to a different customer
                                'closed_account_login',           -- someone verified the email of a closed account
                                'restricted_account_login',       -- someone verified the email of a restricted account
                                'email_change_conflict'           -- requested new email collides with an existing identity
                              )),
  customer_id     uuid        REFERENCES public.customers (id),
  auth_user_id    uuid,
  email           text,       -- normalized; admin-only table
  details         jsonb       NOT NULL DEFAULT '{}'::jsonb,
  status          text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  dedup_key       text        NOT NULL UNIQUE,  -- makes repeated logins/migrations idempotent
  created_at      timestamptz NOT NULL DEFAULT now(),
  resolved_at     timestamptz,
  resolved_by     text,
  resolution_note text
);

CREATE INDEX IF NOT EXISTS customer_link_reviews_status_idx   ON public.customer_link_reviews (status, created_at DESC);
CREATE INDEX IF NOT EXISTS customer_link_reviews_customer_idx ON public.customer_link_reviews (customer_id);
ALTER TABLE public.customer_link_reviews ENABLE ROW LEVEL SECURITY;

-- ── 7. Saved address book (separate from customer_addresses!) ───────────────
-- customer_addresses rows are the immutable shipping snapshot that
-- orders.shipping_address_id points to (lib/orders.ts saveShippingAddress
-- inserts one per order). They must never be edited by customers, so the
-- editable address book is its own table. Saving a past order's address
-- COPIES it here; it never links.
CREATE TABLE IF NOT EXISTS public.customer_saved_addresses (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid        NOT NULL REFERENCES public.customers (id) ON DELETE CASCADE,
  label           text,
  recipient_name  text        NOT NULL,
  address_line1   text        NOT NULL,
  address_line2   text,
  city            text        NOT NULL,
  state_or_region text,
  postal_code     text,
  country         text        NOT NULL,   -- ISO 3166-1 alpha-2
  phone           text,
  is_default      boolean     NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS customer_saved_addresses_customer_idx ON public.customer_saved_addresses (customer_id);
CREATE UNIQUE INDEX IF NOT EXISTS customer_saved_addresses_one_default
  ON public.customer_saved_addresses (customer_id) WHERE is_default;
ALTER TABLE public.customer_saved_addresses ENABLE ROW LEVEL SECURITY;

-- ── 8. Customer account requests (email change / data access / deletion) ────
CREATE TABLE IF NOT EXISTS public.customer_account_requests (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid        NOT NULL REFERENCES public.customers (id),
  request_type    text        NOT NULL CHECK (request_type IN ('email_change', 'data_access', 'account_deletion', 'correction')),
  status          text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'rejected', 'cancelled')),
  details         jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  resolved_at     timestamptz,
  resolved_by     text,
  resolution_note text
);

CREATE INDEX IF NOT EXISTS customer_account_requests_status_idx   ON public.customer_account_requests (status, created_at DESC);
CREATE INDEX IF NOT EXISTS customer_account_requests_customer_idx ON public.customer_account_requests (customer_id);
-- At most one open request of each type per customer.
CREATE UNIQUE INDEX IF NOT EXISTS customer_account_requests_one_open
  ON public.customer_account_requests (customer_id, request_type) WHERE status = 'open';
ALTER TABLE public.customer_account_requests ENABLE ROW LEVEL SECURITY;

-- ── 9. Account activation invitations (admin-sent, never automatic) ─────────
CREATE TABLE IF NOT EXISTS public.customer_invitations (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id       uuid        NOT NULL REFERENCES public.customers (id),
  email             text        NOT NULL,   -- address it was sent to (snapshot)
  status            text        NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent', 'failed')),
  sent_by           text        NOT NULL,
  batch_id          uuid,
  provider_message_id text,
  error             text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  sent_at           timestamptz
);

CREATE INDEX IF NOT EXISTS customer_invitations_customer_idx ON public.customer_invitations (customer_id, created_at DESC);
-- Send lock: two admins (or a double click) cannot send to the same customer at once.
CREATE UNIQUE INDEX IF NOT EXISTS customer_invitations_one_in_flight
  ON public.customer_invitations (customer_id) WHERE status = 'sending';
ALTER TABLE public.customer_invitations ENABLE ROW LEVEL SECURITY;

-- ── 10. Account linking — the ONE place that resolves identity after OTP ────
--
-- Called only by the server after Supabase Auth has verified the OTP for
-- p_email. Deterministic and idempotent: running it again for the same
-- (auth user, email) changes nothing except last_login_at.
--
-- Returns jsonb:
--   status: ok | restricted | closed | conflict
--   customer_id, created, activated, orders_linked, store_credits_linked,
--   reviews_opened
CREATE OR REPLACE FUNCTION public.customer_account_link(
  p_auth_user_id uuid,
  p_email        text,
  p_backfill     boolean DEFAULT true
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email          text := lower(btrim(p_email));
  v_customer       public.customers%ROWTYPE;
  v_primary        public.customers%ROWTYPE;
  v_candidate_ids  uuid[];
  v_unclaimed_ids  uuid[];
  v_other_claimed  integer;
  v_created        boolean := false;
  v_activated      boolean := false;
  v_orders_linked  integer := 0;
  v_credits_linked integer := 0;
  v_reviews        integer := 0;
  v_n              integer;
BEGIN
  IF p_auth_user_id IS NULL OR v_email IS NULL OR position('@' IN v_email) < 2 THEN
    RAISE EXCEPTION 'CUSTOMER_LINK_INVALID_INPUT' USING ERRCODE = '22023';
  END IF;

  -- Serialize per email and per auth user (fixed order → no deadlock between two links).
  PERFORM pg_advisory_xact_lock(hashtextextended('customer_link_email:' || v_email, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('customer_link_user:' || p_auth_user_id::text, 0));

  -- 1. Already linked to this auth account?
  SELECT * INTO v_customer FROM public.customers WHERE auth_user_id = p_auth_user_id FOR UPDATE;

  IF FOUND THEN
    IF v_customer.account_status <> 'active' THEN
      RETURN jsonb_build_object('status', v_customer.account_status, 'customer_id', v_customer.id);
    END IF;
  ELSE
    -- 2. Customer records sharing this normalized email, best candidate first:
    --    exact (already-normalized) email, then oldest.
    SELECT array_agg(c.id ORDER BY (c.customer_email = v_email) DESC, c.created_at ASC, c.id ASC)
      INTO v_candidate_ids
      FROM public.customers c
     WHERE lower(btrim(c.customer_email)) = v_email;

    IF v_candidate_ids IS NULL THEN
      -- 3a. Brand-new customer. number_of_orders = 0 matches the admin
      -- "add customer" convention; paid_order_count defaults to 0, which is
      -- exactly how first-order eligibility already treats "no record".
      INSERT INTO public.customers (
        customer_name, customer_email, number_of_orders, is_frequent_customer,
        auth_user_id, account_activated_at, last_login_at
      ) VALUES ('', v_email, 0, false, p_auth_user_id, now(), now())
      ON CONFLICT (customer_email) DO NOTHING
      RETURNING * INTO v_customer;

      IF NOT FOUND THEN
        -- A checkout created the row between our SELECT and INSERT. Caller retries once.
        RAISE EXCEPTION 'CUSTOMER_LINK_RETRY' USING ERRCODE = '40001';
      END IF;
      v_created := true;
      v_activated := true;
    ELSE
      -- 3b. Historical customer(s).
      SELECT * INTO v_primary FROM public.customers WHERE id = v_candidate_ids[1] FOR UPDATE;

      SELECT count(*) INTO v_other_claimed
        FROM public.customers
       WHERE id = ANY (v_candidate_ids)
         AND auth_user_id IS NOT NULL
         AND auth_user_id <> p_auth_user_id;

      IF v_primary.account_status = 'closed' THEN
        INSERT INTO public.customer_link_reviews (kind, customer_id, auth_user_id, email, details, dedup_key)
        VALUES ('closed_account_login', v_primary.id, p_auth_user_id, v_email,
                jsonb_build_object('note', 'Verified login for a closed account; access refused.'),
                'closed_login:' || v_primary.id || ':' || p_auth_user_id)
        ON CONFLICT (dedup_key) DO NOTHING;
        RETURN jsonb_build_object('status', 'closed', 'customer_id', NULL);
      END IF;

      IF v_primary.account_status = 'restricted' THEN
        INSERT INTO public.customer_link_reviews (kind, customer_id, auth_user_id, email, details, dedup_key)
        VALUES ('restricted_account_login', v_primary.id, p_auth_user_id, v_email,
                jsonb_build_object('note', 'Verified login for a restricted account; access refused.'),
                'restricted_login:' || v_primary.id || ':' || p_auth_user_id)
        ON CONFLICT (dedup_key) DO NOTHING;
        RETURN jsonb_build_object('status', 'restricted', 'customer_id', NULL);
      END IF;

      IF v_other_claimed > 0 THEN
        -- Never hand another account's records over. Admin decides.
        INSERT INTO public.customer_link_reviews (kind, customer_id, auth_user_id, email, details, dedup_key)
        VALUES ('already_claimed', v_primary.id, p_auth_user_id, v_email,
                jsonb_build_object('candidate_customer_ids', to_jsonb(v_candidate_ids)),
                'already_claimed:' || v_email || ':' || p_auth_user_id)
        ON CONFLICT (dedup_key) DO NOTHING;
        RETURN jsonb_build_object('status', 'conflict', 'customer_id', NULL);
      END IF;

      SELECT array_agg(id ORDER BY array_position(v_candidate_ids, id))
        INTO v_unclaimed_ids
        FROM public.customers
       WHERE id = ANY (v_candidate_ids) AND auth_user_id IS NULL;

      UPDATE public.customers
         SET auth_user_id = p_auth_user_id,
             account_activated_at = COALESCE(account_activated_at, now()),
             last_login_at = now()
       WHERE id = v_primary.id
         AND auth_user_id IS NULL
      RETURNING * INTO v_customer;

      v_activated := v_primary.account_activated_at IS NULL;

      IF array_length(v_unclaimed_ids, 1) > 1 THEN
        INSERT INTO public.customer_link_reviews (kind, customer_id, auth_user_id, email, details, dedup_key)
        VALUES ('duplicate_customer_records', v_customer.id, p_auth_user_id, v_email,
                jsonb_build_object(
                  'linked_customer_id', v_customer.id,
                  'other_customer_ids', to_jsonb(v_unclaimed_ids[2:])
                ),
                'duplicates:' || v_email)
        ON CONFLICT (dedup_key) DO NOTHING;
        GET DIAGNOSTICS v_n = ROW_COUNT;
        v_reviews := v_reviews + v_n;
      END IF;
    END IF;
  END IF;

  UPDATE public.customers SET last_login_at = now() WHERE id = v_customer.id;

  IF p_backfill THEN
    -- Orders placed with this exact (normalized) email that are attached to
    -- NO customer. Orders already attached to someone are never moved.
    UPDATE public.orders
       SET customer_id = v_customer.id
     WHERE customer_id IS NULL
       AND customer_email IS NOT NULL
       AND lower(btrim(customer_email)) = v_email;
    GET DIAGNOSTICS v_orders_linked = ROW_COUNT;

    -- Orders with this checkout email attached to a customer whose own email
    -- is different (e.g. an admin assignment): surface, don't move.
    INSERT INTO public.customer_link_reviews (kind, customer_id, auth_user_id, email, details, dedup_key)
    SELECT 'order_linked_to_other_customer', v_customer.id, p_auth_user_id, v_email,
           jsonb_build_object('order_id', o.id, 'order_number', o.order_number, 'linked_customer_id', o.customer_id),
           'order_other:' || o.id
      FROM public.orders o
      JOIN public.customers c ON c.id = o.customer_id
     WHERE o.customer_email IS NOT NULL
       AND lower(btrim(o.customer_email)) = v_email
       AND o.customer_id <> v_customer.id
       AND lower(btrim(c.customer_email)) <> v_email
    ON CONFLICT (dedup_key) DO NOTHING;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_reviews := v_reviews + v_n;

    -- Code-based store credits issued to this email without a customer link.
    -- Only customer_id is set; balance, status, expiry are untouched.
    UPDATE public.store_credits
       SET customer_id = v_customer.id
     WHERE customer_id IS NULL
       AND lower(btrim(customer_email)) = v_email;
    GET DIAGNOSTICS v_credits_linked = ROW_COUNT;
  END IF;

  IF v_activated THEN
    INSERT INTO public.audit_logs (actor_user_id, action, entity_type, entity_id, new_value)
    VALUES ('customer:' || v_customer.id, 'customer_account_activated', 'customer_account', v_customer.id::text,
            jsonb_build_object('created_customer_record', v_created));
  END IF;

  IF v_orders_linked > 0 OR v_credits_linked > 0 THEN
    INSERT INTO public.audit_logs (actor_user_id, action, entity_type, entity_id, new_value)
    VALUES ('system', 'customer_records_linked', 'customer_account', v_customer.id::text,
            jsonb_build_object('orders_linked', v_orders_linked, 'store_credits_linked', v_credits_linked));
  END IF;

  RETURN jsonb_build_object(
    'status', 'ok',
    'customer_id', v_customer.id,
    'created', v_created,
    'activated', v_activated,
    'orders_linked', v_orders_linked,
    'store_credits_linked', v_credits_linked,
    'reviews_opened', v_reviews
  );
END;
$$;

-- Service-role only. Never callable with the anon / authenticated keys.
REVOKE ALL ON FUNCTION public.customer_account_link(uuid, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.customer_auth_rate_check(text, text, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public._customer_product_snapshot(uuid, uuid) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.customer_account_link(uuid, text, boolean) FROM anon, authenticated';
    EXECUTE 'REVOKE ALL ON FUNCTION public.customer_auth_rate_check(text, text, integer, integer) FROM anon, authenticated';
    EXECUTE 'REVOKE ALL ON FUNCTION public._customer_product_snapshot(uuid, uuid) FROM anon, authenticated';
  END IF;
END $$;

-- ── 11. Admin customer overview (service-role only view) ────────────────────
-- Per-customer purchase stats for /customers-admin. "Eligible" orders exclude
-- cancelled / refunded / not-yet-confirmed orders. Money is integer cents,
-- computed from stored order values only — never from current product prices.
--
--   gross_merchandise_cents  sum of order_items price_usd × quantity
--   discount_cents           orders.discount_amount_cents (promotional discounts)
--   refund_cents             succeeded claim_refunds (partial refunds on kept orders)
--   net_merchandise_cents    gross_merchandise − discount − refund (floored at 0 per order)
--   shipping_and_fees_cents  fee_breakdown shipping + insurance + transaction fee
--   tax_cents                fee_breakdown tax (NOT revenue)
CREATE OR REPLACE VIEW public.customer_admin_overview AS
WITH eligible_orders AS (
  SELECT o.id, o.customer_id, o.created_at, o.discount_amount_cents, o.fee_breakdown
    FROM public.orders o
   WHERE o.customer_id IS NOT NULL
     AND COALESCE(o.order_status, '') NOT IN ('order_cancelled', 'order_refunded', 'order_created')
     AND COALESCE(o.status, '') <> 'refunded'
     -- Merely authorized (not captured) or failed payments are not purchases.
     AND COALESCE(o.capture_status, '') NOT IN ('authorization_pending', 'authorized', 'authorization_canceled',
                                                'authorization_expired', 'payment_failed', 'capture_failed', 'refunded')
),
merch AS (
  SELECT oi.order_id, SUM(ROUND(COALESCE(oi.price_usd, 0) * 100) * COALESCE(oi.quantity, 1))::bigint AS cents
    FROM public.order_items oi
   WHERE oi.order_id IN (SELECT id FROM eligible_orders)
   GROUP BY oi.order_id
),
refunds AS (
  SELECT cr.order_id, SUM(ROUND(cr.amount_usd * 100))::bigint AS cents
    FROM public.claim_refunds cr
   WHERE cr.status = 'succeeded'
     AND cr.order_id IN (SELECT id FROM eligible_orders)
   GROUP BY cr.order_id
),
per_order AS (
  SELECT e.customer_id,
         e.created_at,
         COALESCE(m.cents, 0)                               AS gross_merch,
         COALESCE(e.discount_amount_cents, 0)::bigint       AS discount,
         COALESCE(r.cents, 0)                               AS refund,
         (ROUND(COALESCE(NULLIF(e.fee_breakdown ->> 'shipping', '')::numeric, 0) * 100)
          + ROUND(COALESCE(NULLIF(e.fee_breakdown ->> 'insurance', '')::numeric, 0) * 100)
          + ROUND(COALESCE(NULLIF(e.fee_breakdown ->> 'paypal', '')::numeric, 0) * 100)
          + ROUND(COALESCE(NULLIF(e.fee_breakdown ->> 'bnpl', '')::numeric, 0) * 100))::bigint AS shipping_fees,
         ROUND(COALESCE(NULLIF(e.fee_breakdown ->> 'tax', '')::numeric, 0) * 100)::bigint     AS tax
    FROM eligible_orders e
    LEFT JOIN merch m   ON m.order_id = e.id
    LEFT JOIN refunds r ON r.order_id = e.id
),
stats AS (
  SELECT customer_id,
         count(*)::integer                                     AS eligible_order_count,
         min(created_at)                                       AS first_purchase_at,
         max(created_at)                                       AS last_purchase_at,
         SUM(gross_merch)::bigint                              AS gross_merchandise_cents,
         SUM(discount)::bigint                                 AS discount_cents,
         SUM(refund)::bigint                                   AS refund_cents,
         SUM(GREATEST(gross_merch - discount - refund, 0))::bigint AS net_merchandise_cents,
         SUM(shipping_fees)::bigint                            AS shipping_and_fees_cents,
         SUM(tax)::bigint                                      AS tax_cents
    FROM per_order
   GROUP BY customer_id
)
SELECT c.id,
       c.customer_name,
       c.customer_email,
       c.status,
       c.created_at,
       c.auth_user_id IS NOT NULL                    AS account_activated,
       c.account_status,
       c.account_activated_at,
       c.last_login_at,
       c.first_paid_order_at,
       c.store_credit_balance,
       COALESCE(s.eligible_order_count, 0)           AS eligible_order_count,
       s.first_purchase_at,
       s.last_purchase_at,
       COALESCE(s.gross_merchandise_cents, 0)        AS gross_merchandise_cents,
       COALESCE(s.discount_cents, 0)                 AS discount_cents,
       COALESCE(s.refund_cents, 0)                   AS refund_cents,
       COALESCE(s.net_merchandise_cents, 0)          AS net_merchandise_cents,
       COALESCE(s.shipping_and_fees_cents, 0)        AS shipping_and_fees_cents,
       COALESCE(s.tax_cents, 0)                      AS tax_cents
  FROM public.customers c
  LEFT JOIN stats s ON s.customer_id = c.id;

REVOKE ALL ON public.customer_admin_overview FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON public.customer_admin_overview FROM anon, authenticated';
  END IF;
END $$;

-- Postgres 15+ (Supabase): evaluate the view with the caller's privileges, so
-- it can never be used to read around RLS even if a grant is added later.
-- (Skipped on older servers; access is already limited to the service role.)
DO $$
BEGIN
  IF current_setting('server_version_num')::int >= 150000 THEN
    EXECUTE 'ALTER VIEW public.customer_admin_overview SET (security_invoker = true)';
  END IF;
END $$;

-- Let PostgREST see the new columns, tables and functions immediately.
NOTIFY pgrst, 'reload schema';
