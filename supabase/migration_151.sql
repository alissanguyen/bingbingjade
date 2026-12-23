-- ============================================================
-- migration_151: Customer platform Phase 2 — Saved Pieces, jade preferences,
-- birthday / notification / privacy settings, recently viewed, active cart
-- interest and engagement aggregates.
-- (see docs/customer-platform-architecture.md → "Phase 2")
--
-- ADDITIVE ONLY. New tables + one engagement_events column + a widened
-- event-type CHECK + three SECURITY DEFINER functions callable only by
-- service_role. Nothing here changes products, prices, orders, rewards,
-- coupons, credits, reservations or any existing row.
--
-- Security conventions (migration_148 / migration_150):
--   * every new table: RLS enabled, NO policies, REVOKE from anon /
--     authenticated / PUBLIC, explicit GRANT to service_role. The storefront
--     reaches these tables only through server routes that derive the
--     customer from the session cookie.
--   * every new function: REVOKE EXECUTE from PUBLIC / anon / authenticated,
--     GRANT to service_role.
--
-- Safe to run twice. Runs in one transaction.
-- ============================================================

BEGIN;

-- ── 1. Saved Pieces (account wishlist) ──────────────────────────────────────
-- One row per (customer, product), ever. Removing a piece sets removed_at
-- (the row is kept so a stale guest list can't resurrect it, and so repeated
-- save/unsave toggles never create duplicates). product_id is nullable only
-- so a hard-deleted product leaves the customer's public-safe snapshot.
CREATE TABLE IF NOT EXISTS public.customer_saved_products (
  id                uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id       uuid          NOT NULL REFERENCES public.customers (id) ON DELETE CASCADE,
  product_id        uuid          REFERENCES public.products (id) ON DELETE SET NULL,
  first_saved_at    timestamptz   NOT NULL DEFAULT now(),
  saved_at          timestamptz   NOT NULL DEFAULT now(),
  removed_at        timestamptz,
  -- Effective public price the customer saw when (re)saving. NULL when the
  -- price was hidden ("inquire") — never a fabricated comparison price.
  saved_price_usd   numeric(12,2) CHECK (saved_price_usd IS NULL OR saved_price_usd >= 0),
  -- Public-safe snapshot (name + first image path + category) so a piece that
  -- later sells or is delisted can still be shown to THIS customer.
  snapshot_name     text          CHECK (snapshot_name IS NULL OR length(snapshot_name) <= 300),
  snapshot_image    text          CHECK (snapshot_image IS NULL OR length(snapshot_image) <= 500),
  snapshot_category text          CHECK (snapshot_category IS NULL OR length(snapshot_category) <= 40),
  source            text          NOT NULL DEFAULT 'web' CHECK (source IN ('web', 'guest_merge')),
  updated_at        timestamptz   NOT NULL DEFAULT now(),
  CONSTRAINT customer_saved_products_unique UNIQUE (customer_id, product_id)
);
CREATE INDEX IF NOT EXISTS customer_saved_products_customer_active_idx
  ON public.customer_saved_products (customer_id, saved_at DESC) WHERE removed_at IS NULL;
CREATE INDEX IF NOT EXISTS customer_saved_products_product_active_idx
  ON public.customer_saved_products (product_id) WHERE removed_at IS NULL;

-- ── 2. Declared jade preferences ────────────────────────────────────────────
-- Array semantics for every multi-select dimension:
--   NULL        = not provided
--   '{}'        = explicitly "no preference"
--   '{a,b}'     = selected values (validated against the catalog taxonomy)
-- Allowed values mirror the product form (app/add/ProductForm.tsx) exactly:
-- products.category, products.color, products.tier.
CREATE TABLE IF NOT EXISTS public.customer_jade_preferences (
  customer_id            uuid         PRIMARY KEY REFERENCES public.customers (id) ON DELETE CASCADE,
  categories             text[]       CHECK (categories IS NULL OR categories <@ ARRAY['bracelet','bangle','ring','pendant','necklace','set','earring','raw_material','other']::text[]),
  colors                 text[]       CHECK (colors IS NULL OR colors <@ ARRAY['white','green','blue','red','pink','lavender','orange','yellow','black','gray','clear','marbling']::text[]),
  textures               text[]       CHECK (textures IS NULL OR textures <@ ARRAY['Bean','Glutinous','Fine Glutinous','Very Fine Glutinous','Icy Glutinous','Icy','High Icy','Glassy','Longshi']::text[]),
  -- Bangle inner diameter (products.size_mm for category 'bangle').
  bangle_size_status     text         CHECK (bangle_size_status IS NULL OR bangle_size_status IN ('known', 'unsure', 'no_preference')),
  bangle_size_min_mm     numeric(4,1) CHECK (bangle_size_min_mm IS NULL OR bangle_size_min_mm BETWEEN 40 AND 80),
  bangle_size_max_mm     numeric(4,1) CHECK (bangle_size_max_mm IS NULL OR bangle_size_max_mm BETWEEN 40 AND 80),
  bangle_shapes          text[]       CHECK (bangle_shapes IS NULL OR bangle_shapes <@ ARRAY['round','oval']::text[]),
  -- Bracelets: products.size_mm is the bead diameter for category 'bracelet'.
  wrist_circumference_cm numeric(4,1) CHECK (wrist_circumference_cm IS NULL OR wrist_circumference_cm BETWEEN 10 AND 30),
  bead_size_min_mm       numeric(4,1) CHECK (bead_size_min_mm IS NULL OR bead_size_min_mm BETWEEN 2 AND 40),
  bead_size_max_mm       numeric(4,1) CHECK (bead_size_max_mm IS NULL OR bead_size_max_mm BETWEEN 2 AND 40),
  -- Budget per piece, USD (the storefront prices only in USD).
  budget_preset          text         CHECK (budget_preset IS NULL OR budget_preset IN ('under_150','150_500','500_1500','1500_3000','3000_5000','5000_10000','10000_plus','flexible','no_preference','custom')),
  budget_min_usd         numeric(12,2) CHECK (budget_min_usd IS NULL OR budget_min_usd >= 0),
  budget_max_usd         numeric(12,2) CHECK (budget_max_usd IS NULL OR budget_max_usd >= 0),
  fulfillment            text         CHECK (fulfillment IS NULL OR fulfillment IN ('ready_to_ship','sourced_for_you','both','no_preference')),
  wear_style             text         CHECK (wear_style IS NULL OR wear_style IN ('everyday','collecting','both')),
  dream_piece            text         CHECK (dream_piece IS NULL OR length(dream_piece) <= 500),
  created_at             timestamptz  NOT NULL DEFAULT now(),
  updated_at             timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT customer_jade_preferences_bangle_range CHECK (bangle_size_min_mm IS NULL OR bangle_size_max_mm IS NULL OR bangle_size_min_mm <= bangle_size_max_mm),
  CONSTRAINT customer_jade_preferences_bead_range   CHECK (bead_size_min_mm IS NULL OR bead_size_max_mm IS NULL OR bead_size_min_mm <= bead_size_max_mm),
  CONSTRAINT customer_jade_preferences_budget_range CHECK (budget_min_usd IS NULL OR budget_max_usd IS NULL OR budget_min_usd <= budget_max_usd)
);
CREATE INDEX IF NOT EXISTS customer_jade_preferences_colors_idx     ON public.customer_jade_preferences USING gin (colors);
CREATE INDEX IF NOT EXISTS customer_jade_preferences_categories_idx ON public.customer_jade_preferences USING gin (categories);
CREATE INDEX IF NOT EXISTS customer_jade_preferences_textures_idx   ON public.customer_jade_preferences USING gin (textures);

-- ── 3. Customer settings: birthday, notification consent, privacy ───────────
CREATE TABLE IF NOT EXISTS public.customer_settings (
  customer_id                 uuid        PRIMARY KEY REFERENCES public.customers (id) ON DELETE CASCADE,
  -- Birthday: month + day only (never year / age).
  birth_month                 smallint    CHECK (birth_month IS NULL OR birth_month BETWEEN 1 AND 12),
  birth_day                   smallint    CHECK (birth_day IS NULL OR birth_day BETWEEN 1 AND 31),
  birthday_first_provided_at  timestamptz,
  birthday_updated_at         timestamptz,
  birthday_change_count       integer     NOT NULL DEFAULT 0 CHECK (birthday_change_count >= 0),
  -- Set by Phase 3 when a birthday benefit is issued. While set, changes go
  -- through an admin-reviewed 'correction' account request.
  birthday_locked_at          timestamptz,
  -- Notification consent — every category is opt-in (default false).
  -- These record consent only; Phase 2 sends nothing.
  notify_new_arrivals         boolean     NOT NULL DEFAULT false,
  notify_bangle_size          boolean     NOT NULL DEFAULT false,
  notify_price_drops          boolean     NOT NULL DEFAULT false,
  notify_availability         boolean     NOT NULL DEFAULT false,
  notify_birthday             boolean     NOT NULL DEFAULT false,
  notify_exclusive_offers     boolean     NOT NULL DEFAULT false,
  notify_frequency            text        NOT NULL DEFAULT 'weekly' CHECK (notify_frequency IN ('immediate', 'daily', 'weekly')),
  notify_consent_source       text        CHECK (notify_consent_source IS NULL OR notify_consent_source IN ('account_settings', 'admin', 'withdraw_all')),
  notify_consent_updated_at   timestamptz,
  -- Privacy: opting out of personalised browsing history / behavioural
  -- signals. Saved Pieces, orders and declared preferences keep working.
  personalization_opt_out     boolean     NOT NULL DEFAULT false,
  personalization_opt_out_at  timestamptz,
  browsing_history_cleared_at timestamptz,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customer_settings_birthday_pair CHECK ((birth_month IS NULL) = (birth_day IS NULL)),
  CONSTRAINT customer_settings_birthday_valid CHECK (
    birth_month IS NULL OR birth_day <= CASE
      WHEN birth_month = 2 THEN 29
      WHEN birth_month IN (4, 6, 9, 11) THEN 30
      ELSE 31 END)
);
CREATE INDEX IF NOT EXISTS customer_settings_birthday_idx ON public.customer_settings (birth_month, birth_day) WHERE birth_month IS NOT NULL;

-- ── 4. Recently viewed (signed-in customers) ────────────────────────────────
-- Unique products only; trimmed to the newest N by record_customer_recent_view;
-- rows older than the personal history window are purged daily.
CREATE TABLE IF NOT EXISTS public.customer_recent_views (
  customer_id    uuid        NOT NULL REFERENCES public.customers (id) ON DELETE CASCADE,
  product_id     uuid        NOT NULL REFERENCES public.products (id) ON DELETE CASCADE,
  first_viewed_at timestamptz NOT NULL DEFAULT now(),
  last_viewed_at timestamptz NOT NULL DEFAULT now(),
  view_count     integer     NOT NULL DEFAULT 1 CHECK (view_count >= 1),
  PRIMARY KEY (customer_id, product_id)
);
CREATE INDEX IF NOT EXISTS customer_recent_views_recent_idx ON public.customer_recent_views (customer_id, last_viewed_at DESC);
CREATE INDEX IF NOT EXISTS customer_recent_views_age_idx    ON public.customer_recent_views (last_viewed_at);

-- ── 5. Active cart interest (social proof only — NOT a reservation) ─────────
-- The cart itself stays in browser localStorage (lib/cart.ts). This is the
-- minimum server-side state needed to count genuine CURRENT cart presence:
-- one row per (shopper, product). shopper_key = 'c:<customer id>' when
-- signed in, else 'v:<random visitor id>'. Only explicit add/remove/clear
-- actions touch it — passive browsing never refreshes last_activity_at.
CREATE TABLE IF NOT EXISTS public.cart_interest (
  shopper_key         text        NOT NULL CHECK (shopper_key ~ '^(c:[0-9a-f-]{36}|v:[A-Za-z0-9_-]{16,64})$'),
  product_id          uuid        NOT NULL REFERENCES public.products (id) ON DELETE CASCADE,
  customer_id         uuid        REFERENCES public.customers (id) ON DELETE SET NULL,
  added_at            timestamptz NOT NULL DEFAULT now(),
  last_activity_at    timestamptz NOT NULL DEFAULT now(),
  removed_at          timestamptz,
  checkout_started_at timestamptz,
  PRIMARY KEY (shopper_key, product_id)
);
CREATE INDEX IF NOT EXISTS cart_interest_product_active_idx ON public.cart_interest (product_id, last_activity_at DESC) WHERE removed_at IS NULL;
CREATE INDEX IF NOT EXISTS cart_interest_activity_idx       ON public.cart_interest (last_activity_at);

-- ── 6. Engagement events: persistent pseudonymous visitor id + new types ────
ALTER TABLE public.engagement_events
  ADD COLUMN IF NOT EXISTS visitor_id text CHECK (visitor_id IS NULL OR visitor_id ~ '^[A-Za-z0-9_-]{16,64}$');
CREATE INDEX IF NOT EXISTS engagement_events_visitor_product_idx
  ON public.engagement_events (visitor_id, product_id, occurred_at DESC) WHERE visitor_id IS NOT NULL;

DO $$
DECLARE c text;
BEGIN
  -- Replace the event_type CHECK (from migration_147) with a superset.
  FOR c IN
    SELECT con.conname FROM pg_constraint con
    WHERE con.conrelid = 'public.engagement_events'::regclass AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ILIKE '%event_type%'
  LOOP
    EXECUTE format('ALTER TABLE public.engagement_events DROP CONSTRAINT %I', c);
  END LOOP;
  ALTER TABLE public.engagement_events ADD CONSTRAINT engagement_events_event_type_check CHECK (event_type IN (
    'product_view', 'cart_add', 'cart_remove', 'cart_clear', 'checkout_start',
    'save_add', 'save_remove', 'recommendation_view', 'recommendation_click',
    'account_activated'));
END $$;

-- ── 7. Aggregates ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.product_engagement_stats (
  product_id            uuid          PRIMARY KEY REFERENCES public.products (id) ON DELETE CASCADE,
  views_24h             integer       NOT NULL DEFAULT 0,
  views_7d              integer       NOT NULL DEFAULT 0,
  views_30d             integer       NOT NULL DEFAULT 0,
  returning_viewers_30d integer       NOT NULL DEFAULT 0,
  active_carts          integer       NOT NULL DEFAULT 0,
  active_saves          integer       NOT NULL DEFAULT 0,
  checkout_starts_30d   integer       NOT NULL DEFAULT 0,
  identities_30d        integer       NOT NULL DEFAULT 0,
  identities_7d         integer       NOT NULL DEFAULT 0,
  popularity_score      numeric(12,3) NOT NULL DEFAULT 0,
  trending_score        numeric(12,3) NOT NULL DEFAULT 0,
  is_popular            boolean       NOT NULL DEFAULT false,
  is_trending           boolean       NOT NULL DEFAULT false,
  computed_at           timestamptz   NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS product_engagement_stats_popular_idx  ON public.product_engagement_stats (popularity_score DESC) WHERE is_popular;
CREATE INDEX IF NOT EXISTS product_engagement_stats_trending_idx ON public.product_engagement_stats (trending_score DESC) WHERE is_trending;

-- "Shoppers Also Viewed": only pairs with genuine co-viewing above a
-- threshold, top N per product. Rebuilt on every aggregation run.
CREATE TABLE IF NOT EXISTS public.product_affinity (
  product_id         uuid          NOT NULL REFERENCES public.products (id) ON DELETE CASCADE,
  related_product_id uuid          NOT NULL REFERENCES public.products (id) ON DELETE CASCADE,
  co_viewers         integer       NOT NULL,
  score              numeric(8,5)  NOT NULL,
  computed_at        timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (product_id, related_product_id),
  CHECK (product_id <> related_product_id)
);

CREATE TABLE IF NOT EXISTS public.engagement_aggregation_runs (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  trigger           text        NOT NULL CHECK (trigger IN ('cron', 'lazy', 'admin', 'manual')),
  status            text        NOT NULL CHECK (status IN ('ok', 'failed', 'skipped')),
  started_at        timestamptz NOT NULL DEFAULT now(),
  finished_at       timestamptz,
  products_updated  integer,
  affinity_pairs    integer,
  events_considered integer,
  identities_excluded integer,
  error_code        text        CHECK (error_code IS NULL OR length(error_code) <= 80)
);
CREATE INDEX IF NOT EXISTS engagement_aggregation_runs_started_idx ON public.engagement_aggregation_runs (started_at DESC);

-- ── 8. Functions ────────────────────────────────────────────────────────────

-- Record a signed-in customer's product view and keep only the newest p_keep.
CREATE OR REPLACE FUNCTION public.record_customer_recent_view(p_customer uuid, p_product uuid, p_keep integer DEFAULT 30)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_customer IS NULL OR p_product IS NULL THEN RETURN; END IF;
  INSERT INTO public.customer_recent_views (customer_id, product_id)
  VALUES (p_customer, p_product)
  ON CONFLICT (customer_id, product_id)
  DO UPDATE SET last_viewed_at = now(), view_count = public.customer_recent_views.view_count + 1;

  DELETE FROM public.customer_recent_views r
  WHERE r.customer_id = p_customer
    AND r.product_id IN (
      SELECT x.product_id FROM public.customer_recent_views x
      WHERE x.customer_id = p_customer
      ORDER BY x.last_viewed_at DESC
      OFFSET GREATEST(COALESCE(p_keep, 30), 1)
    );
END;
$$;

-- Recompute product_engagement_stats + product_affinity from raw events,
-- current cart interest and current Saved Pieces. Idempotent; a concurrent
-- call returns {"skipped": true}. Every weight / window / threshold comes in
-- p_config (lib/engagement/config.ts) with the documented defaults below.
CREATE OR REPLACE FUNCTION public.refresh_product_engagement_stats(p_trigger text DEFAULT 'manual', p_config jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now        timestamptz := clock_timestamp();
  w_view       numeric := COALESCE((p_config->>'w_view')::numeric, 1);
  w_return     numeric := COALESCE((p_config->>'w_return')::numeric, 2);
  w_save       numeric := COALESCE((p_config->>'w_save')::numeric, 4);
  w_cart       numeric := COALESCE((p_config->>'w_cart')::numeric, 6);
  w_checkout   numeric := COALESCE((p_config->>'w_checkout')::numeric, 10);
  pop_days     integer := COALESCE((p_config->>'popularity_days')::integer, 30);
  pop_half     numeric := COALESCE((p_config->>'popularity_half_life_days')::numeric, 14);
  pop_min_ids  integer := COALESCE((p_config->>'popular_min_identities')::integer, 5);
  pop_min_sc   numeric := COALESCE((p_config->>'popular_min_score')::numeric, 15);
  tr_days      integer := COALESCE((p_config->>'trending_days')::integer, 7);
  tr_half      numeric := COALESCE((p_config->>'trending_half_life_days')::numeric, 3);
  tr_k         numeric := COALESCE((p_config->>'trending_smoothing')::numeric, 5);
  tr_cap       numeric := COALESCE((p_config->>'trending_growth_cap')::numeric, 3);
  tr_min_ids   integer := COALESCE((p_config->>'trending_min_identities')::integer, 4);
  tr_min_sc    numeric := COALESCE((p_config->>'trending_min_score')::numeric, 12);
  tr_top       integer := COALESCE((p_config->>'trending_max_products')::integer, 12);
  cart_hours   integer := COALESCE((p_config->>'cart_active_hours')::integer, 24);
  max_per_id   integer := COALESCE((p_config->>'max_products_per_identity')::integer, 400);
  aff_max      integer := COALESCE((p_config->>'affinity_max_products_per_identity')::integer, 30);
  aff_min      integer := COALESCE((p_config->>'affinity_min_coviewers')::integer, 3);
  aff_top      integer := COALESCE((p_config->>'affinity_top_per_product')::integer, 12);
  v_events     integer;
  v_excluded   integer;
  v_products   integer;
  v_pairs      integer;
BEGIN
  IF p_trigger NOT IN ('cron', 'lazy', 'admin', 'manual') THEN p_trigger := 'manual'; END IF;
  IF NOT pg_try_advisory_xact_lock(hashtext('public.refresh_product_engagement_stats')) THEN
    RETURN jsonb_build_object('skipped', true);
  END IF;
  pop_days := GREATEST(LEAST(pop_days, 90), 7);
  tr_days  := GREATEST(LEAST(tr_days, 30), 1);

  -- Web events inside the longest window, one identity per event:
  -- signed-in customer > persistent visitor id > tab session id.
  DROP TABLE IF EXISTS _pe_ev;
  CREATE TEMP TABLE _pe_ev ON COMMIT DROP AS
  SELECT e.product_id, e.event_type, e.occurred_at,
         CASE WHEN e.customer_id IS NOT NULL THEN 'c:' || e.customer_id::text
              WHEN e.visitor_id  IS NOT NULL THEN 'v:' || e.visitor_id
              ELSE 's:' || COALESCE(e.anon_session_id, e.id::text) END AS ident
  FROM public.engagement_events e
  WHERE e.source = 'web'
    AND e.product_id IS NOT NULL
    AND e.event_type IN ('product_view', 'cart_add')
    AND e.occurred_at >= v_now - make_interval(days => GREATEST(pop_days, 2 * tr_days));
  GET DIAGNOSTICS v_events = ROW_COUNT;

  -- Scraper guard: an identity that viewed an implausible number of distinct
  -- products contributes nothing.
  DROP TABLE IF EXISTS _pe_bad;
  CREATE TEMP TABLE _pe_bad ON COMMIT DROP AS
  SELECT ident FROM _pe_ev WHERE event_type = 'product_view'
  GROUP BY ident HAVING count(DISTINCT product_id) > max_per_id;
  GET DIAGNOSTICS v_excluded = ROW_COUNT;
  DELETE FROM _pe_ev e USING _pe_bad b WHERE e.ident = b.ident;

  -- One contribution row per (product, identity, kind), latest timestamp.
  DROP TABLE IF EXISTS _pe_contrib;
  CREATE TEMP TABLE _pe_contrib ON COMMIT DROP AS
  WITH v AS (
    SELECT product_id, ident, max(occurred_at) AS at, count(DISTINCT (occurred_at AT TIME ZONE 'UTC')::date) AS days
    FROM _pe_ev WHERE event_type = 'product_view' GROUP BY 1, 2
  )
  SELECT product_id, ident, 'view'::text AS kind, at FROM v
  UNION ALL
  SELECT product_id, ident, 'return', at FROM v WHERE days >= 2
  UNION ALL
  SELECT product_id, ident, 'cart', max(occurred_at) FROM _pe_ev WHERE event_type = 'cart_add' GROUP BY 1, 2
  UNION ALL
  SELECT s.product_id, 'c:' || s.customer_id::text, 'save', s.saved_at
  FROM public.customer_saved_products s
  JOIN public.customers c ON c.id = s.customer_id AND c.account_status = 'active'
  LEFT JOIN public.customer_settings cs ON cs.customer_id = s.customer_id
  WHERE s.removed_at IS NULL AND s.product_id IS NOT NULL
    AND COALESCE(cs.personalization_opt_out, false) = false
    AND s.saved_at >= v_now - make_interval(days => GREATEST(pop_days, 2 * tr_days))
  UNION ALL
  SELECT ci.product_id, ci.shopper_key, 'checkout', ci.checkout_started_at
  FROM public.cart_interest ci
  WHERE ci.checkout_started_at >= v_now - make_interval(days => GREATEST(pop_days, 2 * tr_days));

  DROP TABLE IF EXISTS _pe_stats;
  CREATE TEMP TABLE _pe_stats ON COMMIT DROP AS
  WITH w AS (
    SELECT c.*,
      CASE c.kind WHEN 'view' THEN w_view WHEN 'return' THEN w_return WHEN 'save' THEN w_save
                  WHEN 'cart' THEN w_cart ELSE w_checkout END AS weight,
      EXTRACT(EPOCH FROM (v_now - c.at)) / 86400.0 AS age_days
    FROM _pe_contrib c
  )
  SELECT product_id,
    COALESCE(sum(weight * power(0.5, age_days / pop_half)) FILTER (WHERE age_days <= pop_days), 0) AS pop_score,
    COALESCE(sum(weight * power(0.5, age_days / tr_half)) FILTER (WHERE age_days <= tr_days), 0) AS recent_score,
    COALESCE(sum(weight) FILTER (WHERE age_days > tr_days AND age_days <= 2 * tr_days), 0) AS baseline_score,
    count(DISTINCT ident) FILTER (WHERE age_days <= pop_days) AS ids_pop,
    count(DISTINCT ident) FILTER (WHERE age_days <= tr_days) AS ids_recent
  FROM w GROUP BY product_id;

  -- Upsert one row per product with any signal; others are deleted below.
  WITH views AS (
    SELECT product_id,
      count(DISTINCT ident) FILTER (WHERE occurred_at >= v_now - interval '24 hours') AS v24,
      count(DISTINCT ident) FILTER (WHERE occurred_at >= v_now - interval '7 days')   AS v7,
      count(DISTINCT ident) FILTER (WHERE occurred_at >= v_now - interval '30 days')  AS v30
    FROM _pe_ev WHERE event_type = 'product_view' GROUP BY product_id
  ), rets AS (
    SELECT product_id, count(*) AS n FROM _pe_contrib WHERE kind = 'return' AND at >= v_now - interval '30 days' GROUP BY product_id
  ), carts AS (
    SELECT ci.product_id, count(DISTINCT ci.shopper_key) AS n
    FROM public.cart_interest ci
    WHERE ci.removed_at IS NULL AND ci.last_activity_at >= v_now - make_interval(hours => cart_hours)
    GROUP BY ci.product_id
  ), saves AS (
    SELECT s.product_id, count(DISTINCT s.customer_id) AS n
    FROM public.customer_saved_products s
    JOIN public.customers c ON c.id = s.customer_id AND c.account_status = 'active'
    LEFT JOIN public.customer_settings cs ON cs.customer_id = s.customer_id
    WHERE s.removed_at IS NULL AND s.product_id IS NOT NULL AND COALESCE(cs.personalization_opt_out, false) = false
    GROUP BY s.product_id
  ), checkouts AS (
    SELECT product_id, count(DISTINCT shopper_key) AS n FROM public.cart_interest
    WHERE checkout_started_at >= v_now - interval '30 days' GROUP BY product_id
  ), ids AS (
    SELECT product_id FROM views UNION SELECT product_id FROM carts UNION SELECT product_id FROM saves
    UNION SELECT product_id FROM checkouts UNION SELECT product_id FROM _pe_stats
  ), eligible AS (
    -- Public eligibility for the popular / trending flags (re-checked at read time too).
    SELECT p.id FROM public.products p
    WHERE p.is_published AND p.status IN ('available', 'on_sale')
      AND (p.reserved_until IS NULL OR p.reserved_until < v_now)
  ), scored AS (
    SELECT i.product_id,
      COALESCE(v.v24, 0) AS v24, COALESCE(v.v7, 0) AS v7, COALESCE(v.v30, 0) AS v30,
      COALESCE(r.n, 0) AS ret, COALESCE(ca.n, 0) AS carts, COALESCE(sv.n, 0) AS saves, COALESCE(ck.n, 0) AS checkouts,
      COALESCE(st.ids_pop, 0) AS ids_pop, COALESCE(st.ids_recent, 0) AS ids_recent,
      COALESCE(st.pop_score, 0) AS pop_score,
      COALESCE(st.recent_score, 0) * LEAST(tr_cap, (COALESCE(st.recent_score, 0) + tr_k) / (COALESCE(st.baseline_score, 0) + tr_k)) AS trend_score,
      (e.id IS NOT NULL) AS is_eligible
    FROM ids i
    LEFT JOIN views v ON v.product_id = i.product_id
    LEFT JOIN rets r ON r.product_id = i.product_id
    LEFT JOIN carts ca ON ca.product_id = i.product_id
    LEFT JOIN saves sv ON sv.product_id = i.product_id
    LEFT JOIN checkouts ck ON ck.product_id = i.product_id
    LEFT JOIN _pe_stats st ON st.product_id = i.product_id
    LEFT JOIN eligible e ON e.id = i.product_id
    WHERE EXISTS (SELECT 1 FROM public.products p WHERE p.id = i.product_id)
  ), ranked AS (
    SELECT s.*,
      (s.is_eligible AND s.ids_recent >= tr_min_ids AND s.trend_score >= tr_min_sc) AS trend_ok
    FROM scored s
  ), final AS (
    SELECT r.*,
      (r.trend_ok AND rank() OVER (PARTITION BY r.trend_ok ORDER BY r.trend_score DESC, r.product_id) <= tr_top) AS trending
    FROM ranked r
  )
  INSERT INTO public.product_engagement_stats AS t (
    product_id, views_24h, views_7d, views_30d, returning_viewers_30d, active_carts, active_saves,
    checkout_starts_30d, identities_30d, identities_7d, popularity_score, trending_score,
    is_popular, is_trending, computed_at)
  SELECT product_id, v24, v7, v30, ret, carts, saves, checkouts, ids_pop, ids_recent,
    round(pop_score, 3), round(trend_score, 3),
    (is_eligible AND ids_pop >= pop_min_ids AND pop_score >= pop_min_sc),
    COALESCE(trending, false), v_now
  FROM final
  ON CONFLICT (product_id) DO UPDATE SET
    views_24h = EXCLUDED.views_24h, views_7d = EXCLUDED.views_7d, views_30d = EXCLUDED.views_30d,
    returning_viewers_30d = EXCLUDED.returning_viewers_30d, active_carts = EXCLUDED.active_carts,
    active_saves = EXCLUDED.active_saves, checkout_starts_30d = EXCLUDED.checkout_starts_30d,
    identities_30d = EXCLUDED.identities_30d, identities_7d = EXCLUDED.identities_7d,
    popularity_score = EXCLUDED.popularity_score, trending_score = EXCLUDED.trending_score,
    is_popular = EXCLUDED.is_popular, is_trending = EXCLUDED.is_trending, computed_at = EXCLUDED.computed_at;
  GET DIAGNOSTICS v_products = ROW_COUNT;

  -- Products with no remaining signal: drop their stale row (no fake zeros kept "fresh").
  DELETE FROM public.product_engagement_stats WHERE computed_at < v_now;

  -- Shoppers Also Viewed: identities that viewed 2..aff_max distinct products
  -- in the popularity window; pairs with >= aff_min distinct co-viewers;
  -- cosine-normalised so globally popular pieces don't dominate.
  DELETE FROM public.product_affinity;
  WITH pv AS (
    SELECT DISTINCT ident, product_id FROM _pe_ev
    WHERE event_type = 'product_view' AND occurred_at >= v_now - make_interval(days => pop_days)
  ), ok_ids AS (
    SELECT ident FROM pv GROUP BY ident HAVING count(*) BETWEEN 2 AND aff_max
  ), pv2 AS (
    SELECT pv.* FROM pv JOIN ok_ids USING (ident)
  ), totals AS (
    SELECT product_id, count(*) AS n FROM pv2 GROUP BY product_id
  ), pairs AS (
    SELECT a.product_id AS pa, b.product_id AS pb, count(*) AS co
    FROM pv2 a JOIN pv2 b ON a.ident = b.ident AND a.product_id <> b.product_id
    GROUP BY 1, 2 HAVING count(*) >= aff_min
  ), scored AS (
    SELECT p.pa, p.pb, p.co, p.co / sqrt(ta.n::numeric * tb.n::numeric) AS score,
      row_number() OVER (PARTITION BY p.pa ORDER BY p.co / sqrt(ta.n::numeric * tb.n::numeric) DESC, p.pb) AS rn
    FROM pairs p JOIN totals ta ON ta.product_id = p.pa JOIN totals tb ON tb.product_id = p.pb
  )
  INSERT INTO public.product_affinity (product_id, related_product_id, co_viewers, score, computed_at)
  SELECT pa, pb, co, round(score, 5), v_now FROM scored WHERE rn <= aff_top;
  GET DIAGNOSTICS v_pairs = ROW_COUNT;

  INSERT INTO public.engagement_aggregation_runs (trigger, status, started_at, finished_at, products_updated, affinity_pairs, events_considered, identities_excluded)
  VALUES (p_trigger, 'ok', v_now, clock_timestamp(), v_products, v_pairs, v_events, v_excluded);

  RETURN jsonb_build_object('skipped', false, 'products', v_products, 'pairs', v_pairs, 'events', v_events, 'excluded_identities', v_excluded);
END;
$$;

-- ── 9. Lock everything down (deny by default; service_role only) ──────────
-- Explicit per-object statements so the lockdown is auditable by reading.

ALTER TABLE public.customer_saved_products ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customer_saved_products FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.customer_saved_products TO service_role;

ALTER TABLE public.customer_jade_preferences ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customer_jade_preferences FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.customer_jade_preferences TO service_role;

ALTER TABLE public.customer_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customer_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.customer_settings TO service_role;

ALTER TABLE public.customer_recent_views ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customer_recent_views FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.customer_recent_views TO service_role;

ALTER TABLE public.cart_interest ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.cart_interest FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cart_interest TO service_role;

ALTER TABLE public.product_engagement_stats ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.product_engagement_stats FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.product_engagement_stats TO service_role;

ALTER TABLE public.product_affinity ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.product_affinity FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.product_affinity TO service_role;

ALTER TABLE public.engagement_aggregation_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.engagement_aggregation_runs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.engagement_aggregation_runs TO service_role;

REVOKE ALL ON FUNCTION public.record_customer_recent_view(uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_customer_recent_view(uuid, uuid, integer) TO service_role;
REVOKE ALL ON FUNCTION public.refresh_product_engagement_stats(text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_product_engagement_stats(text, jsonb) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
