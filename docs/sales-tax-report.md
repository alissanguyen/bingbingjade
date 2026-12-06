# Sales & Tax Reports — design, audit findings, and limitations

Admin page: **`/sales-tax-reports`** (Finance menu → "Sales & Tax Reports").
Admin-only, enforced server-side on the page and on every API route
(`getSessionUser()` + `isAdmin()`); all new tables are RLS deny-all
(service role only). No Stripe or Supabase secret ever reaches the browser.

## What it produces

One row per **financial event**, dated when the money actually moved
(America/Los_Angeles):

| Type | Source of truth |
|---|---|
| Sale / Deposit / Additional Payment | Stripe balance transaction (`charge`); otherwise `order_payments` (Zelle, wire, cash, PayPal, unsynced Stripe) |
| Refund | Stripe balance transaction (`refund`); `order_payments` refund rows; `claim_refunds` (non-Stripe) |
| Refund (Store Credit) | `store_credits` issued against a source order for a refund-like reason; `store_credit_transactions` `restored` |
| Chargeback / Dispute Reversal | Stripe balance transactions (`dispute`, `dispute_reversal`) |
| Refund Reversal | Stripe `refund_failure` |
| Stripe Account Fee | Stripe `fee` / `other_adjustment` (not tied to an order) |

A June sale refunded in July is **+Q2 / −Q3**. The original sale is never rewritten.

### Exports (all CSV, Excel/Sheets-safe: UTF-8 BOM, CRLF, plain decimals, formula-injection-safe)

- `bingbing-jade-itemized-sales-<period>.csv`: **Version 1, all transactions**
- `bingbing-jade-itemized-sales-excl-zelle-<period>.csv`: **Version 2, excludes rows whose payment method is Zelle**
- `bingbing-jade-financial-summary-<period>.csv`
- `bingbing-jade-tax-summary-<period>.csv`: by WA / other US / international, by state, by country, by WA jurisdiction
- `bingbing-jade-washington-transactions-<period>.csv`
- `bingbing-jade-refunds-<period>.csv`: refunds, store-credit refunds, chargebacks, reversals
- `bingbing-jade-tax-treatment-review-<period>.csv`: §13 reconciliation for the accountant

Exports are generated from the full dataset, never from the UI page.
A blank cell means *not recorded*; `0.00` means *recorded as zero*.

**Version 2 rule:** a row is excluded when *its* money moved via Zelle. A
store-credit refund carries the order's original payment method, so a
Zelle order's credit refund is excluded along with its sale. A Stripe order
refunded via Zelle (claims workflow) keeps its Stripe sale and drops only
the Zelle refund.

## Architecture

```
lib/sales-report/
  types.ts         ReportRow (integer cents, null = missing), filters
  build.ts         pure normalization engine (raw records → events)
  summary.ts       filters, summary metrics, geographic/tax breakdown
  csv.ts           CSV builders
  dates.ts         Pacific-time boundaries, presets, period labels
  stripe-parse.ts  pure Stripe object → cache-row parsers
  stripe-sync.ts   Stripe → cache tables (server only)
  load.ts          read-only Supabase loader (server only)
  query.ts         URL → filters (shared by JSON + CSV routes)
app/api/admin/sales-report/        GET  dashboard JSON (paginated rows)
app/api/admin/sales-report/export  GET  CSV (unpaginated)
app/api/admin/sales-report/sync    POST Stripe sync
supabase/migration_133.sql         additive: 3 new tables
```

**Migration 133** adds `stripe_balance_transactions`,
`stripe_checkout_breakdowns` and `sales_report_sync_runs`. It modifies
no existing table. The sync writes only to these three tables. Report
generation writes nothing.

Why new tables: `stripe_accounting_snapshots` holds one row per
PaymentIntent with only the latest charge's fee and a cumulative refunded
total. It can't represent dated refunds, disputes or fee reversals. Its
`amount_tax_cents` comes from `total_details.amount_tax`, which is always 0
here because WA tax is a custom line item.

**Sync** walks Stripe history oldest → newest in 14-day windows and records
a high-water mark. If it hits the serverless time limit it saves `partial`
and the next click resumes. Upserts are keyed by Stripe ids, so re-running is
safe. Only accounting fields are copied: no billing names, emails or street
addresses.

## Audit findings (existing code — not changed by this feature)

1. **`fee_breakdown.tax` is missing on Stripe WA orders since 2026-04-10.**
   Checkout names the tax line `"Washington State Sales Tax"`
   (`app/api/stripe/checkout/route.ts`), but the webhook and
   `full-accounting/sync-stripe` only match `"Sales Tax"` / `"Tax"` exactly.
   Those orders' tax is in `amount_total` but not broken out. This report
   reads the line items directly. **Separate fix needed** in
   `app/api/stripe/webhook/route.ts` and `full-accounting/sync-stripe/route.ts`.
2. **WA tax is not charged on the customer transaction fee.** The fee is
   computed *after* tax, on a base that includes tax, so it is never in the
   Stripe Tax calculation. Under WAC 458-20-110 / RCW 82.08.010 a
   seller-imposed fee is usually part of the selling price. Every affected
   historical WA sale is flagged and listed in the tax-review export. No
   historical tax was changed.
3. **WA tax is computed on pre-discount item prices.** The tax calculation
   uses each item's price, not the price after the order discount, so
   discounted WA orders may have over-collected. Flagged for review.
4. **Full Stripe refunds leave no dated row in `order_payments`.** Only
   partial refunds get a negative ledger row; a full refund just flips
   `payment_status`. The refund date is recovered from Stripe by the sync.
5. **Manual "mark as refunded" (Zelle/cash/wire) records no date or amount.**
   The report shows an *undated* refund row inferred from the order status
   and lists the orders in a warning. These cannot be placed in a period
   without an admin entering the refund.
6. **Cancelling a paid order records no money movement.** The cancel route
   doesn't refund or record anything. Such orders are listed in a warning so
   you can confirm whether money was returned or a fee was kept.
7. **Disputes are not handled by the webhook.** The only source is Stripe
   balance transactions, via the sync.
8. **`order_backfill` ledger rows are inferred, not verified.** They are
   created from `amount_total`, ignore store credit, and can exist for
   unpaid orders. The report ignores them for unpaid or uncaptured orders and
   flags the rest.
9. The single Stripe coupon combines promo discount, store credit, sourcing
   credit and reservation deposit. The report splits it back apart using
   the session metadata.

## Accounting rules

- Sale components: Stripe line items when synced (authoritative), else the
  order record. `Total revenue excl. tax = product − discount + shipping +
  insurance + customer fee + other`. Any difference from `amount_total` goes
  to **Other / Unallocated** and is flagged, never hidden.
- Customer transaction fee = separate revenue. Actual Stripe fee = separate
  expense, read from Stripe's balance transaction, never estimated. Neither
  is netted against the other.
- Stripe keeps its fee on refunds; refund rows show the refund's own fee
  (normally $0), so the original fee stays an expense.
- **Full refunds**: every component, tax included, is negated in full and split
  across the refund rows in proportion to amount, exact to the cent.
  **Partial refunds**: if the sale had $0 tax, refunded tax is known to be
  $0 and the refund is unallocated revenue. If the sale was taxed, refunded
  tax is **left blank and flagged**, never guessed.
- Chargebacks are separate from refunds: cash and dispute-fee columns only,
  no revenue columns.
- Restocking / cancellation fees kept are shown on the refund row (from the claims
  `restocking_fee` / `transaction_fee_retained` events) and are **not** added to
  revenue again. They are already part of the original sale.
- Store credit used is a tender (shown, not cash). Refunds to store credit
  reduce revenue but not cash.
- Deposits (reservation / sourcing) are cash-in rows. Revenue is booked on
  the order's checkout payment, with `Prior Deposits / Credits Applied`.
- **Orders with no Stripe payment ID** (older admin-created orders paid by
  link/invoice): their backfilled ledger row is matched to the synced Stripe
  charge by exact amount within ±3 days, or to a deposit + balance pair that
  sums exactly to the order total. Matches are used only when there is exactly one candidate,
  and every linked row is flagged. A manual Stripe ledger row that duplicates
  a charge already synced for the same order is dropped. Stripe balance
  transfers (internal in/out pairs) are ignored.
- **Refunded orders that kept part of the payment** (e.g. the non-refundable
  fee): the dated refund is shown as a partial refund and flagged. No undated
  remainder is invented.
- Test data excluded: orders with a `cs_test_` session, Stripe objects with
  `livemode = false`.

## Limitations: data that cannot be recovered

- **Refund dates and amounts for manually marked refunds** (finding 5).
- **Product/shipping/tax split of partial refunds on taxed sales.** It was never
  recorded; the accountant needs to determine it.
- **WA jurisdiction detail.** Stripe Tax calculations expire ~90 days after
  checkout. Only orders synced inside that window get jurisdiction names
  and rates. Stripe does not provide WA DOR location codes. Run the first
  sync soon to capture what is still available.
- **Processing fees on non-Stripe channels** are whatever was typed into
  `order_payments.payment_fee_usd` (e.g. PayPal).
- **Orders before the payment ledger** with no Stripe match: payment is
  inferred from the order total and date, then flagged.
- **Net funds ≠ bank deposits.** Payouts batch transactions and settle on
  other dates. Reconcile deposits against Stripe payout reports.
- All checkouts are USD. A non-USD card is shown at its USD settlement
  amount and flagged.

## First run

1. Apply `supabase/migration_133.sql` in the Supabase SQL editor.
2. Open `/sales-tax-reports` → **Full resync** (repeat if it says partial).
3. Spot-check one quarter: the summary's *Customer payments* and *Actual
   payment processing expenses* for Stripe rows should equal Stripe's
   Balance report (charges, fees) for the same Pacific-time dates.
