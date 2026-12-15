-- ============================================================
-- migration_145: "Over 30 days unconfirmed" in Listing Health
--
-- Adds an 'over30' view and an 'over_30' count, next to the existing 90 and
-- 120 day ones: public, available Sourced For You listings whose availability
-- has not been confirmed for 30 days or more.
--
-- Only redefines two read-only functions from migration_142, unchanged apart
-- from the new lines. No table or row is changed. Requires migration_142.
-- Safe to run before or after the app deploy.
-- ============================================================

BEGIN;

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
      WHEN 'over30'          THEN h.lifecycle = 'listed' AND h.fulfillment = 'sourced' AND h.is_available AND h.days_since_confirmed >= 30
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
      count(*) FILTER (WHERE lifecycle = 'listed' AND fulfillment = 'sourced' AND is_available AND days_since_confirmed >= 30) AS over_30,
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

REVOKE ALL ON FUNCTION public.listing_health_filter(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.listing_health_filter(jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.listing_health_metrics() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.listing_health_metrics() TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
