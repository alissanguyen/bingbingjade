-- ============================================================
-- migration_142: Product lifecycle management (Listing Health)
--
-- Additive only. No existing product, order, batch or price row is changed:
-- nothing is delisted, marked sold, re-dated or confirmed by running this.
--
-- Concepts stay independent, each with ONE source of truth:
--   availability / sale   products.status              (unchanged)
--   public visibility     products.is_published        (unchanged)
--   Ship Now / Sourced    products.quick_ship          (unchanged)
--   first listed          products.published_at        (unchanged, never rewritten)
--   catalog placement     products.renewed_at → effective_date (existing "Renew")
--   delisted / reviews    product_listing_state        (NEW, this file)
--
-- "Delisted" = is_published false + product_listing_state.delisted_at set.
-- That is what separates it from a draft. The new state lives in its own
-- table rather than on products because products is readable with the public
-- anon key; this table is service-role only.
--
-- "Needs review" is never stored. It is derived from timestamps and the
-- review policy every time it is read, so it cannot go stale and no job has
-- to touch thousands of rows a day.
-- ============================================================

-- ── 1. Per-product lifecycle state (a row exists only once an admin acts) ───

CREATE TABLE IF NOT EXISTS public.product_listing_state (
  product_id                     uuid        PRIMARY KEY REFERENCES public.products(id) ON DELETE CASCADE,
  last_availability_confirmed_at timestamptz,              -- explicit confirmations only
  review_snoozed_until           timestamptz,
  review_exempt                  boolean     NOT NULL DEFAULT false,
  review_exempt_note             text,
  delisted_at                    timestamptz,
  delisted_reason                text CHECK (delisted_reason IS NULL OR delisted_reason IN
                                   ('unconfirmed', 'supplier_sold', 'supplier_unavailable', 'admin_choice', 'other')),
  delisted_note                  text,
  refresh_snoozed_until          timestamptz,
  updated_at                     timestamptz NOT NULL DEFAULT now(),
  CHECK (delisted_at IS NOT NULL OR delisted_reason IS NULL)
);
CREATE INDEX IF NOT EXISTS product_listing_state_delisted_idx
  ON public.product_listing_state (delisted_at DESC) WHERE delisted_at IS NOT NULL;
ALTER TABLE public.product_listing_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.product_listing_state FROM anon, authenticated;

-- ── 2. Append-only history ──────────────────────────────────────────────────
-- product_id is deliberately not a foreign key: the history outlives the row.

CREATE TABLE IF NOT EXISTS public.product_lifecycle_events (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id        uuid        NOT NULL,
  product_name      text,
  action            text        NOT NULL CHECK (action IN
                      ('confirm', 'delist', 'relist', 'snooze', 'exempt', 'unexempt', 'refresh', 'snooze_refresh')),
  previous_state    jsonb       NOT NULL,
  new_state         jsonb       NOT NULL,
  reason            text,
  note              text,
  actor             text        NOT NULL,
  bulk_operation_id uuid        NOT NULL,                  -- one id per click; makes retries safe
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS product_lifecycle_events_product_idx ON public.product_lifecycle_events (product_id, created_at DESC);
CREATE INDEX IF NOT EXISTS product_lifecycle_events_action_idx  ON public.product_lifecycle_events (action, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS product_lifecycle_events_once_per_operation
  ON public.product_lifecycle_events (bulk_operation_id, product_id);
ALTER TABLE public.product_lifecycle_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.product_lifecycle_events FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.product_lifecycle_events_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'product_lifecycle_events is append-only';
END;
$$;
DROP TRIGGER IF EXISTS trg_product_lifecycle_events_immutable ON public.product_lifecycle_events;
CREATE TRIGGER trg_product_lifecycle_events_immutable
  BEFORE UPDATE OR DELETE ON public.product_lifecycle_events
  FOR EACH ROW EXECUTE FUNCTION public.product_lifecycle_events_immutable();

-- ── 3. Review policy (one row) ──────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.listing_review_settings (
  id                    boolean       PRIMARY KEY DEFAULT true CHECK (id),
  default_interval_days integer       NOT NULL DEFAULT 60 CHECK (default_interval_days BETWEEN 1 AND 730),
  price_tiers_enabled   boolean       NOT NULL DEFAULT false,
  -- [{ "min_usd": number, "days": integer }], lowest first
  price_tiers           jsonb         NOT NULL DEFAULT
    '[{"min_usd":0,"days":60},{"min_usd":2000,"days":60},{"min_usd":5000,"days":90},{"min_usd":10000,"days":120}]'
    CHECK (jsonb_typeof(price_tiers) = 'array'),
  refresh_interval_days integer       NOT NULL DEFAULT 90 CHECK (refresh_interval_days BETWEEN 1 AND 730),
  premium_min_usd       numeric(12,2) NOT NULL DEFAULT 5000 CHECK (premium_min_usd >= 0),
  updated_at            timestamptz   NOT NULL DEFAULT now()
);
INSERT INTO public.listing_review_settings (id) VALUES (true) ON CONFLICT (id) DO NOTHING;
ALTER TABLE public.listing_review_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.listing_review_settings FROM anon, authenticated;

-- Interval for a REGULAR retail price (never the sale price).
CREATE OR REPLACE FUNCTION public.listing_review_interval(p_price numeric, p_default integer, p_enabled boolean, p_tiers jsonb)
RETURNS integer LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN NOT p_enabled OR p_price IS NULL THEN p_default ELSE COALESCE(
    (SELECT (t ->> 'days')::integer FROM jsonb_array_elements(p_tiers) t
      WHERE (t ->> 'min_usd')::numeric <= p_price
      ORDER BY (t ->> 'min_usd')::numeric DESC LIMIT 1), p_default) END;
$$;

-- ── 4. Indexes ──────────────────────────────────────────────────────────────
-- order_items.product_id had none, and every protection check needs it.
CREATE INDEX IF NOT EXISTS order_items_product_id_idx ON public.order_items (product_id) WHERE product_id IS NOT NULL;

-- ── 5. What must not be delisted right now ──────────────────────────────────
-- NULL = not protected. Reads only; never touches an authorization or order.

CREATE OR REPLACE FUNCTION public.listing_protection(p_product_id uuid, p_status text, p_reserved_until timestamptz)
RETURNS text LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT CASE
    WHEN p_status = 'reserved' AND (p_reserved_until IS NULL OR p_reserved_until > now()) THEN 'reserved'
    WHEN EXISTS (SELECT 1 FROM product_reservations r WHERE r.product_id = p_product_id
                   AND r.cancelled_at IS NULL AND r.converted_order_id IS NULL AND r.expires_at > now()) THEN 'reserved'
    -- A deposit was paid and neither used nor cancelled, even if the date passed.
    WHEN EXISTS (SELECT 1 FROM product_reservations r WHERE r.product_id = p_product_id
                   AND r.cancelled_at IS NULL AND r.converted_order_id IS NULL
                   AND (r.deposit_paid OR EXISTS (SELECT 1 FROM reservation_deposit_payments d WHERE d.reservation_id = r.id))) THEN 'deposit_held'
    -- One hour of grace: a Stripe page opened just before expiry can still be paid.
    WHEN EXISTS (SELECT 1 FROM livestream_items l WHERE l.product_id = p_product_id AND l.status = 'checkout_sent'
                   AND l.checkout_active AND (l.checkout_expires_at IS NULL OR l.checkout_expires_at > now() - interval '1 hour')) THEN 'livestream_claim'
    WHEN EXISTS (SELECT 1 FROM checkout_holds h WHERE h.product_id = p_product_id AND h.expires_at > now()) THEN 'in_checkout'
    WHEN EXISTS (SELECT 1 FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.product_id = p_product_id
                   AND o.capture_status = 'authorized' AND o.order_status NOT IN ('order_cancelled', 'order_refunded')) THEN 'payment_authorized'
    WHEN EXISTS (SELECT 1 FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.product_id = p_product_id
                   AND o.order_status NOT IN ('delivered', 'order_cancelled', 'order_refunded')) THEN 'active_order'
  END;
$$;

-- ── 6. One row per product with every derived lifecycle fact ────────────────

CREATE OR REPLACE VIEW public.listing_health AS
SELECT
  b.*,
  CASE
    WHEN b.lifecycle <> 'listed'     THEN 'not_listed'
    WHEN b.fulfillment = 'ship_now'  THEN 'ship_now'
    WHEN b.review_exempt             THEN 'exempt'
    WHEN b.protection IS NOT NULL    THEN 'protected'
    WHEN NOT b.is_available          THEN 'unavailable'
    WHEN b.review_snoozed_until > now() THEN 'snoozed'
    WHEN b.review_due_at <= now()    THEN 'due'
    ELSE 'current'
  END AS review_state,
  (b.lifecycle = 'listed' AND b.fulfillment = 'ship_now' AND b.protection IS NULL AND b.is_available
    AND COALESCE(b.refresh_snoozed_until, '-infinity') <= now()
    AND b.refresh_due_at <= now()) AS refresh_due
FROM (
  SELECT
    a.*,
    a.review_base_at  + make_interval(days => a.review_interval_days) AS review_due_at,
    a.refresh_base_at + make_interval(days => a.refresh_interval_days) AS refresh_due_at,
    floor(extract(epoch FROM now() - a.review_base_at) / 86400)::integer AS days_since_confirmed,
    floor(extract(epoch FROM now() - a.listed_at) / 86400)::integer AS listing_age_days,
    CASE WHEN a.lifecycle IN ('listed', 'delisted') THEN public.listing_protection(a.id, a.status, a.reserved_until) END AS protection
  FROM (
    SELECT
      p.id, p.public_id, p.slug, p.sku, p.name, p.category, p.images[1] AS image,
      p.status, p.is_published, p.is_clearance, p.quick_ship, p.inventory_type, p.reserved_until,
      p.created_at, p.published_at, p.renewed_at, p.effective_date,
      -- Either flag makes a piece Ship Now, so a mislabelled physical piece can
      -- never land in the availability queue.
      CASE WHEN p.quick_ship OR p.inventory_type = 'available_now' THEN 'ship_now' ELSE 'sourced' END AS fulfillment,
      (p.quick_ship AND p.inventory_type = 'sourced_for_you') OR (NOT p.quick_ship AND p.inventory_type = 'available_now') IS TRUE AS fulfillment_conflict,
      COALESCE(p.price_display_usd, o.min_price) AS regular_price,
      CASE WHEN p.status = 'on_sale' OR p.is_clearance THEN p.sale_price_usd END AS sale_price,
      (p.status = 'on_sale' OR (p.is_clearance AND p.sale_price_usd IS NOT NULL)) AS on_sale,
      CASE
        WHEN p.status = 'sold'            THEN 'sold'
        WHEN p.status = 'archived'        THEN 'archived'
        WHEN s.delisted_at IS NOT NULL    THEN 'delisted'
        WHEN NOT p.is_published           THEN 'draft'
        ELSE 'listed'
      END AS lifecycle,
      (p.status IN ('available', 'on_sale') OR (p.status = 'reserved' AND p.reserved_until <= now())) AS is_available,
      COALESCE(p.published_at, p.created_at) AS listed_at,
      -- Never recorded, or copied from created_at by migration_073.
      (p.published_at IS NULL OR p.published_at = p.created_at) AS listed_at_estimated,
      s.last_availability_confirmed_at,
      COALESCE(s.last_availability_confirmed_at, p.published_at, p.created_at) AS review_base_at,
      COALESCE(p.renewed_at, p.published_at, p.created_at) AS refresh_base_at,
      public.listing_review_interval(COALESCE(p.price_display_usd, o.min_price), c.default_interval_days, c.price_tiers_enabled, c.price_tiers) AS review_interval_days,
      c.refresh_interval_days, c.premium_min_usd,
      s.review_snoozed_until, COALESCE(s.review_exempt, false) AS review_exempt, s.review_exempt_note,
      s.delisted_at, s.delisted_reason, s.delisted_note, s.refresh_snoozed_until,
      p.vendor_id, v.name AS vendor_name,
      ib.id AS batch_id, ib.name AS batch_name,
      COALESCE(ibi.received_date, ib.received_date, ibi.purchase_date, ib.purchase_date) AS held_since
    FROM public.products p
    CROSS JOIN public.listing_review_settings c
    LEFT JOIN public.product_listing_state s ON s.product_id = p.id
    LEFT JOIN public.vendors v ON v.id = p.vendor_id
    LEFT JOIN public.inventory_batch_items ibi ON ibi.product_id = p.id AND ibi.archived_at IS NULL   -- unique per product
    LEFT JOIN public.inventory_batches ib ON ib.id = COALESCE(ibi.batch_id, p.inventory_batch_id)
    LEFT JOIN LATERAL (
      SELECT min(po.price_usd) AS min_price FROM public.product_options po
      WHERE p.price_display_usd IS NULL AND po.product_id = p.id
    ) o ON true
  ) a
) b;
-- The view runs with its owner's rights, so only the service role may read it.
REVOKE ALL ON public.listing_health FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.listing_health TO service_role;

-- ── 7. Filtered ids: the single definition behind the queue, "select all
--      matching" and bulk actions, so they can never disagree ────────────────

CREATE OR REPLACE FUNCTION public.listing_health_filter(f jsonb)
RETURNS SETOF public.listing_health LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT h.* FROM listing_health h
  WHERE (CASE COALESCE(f ->> 'view', 'due')
      WHEN 'due'             THEN h.review_state = 'due'
      WHEN 'overdue'         THEN h.review_state = 'due' AND h.review_due_at <= now() - interval '30 days'
      WHEN 'd60'             THEN h.review_state = 'due' AND h.days_since_confirmed BETWEEN 60 AND 89
      WHEN 'd90'             THEN h.review_state = 'due' AND h.days_since_confirmed BETWEEN 90 AND 119
      WHEN 'd120'            THEN h.review_state = 'due' AND h.days_since_confirmed BETWEEN 120 AND 179
      WHEN 'd180'            THEN h.review_state = 'due' AND h.days_since_confirmed >= 180
      WHEN 'over90'          THEN h.lifecycle = 'listed' AND h.fulfillment = 'sourced' AND h.is_available AND h.days_since_confirmed >= 90
      WHEN 'over120'         THEN h.lifecycle = 'listed' AND h.fulfillment = 'sourced' AND h.is_available AND h.days_since_confirmed >= 120
      WHEN 'snoozed'         THEN h.review_state = 'snoozed'
      WHEN 'exempt'          THEN h.review_state = 'exempt'
      WHEN 'protected'       THEN h.lifecycle = 'listed' AND h.protection IS NOT NULL
      WHEN 'delisted'        THEN h.lifecycle = 'delisted'
      WHEN 'delisted_month'  THEN h.lifecycle = 'delisted' AND h.delisted_at >= date_trunc('month', now() AT TIME ZONE 'America/Los_Angeles') AT TIME ZONE 'America/Los_Angeles'
      WHEN 'confirmed_month' THEN h.last_availability_confirmed_at >= date_trunc('month', now() AT TIME ZONE 'America/Los_Angeles') AT TIME ZONE 'America/Los_Angeles'
      WHEN 'listed'          THEN h.lifecycle = 'listed'
      WHEN 'available'       THEN h.lifecycle = 'listed' AND h.is_available
      WHEN 'sourced'         THEN h.lifecycle = 'listed' AND h.fulfillment = 'sourced'
      WHEN 'ship_now'        THEN h.lifecycle = 'listed' AND h.fulfillment = 'ship_now'
      WHEN 'refresh'         THEN h.refresh_due
      WHEN 'refresh_snoozed' THEN h.lifecycle = 'listed' AND h.fulfillment = 'ship_now' AND h.refresh_snoozed_until > now()
      WHEN 'conflict'        THEN h.lifecycle = 'listed' AND h.fulfillment_conflict
      ELSE false END)
    AND (NOT f ? 'category'  OR h.category = f ->> 'category')
    AND (NOT f ? 'vendor_id' OR h.vendor_id = (f ->> 'vendor_id')::uuid)
    AND (NOT f ? 'min_price' OR h.regular_price >= (f ->> 'min_price')::numeric)
    AND (NOT f ? 'max_price' OR h.regular_price <= (f ->> 'max_price')::numeric)
    AND (NOT COALESCE((f ->> 'on_sale')::boolean, false) OR h.on_sale)
    AND (NOT COALESCE((f ->> 'premium')::boolean, false) OR h.regular_price >= h.premium_min_usd)
    AND (NOT f ? 'q' OR strpos(lower(concat_ws(' ', h.name, h.sku, h.public_id)), lower(f ->> 'q')) > 0);
$$;

CREATE OR REPLACE FUNCTION public.listing_health_page(p_filter jsonb, p_sort text, p_limit integer, p_offset integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = public AS $$
  WITH m AS MATERIALIZED (SELECT * FROM listing_health_filter(p_filter)),
  page AS (
    SELECT m.*, row_number() OVER (ORDER BY
        CASE WHEN p_sort = 'price_desc' THEN regular_price END DESC NULLS LAST,
        CASE WHEN p_sort = 'price_asc'  THEN regular_price END ASC NULLS LAST,
        CASE WHEN p_sort = 'newest'     THEN listed_at END DESC NULLS LAST,
        CASE WHEN p_sort = 'oldest_listing' THEN listed_at END ASC NULLS LAST,
        CASE WHEN p_sort = 'oldest_confirmation' THEN review_base_at END ASC NULLS LAST,
        CASE WHEN p_sort = 'refresh_overdue' THEN refresh_due_at END ASC NULLS LAST,
        CASE WHEN p_sort = 'recently_delisted' THEN delisted_at END DESC NULLS LAST,
        review_due_at ASC, id) AS rn
    FROM m ORDER BY rn LIMIT LEAST(GREATEST(p_limit, 1), 100) OFFSET GREATEST(p_offset, 0)
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM m),
    'rows', COALESCE((SELECT jsonb_agg(to_jsonb(page) ORDER BY rn) FROM page), '[]'::jsonb));
$$;

-- ── 8. Who may do what ──────────────────────────────────────────────────────
-- NULL = allowed; otherwise a reason code. Used by the preview AND re-checked
-- under a row lock by the action itself.

CREATE OR REPLACE FUNCTION public.listing_action_blocker(p_action text, h public.listing_health, p_params jsonb)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN h.lifecycle = 'sold'     THEN 'sold'
    WHEN h.lifecycle = 'archived' THEN 'archived'
    WHEN p_action = 'relist' THEN CASE
      WHEN h.lifecycle <> 'delisted' THEN 'not_delisted'
      WHEN h.protection IS NOT NULL  THEN h.protection
      WHEN h.fulfillment = 'sourced' AND NOT COALESCE((p_params ->> 'confirmed_available')::boolean, false) THEN 'needs_confirmation' END
    WHEN h.lifecycle = 'delisted' THEN 'already_delisted'
    WHEN h.lifecycle = 'draft'    THEN 'draft'
    WHEN p_action = 'delist'      THEN h.protection
    WHEN p_action IN ('confirm', 'snooze', 'exempt', 'unexempt') THEN CASE
      WHEN h.fulfillment = 'ship_now' THEN 'ship_now'
      WHEN p_action = 'unexempt' AND NOT h.review_exempt THEN 'not_exempt'
      WHEN p_action = 'exempt' AND h.review_exempt THEN 'already_exempt' END
    WHEN p_action IN ('refresh', 'snooze_refresh') THEN CASE
      WHEN h.fulfillment <> 'ship_now' THEN 'sourced'
      WHEN p_action = 'refresh' AND h.protection IS NOT NULL THEN h.protection
      WHEN p_action = 'refresh' AND NOT h.is_available THEN 'unavailable'
      WHEN p_action = 'refresh' AND h.renewed_at > now() - interval '24 hours' THEN 'recently_refreshed' END
    ELSE 'unknown_action' END;
$$;

CREATE OR REPLACE FUNCTION public.listing_lifecycle_preview(p_action text, p_ids uuid[], p_filter jsonb, p_params jsonb)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = public AS $$
  WITH sel AS (
    SELECT h AS rec FROM listing_health h WHERE p_ids IS NOT NULL AND h.id = ANY (p_ids)
    UNION ALL
    SELECT f::public.listing_health FROM listing_health_filter(p_filter) f WHERE p_ids IS NULL
  ), j AS (SELECT (rec).id AS id, listing_action_blocker(p_action, rec, p_params) AS why FROM sel)
  SELECT jsonb_build_object(
    'selected', (SELECT count(*) FROM j),
    'eligible', (SELECT count(*) FROM j WHERE why IS NULL),
    'blocked', COALESCE((SELECT jsonb_object_agg(why, n) FROM (SELECT why, count(*) AS n FROM j WHERE why IS NOT NULL GROUP BY why) x), '{}'::jsonb),
    'ids', COALESCE((SELECT jsonb_agg(id ORDER BY id) FROM j WHERE why IS NULL), '[]'::jsonb));
$$;

-- ── 9. The only writer ──────────────────────────────────────────────────────
-- Each product is locked, re-checked on fresh data, changed and logged; one
-- product failing never undoes the others. Re-sending the same operation id
-- does nothing the second time.

CREATE OR REPLACE FUNCTION public.listing_lifecycle_apply(p_action text, p_ids uuid[], p_operation_id uuid, p_actor text, p_params jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_id     uuid;
  v_order  uuid[];
  v_before public.listing_health%ROWTYPE;
  v_after  public.listing_health%ROWTYPE;
  v_why    text;
  v_until  timestamptz := (p_params ->> 'until')::timestamptz;
  v_note   text := left(NULLIF(btrim(p_params ->> 'note'), ''), 1000);
  v_reason text := NULLIF(p_params ->> 'reason', '');
  v_start  timestamptz := clock_timestamp();
  v_out    jsonb := '[]'::jsonb;
BEGIN
  IF p_operation_id IS NULL OR COALESCE(p_actor, '') = '' THEN RAISE EXCEPTION 'MISSING_OPERATION'; END IF;
  IF COALESCE(array_length(p_ids, 1), 0) > 500 THEN RAISE EXCEPTION 'TOO_MANY_IDS'; END IF;
  IF p_action IN ('snooze', 'snooze_refresh') AND (v_until IS NULL OR v_until <= now() OR v_until > now() + interval '366 days') THEN
    RAISE EXCEPTION 'INVALID_SNOOZE_DATE';
  END IF;

  -- Refreshed pieces keep their order relative to each other.
  IF p_action = 'refresh' THEN
    v_order := ARRAY(SELECT id FROM products WHERE id = ANY (p_ids) ORDER BY effective_date, id);
  END IF;

  -- Locked in id order everywhere (checkout holds too) so nothing deadlocks.
  FOR v_id IN SELECT DISTINCT x FROM unnest(p_ids) x ORDER BY x LOOP
    BEGIN
      PERFORM 1 FROM products WHERE id = v_id FOR UPDATE;
      IF NOT FOUND THEN v_out := v_out || jsonb_build_object('id', v_id, 'result', 'skipped', 'reason', 'not_found'); CONTINUE; END IF;
      IF EXISTS (SELECT 1 FROM product_lifecycle_events e WHERE e.bulk_operation_id = p_operation_id AND e.product_id = v_id) THEN
        v_out := v_out || jsonb_build_object('id', v_id, 'result', 'already_done'); CONTINUE;
      END IF;
      SELECT * INTO v_before FROM listing_health WHERE id = v_id;
      v_why := listing_action_blocker(p_action, v_before, p_params);
      IF v_why IS NOT NULL THEN v_out := v_out || jsonb_build_object('id', v_id, 'name', v_before.name, 'result', 'skipped', 'reason', v_why); CONTINUE; END IF;

      INSERT INTO product_listing_state (product_id) VALUES (v_id) ON CONFLICT (product_id) DO NOTHING;
      CASE p_action
        WHEN 'confirm' THEN
          UPDATE product_listing_state SET last_availability_confirmed_at = now(), review_snoozed_until = NULL, updated_at = now() WHERE product_id = v_id;
        WHEN 'delist' THEN
          UPDATE product_listing_state SET delisted_at = now(), delisted_reason = COALESCE(v_reason, 'unconfirmed'), delisted_note = v_note, updated_at = now() WHERE product_id = v_id;
          UPDATE products SET is_published = false WHERE id = v_id;
        WHEN 'relist' THEN
          UPDATE product_listing_state SET delisted_at = NULL, delisted_reason = NULL, delisted_note = NULL, review_snoozed_until = NULL,
            last_availability_confirmed_at = CASE WHEN v_before.fulfillment = 'sourced' THEN now() ELSE last_availability_confirmed_at END,
            updated_at = now() WHERE product_id = v_id;
          UPDATE products SET is_published = true WHERE id = v_id;
        WHEN 'snooze' THEN
          UPDATE product_listing_state SET review_snoozed_until = v_until, updated_at = now() WHERE product_id = v_id;
        WHEN 'exempt' THEN
          UPDATE product_listing_state SET review_exempt = true, review_exempt_note = v_note, updated_at = now() WHERE product_id = v_id;
        WHEN 'unexempt' THEN
          UPDATE product_listing_state SET review_exempt = false, review_exempt_note = NULL, updated_at = now() WHERE product_id = v_id;
        WHEN 'snooze_refresh' THEN
          UPDATE product_listing_state SET refresh_snoozed_until = v_until, updated_at = now() WHERE product_id = v_id;
        WHEN 'refresh' THEN
          -- Only catalog placement (renewed_at → effective_date) moves, a
          -- millisecond apart so page order is stable.
          UPDATE products SET renewed_at = v_start + make_interval(secs => array_position(v_order, v_id) * 0.001) WHERE id = v_id;
          UPDATE product_listing_state SET refresh_snoozed_until = NULL, updated_at = now() WHERE product_id = v_id;
      END CASE;

      SELECT * INTO v_after FROM listing_health WHERE id = v_id;
      INSERT INTO product_lifecycle_events (product_id, product_name, action, previous_state, new_state, reason, note, actor, bulk_operation_id)
      VALUES (v_id, v_before.name, p_action, listing_state_snapshot(v_before), listing_state_snapshot(v_after),
              CASE WHEN p_action = 'delist' THEN COALESCE(v_reason, 'unconfirmed') ELSE v_reason END, v_note, p_actor, p_operation_id);
      v_out := v_out || jsonb_build_object('id', v_id, 'result', 'done');
    EXCEPTION WHEN OTHERS THEN
      v_out := v_out || jsonb_build_object('id', v_id, 'result', 'failed', 'reason', SQLERRM);
    END;
  END LOOP;
  RETURN v_out;
END;
$$;

CREATE OR REPLACE FUNCTION public.listing_state_snapshot(h public.listing_health) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_object('lifecycle', h.lifecycle, 'status', h.status, 'is_published', h.is_published,
    'last_availability_confirmed_at', h.last_availability_confirmed_at, 'review_snoozed_until', h.review_snoozed_until,
    'review_exempt', h.review_exempt, 'delisted_at', h.delisted_at, 'delisted_reason', h.delisted_reason,
    'renewed_at', h.renewed_at, 'refresh_snoozed_until', h.refresh_snoozed_until,
    'price', h.regular_price, 'sale_price', h.sale_price);
$$;

-- ── 10. A delisted piece can't be republished by the back door ──────────────
-- (edit form, bulk publish, approvals…). Relist is the only way back.

CREATE OR REPLACE FUNCTION public.guard_delisted_publish() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM product_listing_state s WHERE s.product_id = NEW.id AND s.delisted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'PRODUCT_DELISTED: relist "%" from Listing Health to make it public again', NEW.name USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_guard_delisted_publish ON public.products;
CREATE TRIGGER trg_guard_delisted_publish
  BEFORE UPDATE OF is_published ON public.products
  FOR EACH ROW WHEN (NEW.is_published AND NOT OLD.is_published)
  EXECUTE FUNCTION public.guard_delisted_publish();

-- ── 11. Checkout holds vs delisting ─────────────────────────────────────────
-- Same function as migration_139 plus one step: the pieces are share-locked
-- and checked first. Delisting takes the exclusive lock, so whichever comes
-- second sees the other's result: never an open checkout on a delisted piece.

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
  PERFORM 1 FROM public.products
    WHERE id IN (SELECT (i ->> 'product_id')::uuid FROM jsonb_array_elements(p_items) i)
    ORDER BY id FOR SHARE;
  SELECT p.id INTO v_product FROM public.products p
    LEFT JOIN public.product_listing_state s ON s.product_id = p.id
    WHERE p.id IN (SELECT (i ->> 'product_id')::uuid FROM jsonb_array_elements(p_items) i)
      AND (p.status IN ('sold', 'archived') OR s.delisted_at IS NOT NULL)
    LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'PRODUCT_UNAVAILABLE:%', v_product; END IF;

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

-- ── 12. Dashboard numbers ───────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.listing_health_metrics() RETURNS jsonb LANGUAGE sql STABLE SET search_path = public AS $$
  WITH h AS MATERIALIZED (SELECT * FROM listing_health),
  c AS (SELECT date_trunc('month', now() AT TIME ZONE 'America/Los_Angeles') AT TIME ZONE 'America/Los_Angeles' AS month_start),
  n AS (
    SELECT
      count(*) AS total_products,
      count(*) FILTER (WHERE lifecycle = 'listed') AS listed,
      count(*) FILTER (WHERE lifecycle = 'listed' AND is_available) AS available,
      count(*) FILTER (WHERE lifecycle = 'listed' AND fulfillment = 'sourced') AS sourced,
      count(*) FILTER (WHERE lifecycle = 'listed' AND fulfillment = 'ship_now') AS ship_now,
      count(*) FILTER (WHERE review_state = 'due') AS due,
      count(*) FILTER (WHERE review_state = 'due' AND review_due_at <= now() - interval '30 days') AS overdue,
      count(*) FILTER (WHERE review_state = 'due' AND regular_price >= premium_min_usd) AS due_premium,
      count(*) FILTER (WHERE review_state = 'due' AND days_since_confirmed BETWEEN 60 AND 89) AS due_60_89,
      count(*) FILTER (WHERE review_state = 'due' AND days_since_confirmed BETWEEN 90 AND 119) AS due_90_119,
      count(*) FILTER (WHERE review_state = 'due' AND days_since_confirmed BETWEEN 120 AND 179) AS due_120_179,
      count(*) FILTER (WHERE review_state = 'due' AND days_since_confirmed >= 180) AS due_180_plus,
      count(*) FILTER (WHERE lifecycle = 'listed' AND fulfillment = 'sourced' AND is_available AND days_since_confirmed >= 90) AS over_90,
      count(*) FILTER (WHERE lifecycle = 'listed' AND fulfillment = 'sourced' AND is_available AND days_since_confirmed >= 120) AS over_120,
      count(*) FILTER (WHERE review_state IN ('due', 'current', 'snoozed')) AS reviewable,
      count(*) FILTER (WHERE review_state = 'snoozed') AS snoozed,
      count(*) FILTER (WHERE review_state = 'exempt') AS exempt,
      count(*) FILTER (WHERE lifecycle = 'listed' AND protection IS NOT NULL) AS protected,
      count(*) FILTER (WHERE lifecycle = 'delisted') AS delisted,
      count(*) FILTER (WHERE lifecycle = 'sold') AS sold,
      count(*) FILTER (WHERE lifecycle = 'draft') AS draft,
      count(*) FILTER (WHERE lifecycle = 'archived') AS archived,
      count(*) FILTER (WHERE refresh_due) AS refresh_due,
      count(*) FILTER (WHERE last_availability_confirmed_at >= c.month_start) AS confirmed_month,
      count(*) FILTER (WHERE lifecycle = 'delisted' AND delisted_at >= c.month_start) AS delisted_month,
      count(*) FILTER (WHERE lifecycle = 'listed' AND fulfillment_conflict) AS fulfillment_conflict
    FROM h, c)
  SELECT to_jsonb(n) || jsonb_build_object(
    'due_pct', CASE WHEN n.reviewable > 0 THEN round(100.0 * n.due / n.reviewable, 1) ELSE 0 END,
    'due_by_category', COALESCE((SELECT jsonb_object_agg(category, k) FROM (SELECT category, count(*) AS k FROM h WHERE review_state = 'due' GROUP BY category) x), '{}'::jsonb))
  FROM n;
$$;

CREATE OR REPLACE FUNCTION public.listing_health_trend() RETURNS jsonb LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT jsonb_build_object(
    'confirmed_last_30d', count(DISTINCT product_id) FILTER (WHERE action = 'confirm' AND created_at > now() - interval '30 days'),
    'confirmed_prior_30d', count(DISTINCT product_id) FILTER (WHERE action = 'confirm' AND created_at <= now() - interval '30 days'),
    'delisted_last_30d', count(DISTINCT product_id) FILTER (WHERE action = 'delist' AND created_at > now() - interval '30 days'),
    'delisted_prior_30d', count(DISTINCT product_id) FILTER (WHERE action = 'delist' AND created_at <= now() - interval '30 days'))
  FROM product_lifecycle_events WHERE created_at > now() - interval '60 days' AND action IN ('confirm', 'delist');
$$;

-- ── 13. Storefront filter counts ────────────────────────────────────────────
-- The page used to download rows to count them, and the API's 1,000-row cap
-- made every count wrong once the catalog passed 1,000.

CREATE OR REPLACE FUNCTION public.storefront_facet_counts(p_categories text[]) RETURNS jsonb LANGUAGE sql STABLE SET search_path = public AS $$
  WITH p AS MATERIALIZED (
    SELECT status, is_clearance, origin, color, quick_ship FROM products
    WHERE is_published AND status <> 'archived' AND (COALESCE(cardinality(p_categories), 0) = 0 OR category = ANY (p_categories)))
  SELECT jsonb_build_object(
    'status',   COALESCE((SELECT jsonb_object_agg(status, n) FROM (SELECT status, count(*) n FROM p GROUP BY 1) x), '{}'::jsonb),
    'origin',   COALESCE((SELECT jsonb_object_agg(origin, n) FROM (SELECT origin, count(*) n FROM p WHERE origin <> '' GROUP BY 1) x), '{}'::jsonb),
    'color',    COALESCE((SELECT jsonb_object_agg(c, n) FROM (SELECT c, count(*) n FROM p, unnest(p.color) c WHERE c <> '' GROUP BY 1) x), '{}'::jsonb),
    'shipping', COALESCE((SELECT jsonb_object_agg(k, n) FROM (SELECT CASE WHEN quick_ship THEN 'ship_now' ELSE 'standard' END k, count(*) n FROM p GROUP BY 1) x), '{}'::jsonb),
    'clearance', (SELECT count(*) FROM p WHERE is_clearance));
$$;

-- ── 14. AI summary reuses the analyst's table, cache, limits and cost log ───

ALTER TABLE public.inventory_ai_analyses DROP CONSTRAINT IF EXISTS inventory_ai_analyses_kind_check;
ALTER TABLE public.inventory_ai_analyses ADD CONSTRAINT inventory_ai_analyses_kind_check
  CHECK (kind IN ('portfolio', 'investment', 'trip', 'question', 'listing_health'));

-- ── 15. Only the server may call any of this ────────────────────────────────

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'listing_review_interval(numeric, integer, boolean, jsonb)', 'listing_protection(uuid, text, timestamptz)',
    'listing_health_filter(jsonb)', 'listing_health_page(jsonb, text, integer, integer)',
    'listing_action_blocker(text, public.listing_health, jsonb)', 'listing_lifecycle_preview(text, uuid[], jsonb, jsonb)',
    'listing_lifecycle_apply(text, uuid[], uuid, text, jsonb)', 'listing_state_snapshot(public.listing_health)',
    'listing_health_metrics()', 'listing_health_trend()', 'storefront_facet_counts(text[])',
    'claim_checkout_holds(text, jsonb, timestamptz)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO service_role', f);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';

-- ── 16. Migration summary (read-only; shown as the result of this script) ───

CREATE OR REPLACE FUNCTION public.listing_lifecycle_migration_summary() RETURNS TABLE (item text, products bigint) LANGUAGE sql STABLE SET search_path = public AS $$
  WITH h AS MATERIALIZED (SELECT * FROM listing_health)
  SELECT '1. Products processed (none changed)', count(*) FROM h
  UNION ALL SELECT '2. Eligible for availability review now', count(*) FROM h WHERE review_state = 'due'
  UNION ALL SELECT '3. Excluded: Ship Now (listed)', count(*) FROM h WHERE lifecycle = 'listed' AND fulfillment = 'ship_now'
  UNION ALL SELECT '4. Excluded: sold', count(*) FROM h WHERE lifecycle = 'sold'
  UNION ALL SELECT '5. Excluded: draft or archived', count(*) FROM h WHERE lifecycle IN ('draft', 'archived')
  UNION ALL SELECT '6. Not due yet (Sourced, under the interval)', count(*) FROM h WHERE review_state = 'current'
  UNION ALL SELECT '7. Protected (reserved, claimed, in checkout or on an active order)', count(*) FROM h WHERE lifecycle = 'listed' AND protection IS NOT NULL
  UNION ALL SELECT '8. Listing date estimated or never recorded (listed)', count(*) FROM h WHERE lifecycle = 'listed' AND listed_at_estimated
  UNION ALL SELECT '9. Check by hand: Ship Now and inventory type disagree (listed)', count(*) FROM h WHERE lifecycle = 'listed' AND fulfillment_conflict
  UNION ALL SELECT '10. Check by hand: still listed but on a delivered order', count(*) FROM h WHERE lifecycle = 'listed' AND EXISTS (
    SELECT 1 FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.product_id = h.id AND o.order_status = 'delivered');
$$;
REVOKE ALL ON FUNCTION public.listing_lifecycle_migration_summary() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.listing_lifecycle_migration_summary() TO service_role;

SELECT * FROM public.listing_lifecycle_migration_summary();

-- ── Rollback (manual, only if this release is abandoned) ────────────────────
-- Delisted products stay unpublished (they become plain drafts); publish the
-- ones you want back first. Re-run section 5 of migration_139 to restore the
-- earlier claim_checkout_holds().
-- DROP TRIGGER IF EXISTS trg_guard_delisted_publish ON public.products;
-- DROP VIEW IF EXISTS public.listing_health CASCADE;
-- DROP TABLE IF EXISTS public.product_listing_state, public.product_lifecycle_events, public.listing_review_settings;
