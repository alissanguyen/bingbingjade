# Inventory Investments — operator notes

Admin section: `/inventory-investments` (Overview · Supplier Batches · Individual Items · Self-Sourced Batches · Sourcing Trips · Analytics). Supplier Batches stays at `/inventory-batches`.

## Deploying

1. **Apply `supabase/migration_134.sql` before deploying the code.** The new pages, and the updated supplier batch list (which filters on `sourcing_type`), read columns this migration adds. Run it in the Supabase SQL editor like the other migrations.
   - Additive only: new nullable columns, new tables, `sourcing_type` defaulting to `supplier_batch` (every existing batch is classified automatically), and one backfill that gives existing units an `INV-######` code.
   - It creates the private storage bucket `inventory-documents`. If your project restricts SQL access to `storage.buckets`, create a **private** bucket with that name in the dashboard instead.
   - The unique index `ibi_unique_active_product` was checked against production before release (0 duplicate product links). If it fails to build, two units point at the same product. Archive one of them, then re-run.
   - A rollback block is at the bottom of the migration file. It is only safe before any self-sourced data exists.
2. Deploy the code.
3. Open **Overview → Defaults** and confirm the exchange rates (CNY 6.45, VND 25,000 by default) and the unrecovered selling-cost assumptions.

No new environment variables are needed.

## Hybrid cost allocation (migration_136)

- **Deploy:** apply `supabase/migration_136.sql` before deploying the code. Until it's applied, the allocation panel shows a "run migration_136" message and the rest of the pages work. Existing supplier batches that already have item costs start as **Provisional**, and the rest start as **Unallocated**. No item costs change when the migration runs.
- **Workflow:** open a supplier batch, choose how to treat items without a price, click **Preview allocation**, review it, then click **Apply**. When the numbers are right and every purchased item is recorded, click **Finalize**, then optionally **Lock**. To change a finalized or locked allocation, **Reopen** it with a reason.
- **Formula:** pool = batch cost − manual − locked − kept sold costs. Weight is the reference price for proportional items and the average proportional weight for equal items. Unrecorded units weigh the average and are held back. Share = pool × weight ÷ Σweights, split with largest remainder.
- **Not changed by allocation:** selling expense ($20 default), product prices (reference prices are internal), sales proceeds, and capital recovery.

## AI Inventory Analyst

- **Deploy:** apply `supabase/migration_135.sql` (cache, usage log and optional targets). Until it's applied, the analyst panel says so and every other page works normally.
- **Configuration (server env, optional):** `INVENTORY_AI_ENABLED` (`false` to hide it), `INVENTORY_AI_MODEL` (default `claude-opus-5-5`), `INVENTORY_AI_EFFORT` (`low`/`medium`/`high`, default `medium`), `INVENTORY_AI_MAX_OUTPUT_TOKENS` (default 8000). It uses the existing `ANTHROPIC_API_KEY`.
- **Cost:** a portfolio analysis sends about 8k input tokens (a batch about 4k). At Claude Opus 5.5 prices that's roughly $0.10 per portfolio run. Re-clicking on unchanged data reuses the stored result for free. Limits are 12 analyses and 30 questions per hour. Usage and estimated cost are logged in `inventory_ai_analyses` and shown in the panel (last 30 days).
- **What it can't do:** change anything; see customer details; judge cash on hand, solvency or affordability. Only `$` and `%` figures are machine-verified; figure-free claims rely on the prompt rules.

## Definitions (single source: `lib/inventory-investments/`)

| Term | Definition |
|---|---|
| Goods cost | Actual USD paid if recorded, otherwise original amount ÷ the rate stored on the purchase; supplier units use their existing allocated cost |
| Landed cost | Goods + allocated shared batch costs + item expenses classified *capitalized* |
| Total investment | Supplier batch: the batch total (unchanged). Self-sourced: Σ landed cost + any unallocated shared cost |
| Net attributable proceeds | Merchandise revenue after discounts and refunds + the customer-paid transaction fee − the actual processing fee ± chargebacks, split across order lines by line value. Excludes sales tax, shipping and insurance |
| Realized COGS | Landed cost of units currently sold |
| Contribution | Net proceeds − realized COGS − item selling expenses − written-off cost. **Not** company net profit (no overhead, payroll or income tax) |
| Break-even | First date cumulative net proceeds ≥ investment, replayed from dated events. Kept even if refunds later reverse it |
| Received / Purchase / Listed → Break-Even | Days from the received date (headline), the purchase date, or the first listing date to the same break-even date. Missing start date → N/A; break-even before the start date → "recovered before receipt/listing"; not yet recovered → elapsed days, never 0 |
| Received date (batch) | The batch's received date; if blank, the earliest unit-level received date (labelled). Never the purchase date |
| First listed | The product's `published_at` (set once on first publish; renewals don't change it). No publish time, or one equal to `created_at` (migration_073 backfill) → creation date flagged as an estimate. Drafts are never "listed" |
| Purchased / linked / published / sold | Four separate counts. A unit is owned inventory from the moment it is recorded, linked or not. Linking to a product is not publishing |
| Allocation pending | A supplier unit with $0 assigned cost while the batch has cost. Not "free". Shown as pending, with an estimated equal share of the unallocated cost for held-capital reporting only |
| Capital held | Allocated cost of unsold units + the unsold share of unallocated cost (pending units and units not yet recorded). Reconciles with sold + written off + unallocated |
| Selling expense (item) | Estimated shipping + packaging when sold (default from Overview → Defaults, $20). Projected while unsold, deducted from contribution when sold, never part of acquisition cost |
| Linking completion | Linked units ÷ purchased units |
| Listing completion | Units ever listed ÷ units purchased |
| Listed sell-through | Sold units that were listed ÷ units ever listed (units sold without a listing are reported separately) |
| Total sell-through | Sold units ÷ units purchased |
| Full-trip break-even | Same, against inventory + the business share of linked travel expenses |

Money events come from the Sales & Tax report engine (`lib/sales-report`). For the most accurate fees and refund splits, run **Sync Stripe** on the Sales & Tax Reports page first.

## Known limitations

- **Item selling expense is an estimate.** Actual per-order fulfillment costs (labels, supplies) live in Full Accounting (`order_fulfillment_costs`) and are deliberately not mixed into inventory contribution, which also excludes shipping charged to customers. So nothing is deducted twice in either report.
- **Proportional allocation needs prices.** Units with no linked product and no planned retail price stay "allocation pending" until one is set (or you explicitly allocate across priced units only).

- **Received dates** are optional. Batches without one show "N/A" for receipt-based measures until you add it on the batch (or per unit). Self-sourced units can each have their own received date.
- **Sale dated before listing.** A few historical units have a sale recorded before their listing date (usually a listing published after an off-site sale). They are counted as "before start" and left out of selling-time medians.
- **One product = one physical unit.** Each product can back only one active inventory unit. Products with several sellable units of their own (e.g. a made-to-order listing) aren't modelled per unit.
- **Unallocated supplier costs.** When a supplier batch's cost hasn't been allocated to its products, sold units carry $0 COGS and the batch is flagged *COGS understated*. Capital recovery is unaffected. Allocate the cost on the batch page to fix the margin.
- **Partial refunds without a recorded split** are treated conservatively: the whole refund, excluding tax when tax is known, is counted against merchandise. These are flagged as incomplete.
- **Creating a product from an inventory record** reuses the normal Add Product flow (opened in a new tab) followed by Link. There's no one-click "create listing from record".
- **Shipping/insurance margin** isn't part of inventory profitability. It's covered by fulfillment costs in Full Accounting.
- Analytics are computed on request (`force-dynamic`) by loading the full dataset, the same pattern as the Sales & Tax page. That's fine at current volume. If it gets slow, add a cached snapshot table.
