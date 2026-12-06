-- ============================================================
-- migration_134: Inventory Investments & Performance Management
--
-- Additive only. Extends the existing Inventory Batches system
-- (migration_083/086/088/089/129) into a unified inventory-investment
-- model. Nothing here rewrites an existing cost, allocation, partner
-- payment, product link or order record.
--
-- Model:
--   * inventory_batches gets a `sourcing_type`. Every existing row is a
--     Supplier Batch via the column DEFAULT — no backfill UPDATE needed.
--     New rows can be 'self_sourced_batch'.
--   * inventory_batch_items stays the ONE row-per-physical-unit table for
--     every sourcing method. batch_id becomes nullable: a row with no batch
--     is a Self-Sourced Individual Item. Existing code that filters by
--     batch_id never sees those rows, so supplier-batch screens and the
--     legacy summary are unaffected.
--   * A unique partial index on product_id guarantees one product can only
--     contribute acquisition cost to one active investment row. Verified
--     against production before writing: 106 linked rows, 0 duplicates.
--   * Foreign-currency purchases store the ORIGINAL amount, the currency,
--     and the exchange rate used at the time. USD cost is derived from
--     those (or from an explicit actual-USD override) — changing the global
--     default rate never rewrites history because the rate is per row.
--   * Sourcing trips are an organizational layer. Trip travel expenses
--     reuse business_expenses (so they stay in the P&L exactly once and
--     keep using business_use_percent to exclude personal portions).
--
-- Rollback (only safe before any new-feature data exists):
--   see the commented block at the bottom of this file.
-- ============================================================


-- ── 1. Sourcing trips ───────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.sourcing_trips (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_code     text        UNIQUE,
  name          text        NOT NULL,
  start_date    date,
  end_date      date,
  countries     text[]      NOT NULL DEFAULT '{}',
  cities        text,                       -- free text: cities / markets visited
  description   text,
  status        text        NOT NULL DEFAULT 'planned'
                CHECK (status IN ('planned', 'in_progress', 'completed', 'archived')),
  notes         text,
  archived_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date)
);

CREATE INDEX IF NOT EXISTS sourcing_trips_start_idx ON public.sourcing_trips (start_date DESC);

ALTER TABLE public.sourcing_trips ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Admin service role only" ON public.sourcing_trips USING (false) WITH CHECK (false);


-- ── 2. inventory_batches: sourcing type + self-sourced batch settings ──────

ALTER TABLE public.inventory_batches
  ADD COLUMN IF NOT EXISTS sourcing_type text NOT NULL DEFAULT 'supplier_batch'
    CHECK (sourcing_type IN ('supplier_batch', 'self_sourced_batch')),
  ADD COLUMN IF NOT EXISTS sourcing_trip_id uuid
    REFERENCES public.sourcing_trips(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS description text,
  ADD COLUMN IF NOT EXISTS country text,
  ADD COLUMN IF NOT EXISTS purchase_date_end date,
  -- Defaults inherited by self-sourced batch items (items may override).
  ADD COLUMN IF NOT EXISTS default_currency text
    CHECK (default_currency IS NULL OR default_currency IN ('CNY', 'VND', 'USD')),
  ADD COLUMN IF NOT EXISTS default_exchange_rate numeric(14,6)
    CHECK (default_exchange_rate IS NULL OR default_exchange_rate > 0),
  -- How the batch's shared costs (freight, insurance, duties, cert, misc)
  -- are spread over self-sourced items. Supplier batches keep using their
  -- existing per-item allocation_method and ignore this.
  ADD COLUMN IF NOT EXISTS shared_expense_allocation_method text NOT NULL DEFAULT 'proportional'
    CHECK (shared_expense_allocation_method IN ('equal', 'proportional', 'manual')),
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

CREATE INDEX IF NOT EXISTS ib_sourcing_type_idx ON public.inventory_batches (sourcing_type);
CREATE INDEX IF NOT EXISTS ib_trip_idx ON public.inventory_batches (sourcing_trip_id) WHERE sourcing_trip_id IS NOT NULL;


-- ── 3. inventory_batch_items: per-unit purchase detail ─────────────────────

-- A row with batch_id NULL is a Self-Sourced Individual Item.
ALTER TABLE public.inventory_batch_items
  ALTER COLUMN batch_id DROP NOT NULL;

ALTER TABLE public.inventory_batch_items
  ADD COLUMN IF NOT EXISTS inventory_code text UNIQUE,
  ADD COLUMN IF NOT EXISTS item_name text,
  ADD COLUMN IF NOT EXISTS category text,
  ADD COLUMN IF NOT EXISTS sourcing_trip_id uuid
    REFERENCES public.sourcing_trips(id) ON DELETE SET NULL,
  -- For batch items this is an optional override of the batch date.
  ADD COLUMN IF NOT EXISTS purchase_date date,
  ADD COLUMN IF NOT EXISTS received_date date,
  ADD COLUMN IF NOT EXISTS country text,
  ADD COLUMN IF NOT EXISTS vendor text,
  -- Original purchase. NULL on legacy supplier rows (cost lives in
  -- assigned_inventory_cost_usd, which is left untouched).
  ADD COLUMN IF NOT EXISTS purchase_currency text
    CHECK (purchase_currency IS NULL OR purchase_currency IN ('CNY', 'VND', 'USD')),
  ADD COLUMN IF NOT EXISTS purchase_price_original numeric(16,2)
    CHECK (purchase_price_original IS NULL OR purchase_price_original >= 0),
  -- Foreign units per 1 USD, frozen at purchase time.
  ADD COLUMN IF NOT EXISTS exchange_rate numeric(14,6)
    CHECK (exchange_rate IS NULL OR exchange_rate > 0),
  -- Actual USD paid (e.g. from a card / remittance statement). When set it
  -- wins over the rate-converted estimate; the original amount is kept.
  ADD COLUMN IF NOT EXISTS actual_usd_cost numeric(12,2)
    CHECK (actual_usd_cost IS NULL OR actual_usd_cost >= 0),
  -- Manual share of the batch's shared costs (only read when the batch's
  -- shared_expense_allocation_method = 'manual').
  ADD COLUMN IF NOT EXISTS manual_shared_allocation_usd numeric(12,2)
    CHECK (manual_shared_allocation_usd IS NULL OR manual_shared_allocation_usd >= 0),
  ADD COLUMN IF NOT EXISTS planned_retail_price_usd numeric(12,2)
    CHECK (planned_retail_price_usd IS NULL OR planned_retail_price_usd >= 0),
  ADD COLUMN IF NOT EXISTS target_margin_pct numeric(6,2),
  -- Terminal states the product system cannot express. NULL = normal
  -- lifecycle (derived from the linked product + orders).
  ADD COLUMN IF NOT EXISTS disposition text
    CHECK (disposition IS NULL OR disposition IN ('damaged', 'lost', 'written_off', 'returned_to_supplier')),
  ADD COLUMN IF NOT EXISTS disposition_date date,
  -- Money recovered on disposition (supplier refund, insurance payout).
  ADD COLUMN IF NOT EXISTS disposition_recovery_usd numeric(12,2) NOT NULL DEFAULT 0
    CHECK (disposition_recovery_usd >= 0),
  ADD COLUMN IF NOT EXISTS disposition_notes text,
  -- Client-generated id per bulk-entry row: a retried / double-clicked
  -- submission cannot create the same unit twice.
  ADD COLUMN IF NOT EXISTS client_row_id uuid UNIQUE,
  ADD COLUMN IF NOT EXISTS archived_at timestamptz,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

-- Self-sourced rows (anything carrying an original purchase amount) must
-- carry the currency and rate that produced it.
ALTER TABLE public.inventory_batch_items
  DROP CONSTRAINT IF EXISTS ibi_purchase_conversion_complete;
ALTER TABLE public.inventory_batch_items
  ADD CONSTRAINT ibi_purchase_conversion_complete CHECK (
    purchase_price_original IS NULL
    OR (purchase_currency IS NOT NULL AND exchange_rate IS NOT NULL)
  );

-- One physical unit (product) → at most one active investment row.
CREATE UNIQUE INDEX IF NOT EXISTS ibi_unique_active_product
  ON public.inventory_batch_items (product_id)
  WHERE product_id IS NOT NULL AND archived_at IS NULL;

CREATE INDEX IF NOT EXISTS ibi_trip_idx ON public.inventory_batch_items (sourcing_trip_id) WHERE sourcing_trip_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ibi_individual_idx ON public.inventory_batch_items (created_at DESC) WHERE batch_id IS NULL;

-- Human-readable inventory id: INV-000123
CREATE SEQUENCE IF NOT EXISTS public.inventory_code_seq;

CREATE OR REPLACE FUNCTION public.set_inventory_code()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.inventory_code IS NULL THEN
    NEW.inventory_code := 'INV-' || lpad(nextval('public.inventory_code_seq')::text, 6, '0');
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS ibi_set_inventory_code ON public.inventory_batch_items;
CREATE TRIGGER ibi_set_inventory_code BEFORE INSERT ON public.inventory_batch_items
  FOR EACH ROW EXECUTE FUNCTION public.set_inventory_code();

-- Give existing rows a code too (additive: only fills NULLs).
UPDATE public.inventory_batch_items
   SET inventory_code = 'INV-' || lpad(nextval('public.inventory_code_seq')::text, 6, '0')
 WHERE inventory_code IS NULL;


-- ── 4. Item-level expenses with explicit accounting classification ────────

CREATE TABLE IF NOT EXISTS public.inventory_item_expenses (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id         uuid        NOT NULL REFERENCES public.inventory_batch_items(id) ON DELETE CASCADE,
  expense_type    text        NOT NULL CHECK (expense_type IN (
                    'certification', 'polishing', 'restringing', 'setting',
                    'restoration', 'shipping', 'duties', 'photography',
                    'marketing', 'other'
                  )),
  -- capitalized = part of landed cost (COGS when sold)
  -- selling     = cost of selling this unit (reduces contribution, not COGS)
  -- operating   = general overhead, shown but excluded from unit economics
  classification  text        NOT NULL DEFAULT 'capitalized'
                  CHECK (classification IN ('capitalized', 'selling', 'operating')),
  description     text,
  currency        text        NOT NULL DEFAULT 'USD' CHECK (currency IN ('CNY', 'VND', 'USD')),
  amount_original numeric(16,2) NOT NULL CHECK (amount_original >= 0),
  exchange_rate   numeric(14,6) NOT NULL DEFAULT 1 CHECK (exchange_rate > 0),
  -- USD snapshot at entry (historical — never recomputed from new defaults).
  amount_usd      numeric(12,2) NOT NULL CHECK (amount_usd >= 0),
  expense_date    date,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS iie_item_idx ON public.inventory_item_expenses (item_id);

ALTER TABLE public.inventory_item_expenses ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Admin service role only" ON public.inventory_item_expenses USING (false) WITH CHECK (false);


-- ── 5. Trip expenses reuse business_expenses ──────────────────────────────

ALTER TABLE public.business_expenses
  ADD COLUMN IF NOT EXISTS sourcing_trip_id uuid
    REFERENCES public.sourcing_trips(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS trip_expense_type text
    CHECK (trip_expense_type IS NULL OR trip_expense_type IN (
      'flights', 'accommodation', 'local_transport', 'rail', 'meals',
      'market_transport', 'translator', 'sourcing_assistant', 'certification',
      'international_shipping', 'customs_duties', 'other'
    ));

CREATE INDEX IF NOT EXISTS business_expenses_trip_idx
  ON public.business_expenses (sourcing_trip_id) WHERE sourcing_trip_id IS NOT NULL;


-- ── 6. Centralized default exchange rates + pricing assumptions ──────────
-- Admin-configured internal rates, NOT market rates. Only used to pre-fill
-- new purchases; each purchase stores its own rate.

ALTER TABLE public.accounting_settings
  ADD COLUMN IF NOT EXISTS cny_per_usd numeric(14,6) NOT NULL DEFAULT 6.45 CHECK (cny_per_usd > 0),
  ADD COLUMN IF NOT EXISTS vnd_per_usd numeric(14,6) NOT NULL DEFAULT 25000 CHECK (vnd_per_usd > 0),
  ADD COLUMN IF NOT EXISTS default_variable_selling_pct numeric(6,2) NOT NULL DEFAULT 0
    CHECK (default_variable_selling_pct >= 0 AND default_variable_selling_pct < 100),
  ADD COLUMN IF NOT EXISTS default_fixed_selling_usd numeric(12,2) NOT NULL DEFAULT 0
    CHECK (default_fixed_selling_usd >= 0);


-- ── 7. Private documents (receipts, invoices, certificates, customs) ─────

INSERT INTO storage.buckets (id, name, public)
VALUES ('inventory-documents', 'inventory-documents', false)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.inventory_documents (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type   text        NOT NULL CHECK (entity_type IN ('item', 'batch', 'trip')),
  entity_id     uuid        NOT NULL,
  doc_type      text        NOT NULL DEFAULT 'other' CHECK (doc_type IN (
                  'invoice', 'receipt', 'payment_confirmation', 'remittance',
                  'certificate', 'customs', 'shipping_invoice', 'image', 'other'
                )),
  storage_path  text        NOT NULL UNIQUE,
  file_name     text        NOT NULL,
  content_type  text,
  size_bytes    integer,
  notes         text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS inventory_documents_entity_idx ON public.inventory_documents (entity_type, entity_id);

ALTER TABLE public.inventory_documents ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Admin service role only" ON public.inventory_documents USING (false) WITH CHECK (false);


-- ── Rollback (manual, review first) ───────────────────────────────────────
-- Only safe while no self-sourced data exists (batch_id NULL rows would
-- violate the restored NOT NULL):
--
-- DROP TABLE IF EXISTS public.inventory_documents;
-- DROP TABLE IF EXISTS public.inventory_item_expenses;
-- DROP TRIGGER IF EXISTS ibi_set_inventory_code ON public.inventory_batch_items;
-- DROP FUNCTION IF EXISTS public.set_inventory_code();
-- DROP INDEX IF EXISTS public.ibi_unique_active_product;
-- ALTER TABLE public.inventory_batch_items
--   DROP CONSTRAINT IF EXISTS ibi_purchase_conversion_complete,
--   DROP COLUMN IF EXISTS inventory_code, DROP COLUMN IF EXISTS item_name,
--   DROP COLUMN IF EXISTS category, DROP COLUMN IF EXISTS sourcing_trip_id,
--   DROP COLUMN IF EXISTS purchase_date, DROP COLUMN IF EXISTS received_date,
--   DROP COLUMN IF EXISTS country, DROP COLUMN IF EXISTS vendor,
--   DROP COLUMN IF EXISTS purchase_currency, DROP COLUMN IF EXISTS purchase_price_original,
--   DROP COLUMN IF EXISTS exchange_rate, DROP COLUMN IF EXISTS actual_usd_cost,
--   DROP COLUMN IF EXISTS manual_shared_allocation_usd, DROP COLUMN IF EXISTS planned_retail_price_usd,
--   DROP COLUMN IF EXISTS target_margin_pct, DROP COLUMN IF EXISTS disposition,
--   DROP COLUMN IF EXISTS disposition_date, DROP COLUMN IF EXISTS disposition_recovery_usd,
--   DROP COLUMN IF EXISTS disposition_notes, DROP COLUMN IF EXISTS client_row_id,
--   DROP COLUMN IF EXISTS archived_at, DROP COLUMN IF EXISTS updated_at;
-- ALTER TABLE public.inventory_batch_items ALTER COLUMN batch_id SET NOT NULL;
-- DROP SEQUENCE IF EXISTS public.inventory_code_seq;
-- ALTER TABLE public.inventory_batches
--   DROP COLUMN IF EXISTS sourcing_type, DROP COLUMN IF EXISTS sourcing_trip_id,
--   DROP COLUMN IF EXISTS description, DROP COLUMN IF EXISTS country,
--   DROP COLUMN IF EXISTS purchase_date_end, DROP COLUMN IF EXISTS default_currency,
--   DROP COLUMN IF EXISTS default_exchange_rate,
--   DROP COLUMN IF EXISTS shared_expense_allocation_method, DROP COLUMN IF EXISTS archived_at;
-- ALTER TABLE public.business_expenses
--   DROP COLUMN IF EXISTS sourcing_trip_id, DROP COLUMN IF EXISTS trip_expense_type;
-- ALTER TABLE public.accounting_settings
--   DROP COLUMN IF EXISTS cny_per_usd, DROP COLUMN IF EXISTS vnd_per_usd,
--   DROP COLUMN IF EXISTS default_variable_selling_pct, DROP COLUMN IF EXISTS default_fixed_selling_usd;
-- DROP TABLE IF EXISTS public.sourcing_trips;
