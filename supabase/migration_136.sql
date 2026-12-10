-- ============================================================
-- migration_136: Hybrid acquisition-cost allocation & provisional costs
--
-- Additive only. Existing assigned costs, methods and expenses are not
-- changed. The only backfill sets the NEW allocation_status column on
-- existing supplier batches from what is already true:
--   no cost assigned yet → 'unallocated'; some cost assigned → 'provisional'
-- (never 'finalized': nobody has reviewed them under this workflow).
--
-- Items
--   allocation_reference_price_usd  admin-entered allocation weight (internal only)
--   original_reference_price_usd    list price preserved the first time an
--                                   allocation uses it, so later markdowns
--                                   never shrink the item's cost weight
--   allocation_reference_source     source used by the last applied allocation
--   allocation_locked               cost frozen; recalculation never touches it
--   is_placeholder / placeholder_key  generated records for purchased units
--                                   not yet entered; key makes creation idempotent
-- Batches
--   allocation_status   unallocated | provisional | finalized | locked
--   missing_price_strategy, default_reference_price_usd
--   allocation_calculated_at, allocation_finalized_at, allocation_input_hash
-- History
--   inventory_allocation_runs: one row per applied allocation / status change,
--   with every item's before → after cost, method, reference and source.
--
-- apply_inventory_allocation(): writes item costs + batch status + run row in
-- ONE transaction, so an allocation is never partially applied.
-- ============================================================

ALTER TABLE public.inventory_batch_items
  ADD COLUMN IF NOT EXISTS allocation_reference_price_usd numeric(12,2)
    CHECK (allocation_reference_price_usd IS NULL OR allocation_reference_price_usd > 0),
  ADD COLUMN IF NOT EXISTS original_reference_price_usd numeric(12,2)
    CHECK (original_reference_price_usd IS NULL OR original_reference_price_usd > 0),
  ADD COLUMN IF NOT EXISTS allocation_reference_source text
    CHECK (allocation_reference_source IS NULL OR allocation_reference_source IN
      ('manual_reference', 'original_retail', 'planned_retail', 'batch_average', 'batch_median', 'batch_default', 'equal_fallback', 'equal_method', 'fixed')),
  ADD COLUMN IF NOT EXISTS allocation_locked boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_placeholder boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS placeholder_key text UNIQUE;

ALTER TABLE public.inventory_batches
  ADD COLUMN IF NOT EXISTS allocation_status text NOT NULL DEFAULT 'unallocated'
    CHECK (allocation_status IN ('unallocated', 'provisional', 'finalized', 'locked')),
  ADD COLUMN IF NOT EXISTS missing_price_strategy text NOT NULL DEFAULT 'average'
    CHECK (missing_price_strategy IN ('average', 'median', 'default_price', 'individual', 'equal', 'leave_unallocated')),
  ADD COLUMN IF NOT EXISTS default_reference_price_usd numeric(12,2)
    CHECK (default_reference_price_usd IS NULL OR default_reference_price_usd > 0),
  ADD COLUMN IF NOT EXISTS allocation_calculated_at timestamptz,
  ADD COLUMN IF NOT EXISTS allocation_finalized_at timestamptz,
  ADD COLUMN IF NOT EXISTS allocation_input_hash text;

-- Backfill the new status from existing assigned costs (metadata only).
UPDATE public.inventory_batches b
   SET allocation_status = 'provisional'
 WHERE b.sourcing_type = 'supplier_batch'
   AND b.allocation_status = 'unallocated'
   AND EXISTS (
     SELECT 1 FROM public.inventory_batch_items i
      WHERE i.batch_id = b.id AND i.archived_at IS NULL AND i.assigned_inventory_cost_usd > 0
   );

CREATE TABLE IF NOT EXISTS public.inventory_allocation_runs (
  id                     uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id               uuid        NOT NULL REFERENCES public.inventory_batches(id) ON DELETE CASCADE,
  action                 text        NOT NULL CHECK (action IN ('apply', 'finalize', 'lock', 'unlock', 'reopen', 'settings')),
  status_before          text,
  status_after           text,
  strategy               text,
  total_cost_cents       integer,
  allocated_cents        integer,
  reserved_unrecorded_cents integer,
  reserved_missing_cents integer,
  rounding_cents         integer,
  affects_sold           boolean     NOT NULL DEFAULT false,
  reason                 text,
  actor                  text        NOT NULL DEFAULT 'admin',
  items                  jsonb,      -- [{item_id, method, before_cents, after_cents, reference_cents, reference_source, sold}]
  created_at             timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS inventory_allocation_runs_batch_idx ON public.inventory_allocation_runs (batch_id, created_at DESC);

ALTER TABLE public.inventory_allocation_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Admin service role only" ON public.inventory_allocation_runs USING (false) WITH CHECK (false);

-- Atomic apply. p_items: [{id, assigned_usd, reference_source, original_reference_usd|null}]
CREATE OR REPLACE FUNCTION public.apply_inventory_allocation(
  p_batch_id uuid,
  p_items jsonb,
  p_status text,
  p_input_hash text,
  p_run jsonb
) RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_run_id uuid;
  v_status_before text;
  r jsonb;
BEGIN
  SELECT allocation_status INTO v_status_before FROM public.inventory_batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'batch not found'; END IF;
  IF v_status_before IN ('finalized', 'locked') THEN
    RAISE EXCEPTION 'allocation is %; reopen it first', v_status_before USING ERRCODE = 'P0001';
  END IF;

  FOR r IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    UPDATE public.inventory_batch_items
       SET assigned_inventory_cost_usd = (r->>'assigned_usd')::numeric,
           allocation_reference_source = r->>'reference_source',
           original_reference_price_usd = COALESCE(original_reference_price_usd, NULLIF(r->>'original_reference_usd', '')::numeric),
           updated_at = now()
     WHERE id = (r->>'id')::uuid
       AND batch_id = p_batch_id
       AND allocation_locked = false;
  END LOOP;

  UPDATE public.inventory_batches
     SET allocation_status = p_status,
         allocation_calculated_at = now(),
         allocation_input_hash = p_input_hash,
         updated_at = now()
   WHERE id = p_batch_id;

  INSERT INTO public.inventory_allocation_runs (
    batch_id, action, status_before, status_after, strategy, total_cost_cents, allocated_cents,
    reserved_unrecorded_cents, reserved_missing_cents, rounding_cents, affects_sold, reason, items
  ) VALUES (
    p_batch_id, 'apply', v_status_before, p_status, p_run->>'strategy', (p_run->>'total_cost_cents')::int,
    (p_run->>'allocated_cents')::int, (p_run->>'reserved_unrecorded_cents')::int, (p_run->>'reserved_missing_cents')::int,
    (p_run->>'rounding_cents')::int, COALESCE((p_run->>'affects_sold')::boolean, false), p_run->>'reason', p_run->'items'
  ) RETURNING id INTO v_run_id;

  RETURN v_run_id;
END $$;

-- Rollback (review first):
--   DROP FUNCTION IF EXISTS public.apply_inventory_allocation(uuid, jsonb, text, text, jsonb);
--   DROP TABLE IF EXISTS public.inventory_allocation_runs;
--   ALTER TABLE public.inventory_batches DROP COLUMN IF EXISTS allocation_status, DROP COLUMN IF EXISTS missing_price_strategy,
--     DROP COLUMN IF EXISTS default_reference_price_usd, DROP COLUMN IF EXISTS allocation_calculated_at,
--     DROP COLUMN IF EXISTS allocation_finalized_at, DROP COLUMN IF EXISTS allocation_input_hash;
--   ALTER TABLE public.inventory_batch_items DROP COLUMN IF EXISTS allocation_reference_price_usd,
--     DROP COLUMN IF EXISTS original_reference_price_usd, DROP COLUMN IF EXISTS allocation_reference_source,
--     DROP COLUMN IF EXISTS allocation_locked, DROP COLUMN IF EXISTS is_placeholder, DROP COLUMN IF EXISTS placeholder_key;
