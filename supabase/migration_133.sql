-- ============================================================
-- migration_133: Sales & Tax Reports — Stripe reconciliation cache
--
-- Additive only. Creates two new read-model tables populated by
-- POST /api/admin/sales-report/sync. Nothing here modifies, deletes or
-- backfills any existing financial record (orders, order_payments,
-- claim_refunds, store_credit_*, stripe_accounting_snapshots).
--
-- Why new tables instead of reusing stripe_accounting_snapshots:
--   That table holds ONE row per PaymentIntent with only the latest charge's
--   fee and a cumulative refunded amount. It cannot represent the dated,
--   per-event money movements the Sales & Tax report needs (each refund on
--   its own date, disputes, dispute reversals, fee reversals), and its
--   amount_tax_cents comes from total_details, which is always 0 for this
--   integration (WA tax is a custom line item, not Stripe automatic tax).
--
-- 1. stripe_balance_transactions — one row per Stripe balance transaction
--    (charge, refund, dispute, dispute reversal, account fee…). This is
--    Stripe's own settlement ledger: actual fees, actual dates, actual net.
--    Keyed by Stripe's txn id, so re-syncing is idempotent.
--
-- 2. stripe_checkout_breakdowns — one row per Checkout Session, splitting
--    the session's line items into product / shipping / insurance /
--    customer transaction fee / sales tax, and separating the single
--    combined Stripe coupon back into promotional discount vs. store
--    credit vs. deposits vs. sourcing credit (from session metadata).
--    Also caches Stripe Tax jurisdiction detail while Stripe still has it
--    (tax calculations expire ~90 days after creation).
--
-- PII: neither table stores customer names, emails, phone numbers or
-- street addresses. Only city / state / postal code / country of the
-- shipping destination are kept, for the geographic tax breakdown.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.stripe_balance_transactions (
  id                    text        PRIMARY KEY,          -- txn_… (Stripe balance transaction id)
  type                  text        NOT NULL,             -- Stripe `type` (charge, payment, refund, payment_refund, adjustment, stripe_fee…)
  reporting_category    text        NOT NULL,             -- Stripe `reporting_category` (charge, refund, dispute, dispute_reversal, fee…)
  amount_cents          integer     NOT NULL,             -- signed, settlement currency
  fee_cents             integer     NOT NULL DEFAULT 0,   -- signed; negative = fee reversal
  net_cents             integer     NOT NULL,
  currency              text        NOT NULL,             -- settlement currency
  exchange_rate         numeric,                          -- set when the source currency differs
  source_amount_cents   integer,                          -- amount in the charge/refund's own currency
  source_currency       text,
  fee_details           jsonb,                            -- [{type, amount, description}]
  created_at_stripe     timestamptz NOT NULL,             -- when the money moved
  available_on          timestamptz,
  status                text,                             -- available | pending
  source_id             text,                             -- ch_/py_/re_/pyr_/dp_/…
  source_object         text,                             -- charge | refund | dispute | …
  charge_id             text,
  payment_intent_id     text,
  refund_id             text,
  dispute_id            text,
  payment_method_type   text,                             -- card, klarna, afterpay_clearpay, affirm, link, cashapp, amazon_pay…
  card_country          text,                             -- issuing country, for domestic vs. international fee analysis
  reason                text,                             -- refund reason / dispute reason
  dispute_status        text,
  livemode              boolean,
  description           text,
  synced_at             timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS stripe_balance_txns_created_idx  ON public.stripe_balance_transactions (created_at_stripe);
CREATE INDEX IF NOT EXISTS stripe_balance_txns_pi_idx       ON public.stripe_balance_transactions (payment_intent_id) WHERE payment_intent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS stripe_balance_txns_charge_idx   ON public.stripe_balance_transactions (charge_id)         WHERE charge_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS stripe_balance_txns_refund_idx   ON public.stripe_balance_transactions (refund_id)         WHERE refund_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS stripe_balance_txns_category_idx ON public.stripe_balance_transactions (reporting_category);

ALTER TABLE public.stripe_balance_transactions ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Admin service role only" ON public.stripe_balance_transactions USING (false) WITH CHECK (false);


CREATE TABLE IF NOT EXISTS public.stripe_checkout_breakdowns (
  session_id                    text        PRIMARY KEY,   -- cs_…
  payment_intent_id             text,
  livemode                      boolean,
  payment_status                text,                      -- paid | unpaid | no_payment_required
  session_status                text,                      -- complete | expired | open
  currency                      text        NOT NULL DEFAULT 'usd',
  created_at_stripe             timestamptz NOT NULL,

  -- Line-item split, all integer cents, BEFORE the combined coupon.
  product_cents                 integer     NOT NULL DEFAULT 0,
  shipping_cents                integer     NOT NULL DEFAULT 0,
  insurance_cents               integer     NOT NULL DEFAULT 0,
  customer_fee_cents            integer     NOT NULL DEFAULT 0,  -- "Transaction Fee" / "Installment Fee" line
  customer_fee_kind             text,                            -- transaction | installment
  tax_cents                     integer     NOT NULL DEFAULT 0,  -- custom sales-tax line(s) + any Stripe automatic tax
  unclassified_cents            integer     NOT NULL DEFAULT 0,  -- line items whose description matched nothing above
  amount_subtotal_cents         integer,
  amount_total_cents            integer,

  -- The single Stripe coupon split back into its parts (from metadata).
  coupon_total_cents            integer     NOT NULL DEFAULT 0,
  promo_discount_cents          integer     NOT NULL DEFAULT 0,
  store_credit_cents            integer     NOT NULL DEFAULT 0,
  sourcing_credit_cents         integer     NOT NULL DEFAULT 0,
  reservation_deposit_cents     integer     NOT NULL DEFAULT 0,

  line_items                    jsonb,                     -- [{description, quantity, amount_subtotal, amount_total, kind}]

  -- Destination (no street address, no recipient name)
  ship_country                  text,
  ship_state                    text,
  ship_city                     text,
  ship_postal                   text,

  -- Stripe Tax detail, captured while still retrievable
  tax_calculation_id            text,
  tax_detail_status             text,                      -- captured | expired | unavailable | not_applicable
  tax_taxable_amount_cents      integer,
  tax_jurisdictions             jsonb,                     -- [{name, level, state, rate, amount_cents, taxable_amount_cents}]

  synced_at                     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS stripe_checkout_breakdowns_pi_idx      ON public.stripe_checkout_breakdowns (payment_intent_id) WHERE payment_intent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS stripe_checkout_breakdowns_created_idx ON public.stripe_checkout_breakdowns (created_at_stripe);

ALTER TABLE public.stripe_checkout_breakdowns ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Admin service role only" ON public.stripe_checkout_breakdowns USING (false) WITH CHECK (false);


-- Sync run log — powers the "Last synchronization" timestamp and lets a
-- sync that hits the serverless time limit ('partial') resume from its
-- high-water mark (synced_through) on the next click.
CREATE TABLE IF NOT EXISTS public.sales_report_sync_runs (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  started_at          timestamptz NOT NULL DEFAULT now(),
  finished_at         timestamptz,
  status              text        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'partial', 'failed')),
  mode                text        NOT NULL DEFAULT 'incremental' CHECK (mode IN ('incremental', 'full')),
  livemode            boolean,                             -- which Stripe key mode was synced
  synced_from         timestamptz,                         -- lower bound requested from Stripe
  synced_through      timestamptz,                         -- everything created before this instant is fully synced
  balance_txns        integer     NOT NULL DEFAULT 0,
  checkout_sessions   integer     NOT NULL DEFAULT 0,
  tax_details         integer     NOT NULL DEFAULT 0,
  error               text,
  triggered_by        text
);

CREATE INDEX IF NOT EXISTS sales_report_sync_runs_started_idx ON public.sales_report_sync_runs (started_at DESC);

ALTER TABLE public.sales_report_sync_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Admin service role only" ON public.sales_report_sync_runs USING (false) WITH CHECK (false);
