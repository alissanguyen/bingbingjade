-- ============================================================
-- migration_147: Lightweight engagement event foundation (Phase 1)
-- (see docs/customer-platform-architecture.md → "Engagement tracking")
--
-- ADDITIVE ONLY. One new append-only table plus a retention function.
-- Collection is OFF unless ENGAGEMENT_TRACKING_ENABLED=true, and the
-- browser additionally honours Global Privacy Control / Do Not Track and a
-- local opt-out. Nothing here is ever shown publicly (no view counts, no
-- "N shoppers" — those are explicitly Phase 2+).
--
-- Stored:  event type, product id, customer id (only when signed in),
--          a random per-tab-session id, timestamp, source, small validated
--          metadata, a dedup key.
-- Never:   IP address, user agent, fingerprint, emails, addresses, tokens,
--          payment data, free-form text.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.engagement_events (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type      text        NOT NULL CHECK (event_type IN (
                                'product_view',
                                'cart_add',
                                'cart_remove',
                                'checkout_start',
                                'account_activated'
                              )),
  product_id      uuid        REFERENCES public.products (id) ON DELETE SET NULL,
  customer_id     uuid        REFERENCES public.customers (id) ON DELETE SET NULL,
  anon_session_id text        CHECK (anon_session_id IS NULL OR anon_session_id ~ '^[A-Za-z0-9_-]{16,64}$'),
  source          text        NOT NULL DEFAULT 'web' CHECK (source IN ('web', 'server')),
  metadata        jsonb       NOT NULL DEFAULT '{}'::jsonb
                              CHECK (jsonb_typeof(metadata) = 'object' AND pg_column_size(metadata) <= 1024),
  dedup_key       text        UNIQUE,
  occurred_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS engagement_events_occurred_idx       ON public.engagement_events (occurred_at);
CREATE INDEX IF NOT EXISTS engagement_events_product_type_idx   ON public.engagement_events (product_id, event_type, occurred_at DESC) WHERE product_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS engagement_events_customer_idx       ON public.engagement_events (customer_id, occurred_at DESC) WHERE customer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS engagement_events_type_occurred_idx  ON public.engagement_events (event_type, occurred_at DESC);

ALTER TABLE public.engagement_events ENABLE ROW LEVEL SECURITY;
-- No policies: service role only. Never readable with the anon key.

-- Retention: delete raw events older than p_days (default 90). Returns rows deleted.
-- Called daily by /api/cron/customer-data-retention with ENGAGEMENT_RETENTION_DAYS.
CREATE OR REPLACE FUNCTION public.purge_engagement_events(p_days integer DEFAULT 90)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_n integer;
BEGIN
  IF p_days IS NULL OR p_days < 7 THEN
    RAISE EXCEPTION 'retention must be at least 7 days';
  END IF;
  DELETE FROM public.engagement_events WHERE occurred_at < now() - make_interval(days => p_days);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

REVOKE ALL ON FUNCTION public.purge_engagement_events(integer) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.purge_engagement_events(integer) FROM anon, authenticated';
  END IF;
END $$;

-- Let PostgREST see the new table and function immediately.
NOTIFY pgrst, 'reload schema';
