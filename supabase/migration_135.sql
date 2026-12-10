-- ============================================================
-- migration_135: AI Inventory Analyst — analysis cache, usage log,
-- optional business targets
--
-- Additive only. No existing table or row is modified.
--
-- inventory_ai_analyses is both the cache of the latest generated analysis
-- (reused while the underlying analytics snapshot hash is unchanged) and
-- the usage log (one row per model request: tokens + estimated cost).
-- The partial unique index on pending rows deduplicates concurrent
-- "Generate" clicks: a second identical request can't start a second
-- model call while the first is in flight.
--
-- Targets are optional admin-entered goals. NULL = not configured; the
-- analyst never invents a target or industry benchmark.
--
-- Rollback:
--   DROP TABLE IF EXISTS public.inventory_ai_analyses;
--   ALTER TABLE public.accounting_settings
--     DROP COLUMN IF EXISTS target_breakeven_days, DROP COLUMN IF EXISTS target_gross_margin_pct,
--     DROP COLUMN IF EXISTS target_contribution_margin_pct, DROP COLUMN IF EXISTS target_listing_prep_days,
--     DROP COLUMN IF EXISTS target_sell_through_pct, DROP COLUMN IF EXISTS target_max_unsold_age_days,
--     DROP COLUMN IF EXISTS target_inventory_budget_usd;
-- ============================================================

CREATE TABLE IF NOT EXISTS public.inventory_ai_analyses (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                 text        NOT NULL CHECK (kind IN ('portfolio', 'investment', 'trip', 'question')),
  scope_key            text        NOT NULL,            -- 'portfolio' | 'batch:<id>' | 'item:<id>' | 'trip:<id>'
  period_key           text        NOT NULL,            -- e.g. 'all', 'month', 'custom:2026-01-01..2026-03-31'
  snapshot_hash        text        NOT NULL,            -- sha256 of the analytics snapshot sent to the model
  status               text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
  question             text,                            -- Q&A only
  result               jsonb,                           -- validated, filtered model output
  model                text,
  input_tokens         integer,
  output_tokens        integer,
  cache_read_tokens    integer,
  cache_write_tokens   integer,
  estimated_cost_usd   numeric(10,4),
  rejected_claims      integer     NOT NULL DEFAULT 0,  -- items dropped by validation (unverified figures / refs)
  error                text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  finished_at          timestamptz
);

CREATE INDEX IF NOT EXISTS inventory_ai_analyses_lookup_idx
  ON public.inventory_ai_analyses (kind, scope_key, period_key, created_at DESC);
CREATE INDEX IF NOT EXISTS inventory_ai_analyses_created_idx
  ON public.inventory_ai_analyses (created_at DESC);

-- In-flight dedup: at most one pending generation per identical request.
CREATE UNIQUE INDEX IF NOT EXISTS inventory_ai_analyses_one_pending
  ON public.inventory_ai_analyses (kind, scope_key, period_key, snapshot_hash, coalesce(question, ''))
  WHERE status = 'pending';

ALTER TABLE public.inventory_ai_analyses ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Admin service role only" ON public.inventory_ai_analyses USING (false) WITH CHECK (false);

ALTER TABLE public.accounting_settings
  ADD COLUMN IF NOT EXISTS target_breakeven_days          integer       CHECK (target_breakeven_days IS NULL OR target_breakeven_days > 0),
  ADD COLUMN IF NOT EXISTS target_gross_margin_pct        numeric(6,2)  CHECK (target_gross_margin_pct IS NULL OR (target_gross_margin_pct >= 0 AND target_gross_margin_pct < 100)),
  ADD COLUMN IF NOT EXISTS target_contribution_margin_pct numeric(6,2)  CHECK (target_contribution_margin_pct IS NULL OR (target_contribution_margin_pct > -100 AND target_contribution_margin_pct < 100)),
  ADD COLUMN IF NOT EXISTS target_listing_prep_days       integer       CHECK (target_listing_prep_days IS NULL OR target_listing_prep_days > 0),
  ADD COLUMN IF NOT EXISTS target_sell_through_pct        numeric(6,2)  CHECK (target_sell_through_pct IS NULL OR (target_sell_through_pct > 0 AND target_sell_through_pct <= 100)),
  ADD COLUMN IF NOT EXISTS target_max_unsold_age_days     integer       CHECK (target_max_unsold_age_days IS NULL OR target_max_unsold_age_days > 0),
  ADD COLUMN IF NOT EXISTS target_inventory_budget_usd    numeric(12,2) CHECK (target_inventory_budget_usd IS NULL OR target_inventory_budget_usd > 0);
