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
| Full-trip break-even | Same, against inventory + the business share of linked travel expenses |

Money events come from the Sales & Tax report engine (`lib/sales-report`). For the most accurate fees and refund splits, run **Sync Stripe** on the Sales & Tax Reports page first.

## Known limitations

- **One product = one physical unit.** Each product can back only one active inventory unit. Products with several sellable units of their own (e.g. a made-to-order listing) aren't modelled per unit.
- **Unallocated supplier costs.** When a supplier batch's cost hasn't been allocated to its products, sold units carry $0 COGS and the batch is flagged *COGS understated*. Capital recovery is unaffected. Allocate the cost on the batch page to fix the margin.
- **Partial refunds without a recorded split** are treated conservatively: the whole refund, excluding tax when tax is known, is counted against merchandise. These are flagged as incomplete.
- **Creating a product from an inventory record** reuses the normal Add Product flow (opened in a new tab) followed by Link. There's no one-click "create listing from record".
- **Shipping/insurance margin** isn't part of inventory profitability. It's covered by fulfillment costs in Full Accounting.
- Analytics are computed on request (`force-dynamic`) by loading the full dataset, the same pattern as the Sales & Tax page. That's fine at current volume. If it gets slow, add a cached snapshot table.
