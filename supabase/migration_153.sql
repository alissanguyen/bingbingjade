-- ============================================================
-- migration_153: Test accounts and test engagement isolation
-- (see docs/customer-platform-architecture.md → "Testing on the shared
-- database")
--
-- Preview deployments share the production database. This migration lets
-- authorised test activity be told apart from genuine activity, so Phase 2
-- can be acceptance-tested without polluting public statistics.
--
-- ADDITIVE ONLY. It reads and changes no existing row:
--   1. customers.is_test_account (default false) + who/when it last changed.
--      Set only by an admin (server route) or by the documented SQL. Purely a
--      label: it changes nothing about orders, rewards, credits or balances.
--   2. engagement_events.is_test and cart_interest.is_test (default false).
--      The server sets them for activity from a test deployment or from a
--      test account.
--   3. Separate test aggregate tables (…_test). Public storefront code never
--      reads them; test deployments read only them.
--   4. refresh_product_engagement_stats(): same function as migration_151
--      plus exclusion filters — test events, test cart rows and test
--      accounts never contribute to public statistics.
--   5. refresh_product_engagement_stats_test(): the same computation over
--      ONLY test activity, written ONLY to the …_test tables.
--
-- Security conventions (migration_148 / migration_150): new tables have RLS
-- on, no policies, no anon/authenticated access, service_role only; both
-- functions are SECURITY DEFINER with a pinned search_path and are
-- executable by service_role only.
--
-- Safe to run twice. Runs in one transaction.
-- ============================================================

BEGIN;

-- ── 1. Test account designation ─────────────────────────────────────────────
ALTER TABLE public.customers ADD COLUMN IF NOT EXISTS is_test_account boolean NOT NULL DEFAULT false;
ALTER TABLE public.customers ADD COLUMN IF NOT EXISTS test_account_changed_at timestamptz;
ALTER TABLE public.customers ADD COLUMN IF NOT EXISTS test_account_changed_by text
  CHECK (test_account_changed_by IS NULL OR length(test_account_changed_by) <= 120);
CREATE INDEX IF NOT EXISTS customers_test_account_idx ON public.customers (id) WHERE is_test_account;

-- ── 2. Test activity flags ──────────────────────────────────────────────────
ALTER TABLE public.engagement_events ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE public.cart_interest     ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS engagement_events_test_idx ON public.engagement_events (occurred_at) WHERE is_test;

-- ── 3. Test aggregates (same shape as the public ones in migration_151) ─────
CREATE TABLE IF NOT EXISTS public.product_engagement_stats_test (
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

CREATE TABLE IF NOT EXISTS public.product_affinity_test (
  product_id         uuid          NOT NULL REFERENCES public.products (id) ON DELETE CASCADE,
  related_product_id uuid          NOT NULL REFERENCES public.products (id) ON DELETE CASCADE,
  co_viewers         integer       NOT NULL,
  score              numeric(8,5)  NOT NULL,
  computed_at        timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (product_id, related_product_id),
  CHECK (product_id <> related_product_id)
);

CREATE TABLE IF NOT EXISTS public.engagement_aggregation_runs_test (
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
CREATE INDEX IF NOT EXISTS engagement_aggregation_runs_test_started_idx ON public.engagement_aggregation_runs_test (started_at DESC);

-- ── 4. Public aggregation: migration_151's function + exclusion filters ─────
-- The only differences from migration_151 are the lines that mention
-- is_test / is_test_account.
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
    AND NOT e.is_test
    AND NOT EXISTS (SELECT 1 FROM public.customers tc WHERE tc.id = e.customer_id AND tc.is_test_account)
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
  JOIN public.customers c ON c.id = s.customer_id AND c.account_status = 'active' AND NOT c.is_test_account
  LEFT JOIN public.customer_settings cs ON cs.customer_id = s.customer_id
  WHERE s.removed_at IS NULL AND s.product_id IS NOT NULL
    AND COALESCE(cs.personalization_opt_out, false) = false
    AND s.saved_at >= v_now - make_interval(days => GREATEST(pop_days, 2 * tr_days))
  UNION ALL
  SELECT ci.product_id, ci.shopper_key, 'checkout', ci.checkout_started_at
  FROM public.cart_interest ci
  WHERE NOT ci.is_test AND ci.checkout_started_at >= v_now - make_interval(days => GREATEST(pop_days, 2 * tr_days));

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
    WHERE NOT ci.is_test AND ci.removed_at IS NULL AND ci.last_activity_at >= v_now - make_interval(hours => cart_hours)
    GROUP BY ci.product_id
  ), saves AS (
    SELECT s.product_id, count(DISTINCT s.customer_id) AS n
    FROM public.customer_saved_products s
    JOIN public.customers c ON c.id = s.customer_id AND c.account_status = 'active' AND NOT c.is_test_account
    LEFT JOIN public.customer_settings cs ON cs.customer_id = s.customer_id
    WHERE s.removed_at IS NULL AND s.product_id IS NOT NULL AND COALESCE(cs.personalization_opt_out, false) = false
    GROUP BY s.product_id
  ), checkouts AS (
    SELECT product_id, count(DISTINCT shopper_key) AS n FROM public.cart_interest
    WHERE NOT is_test AND checkout_started_at >= v_now - interval '30 days' GROUP BY product_id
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

-- ── 5. Test aggregation: test activity only, test tables only ───────────────
CREATE OR REPLACE FUNCTION public.refresh_product_engagement_stats_test(p_trigger text DEFAULT 'manual', p_config jsonb DEFAULT '{}'::jsonb)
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
  IF NOT pg_try_advisory_xact_lock(hashtext('public.refresh_product_engagement_stats_test')) THEN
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
    AND (e.is_test OR EXISTS (SELECT 1 FROM public.customers tc WHERE tc.id = e.customer_id AND tc.is_test_account))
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
  JOIN public.customers c ON c.id = s.customer_id AND c.account_status = 'active' AND c.is_test_account
  LEFT JOIN public.customer_settings cs ON cs.customer_id = s.customer_id
  WHERE s.removed_at IS NULL AND s.product_id IS NOT NULL
    AND COALESCE(cs.personalization_opt_out, false) = false
    AND s.saved_at >= v_now - make_interval(days => GREATEST(pop_days, 2 * tr_days))
  UNION ALL
  SELECT ci.product_id, ci.shopper_key, 'checkout', ci.checkout_started_at
  FROM public.cart_interest ci
  WHERE ci.is_test AND ci.checkout_started_at >= v_now - make_interval(days => GREATEST(pop_days, 2 * tr_days));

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
    WHERE ci.is_test AND ci.removed_at IS NULL AND ci.last_activity_at >= v_now - make_interval(hours => cart_hours)
    GROUP BY ci.product_id
  ), saves AS (
    SELECT s.product_id, count(DISTINCT s.customer_id) AS n
    FROM public.customer_saved_products s
    JOIN public.customers c ON c.id = s.customer_id AND c.account_status = 'active' AND c.is_test_account
    LEFT JOIN public.customer_settings cs ON cs.customer_id = s.customer_id
    WHERE s.removed_at IS NULL AND s.product_id IS NOT NULL AND COALESCE(cs.personalization_opt_out, false) = false
    GROUP BY s.product_id
  ), checkouts AS (
    SELECT product_id, count(DISTINCT shopper_key) AS n FROM public.cart_interest
    WHERE is_test AND checkout_started_at >= v_now - interval '30 days' GROUP BY product_id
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
  INSERT INTO public.product_engagement_stats_test AS t (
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
  DELETE FROM public.product_engagement_stats_test WHERE computed_at < v_now;

  -- Shoppers Also Viewed: identities that viewed 2..aff_max distinct products
  -- in the popularity window; pairs with >= aff_min distinct co-viewers;
  -- cosine-normalised so globally popular pieces don't dominate.
  DELETE FROM public.product_affinity_test;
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
  INSERT INTO public.product_affinity_test (product_id, related_product_id, co_viewers, score, computed_at)
  SELECT pa, pb, co, round(score, 5), v_now FROM scored WHERE rn <= aff_top;
  GET DIAGNOSTICS v_pairs = ROW_COUNT;

  INSERT INTO public.engagement_aggregation_runs_test (trigger, status, started_at, finished_at, products_updated, affinity_pairs, events_considered, identities_excluded)
  VALUES (p_trigger, 'ok', v_now, clock_timestamp(), v_products, v_pairs, v_events, v_excluded);

  RETURN jsonb_build_object('skipped', false, 'products', v_products, 'pairs', v_pairs, 'events', v_events, 'excluded_identities', v_excluded);
END;
$$;

-- ── 6. Lock down (deny by default; service_role only) ───────────────────────
ALTER TABLE public.product_engagement_stats_test ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.product_engagement_stats_test FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.product_engagement_stats_test TO service_role;

ALTER TABLE public.product_affinity_test ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.product_affinity_test FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.product_affinity_test TO service_role;

ALTER TABLE public.engagement_aggregation_runs_test ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.engagement_aggregation_runs_test FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.engagement_aggregation_runs_test TO service_role;

REVOKE ALL ON FUNCTION public.refresh_product_engagement_stats(text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_product_engagement_stats(text, jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.refresh_product_engagement_stats_test(text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_product_engagement_stats_test(text, jsonb) TO service_role;

COMMIT;

-- ── Verification (read-only; run after COMMIT) ──────────────────────────────
-- Expected: one row, every column true.
SELECT
  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'customers' AND column_name = 'is_test_account') AS customers_flag,
  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'engagement_events' AND column_name = 'is_test') AS events_flag,
  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'cart_interest' AND column_name = 'is_test') AS cart_flag,
  (SELECT bool_and(c.relrowsecurity) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
     AND c.relname IN ('product_engagement_stats_test', 'product_affinity_test', 'engagement_aggregation_runs_test')) AS test_tables_rls,
  NOT has_function_privilege('anon', 'public.refresh_product_engagement_stats_test(text, jsonb)', 'EXECUTE') AS test_fn_locked,
  (SELECT count(*) FROM public.customers WHERE is_test_account) = 0 AS no_accounts_designated_yet;
