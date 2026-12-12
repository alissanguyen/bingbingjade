# Checkout simplification & pricing engine: rollout

Everything ships dark. The legacy checkout stays the default until `NEXT_PUBLIC_CHECKOUT_FLOW=hosted` is set.

## 1. Database

Apply `supabase/migration_139.sql`. It is additive only:
- new nullable columns, 2 tables and 1 function
- no backfill and no data rewrite

The single exception: the *default-rate setting* `accounting_settings.vnd_per_usd` changes from 25,000 to 25,200, and only if it still holds the untouched 25,000 default. Every purchase and product stores its own rate, so no historical figure changes.

The app tolerates the migration being absent. New columns are written in separate, failure-tolerant updates, and missing tables or functions fall back to the previous behavior with a warning. So the code can deploy before or after the migration. Apply the migration first anyway: holds, the event log and the release guard need it.

## 2. Stripe Dashboard (test mode first, then live)

| Setting | Why | Impact on existing workflow |
|---|---|---|
| **Stripe Tax**: registration for Washington, origin address, default product tax code | Hosted sessions use `automatic_tax` | None on legacy checkout (it keeps its own WA calculation). Check that WA is the only registration; any other registered state would start collecting tax on hosted orders |
| **Payment methods**: Link, Klarna, Afterpay/Clearpay and Affirm enabled for Checkout; Apple Pay / Google Pay domain verified | Offered on hosted sessions (`lib/checkout/payment-methods.ts`) | All of these support manual capture. No auto-capture method is requested; the session always sets `capture_method: manual` |
| **Webhook endpoint** events: `checkout.session.completed`, `checkout.session.expired`, `checkout.session.async_payment_failed`, `payment_intent.canceled`, `payment_intent.succeeded`, `payment_intent.payment_failed`, `payment_intent.amount_capturable_updated`, `charge.refunded` | Holds, expiry release, pending authorizations | Additive: existing events are handled as before |
| Checkout **branding** (dark background, brand color, logo) | Visual continuity with the cart | None |
| Terms of service URL (Settings → Public details) | Sessions request terms consent | Required by Stripe when `consent_collection.terms_of_service` is set |

## 3. Deploy

1. Deploy the code with `NEXT_PUBLIC_CHECKOUT_FLOW` unset. The site behaves exactly as before, except:
   - the admin order page gains the review banners and authorization details
   - the add/edit forms gain the new cost and pricing section
2. Under Inventory Investments → Defaults, check the rates (25,200 VND and 6.45 CNY per USD) and the buffers (5 / 3.5 / 0.5 / 1% = 10%, after migration_140).
3. Test mode, with `NEXT_PUBLIC_CHECKOUT_MODE=beta` (admin-unlocked), set `NEXT_PUBLIC_CHECKOUT_FLOW=hosted` on a preview deployment and run the checklist in section 5.
4. Production: set `NEXT_PUBLIC_CHECKOUT_FLOW=hosted` and redeploy. In-flight legacy sessions complete normally: the webhook handles both flows, and legacy sessions carry their own `ship_*` metadata.

## 4. Rollback

- **Checkout**: unset `NEXT_PUBLIC_CHECKOUT_FLOW` and redeploy. Open hosted sessions still complete through the same webhook, and their holds expire on their own.
- **Tax trouble on hosted only**: set `STRIPE_AUTOMATIC_TAX=off` (emergency) or roll back the checkout as above.
- **Database**: nothing needs reverting. The rollback block at the end of `migration_139.sql` drops only what 139 added. Run it only after reverting the code, and it loses the review flags, holds, event log and per-line cost snapshots recorded since.

## 5. Test checklist (test mode)

- [ ] U.S. order with a card: complimentary shipping. Session authorizes only; the order shows *Authorized* with a Stripe deadline (not "estimated"); success page and email say "authorized — not charged yet".
- [ ] WA address: tax equals the legacy calculation for the same cart; `fee_breakdown.tax` set; sales report shows WA jurisdictions after sync.
- [ ] International order (e.g. Canada): Stripe offers only Canada and the international rate; a U.S. address can't be entered.
- [ ] Brazil / Mexico: tax ID required on the cart; stored encrypted on the order address.
- [ ] Apple Pay / Google Pay / Link appear; Klarna / Afterpay / Affirm appear for U.S. only; each authorizes, then captures from admin.
- [ ] Discount code, referral code and campaign event each apply; an already-used single-use code is rejected at the cart. (Known limitation: two sessions opened at the same moment with the same single-use code are not blocked, same as the legacy checkout. The redemption is recorded on both orders, and the amber first-order warning surfaces repeat use at the same email or address.)
- [ ] Store credit (partial): cart asks for email and address; credit reserved; abandoning the session releases it.
- [ ] Store credit covering everything: order created with no Stripe session.
- [ ] Reservation deposit credited.
- [ ] Same piece in two browsers: the second gets "currently in another customer's checkout". After cancel or expiry it is available again.
- [ ] Admin release: piece, store credit, coupon and referral restored once.
- [ ] Let a test authorization expire (or cancel it in the Dashboard): order becomes *Authorization Expired*, resources released, capture disabled.
- [ ] Blacklisted email, and the same address with a different unit: red banner only for the matching unit; approving without confirming returns 409; confirming records the acknowledgement.
- [ ] Second order at an address that previously used a welcome/referral discount: amber banner, discount untouched.
- [ ] Replay a webhook event from the Dashboard: no duplicate order, email, credit or capture.
- [ ] Add product: ₫12,600,000 → $1,675; switch to CNY (amount clears); ¥3,225 → $1,675; currency remembered after refresh; Apply sets only the Display Price.
- [ ] Edit legacy product: open and save without touching cost. `imported_price_vnd` and the price are unchanged and the pricing version stays NULL.

## 6. 10% pricing buffer & legacy price migration (migration_140)

### What changes

- **Buffer**: transaction 5% + insurance 3.5% + tax-related processing 0.5% + contingency 1% = 10%. All four are editable under Inventory Investments → Defaults (each ≥ 0, total < 100%). Changing them never re-prices saved products.
- **Suggest Price**: cost ÷ rate × markup tier ÷ (1 − 10%), rounded up to …25 / 49 / 75 / 99. New version `v3_2026_12`; 9% prices (`v2_2026_12`) are recognized but never re-buffered.
- **Base selling price**: every save stores the price *before* the buffer, for the regular and the sale price independently: `explicit` (admin typed it), `formula` (Suggest Price), `derived` (retail × 0.9 for manual prices) or `legacy_preserved` (migration). Admin-only. Employees and partners never see it.
- **Order lines** snapshot the applicable retail price, its base, the allocated merchandise discount (store credit is a tender, not a discount), actual and adjusted merchandise. Adjusted = actual × base ÷ retail. Lines created before 140 have no snapshot, so their adjusted value equals actual. Historical orders are never rewritten.
- **Reports**: inventory dashboard and batch detail show *Adjusted Merchandise* and *adjusted recovery*. Allocation weights use base prices. Sales & Tax Reports gains *Pricing buffer performance* (30/60/90 days/custom). The admin order page gains an internal merchandise revenue breakdown. The AI analyst treats adjusted revenue as a management metric only.
- **Sales tax** is unchanged and always charged on the full taxable selling price.

### Order of operations

1. Apply `supabase/migration_140.sql`. It is additive: columns, 2 log tables and 3 service-role-only functions. It doesn't change any price. The app tolerates it being absent.
2. Deploy the code. New Suggest Price results use 10% immediately; existing prices don't change.
3. **Do not migrate legacy prices until the hosted checkout is live in production** (`NEXT_PUBLIC_CHECKOUT_FLOW=hosted`). The legacy checkout still adds a separate transaction fee and insurance. A re-priced product sold through it would charge the customer for the buffer twice.
4. Dry run (read-only). It writes `migration-reports/legacy-price-<time>/` with `report.md`, `items.csv` (one row per product and per priced option, with eligibility and reason), `plan.json` and `integrity-before.json`:
   ```
   npx tsx scripts/legacy-price-migration.ts
   ```
5. Review the report and CSV. Then execute. The first command only re-checks the plan and prints the counts; adding `--yes` applies it:
   ```
   npx tsx scripts/legacy-price-migration.ts --execute --plan migration-reports/<dir>/plan.json --confirm-hosted-checkout-live
   npx tsx scripts/legacy-price-migration.ts --execute --plan migration-reports/<dir>/plan.json --confirm-hosted-checkout-live --yes
   ```
   Execution re-classifies every product and drops any that changed, sold or got held since the dry run. It refuses a plan older than 72 hours or one built on different buffer settings. Each product is then re-checked under a row lock in `apply_legacy_price_migration()`: one sub-transaction per product, an independent price check, and one applied migration per product ever. The script hashes every sold product, sold option, order and order line before and after the run, and exits with code 2 if any of them changed.
6. Verify again later (read-only): `npx tsx scripts/legacy-price-migration.ts --verify migration-reports/<dir>/integrity-before-execute.json`. Orders created after the snapshot are ignored; rows that changed because of real order activity show up and should be checked by hand.

### Eligibility (historical integrity over coverage)

| Outcome | When |
|---|---|
| **excluded** | sold; paid in a livestream; inventory record disposed; already migrated; already on the 10% formula; no price |
| **deferred** (retry in a later run) | reserved; active reservation or deposit-paid reservation; livestream checkout; active checkout hold; authorized or unpaid order |
| **review** (never automatic) | any paid or refunded order while the product isn't marked sold; a sold option; 9% formula; manual or ambiguous pricing metadata; pending partner edit; employee listing not yet approved (its price is set at approval with the new formula); a sale price that wouldn't stay below the regular price after rounding |
| **eligible** | unsold legacy product (available, on sale, archived or unpublished) with no order history and no hold |

New price = ⌈(original ÷ 0.9) ÷ 5⌉ × 5 for the regular price, the sale price and any option with its own price. The original is preserved as the base selling price.

### Rollback

```
npx tsx scripts/legacy-price-migration.ts --rollback <execute-run-id>        # prints what would be checked
npx tsx scripts/legacy-price-migration.ts --rollback <execute-run-id> --yes
```
A product or option is restored only if it still carries exactly the migrated price from that run, isn't sold and hasn't been ordered since. Anything edited by hand, sold or ordered after the migration is left alone and logged as `rollback_skipped` with the reason. The run and item log in `product_price_migration_runs` / `_items` keeps the full history.

### Known limitations

- Campaign events with a fixed-dollar amount lower the paid price below the snapshot retail price. The adjusted ratio still applies proportionally, but the snapshot doesn't record which event applied.
- Option-level sale prices aren't used by the cart (none exist today), so they aren't migrated.
- An order line linked to a product after the fact (admin edit) gets a snapshot only when it is added, not when it is relinked.
- Buffer performance counts only captured money (Sales & Tax report rows). Orders without a synced Stripe fee or a recorded insurance cost are counted as incomplete and the variance is marked provisional.
