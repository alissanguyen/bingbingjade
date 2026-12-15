# Customer Platform — Architecture (Phase 1: Identity, Authentication & Account Foundation)

Status: **implemented on branch `feat/customer-accounts-phase1`, not deployed, migrations not applied to production.**
Everything ships **disabled** behind feature flags (§9). With the flags off, the storefront, checkout,
admin and emails behave exactly as before.

This is the central reference for the customer platform. Phase 2 and Phase 3 should extend this file.

---

## 1. Audit findings (pre-existing system)

| Area | What exists | Consequence for Phase 1 |
|---|---|---|
| Customer identity | `customers` (`id` uuid, `customer_email` UNIQUE, case-sensitive). `lib/orders.ts upsertCustomer` matches the checkout email **exactly** and sets `orders.customer_id`. Emails are normalised trim+lowercase by checkout (`lib/discount.ts normalizeEmail`). | `customers.id` stays the **permanent customer ID**. No new customer table. Accounts are columns on `customers`. |
| Duplicate identities | Older rows may differ only by case/whitespace (unique constraint is case-sensitive). | Linking matches on `lower(btrim(email))`, picks exact match then oldest, and opens an admin review for the others. Never auto-merges. |
| Addresses | `customer_addresses` rows are immutable per-order shipping snapshots (`orders.shipping_address_id`). | Editable address book is a **separate** table `customer_saved_addresses`. Past order addresses are never edited. |
| Rewards | Legacy referral credit (`customers.store_credit_balance`, `store_credit_ledger`, `referrals`) + code-based `store_credits` / `store_credit_transactions`. | Shown read-only. No balance, ledger or expiry is written by any Phase 1 code path. |
| Coupons | Personal `coupon_campaigns` by `customer_email` (status computed by `lib/coupon-status.ts`), subscriber welcome coupon on `email_subscribers`. | Shown read-only using the shop's own status functions; viewing never changes expiry or redemption counts. |
| Orders | `order_status`, `status` (paid/unpaid/refunded), `capture_status` (manual capture lifecycle), `fee_breakdown` (dollars), claim refunds, returns. | Customer wording mapped in `lib/customer-platform/order-view.ts`. Authorizations are never described as payment. Money is from stored values only. |
| Product data on orders | `order_items` stored name/price only; product rows can be edited or deleted after sale. | Added `order_items.product_snapshot` (purchase-time allowlisted copy, no price/cost keys) via trigger; one-time backfill labelled `backfill`. |
| Cart | `localStorage` (`bbj_cart`). | Login/logout never touches the cart. |
| Auth infrastructure | Supabase (supabase-js 2.99), no `@supabase/ssr`. Admin = `admin_session` cookie; partners/employees = HMAC `approved_session`. | Supabase Auth email OTP used **only to prove email ownership**; the shop issues its own opaque session (§4). Separate cookie names; no shared privilege. |
| Analytics | GA4 + Vercel Analytics; no first-party product analytics; no consent manager. | Lightweight first-party `engagement_events`, off by default, honours GPC/DNT (§7). |
| Public data exposure | Products/options public reads are column-limited by **migration 143** (cost, vendor, notes not readable with the anon key) — verify 143 is applied in production. | New tables are RLS-on with no policies (service role only). |
| Certificates | Only `claim_items.certificate_number` (internal). No customer-facing certificate documents exist. | Collection shows no certificate data. Documented as missing data for Phase 2. |
| Email suppression | `email_subscribers.unsubscribed_at`; no bounce/complaint tracking. | Invitations exclude unsubscribed addresses; bounces are not yet tracked (§11). |

---

## 2. Feature map

| Feature | Route(s) | Code |
|---|---|---|
| Passwordless sign-in | `/login`, `POST /api/customer-auth/request-code`, `POST /api/customer-auth/verify-code`, `POST /api/customer-auth/sign-out` | `lib/customer-platform/{otp,session,rate-limit,link,validation,request-guard}.ts` |
| Dashboard | `/account` | `app/account/page.tsx` |
| Orders | `/account/orders`, `/account/orders/[orderNumber]` | `lib/customer-platform/account-data.ts`, `order-view.ts` |
| My Jade Collection | `/account/collection`, `/account/collection/[itemId]` | `account-data.ts` (`getCustomerCollection`) |
| Rewards & offers (read-only) | `/account/rewards` | `account-data.ts`, `rewards-view.ts` |
| Address book | `/account/addresses`, `/api/account/addresses[/id]` | `lib/customer-platform/addresses.ts` |
| Profile & requests | `/account/settings`, `PATCH /api/account/profile`, `POST /api/account/requests`, `POST /api/account/preferences` | |
| Checkout prefill (signed-in only) | `GET /api/account/checkout-prefill` | `lib/customer-platform/checkout-prefill.ts` |
| Signed-in order association | Stripe metadata `acct_cid` → `orders.placed_by_customer_id` | `lib/customer-platform/order-association.ts` |
| Post-purchase invite | `/checkout/success` | link to `/login` only |
| Admin accounts, spend, reviews, requests, invitations | `/customers-admin/accounts`, panel on `/customers-admin/[id]`, `/api/admin/customer-accounts/**` | `lib/customer-platform/{admin,invitations}.ts` |
| Engagement tracking | `POST /api/engagement` | `lib/engagement/{events,server,client}.ts` |
| Retention | `GET /api/cron/customer-data-retention` (daily 04:15 UTC) | |

---

## 3. Database (migrations 146, 147)

### Relationships

```
auth.users (Supabase Auth; email proof only)
    │ 1:1 (customers.auth_user_id, unique where not null)
customers ──< orders.customer_id            (business customer from checkout email; unchanged meaning)
    │     ──< orders.placed_by_customer_id  (account signed in at checkout; new, additive)
    │     ──< customer_sessions             (our sessions; sha256 token hash only)
    │     ──< customer_saved_addresses      (editable address book; ≤ 20, one default)
    │     ──< customer_account_requests     (email change / data access / deletion / correction; one open per type)
    │     ──< customer_invitations          (send log + in-flight lock)
    │     ──< customer_link_reviews         (identity conflicts for admin review)
    │     ──< engagement_events.customer_id (nullable; SET NULL on delete)
orders ──< order_items.product_snapshot     (purchase-time product copy)
customer_admin_overview (view)              (lifetime spend; service role only)
```

### migration_146 (additive, idempotent)
- `customers`: `auth_user_id`, `account_status` (`active|restricted|closed`, default `active`), `account_activated_at`, `last_login_at`, `account_closed_at`, `first_name`, `last_name`, `profile_phone`, `profile_updated_at`. Normalised-email indexes on `customers`, `orders`, `store_credits`.
- `orders.placed_by_customer_id` (FK, nullable).
- `order_items.product_snapshot` + `product_snapshot_source` (`purchase|backfill`); `_customer_product_snapshot()` allowlist; exception-safe `BEFORE INSERT` trigger (a snapshot failure can never block an order); backfill of existing rows from **current** product data labelled `backfill`.
- Tables: `customer_sessions`, `customer_auth_rate_events` (+ `customer_auth_rate_check()`), `customer_link_reviews`, `customer_saved_addresses`, `customer_account_requests`, `customer_invitations` — all RLS-enabled with **no policies** (service role only).
- `customer_account_link(auth_user_id, email, backfill)` — SECURITY DEFINER, EXECUTE revoked from `PUBLIC/anon/authenticated`.
- View `customer_admin_overview` — `security_invoker` on PG15+, revoked from `PUBLIC/anon/authenticated`.

### migration_147
- `engagement_events` (event type CHECK, metadata object ≤ 1 KB, anonymous session id format CHECK, `dedup_key` UNIQUE), RLS on, no policies; `purge_engagement_events(days ≥ 7)`.

### Spend definition (`customer_admin_overview`)
Counts an order only when it is confirmed and money was actually taken: excludes `order_created`, `order_cancelled`, `order_refunded`, `status = refunded`, and capture states `authorization_pending`, `authorized`, `authorization_canceled`, `authorization_expired`, `payment_failed`, `capture_failed`, `refunded`.
Gross merchandise = Σ `order_items.price_usd × quantity`; net = gross − `discount_amount_cents` − succeeded `claim_refunds`; shipping/fees and tax are reported separately from `fee_breakdown`. No stored financial value is recalculated or written.

---

## 4. Authentication & session model

1. `POST /request-code` — same-origin check, email validation, DB-backed rate limits (HMAC'd identifiers; per-IP 20/h, per-email 1/min and 5/h; **fails closed** if the limiter errors), then Supabase `signInWithOtp` (server-side, non-persisting client). The response is **identical** for new and existing emails.
2. `POST /verify-code` — rate limits (per-email 10/15 min, per-IP 60/h), Supabase `verifyOtp` (type `email`); the provider session is **revoked immediately** (`admin.signOut(jwt, 'global')`) — the browser never receives a Supabase JWT. Then `customer_account_link()`; then our session.
3. Session: random 32-byte token in httpOnly cookie `bbj_customer_session` (SameSite=Lax, Secure in production, 30 days); only its sha256 is stored. A non-httpOnly `bbj_signed_in=1` cookie is a **display hint only** (navbar links); every page/API re-validates the real session server-side.
4. Every authenticated request checks: session not revoked/expired, `customers.account_status = 'active'`, `auth_user_id` still matches.
5. OTP codes, tokens and raw emails/IPs are never logged.

**Linking rules (`customer_account_link`)** — serialized with advisory locks on email then user:
- Already linked to this auth user → reuse (idempotent; activation audited once).
- Else candidates by normalised email (exact first, then oldest). None → create a customer (counters 0).
- Primary `closed` / `restricted` → refuse sign-in, open review.
- Primary claimed by a different auth user → refuse, open `already_claimed` review.
- Otherwise claim it; other duplicates → `duplicate_customer_records` review.
- If historical linking is enabled: fill `orders.customer_id` **only where NULL** and the checkout email matches; orders attached to a *different* customer are **not moved** (review opened); link `store_credits.customer_id` where NULL and email matches.
- Concurrent first sign-in and checkout: `CUSTOMER_LINK_RETRY` (40001) is retried once.

**Ownership**: customers see orders where `customer_id = me OR placed_by_customer_id = me`. Gift orders placed while signed in therefore appear for the buyer; the recipient's own identity is unaffected.

---

## 5. Workflows

- **Guest checkout**: unchanged. `upsertCustomer` still assigns `orders.customer_id` from the checkout email.
- **Signed-in checkout**: email and default saved address pre-filled (legacy checkout; both editable). The server resolves the account from the session cookie — never from the request body — and adds `acct_cid` to Stripe metadata; after `finalizeProductOrder` the webhook (or zero-balance path) sets `placed_by_customer_id` once. Non-fatal: failure is logged by error code only and never affects capture, totals or status. The hosted-checkout flow only adds the metadata (Stripe collects the email there).
- **Email change**: customer submits a request → admin reviews in *Reviews & requests* → **Apply email change**: conflict check against other customers (opens `email_change_conflict` review and stops), update Supabase Auth email first, then `customers.customer_email` (auth change rolled back if the row update fails), old address kept in `customer_emails`, all sessions revoked, audited. The legacy admin customer edit now refuses email edits for **activated** accounts (unactivated customers unchanged).
- **Data access / deletion / correction**: request recorded; admin fulfils manually and marks completed. **Nothing is deleted automatically.**
- **Close / restrict / reopen / revoke sessions**: admin-only, audited; closing or restricting revokes sessions and blocks sign-in; guest checkout is not affected.
- **Invitations**: never automatic. Preview → test send → eligibility dry run → individual send or batch (≤ 25, explicit ids, typed `SEND n` confirmation). Eligibility: has confirmed purchases, not activated, account active, valid email, not unsubscribed, no active `customer_restrictions` match (id or normalised email), not invited in the last 30 days, nothing in flight. A unique "in-flight" row prevents double sends. Email links only to `/login` — no token or email in URLs; advertises only Phase 1 features.

---

## 6. Security model

| Concern | Control |
|---|---|
| Customer ↔ admin separation | Different cookies, different session stores. Customer code never calls `getSessionUser`; admin account routes require `isAdmin` (partners/employees excluded) via `requireCustomerAccountAdmin`. |
| Broken object-level authorization | Every customer query is scoped by the session's `customer.id` (or verified email for coupon/subscriber reads). IDs from URLs are matched *with* the owner filter; another customer's order number or item id returns 404. |
| CSRF | SameSite=Lax cookies + explicit Origin/Referer same-origin check on all customer and admin-account mutations. |
| Open redirect | `safeNextPath` allowlist (rejects other origins, `//`, backslashes, control chars, dot-segment escapes, staff/API paths). |
| Enumeration | Identical request-code response; restricted/closed/conflict sign-ins get a generic "contact us". |
| Brute force | DB-backed rate limits on send and verify; Supabase's own OTP limits on top. |
| Data minimisation | Pinned select constants (tested) — no cost, vendor, notes, tax-ID, risk, Stripe ids, or live prices reach customer pages. Snapshot allowlist excludes all price/cost keys. |
| Secrets | Service-role key and `CUSTOMER_AUTH_SECRET` server-only; `validation.ts`/`checkout-prefill.ts`/`engagement/client.ts` are browser-safe and import no server modules. |
| Caching | `/account/**` and `/login` responses `private, no-store` (middleware); all customer APIs `no-store`. |
| PostgREST filter injection | No user-controlled text is interpolated into `.or()` filters except the admin search, which strips `, ( ) * % _ \ " '`. |

---

## 7. Engagement tracking

- Events: `product_view`, `cart_add`, `cart_remove`, `checkout_start` (client) and `account_activated` (server).
- **Off by default** (`ENGAGEMENT_TRACKING_ENABLED`). Never collected on staff pages, from admin/partner sessions, bots, or browsers sending GPC or DNT; customers can opt out (`localStorage bbj_eng_optout`).
- Anonymous per-tab `sessionStorage` id; customer id attached server-side only if signed in. No IP, user agent, URL or email stored. Metadata allowlisted per event type.
- Dedup windows: view 30 min, cart 5 min, checkout 10 min; unique `dedup_key`. Batched, `sendBeacon`, never blocks UI; the endpoint always returns 204.
- Retention: 90 days (`ENGAGEMENT_RETENTION_DAYS`, minimum 7), purged daily.
- No statistic is shown to customers in Phase 1 (no social proof, no "trending").

---

## 8. Configuration — required before enabling

### Environment variables

```bash
CUSTOMER_ACCOUNTS_ENABLED=false          # master switch: /login, /account, navbar link, APIs, post-purchase invite
CUSTOMER_HISTORICAL_LINKING_ENABLED=true # link past orders / store credits on first sign-in (default true)
CUSTOMER_INVITATIONS_ENABLED=false       # allow admin invitation sends (still manual only)
ENGAGEMENT_TRACKING_ENABLED=false        # first-party engagement events
ENGAGEMENT_RETENTION_DAYS=90             # min 7
CUSTOMER_AUTH_SECRET=                    # 32+ random bytes; HMAC for rate-limit identifiers (falls back to the service-role key if unset)
# Existing, reused: NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY,
# RESEND_API_KEY, RESEND_FROM_EMAIL_GENERIC, NEXT_PUBLIC_SITE_URL, CRON_SECRET
```

### Supabase dashboard (manual)
1. **Authentication → Providers → Email**: enabled; "Confirm email" on; **OTP length 6**; **OTP expiry ≤ 600 s**.
2. **Authentication → Email templates**: "Magic Link" **and** "Confirm signup" must contain `{{ .Token }}` (the 6-digit code) — the login page asks for a code, not a link. Suggested subject: "Your BingBing Jade sign-in code".
3. **Authentication → SMTP**: custom SMTP via Resend (the built-in sender is heavily rate-limited and not for production).
4. **Authentication → Rate limits**: keep defaults or tighten; app limits apply in addition.
5. Redirect URLs: not used (code flow, no links).

### Order of operations to go live
1. Apply `migration_146.sql`, then `migration_147.sql` in the SQL editor (both idempotent; re-running is safe).
2. Configure Supabase Auth (above) and send yourself a code with the flag on in a preview deployment.
3. Deploy with all flags off → verify nothing changed.
4. Set `CUSTOMER_ACCOUNTS_ENABLED=true`. Optionally `ENGAGEMENT_TRACKING_ENABLED=true`.
5. Invitations: set `CUSTOMER_INVITATIONS_ENABLED=true`, preview, test-send to yourself, then a small batch.

**Not operational until configured**: sign-in (Supabase email template + SMTP), invitations (flag + Resend), engagement (flag), retention cron (needs `CRON_SECRET`, already used by other crons).

---

## 9. Rollback

- **Instant**: set `CUSTOMER_ACCOUNTS_ENABLED=false` (and the other flags) and redeploy/restart. `/login` and `/account` 404, navbar link disappears, account APIs 404, checkout stops adding `acct_cid`. Guest checkout was never changed.
- **Code**: revert the branch merge. Webhook/checkout changes are additive (metadata + a non-fatal update).
- **Database** (only if required; data in new tables is lost, existing data untouched):
  ```sql
  DROP TRIGGER IF EXISTS order_items_product_snapshot ON public.order_items;
  DROP FUNCTION IF EXISTS public._order_items_product_snapshot();
  DROP FUNCTION IF EXISTS public._customer_product_snapshot(uuid, uuid);
  DROP VIEW IF EXISTS public.customer_admin_overview;
  DROP FUNCTION IF EXISTS public.customer_account_link(uuid, text, boolean);
  DROP FUNCTION IF EXISTS public.customer_auth_rate_check(text, text, integer, integer);
  DROP FUNCTION IF EXISTS public.purge_engagement_events(integer);
  DROP TABLE IF EXISTS public.engagement_events, public.customer_invitations, public.customer_account_requests,
    public.customer_saved_addresses, public.customer_link_reviews, public.customer_auth_rate_events, public.customer_sessions;
  -- Columns can stay (nullable/defaulted, harmless). To remove them as well:
  -- ALTER TABLE public.order_items DROP COLUMN IF EXISTS product_snapshot, DROP COLUMN IF EXISTS product_snapshot_source;
  -- ALTER TABLE public.orders DROP COLUMN IF EXISTS placed_by_customer_id;
  -- ALTER TABLE public.customers DROP COLUMN IF EXISTS auth_user_id, ... ;
  ```
  Check exact function names with `\df public.*customer*` before dropping. `orders.customer_id` values filled by historical linking are correct business links (same email) and should **not** be reverted; the `customer_records_linked` audit rows list exactly which orders were linked if a reversal is ever needed.

---

## 10. Migration history

| Migration | Change |
|---|---|
| 146 | Customer accounts foundation — account columns on `customers`, `orders.placed_by_customer_id`, `order_items.product_snapshot` (+ trigger, labelled backfill), sessions, rate events, link reviews, saved addresses, account requests, invitations, `customer_account_link()`, `customer_admin_overview`. Additive. |
| 147 | `engagement_events` + `purge_engagement_events()`. Additive. |

---

## 11. Known limitations / pre-existing items (not changed)

- Coupons and the welcome offer are keyed by email; after an admin-applied email change, offers issued to the old address remain redeemable by code at checkout but no longer appear on the rewards page.
- Admin-initiated email changes for activated accounts go through a customer request (the legacy edit refuses them).
- No bounce/complaint suppression list exists; invitations rely on `unsubscribed_at` only.
- Collection shows no certificates (none are stored for customers).
- Snapshot backfill for historical orders uses **current** product data (labelled; shown as such) — products deleted before migration 146 have name/price only.
- Hosted-checkout flow: no prefill (Stripe collects the email/address).
- Pre-existing lint findings on `main` (not introduced here): `CartContext.tsx` set-state-in-effect, `stripe/checkout` prefer-const, `hosted-checkout` unused import, `layout.tsx` unused `CLARITY_ID`.

---

## 12. Test results (recorded 2026-12-14)

| Check | Result |
|---|---|
| `npm test` (vitest, whole repo) | **63 files, 1,032 tests passed** |
| New suites `__tests__/customer-platform/*` | 5 files, 166 tests passed (validation & open redirect, CSRF guard, order status/ownership/money, rewards status, invitation eligibility & email, link interpretation, engagement validation/dedup/bots, privacy projections, auth route behaviour with mocks) |
| `npx tsc --noEmit` | clean |
| ESLint on all new/changed files | clean for new code; 4 pre-existing findings on `main` listed in §11 |
| `next build` | succeeded; all new routes dynamic |
| `supabase/tests/migration_146_test.sql` on a throwaway local Postgres 14 with a stub schema | **passed** — historical linking, idempotent re-activation (one audit row), case/whitespace matching, duplicate review, already-claimed conflict, new customer, closed/restricted refusal, rate limiter, financial integrity (order totals, item prices, store-credit balances & expiries, legacy balances, paid counts unchanged), snapshot trigger (no price keys, survives reprice + delete), spend view, engagement dedup/CHECKs/purge, privileges & RLS |
| Migrations re-applied twice | idempotent (only "already exists, skipping" notices) |
| Concurrency: 10 parallel first sign-ins for one new email | 1 customer row, 1 activation audit |

**Not executed** (need real infrastructure or a browser): real OTP email delivery through Supabase/Resend; end-to-end browser sign-in; Stripe test-mode checkout → webhook → `placed_by_customer_id`; migrations on the production Supabase project (PG15, `security_invoker` branch); screen-reader/axe accessibility audit; Lighthouse performance. These belong on the go-live checklist (§8).

---

## 13. Phase 2 / 3 handoff

Foundations ready to build on:
- **Identity**: `customers.id` + `getCustomerSession()` / `requireCustomer()`; add new account pages under `app/account/` and add them to `ACCOUNT_NAV`.
- **Purchase-time product data**: `order_items.product_snapshot` for collection features (care reminders, certificates, re-sizing services).
- **Engagement data**: `engagement_events` (90-day window) for recommendations / trending once privacy copy and consent are reviewed. No customer-visible statistics exist yet.
- **Admin**: `customer_admin_overview` for segmentation; invitations module pattern (eligibility → preview → test → small batch) for future lifecycle emails.

Out of scope and not started: wishlists, preference questionnaire, birthdays, recommendations, social proof, trending, loyalty tiers, bounce handling, certificate storage, self-service email change with dual verification.
