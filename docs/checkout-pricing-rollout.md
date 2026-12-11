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
2. Under Inventory Investments → Defaults, check the rates (25,200 VND and 6.45 CNY per USD) and the buffers (5 / 3.5 / 0.5%).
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
- [ ] Add product: ₫12,600,000 → $1,649; switch to CNY (amount clears); ¥3,225 → $1,649; currency remembered after refresh; Apply sets only the Display Price.
- [ ] Edit legacy product: open and save without touching cost. `imported_price_vnd` and the price are unchanged and the pricing version stays NULL.
