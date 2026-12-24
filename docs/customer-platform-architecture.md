# Customer Platform — Architecture (Phase 1: Identity, Authentication & Account Foundation)

Status (2026-12-15): **implemented on branch `feat/customer-accounts-phase1`, not deployed.** Migrations 146–149 are **applied to production** (146/147 on 2026-12-14; 148/149 on 2026-12-15, verified with `production_security_summary.sql`). Migration 150 and the security hotfix (staff sessions, credit ownership, storage, order privacy) are implemented and tested locally, **not applied/deployed** — see **`docs/security-remediation.md`**, which supersedes §9, §12 (pre-existing items) and §14.11 below for production security.
Everything ships **disabled** behind feature flags (§8). With the flags off, the storefront, checkout,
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
| Auth infrastructure | Supabase (supabase-js 2.99), no `@supabase/ssr`. Admin = `admin_session` cookie; partners/employees = HMAC `approved_session` (both **replaced** by server-side staff sessions in the security remediation — `lib/staff-session.ts`, migration 150). | Supabase Auth email OTP used **only to prove email ownership**; the shop issues its own opaque session (§4). Separate cookie names; no shared privilege. |
| Analytics | GA4 + Vercel Analytics; no first-party product analytics; no consent manager. | Lightweight first-party `engagement_events`, off by default, honours GPC/DNT (§7). |
| Public data exposure | Products/options public reads are column-limited by **migration 143** (verified in production 2026-12-15: cost, vendor, exchange-rate and pricing columns are refused to the public key). **But** 14 older internal tables had no RLS and were readable with the public key, and `SECURITY DEFINER` functions were executable with it (§14.2). | New tables are RLS-on with no policies (service role only). Migration 148 closes the older exposure. |
| Certificates | Only `claim_items.certificate_number` (internal). No customer-facing certificate documents exist. | Collection shows no certificate data. Documented as missing data for Phase 2. |
| Email suppression | `email_subscribers.unsubscribed_at`; no bounce/complaint tracking. | Invitations exclude unsubscribed addresses; bounces are not yet tracked (§12). |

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

## 3. Database (migrations 146, 147, 148)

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

### migration_148 (privileges + additive)
- Internal tables → RLS on, public grants revoked (list in the file); `reviews` public columns limited (no `order_id`/`customer_id`); EXECUTE on every `SECURITY DEFINER` function in `public` revoked from `PUBLIC/anon/authenticated` and granted to `service_role`.
- `coupon_campaigns.customer_id` (nullable, display only).
- `image_path_is_referenced()` also counts images in `order_items.product_snapshot`, so image cleanup never deletes the photo of a purchased piece.
- `_customer_product_snapshot()` no longer copies `inventory_type`.

### Spend definition (`customer_admin_overview`)
Counts an order only when it is confirmed and money was actually taken: excludes `order_created`, `order_cancelled`, `order_refunded`, `status = refunded`, and capture states `authorization_pending`, `authorized`, `authorization_canceled`, `authorization_expired`, `payment_failed`, `capture_failed`, `refunded`.
Gross merchandise = Σ `order_items.price_usd × quantity`; net = gross − `discount_amount_cents` − succeeded `claim_refunds`; shipping/fees and tax are reported separately from `fee_breakdown`. No stored financial value is recalculated or written.

---

## 4. Authentication & session model

1. `POST /request-code` — same-origin check, email validation, DB-backed rate limits (HMAC'd identifiers; per-IP 20/h, per-email 1/min and 5/h; **fails closed** if the limiter errors), then Supabase `signInWithOtp` (server-side, non-persisting client). The response is **identical** for new and existing emails.
2. `POST /verify-code` — rate limits (per-email 10/15 min, per-IP 60/h), Supabase `verifyOtp` (type `email`); the provider session is **revoked immediately** (`admin.signOut(jwt, 'global')`) — the browser never receives a Supabase JWT. Then `customer_account_link()`; then our session.
3. Session: random 32-byte token in httpOnly cookie `__Host-bbj_customer_session` in production (`bbj_customer_session` in development; Secure, host-only, Path=/, SameSite=Lax, 30-day absolute lifetime); only its sha256 is stored. A non-httpOnly `bbj_signed_in=1` cookie is a **display hint only** (navbar links), as is `bbj_avatar` (which default avatar to draw, §P18); every page/API re-validates the real session server-side.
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
- **Email change**: customer submits a request → admin reviews in *Reviews & requests* → **Apply email change**: conflict check against other customers (case-insensitive, wildcards escaped; opens `email_change_conflict` review and stops), update Supabase Auth email first, then `customers.customer_email` (auth change rolled back if the row update fails), old address kept in `customer_emails`, personal coupons and store credits issued to the old (verified) address get `customer_id` set where it was empty (owner link only — code, dates, limits, amounts, redemptions and the original recipient email are untouched), all sessions revoked, audited. The legacy admin customer edit now refuses email edits for **activated** accounts (unactivated customers unchanged).
- **Data access / deletion / correction**: request recorded; admin fulfils manually and marks completed. **Nothing is deleted automatically.**
- **Close / restrict / reopen / revoke sessions**: admin-only, audited; closing or restricting revokes sessions and blocks sign-in; guest checkout is not affected.
- **Invitations**: never automatic. Preview → test send → eligibility dry run → individual send or batch (≤ 25, explicit ids, typed `SEND n` confirmation). Eligibility: has confirmed purchases, not activated, account active, valid email, not unsubscribed, no active `customer_restrictions` match (id or normalised email), **never invited before** (one-time notice; an interrupted send older than 15 minutes counts as sent), nothing in flight. A unique "in-flight" row prevents double sends. Email links only to `/login` — no token or email in URLs; advertises only Phase 1 features.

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
| Caching | `/account/**` and `/login` responses `private, no-store` (middleware); all customer APIs `no-store`. Storefront pages never read the customer session (the navbar uses the display-hint cookie), so shared/ISR caches cannot capture customer data. |
| Public API key | Browser code may read only `products`, `product_options`, `campaign_events`, `campaign_event_products` with the anon key and may call no RPC (enforced by `__tests__/customer-platform/hardening.test.ts`). Migration 148 locks every internal table and privileged function to the service role. |
| PostgREST filter injection | No user-controlled text is interpolated into `.or()` filters except the admin search, which strips `, ( ) * % _ \ " '`. |

---

## 7. Engagement tracking

- Events: `product_view`, `cart_add`, `cart_remove`, `checkout_start` (client) and `account_activated` (server).
- **Off by default** (`ENGAGEMENT_TRACKING_ENABLED`). Never collected on staff pages, from admin/partner sessions, bots, or browsers sending GPC or DNT; signed-in customers can switch it off per device under **Account → Settings → Privacy** (`localStorage bbj_eng_optout`; the control appears only while tracking is enabled).
- Anonymous per-tab `sessionStorage` id; customer id attached server-side only if signed in. No IP, user agent, URL or email stored. Metadata allowlisted per event type.
- Dedup windows: view 30 min, cart 5 min, checkout 10 min; unique `dedup_key`. Batched, `sendBeacon`, never blocks UI; the endpoint always returns 204.
- Retention: 90 days (`ENGAGEMENT_RETENTION_DAYS`, minimum 7), purged daily.
- No statistic is shown to customers in Phase 1 (no social proof, no "trending").

---

## 8. Configuration — required before enabling

### Environment variables (Vercel → Project → Settings → Environment Variables)

Set for **Production** and, separately, **Preview**. None of these may be prefixed `NEXT_PUBLIC_`.

```bash
CUSTOMER_ACCOUNTS_ENABLED=false          # master switch: /login, /account, navbar link, APIs, checkout prefill, post-purchase invite
CUSTOMER_HISTORICAL_LINKING_ENABLED=true # attach un-owned past orders / store credits after a verified sign-in (default true)
CUSTOMER_INVITATIONS_ENABLED=false       # allow admin invitation sends (still manual only)
ENGAGEMENT_TRACKING_ENABLED=false        # first-party engagement events
ENGAGEMENT_RETENTION_DAYS=90             # minimum 7
CUSTOMER_AUTH_SECRET=<openssl rand -hex 32>
# Existing and reused: NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY,
# RESEND_API_KEY, RESEND_FROM_EMAIL_GENERIC, NEXT_PUBLIC_SITE_URL, CRON_SECRET
```

`CUSTOMER_AUTH_SECRET` is only the HMAC key for hashed rate-limit identifiers (emails/IPs are never stored raw). Sessions are random tokens looked up by hash, so they do not depend on it: rotating it only restarts the rate-limit windows. If unset, the service-role key is used as the HMAC key. That is safe, but set a dedicated value so the two can be rotated independently.

Safe defaults: with no variables set, accounts, invitations and engagement are **off**; historical linking is on but only runs after a verified sign-in, which cannot happen while accounts are off.

### Supabase dashboard (manual — nothing here is changed by code)

1. **Authentication → Sign In / Providers → Email**:
   - Enable Email provider: **on**.
   - Confirm email: **on**.
   - Secure email change: **on**. This does not affect admin-applied changes, which use the admin API.
   - Email OTP expiration: **600** seconds.
   - Email OTP length: **6**. The app accepts exactly 6 digits.
2. **Authentication → Sign In / Providers → User Signups → Allow new users to sign up: on.**
   - Required: a first-time customer gets an auth user when they request their first code.
   - Side effect: anyone can create a bare Supabase auth user with the public key. That grants nothing here. The shop never accepts Supabase sessions, revokes the provider session immediately after verifying, and migration 148 removes the `authenticated` role's access to internal tables and functions.
3. **Authentication → Emails → Templates**:
   - **Magic Link** and **Confirm signup** both use the branded code template. Subject: `{{ .Token }} is your BingBing Jade sign-in code`.
   - Both bodies must contain `{{ .Token }}` and no `{{ .ConfirmationURL }}`.
   - Supabase uses *Confirm signup* for an email it has never seen and *Magic Link* for one it knows.
   - Never use **Invite user** in the dashboard. It sends the unbranded link template.
4. **Authentication → Emails → SMTP Settings → Enable custom SMTP**:

   | Setting | Value |
   |---|---|
   | Host | `smtp.resend.com` |
   | Port | `465` |
   | Username | `resend` |
   | Password | A **dedicated** Resend API key with *Sending access* restricted to `bingbingjade.com`. Name it e.g. `supabase-auth-smtp`; do not reuse `RESEND_API_KEY`. |
   | Sender email | An address on the verified domain, e.g. `no-reply@bingbingjade.com` |
   | Sender name | `BingBing Jade` |
   | Minimum interval per user | **60 s** (matches the app's resend cooldown) |
5. **Authentication → Rate Limits**:
   - The server calls Supabase from Vercel. Supabase's *per-IP* limits therefore see the server's address, not the shopper's, and act as **shop-wide** limits.
   - The app enforces the real per-shopper limits in front:
     - per email: 1 send/min, 5 sends/h, 10 verifies/15 min
     - per client IP: 20 sends/h, 60 verifies/h
     - The limiter fails closed.
   - Suggested Supabase values:
     - *Emails sent per hour*: **100**. This is project-wide and counts every auth email.
     - *Token verifications per 5 min*: **150**
     - *Sign-ups and sign-ins per 5 min*: **150**
   - Lower these if you prefer. Too-low values show shoppers "temporarily unavailable" during busy periods.
6. **Authentication → URL Configuration → Site URL**: `https://www.bingbingjade.com`. The code flow uses no links; this only matters if a link template is ever sent. No redirect URLs are needed.
7. Delete any test users created with "Invite user" (**Authentication → Users**).

### Resend

- The `bingbingjade.com` domain must be **verified** in Resend with SPF and DKIM; DMARC is recommended. Without verification, Supabase SMTP sends fail and the login page shows "We couldn't send a code".
- Invitations use the existing `RESEND_API_KEY` / `RESEND_FROM_EMAIL_GENERIC`.
- Bounces and complaints are **not** recorded yet (§12). Add a Resend webhook before any campaign larger than a few dozen addresses.

### Scheduler

- `vercel.json` registers `/api/cron/customer-data-retention` daily at 04:15 UTC, authorised with the existing `CRON_SECRET`.
- No other scheduler is needed. On the Hobby plan, daily crons run some time within the scheduled hour.
- If the cron does not run, nothing breaks; events are simply kept longer. Check with query J in `supabase/tests/production_readonly_checks.sql`.
- The job deletes only from:
  - `engagement_events` (older than the retention window)
  - `customer_auth_rate_events` (older than 2 days)
  - `customer_sessions` that expired or were revoked more than 30 days ago
- It never touches orders, customers, rewards, coupons, addresses or audit logs.

---

## 9. Deployment sequence and feature-flag activation order

> **Superseded for Step 0.** Steps 0.1–0.2 below are **done** (148/149 applied and verified, admin password changed). The current, authoritative production sequence — backup, migration 150, security hotfix deploy, staff password rotation, token rotation, evidence export, then Phase 1 Preview acceptance — is in **`docs/security-remediation.md` §13**. Steps 1–N after Step 0 (customer account activation) still apply, but only after that sequence.

**Step 0 — security fix (historical record):**
1. Supabase SQL editor: run `supabase/migration_148.sql`.
2. Run `supabase/migration_149.sql`, then `supabase/tests/production_security_summary.sql` (one result table, every row PASS except the known storage item); the detailed `supabase/tests/production_readonly_checks.sql` is optional. Sections **C, D, E and F** must return no unexpected rows, and the service-role row in **E** must be all `true`.
3. Spot-check that nothing regressed:
   - storefront home, product, sale page, cart and checkout page
   - admin customers, coupons, shipments, sourcing and accounting pages
   - partner/employee login
4. **Rotate** every partner/employee password (the `approved_users` hashes were readable). Then sign those users out, e.g. bump `session_version` if that is how you invalidate sessions.
5. Review what was exposed:
   - **Sourcing:** for any *open* sourcing request, regenerate its public token / private checkout link.
   - **Coupons:** scan `coupon_redemptions` for unexpected uses of personal coupon codes.
   - **Logs:** Supabase → Logs → API, filtered for anonymous requests to the tables listed in migration 148 (logs only go back as far as your plan's retention).

**Step 1 — ship the code with everything off:**
1. Set `CUSTOMER_AUTH_SECRET` (Production + Preview) and leave all flags off.
2. Merge `feat/customer-accounts-phase1` and deploy.
3. Verify the storefront, guest checkout, the Stripe webhook (one real order or a Stripe test event) and admin are unchanged.

**Step 2 — confirm Supabase/Resend configuration (§8).**

**Step 3 — Preview test:**
1. Set `CUSTOMER_ACCOUNTS_ENABLED=true` on **Preview only** and redeploy the preview.
2. Run checklist part A (§14.10) with your own email.
3. Preview uses the production database, so signing in creates *your* real customer account, which is fine.
4. Use Stripe **test** keys on Preview for checkout tests. If Preview uses live keys, do not run checkout tests there.

**Step 4 — Production:**
1. Set `CUSTOMER_ACCOUNTS_ENABLED=true` and redeploy.
2. Run checklist part B.
3. Watch Vercel logs for `[customer-auth]` / `[customer-accounts]` error codes for a few days.

**Step 5 (optional, ≥ 1 week later):**
1. Update the privacy policy wording for first-party browsing statistics.
2. Then set `ENGAGEMENT_TRACKING_ENABLED=true`.

**Step 6 (last):**
1. Set `CUSTOMER_INVITATIONS_ENABLED=true`.
2. Preview the email, then send a test to yourself.
3. Do an eligibility dry run.
4. Send one individual invitation, then batches of ≤ 25.
5. Before anything larger, add bounce handling.

Flag order: `CUSTOMER_HISTORICAL_LINKING_ENABLED` (leave `true`) → `CUSTOMER_ACCOUNTS_ENABLED` → `ENGAGEMENT_TRACKING_ENABLED` → `CUSTOMER_INVITATIONS_ENABLED`.

---

## 10. Rollback

- **Instant**: set `CUSTOMER_ACCOUNTS_ENABLED=false` (and the other flags) and redeploy.
  - `/login`, `/account` and the account APIs return 404.
  - The navbar link disappears.
  - Checkout stops adding `acct_cid`.
  - Guest checkout was never changed. Existing sessions simply stop being read.
- **Code**: revert the merge. Webhook and checkout changes are additive (metadata plus a non-fatal update).
- **Migration 148**: do **not** roll back the privilege changes; they close a data exposure. If a page breaks after 148, the fix is to read that table with the service role on the server. The only additive column can be dropped: `ALTER TABLE public.coupon_campaigns DROP COLUMN IF EXISTS customer_id;`.
- **Migrations 146/147** (only if required; data in the new tables is lost, existing data untouched):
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
  -- Columns can stay (nullable/defaulted, harmless).
  ```
  - If you drop `_customer_product_snapshot`, first restore migration 138's `image_path_is_referenced` definition, because 148's version reads `order_items.product_snapshot`.
  - `orders.customer_id` values filled by historical linking are correct business links (same verified email) and should **not** be reverted. The `customer_records_linked` audit rows record how many were linked.

---

## 11. Migration history

| Migration | Change |
|---|---|
| 146 | Customer accounts foundation: account columns on `customers`, `orders.placed_by_customer_id`, `order_items.product_snapshot` (+ trigger, labelled backfill), sessions, rate events, link reviews, saved addresses, account requests, invitations, `customer_account_link()`, `customer_admin_overview`. Additive. **Applied 2026-12-14.** |
| 147 | `engagement_events` + `purge_engagement_events()`. Additive. **Applied 2026-12-14.** |
| 148 | Public-API-key hardening (RLS on and public grants revoked for internal tables; review columns limited; `SECURITY DEFINER` functions service-role only) + `coupon_campaigns.customer_id`, snapshot images protected from cleanup, `inventory_type` removed from future snapshots. Privileges + additive. **Applied 2026-12-15, verified.** |
| 149 | `site_banners`: RLS on, public grants revoked (it was readable **and writable** with the public key). Privileges only. Found by the post-148 summary check. **Applied 2026-12-15, verified.** |
| 150 | Security remediation: `staff_sessions` (server-side staff sessions), drops every public/anon/authenticated storage write policy and anon reads of private buckets, deny-by-default privileges for future tables/functions. Additive. **Applied** — `docs/security-remediation.md` §13. |
| 151 | Phase 2: saved pieces, jade preferences, customer settings (birthday, notification consent, personalisation opt-out), recent views, cart interest, engagement aggregates, affinity, aggregation runs; extended `engagement_events` allowlist + `visitor_id`. Additive, service-role only. **Not applied** — see Phase 2 §P3. |

---

## 12. Known limitations

**Phase 1 design limits**
- **Welcome offer after an email change:** it stays tied to the subscribed address. Checkout already requires that exact email (`validateSubscriberCoupon`), so it is shown only for the current sign-in email.
- **Store credits after an email change:** they stay on the rewards page (linked by customer id) with a note naming the email checkout requires. Checkout rules are unchanged.
- **Gift orders and spend:** an order placed while signed in but with another checkout email belongs (spend, first-order status, coupons, credit) to the **checkout email's** customer record. The buyer sees it through `placed_by_customer_id`. Admin spend never double-counts; the account panel lists "orders placed for others" separately.
- **Session lifetime:** sessions last 30 days with no idle timeout. Revocation is immediate (server-side lookup on every request).
- **Deleting a Supabase auth user does not end shop access.**
  - The shop session is tied to the customer record and stays valid.
  - If that person later signs in again, Supabase gives them a new auth user. The new one conflicts with the old link, so sign-in is refused and a review opens.
  - To cut access, use **Close account** or **Sign out everywhere** in admin, not the Supabase dashboard.
- **Bounces:** no bounce/complaint suppression. Invitations rely on `unsubscribed_at` and admin restrictions. Before larger campaigns, add a Resend webhook (`email.bounced`, `email.complained`) that writes a suppression list checked by `checkInviteEligibility`.
- **Interrupted invitation sends:** a send interrupted mid-flight (serverless timeout) leaves a `sending` row. After 15 minutes it counts as sent, so it is never auto-resent. Check the Resend log before contacting the customer by hand.
- **Historical snapshots:** collections for older purchases use current product data (labelled). Products deleted before migration 146 show name and price only.
- **Certificates:** the collection shows none; none are stored for customers.
- **Hosted checkout:** no prefill (Stripe collects the email and address).

**Pre-existing items — status after the security remediation** (details: `docs/security-remediation.md`)
- **Legacy referral credit:** no longer auto-applied by typed email (it was also never deducted). Balance ($50, 1 customer) untouched; redemption by staff — remediation §6.3. *Implemented locally, not deployed.*
- **Personal coupons:** now bound to the recipient email or the verified signed-in owner (`customer_id`); welcome and referral codes require an email. *Implemented locally, not deployed.* Codes readable before 148 still need individual review (§8 there).
- **Admin cookie:** replaced by opaque, revocable server-side staff sessions (`__Host-bbj_staff_session`, `staff_sessions`). *Implemented locally, not deployed.*
- **Draft products:** the products RLS policy is `USING (true)`, so unpublished products' public columns (name, images, description) can be read with the public key. Prices and costs are already protected by 143.
- **Storage uploads:** public upload policies are removed by migration 150 (tested locally, **not applied**). Accounting receipts in the public `jade-images` bucket remain a recommended follow-up.
- **Lint findings on `main`:** pre-existing in `CartContext.tsx`, `stripe/checkout`, `hosted-checkout` and `layout.tsx`.

---

## 13. Test results

### Production-readiness review (2026-12-15)

| Check | Result |
|---|---|
| `npm test` (whole repo) | **64 files, 1,079 tests passed** |
| `__tests__/customer-platform/*` | **6 files, 213 tests passed**. New `hardening.test.ts`: duplicate classification, coupons by permanent id, redemption counting across verified emails, no writes on read, LIKE escaping, dimensions formatting, migration 148 static checks, anon-client table allowlist, session cookie attributes |
| `npx tsc --noEmit` | clean |
| ESLint (all customer-platform code, account pages, admin accounts UI, tests) | clean |
| `next build` | succeeded |
| Local PostgreSQL 14 (throwaway cluster, stub schema with Supabase-style default grants) | `migration_148.sql` applied **twice** (idempotent). `migration_148_test.sql` **passed**: public roles refused on locked tables, `reviews.order_id/customer_id` and privileged RPCs; approved reviews and review images still public; service role unaffected; snapshot keeps measurements and drops `inventory_type`; snapshot images protected from cleanup; prices/totals unchanged. `migration_146_test.sql` re-run after 148: **passed** |
| Production, read-only probes with the public key (names/counts printed, no row data) | **Before 148:** 143 protections confirmed (all cost/vendor/pricing columns refused); **14 internal tables readable**; `adjust_store_credit_balance` executable (probed with a random id and 0 cents: no row matched, nothing written) |
| Production, read-only aggregates | 122 customers; 0 duplicate normalised-email groups; 0 non-normalised emails; 191 orders, 2 without customer, 0 attached to a customer with a different email; 1 legacy credit balance ($50) |
| Local production build with `CUSTOMER_ACCOUNTS_ENABLED=true`, HTTP smoke tests (read-only; no codes requested, no email sent) | `/account` and order detail without a session → redirect to login; forged session cookie → redirect; `/login` `private, no-store`; external `next` not used as a redirect; request-code / verify-code / profile / sign-out refuse missing or cross-site Origin (403); account APIs without a session → 401; checkout-prefill for guests → `{}` with `no-store`; engagement endpoint with flag off → 204; retention cron without secret → 401; admin account API with no admin, or with only a customer cookie → 401; admin accounts page → admin login; sign-out clears `__Host-bbj_customer_session` (Secure, HttpOnly, SameSite=Lax); storefront, products and checkout pages → 200 |

### Phase 1 build (2026-12-14)
63 files / 1,032 tests; migration 146/147 SQL tests; 10 parallel first sign-ins → 1 customer, 1 activation audit; production post-migration check 25/25.

### Not executed (needs real infrastructure, a browser, or your involvement)
- real OTP email through Supabase → Resend
- browser sign-in, sign-out and mobile navigation
- Stripe test-mode checkout → webhook → `placed_by_customer_id`
- first new order's purchase snapshot
- migration 148 on production (Postgres 15)
- screen-reader/axe accessibility audit
- Lighthouse storefront performance

These are listed in the acceptance checklist (§14.10).

---

## 14. Production readiness review (2026-12-15)

### 14.1 Issues discovered

| # | Severity | Finding | Status |
|---|---|---|---|
| 1 | **Critical (pre-existing)** | 14 internal tables had no RLS and were readable with the public key shipped to every browser: `approved_users` (staff emails, roles, **password hashes**), `email_subscribers` (250 emails, welcome codes, unsubscribe tokens), `coupon_campaigns` (codes + recipient emails), `coupon_redemptions`, `referrals`, `store_credit_ledger`, `shipments`, `shipment_items`, `shipment_events`, `sourcing_requests` (emails, public tokens, private checkout URLs), `sourcing_attempts`, `sourcing_attempt_options`, `sourcing_credit_ledger`, `token_requests` | Fixed by migration 148 (apply now); rotate staff passwords and sourcing tokens |
| 2 | **Critical (pre-existing)** | `SECURITY DEFINER` functions (store-credit reserve/redeem/restore/**adjust balance**, listing/payout workflow, number sequences) executable with the public key | Fixed by migration 148 |
| 3 | Medium (pre-existing) | Approved reviews exposed `order_id` and `customer_id` to the public key | Fixed by migration 148 (column grant) |
| 4 | Medium | Image cleanup (`deleteIfUnreferenced`) could delete the photo of a purchased piece once the product no longer used it | Fixed by migration 148 |
| 5 | Medium | Coupons issued to an old email vanished from the rewards page after an approved email change | Fixed (migration 148 column + email-change linking + rewards query) |
| 6 | Medium | Invitation footer said "one-time" but the code allowed a re-invite after 30 days; interrupted sends could block forever | Fixed: strictly one-time; stale `sending` treated as sent |
| 7 | Low | Engagement opt-out existed in code but had no control on screen | Fixed: Settings → Privacy toggle |
| 8 | Low | Email-change conflict lookup treated `_`/`%` as wildcards | Fixed (escaped) |
| 9 | Low | Admin guidance referred to a "merge" tool that does not exist | Fixed wording; duplicate reviews now show an assessment |
| 10 | Low | Session cookie could in theory be planted by a subdomain | Fixed: `__Host-` prefix in production |
| 11 | Low | `inventory_type` (internal) copied into purchase snapshots | Removed for future snapshots (never displayed) |
| 12 | Info | Collection did not show recorded dimensions / wrist size | Added (from snapshot, else labelled current data) |
| 14 | **High (pre-existing)** | `site_banners` had no RLS: anyone with the public key could rewrite the site banner and its link | Fixed by migration 149 |
| 13 | Medium (pre-existing) | Storage policies allow anyone with the public key to upload into the public `product-images` / `product-videos` buckets | Fixed by migration 150 (tested locally, not applied) — `security-remediation.md` |

### 14.2 Security findings and verification per area

**Migration integrity / 143**
- 146 and 147 are unchanged.
- All new work is in 148.
- Production probes confirm 143 is active.
- Query B in `production_readonly_checks.sql` re-verifies it from the database side: column privileges for `anon` and `authenticated`.
- Queries C–F check RLS, views, `SECURITY DEFINER` functions and sensitive columns across the whole schema. This covers the database itself, not just what the frontend shows.
- After 148, neither the public nor a Supabase-authenticated user can read costs, suppliers, profitability, allocation or payout data.

**Identity conflicts (§4 rules re-reviewed)**
- **Duplicate records:** the primary record is the exact normalised match, else the oldest. Only the primary's orders and credit become visible. Other records with the same email stay hidden and get a `duplicate_customer_records` review, which now labels the group:
  - **formatting duplicate:** same mailbox, same or blank name
  - **possible shared/reassigned email:** names differ
- **Orders:** an order attached to another customer is never moved; only orders with `customer_id IS NULL` and the verified email are attached. **Store credits** are linked only where unlinked, and balance, status and expiry are never written. Coupons and legacy credit are never transferred between records.
- **Refused sign-ins:** closed, restricted and already-claimed identities are refused and reviewed.
- **Concurrency:** linking is serialised by advisory locks on email and auth user, and is idempotent; this was tested with 10 parallel first sign-ins.
- **Shared or reassigned mailboxes:** whoever controls the mailbox sees the orders placed with that email, including shipping addresses. That is the inherent trust model of email-based accounts. Mitigations are admin **Close account** / **Sign out everywhere** and the review queue.
- **Production today:** 0 duplicate groups, so no account starts with a disputed record.

**Coupon ownership after an email change**
- `coupon_campaigns.customer_id` is set only for coupons whose recipient was the account's previous, OTP-verified email, and only where it was empty.
- The rewards page shows coupons by current email **or** customer id, with "Originally sent to …".
- Remaining uses count redemptions under both the current and the original email.
- Issuance date, expiry, limits, discount and recipient email are untouched. Checkout validation is unchanged.
- Nothing is reissued, and first-order eligibility is not reset.

**Customer session audit**

| Requirement | Result |
|---|---|
| Secure / HttpOnly / SameSite | `__Host-` prefix in production, Secure, HttpOnly, SameSite=Lax, Path=/, no Domain (verified on a production build) |
| Signing & verification | Opaque 256-bit random token; only SHA-256 stored; server lookup every request. No client-readable claims, so nothing to forge or trust |
| Expiration | 30-day absolute (`expires_at` checked server-side); no idle timeout (documented) |
| Fixation | Any presented token is revoked and a new one issued at login |
| Closure / restriction | Every request re-checks `account_status = 'active'`; admin actions also revoke all sessions |
| Identity changes | Email change revokes all sessions; a changed `auth_user_id` invalidates sessions |
| Logout | Revokes the server row and clears both cookies; "sign out everywhere" revokes all |
| CSRF | SameSite=Lax + Origin/Referer same-origin check on every customer and admin-account mutation (verified 403 cross-site) |
| Server-side authorization | Every customer route uses `customerApiGuard` or `requireCustomer`; identity from the session only (pinned by tests) |
| Customer / admin / partner separation | Separate cookies and stores; admin-account APIs require `isAdmin` (partners excluded); a customer cookie gets 401 on admin APIs (verified) |
| Shared caching | `private, no-store` on `/account/**`, `/login`, all customer APIs; storefront never reads the session |
| Secrets | Service-role key and `CUSTOMER_AUTH_SECRET` server-only; browser modules import no server code; logs contain error codes only, never OTPs, tokens or emails |
| Editable client metadata | Never used for authorisation. `bbj_signed_in` is a display hint; `acct_cid` is written by the server and read back from Stripe |

**Authenticated checkout with another email (gifts)**

| Concept | Source of truth | Can the typed checkout email change it? |
|---|---|---|
| Authenticated purchaser | Session cookie → `acct_cid` → `orders.placed_by_customer_id` | No |
| Order ownership (who sees it in /account) | `customer_id = me OR placed_by_customer_id = me` | Adds visibility for that email's verified owner only |
| Order contact email | `orders.customer_email` (typed) | Yes — by design (gift receipts) |
| Gift recipient | Shipping address on the order | Yes |
| Rewards / store credits / coupons / first-order eligibility | Existing checkout rules keyed by the **checkout email** (unchanged) | Same as guest checkout today (see §12 pre-existing) |
| Spend | `customer_admin_overview` by `orders.customer_id` (checkout-email customer) | Attributed once; never double-counted |

Signing in grants nothing extra:
- No account-based credit is applied at checkout.
- Historical orders are never re-owned.
- `placed_by_customer_id` is only ever set once.
- Stripe authorisation, capture and refund code is untouched.

**Future product snapshots**
- Every new `order_items` row gets a `purchase` snapshot via trigger. The allowlist covers:
  - name, category, primary and all image *references*
  - color, texture/quality (`tier`), size, `size_mm`, `size_detailed`, `wrist_size`, `is_oval`
  - origin, description, blemishes
  - option label, size and images
- The purchased price is the immutable `order_items.price_usd`.
- Images are protected from deletion, not copied.
- Missing historical attributes are never invented.

**Engagement**
- Off by default. Excluded for:
  - staff pages and admin/partner cookies
  - bots (user-agent list)
  - GPC/DNT, and the per-device opt-out
- Deduplicated: views per 30 min, cart actions per 5 min, checkout per 10 min, plus a unique key.
- Failures never reach shoppers: the endpoint always returns 204 and the client never throws.
- Anonymous events carry only a random per-tab id: no IP, user agent or URL.
- Retention: 90 days via the cron.

**Invitations**
- Disabled until the flag is on, and manual only:
  - preview, then a test send to your own address
  - eligibility dry run
  - individual sends, or batches of ≤ 25 by explicit id with a typed `SEND n` confirmation
- Eligibility respects `unsubscribed_at` and active restrictions (by id and email).
- Duplicates are prevented by a unique in-flight row and the one-time rule.
- Every send is audited. A synchronous provider error is recorded as `failed` and may be retried.
- Bounces: see §12.

### 14.3 Files changed in this review
- **New:**
  - `supabase/migration_148.sql`
  - `supabase/tests/migration_148_test.sql`
  - `supabase/tests/production_readonly_checks.sql`
  - `__tests__/customer-platform/hardening.test.ts`
- **Changed:**
  - `lib/customer-platform/account-data.ts`: coupons by permanent id, credit checkout-email note, dimensions
  - `lib/customer-platform/admin.ts`: duplicate assessment, LIKE escaping, previous-email offer linking
  - `lib/customer-platform/invitations.ts`: one-time rule, stale sends, opt-out wording
  - `lib/customer-platform/session.ts`: `__Host-` cookie
  - `lib/engagement/client.ts`: opt-in/opt-out helpers
  - `app/account/rewards/page.tsx`
  - `app/account/settings/page.tsx`
  - `app/account/settings/SettingsClient.tsx`
  - `app/account/collection/[itemId]/page.tsx`
  - `app/customers-admin/accounts/AccountsAdminClient.tsx`
  - `__tests__/customer-platform/rewards-and-invites.test.ts`
  - `README.md`
  - this document

### 14.4 Additional migrations required
`supabase/migration_148.sql` only. It is privileges plus additive, idempotent, and wrapped in a transaction.

### 14.5 Read-only verification queries
`supabase/tests/production_readonly_checks.sql`, sections A–K. All SELECT-only, with the expected result for each.

### 14.6–14.9
See §13 (tests), §12 (limitations), §8 (Supabase / Resend / environment) and §9 (deployment and flag order).

### 14.10 Manual acceptance checklist

**Part A — Preview with `CUSTOMER_ACCOUNTS_ENABLED=true`, your own email, Stripe test keys**

| ✓ | Test |
|---|---|
| ☐ | Request a code: branded email arrives within a minute with a 6-digit code; subject shows the code; no link |
| ☐ | Wrong code → "isn't right"; request again within 60 s → asked to wait; code older than 10 min → "expired" |
| ☐ | Correct code → dashboard; "Welcome" banner on first visit; navbar shows Account (desktop and mobile menu) |
| ☐ | Historical customer: past orders appear with the original prices paid; cancelled/refunded orders labelled correctly; collection shows owned pieces only |
| ☐ | Order detail of someone else's order number → 404 |
| ☐ | Rewards page: referral credit, store credits, personal offers match admin; nothing changes by viewing |
| ☐ | Addresses: add, edit, make default, delete, save from a past order |
| ☐ | Settings: profile save; newsletter unsubscribe; request data copy (appears in admin Reviews & requests) |
| ☐ | Sign out → `/account` redirects to login; sign in on two browsers, "Sign out on all devices" ends both |
| ☐ | Admin: Close account → the customer's next page load is signed out; sign-in shows "contact us"; Reopen restores |
| ☐ | Admin cannot be reached with only a customer session; partner login cannot open `/customers-admin/accounts` |
| ☐ | Guest checkout in a private window works exactly as before (Stripe test card) |
| ☐ | Signed-in checkout: email and default address prefilled; order appears in /account; admin panel shows it; `placed_by_customer_id` set (query H) |
| ☐ | Gift: signed in, change checkout email to another address you own → order appears for you (placed by you) and for the recipient's account; spend counted once, on the recipient record |
| ☐ | Stripe webhook processed (order confirmed; capture flow unchanged for manual-capture items) |
| ☐ | First new order line has `product_snapshot_source = 'purchase'` (query I) |
| ☐ | Email change request → admin applies → old sessions end; sign in with the new email; old coupons still listed with "Originally sent to…" |
| ☐ | Duplicate identity (only if you can create one safely in a test record): review opens; other record's orders not visible |
| ☐ | Mobile (narrow viewport): account navigation scrolls; forms usable; tap targets reachable |
| ☐ | Keyboard only: sign-in form, code entry and account nav reachable with visible focus; run axe or Lighthouse accessibility on `/login`, `/account` |
| ☐ | Lighthouse performance of home and product pages unchanged from before (flags on vs off) |

**Part B — Production after enabling**

| ✓ | Test |
|---|---|
| ☐ | Your own sign-in works; no `[customer-auth]` errors in Vercel logs |
| ☐ | One real guest order and one signed-in order complete normally |
| ☐ | Query H/I/K results as expected; retention cron shows a 200 the next day (Vercel → Cron Jobs) |

### 14.11 Phase 2 readiness assessment
**Ready, with conditions.** The identity, session, ownership and data-minimisation foundations are in place and tested. Before building Phase 2 features on top:
1. **Required:**
   - apply migration 148 and rotate staff passwords (security fix, independent of Phase 2)
   - pass checklist part A: real OTP, Stripe test association, purchase snapshot
2. **Recommended:**
   - Resend bounce/complaint webhook and suppression list (before invitations at scale, and before any Phase 2 lifecycle email)
   - ~~a decision on the pre-existing email-keyed auto-applied legacy credit~~ (auto-apply removed; balance redemption: security-remediation §6.3)
   - ~~replace the raw-password `admin_session` cookie~~ (done: staff sessions, security-remediation §5)
3. **Phase 2 data:**
   - wishlists and preferences should key on `customers.id` and live in new RLS-on, service-role-only tables, following the migration 148 checks
   - recommendations and social proof should read `engagement_events` aggregates only after the privacy-policy update
   - never expose raw events

---

## 15. Phase 2 / 3 handoff

Foundations ready to build on:
- **Identity**: `customers.id` + `getCustomerSession()` / `requireCustomer()`; add new account pages under `app/account/` and add them to `ACCOUNT_NAV`.
- **Purchase-time product data**: `order_items.product_snapshot` for collection features (care reminders, certificates, re-sizing services).
- **Engagement data**: `engagement_events` (90-day window) for recommendations / trending once privacy copy and consent are reviewed. No customer-visible statistics exist yet.
- **Admin**: `customer_admin_overview` for segmentation; invitations module pattern (eligibility → preview → test → small batch) for future lifecycle emails.
- **Security rule for new tables**: enable RLS, add no public policy unless the storefront truly needs it, revoke `anon`/`authenticated`, and re-run sections C–F of `production_readonly_checks.sql`.

Out of scope and not started: wishlists, preference questionnaire, birthdays, recommendations, social proof, trending, loyalty tiers, bounce handling, certificate storage, self-service email change with dual verification.

---

# Phase 2 — Customer Experience, Engagement & Product Discovery

Status (2026-12-15, committed on `feat/customer-platform-phase2`, not merged or deployed):
- **Code:** on branch `feat/customer-platform-phase2`; not committed, not deployed.
- **Migration 151:** **applied to production by the owner**, who also ran its SQL test.
  - Read-only checks since then:
    - all 8 tables and both functions refuse the public key;
    - `engagement_events.visitor_id` exists;
    - all Phase 2 tables are empty;
    - no test fixtures remain.
  - Still to confirm in the SQL editor: `production_security_summary.sql` rows 11–12 (§P13).
- **Features:** every customer-facing Phase 2 feature is **off** until listed in `CUSTOMER_PHASE2_FEATURES`. The one exception is the improved "You Might Also Like" (§P2).

## P1. Feature map

| Area | Customer-facing | Admin / jobs |
|---|---|---|
| **2A Saved Pieces** | Heart on shop, featured, product and carousel cards; guest list in `localStorage` (`bbj_saved_v1`, this device only, max 100) at `/saved`; account list at `/account/saved` (Available / Unavailable, price reduction since saved, Add to cart for simple pieces, Discover similar, Ask us to source one); explicit guest → account merge prompt | `customer_saved_products`; admin customer detail (admin role only) shows the count and the newest 50 with links |
| **2A Jade preferences** | `/account/preferences`: categories, colors, the 9 texture tiers, bangle size (known / unsure / no preference + range + round/oval), bracelet wrist/bead size, budget preset or custom, Ready to Ship vs Sourced For You, wear style, dream piece (≤500 chars). Every section is optional and offers an explicit "No preference" | `customer_jade_preferences`; admin customer detail |
| **2A Birthday Surprise** | `/account/birthday`: month and day only, never a year. Free edits until a benefit is issued (`birthday_locked_at`, Phase 3); after that, a change becomes a `customer_account_requests` correction for an admin | `customer_settings.birth_*`; changes audited |
| **2A Notifications** | `/account/notifications`: 6 categories, **all off by default**, frequency for alert categories, "Unsubscribe from all promotional emails" (also soft-unsubscribes the newsletter). Labelled "Coming soon": **nothing is sent in Phase 2** | `customer_settings.notify_*`, consent source and time recorded |
| **2B Recently Viewed** | Guest: `bbj_recent_v1` (30 items, 30 days, this device). Account: `/account/recently-viewed` (server, newest 30), with Clear history and an opt-out switch for personalisation | `customer_recent_views`; purge after `recent_history_days` |
| **2B Social proof** | Product page, at most 2 lines, priority cart > views > saves. Never shown on sold, reserved or unpublished pieces. Carts are counted **live** on each request. Views and saves come from the aggregate and are hidden when it is stale | `cart_interest` (live), `product_engagement_stats` |
| **2C Discovery** | Product page: You Might Also Like (server-rendered), More in Your Size / More in Similar Sizes, Shoppers Also Viewed, Recently Viewed. Sold pages show "Discover Similar Pieces" with a sourcing link. Home: Curated for You (or New Arrivals), Trending Now, Popular Pieces, Recently Viewed. Shop: Trending badge and a "Most Popular" sort, each hidden until there is enough data | `product_affinity`, aggregation job |
| **2D Reporting** | — | `/admin/engagement` (admin only): status, 30-day event counts, customer feature adoption, paginated product table (24h/7d/30d views, returning viewers, saves, carts, checkout starts, popularity, trending), aggregation runs, manual refresh |

## P2. Feature flags & rollout

### Syntax (from `lib/customer-platform/flags.ts`)

- **Format:** one variable, a comma-separated list. Values are case-insensitive and spaces are ignored. Unknown words are ignored.
- **No wildcard:** there is no `all` value. With the variable unset or empty, everything is off.
- **Values:** `saved_pieces`, `jade_preferences`, `birthday`, `notifications`, `recently_viewed`, `social_proof`, `popular`, `trending`, `personalized`, `affinity`.
- **Booleans:** the Phase 1 flags it depends on (`CUSTOMER_ACCOUNTS_ENABLED`, `ENGAGEMENT_TRACKING_ENABLED`) accept `true`/`1`/`yes`/`on`.
- **Redeploys:** every value is read on the server. On Vercel, an environment-variable change applies only to **new deployments**: redeploy after changing it (Deployments → … → Redeploy).

| Feature | Without accounts (guests) | Needs `CUSTOMER_ACCOUNTS_ENABLED` | Needs `ENGAGEMENT_TRACKING_ENABLED` | Needs accumulated data |
|---|---|---|---|---|
| `saved_pieces` | Hearts + `/saved` on this device | For `/account/saved`, sync, merge and price drops | No | No |
| `jade_preferences` | — | Yes (`/account/preferences`) | No | No |
| `birthday` | — | Yes | No | No |
| `notifications` | — | Yes (consent only; nothing is sent) | No | No |
| `recently_viewed` | Local list + Recently Viewed rows | For the account history page | No | No |
| `personalized` | More in Similar Sizes (contextual) | For Curated for You and More in Your Size | No (recent views optional) | No |
| `social_proof` | Yes | No | **Yes** (writes `cart_interest`, events) | Yes: thresholds, plus fresh aggregates for views/saves |
| `popular` | Yes | No | **Yes** | Yes: ≥4 qualifying pieces, run < 24 h old |
| `trending` | Yes | No | **Yes** | Yes: ≥3 qualifying pieces, run < 24 h old |
| `affinity` | Yes | No | **Yes** | Yes: ≥3 co-viewers per pair |

Each feature can be enabled independently. One exception is **not flagged**: the product-page "You Might Also Like" now uses `getSimilarProducts`, which replaced the previous same-category carousel. It goes live with the deploy, using only public catalog data.

### Recommended configurations

**Preview** (Vercel → Settings → Environment Variables → Preview; use an isolated database, §P14):

```
CUSTOMER_ACCOUNTS_ENABLED=true
ENGAGEMENT_TRACKING_ENABLED=true
CUSTOMER_PHASE2_FEATURES=saved_pieces,jade_preferences,birthday,notifications,recently_viewed,personalized,social_proof,popular,trending,affinity
```

**Production:** set the stages in order, redeploying after each (§P15). Leave `ENGAGEMENT_CONFIG` unset unless you have a reason; the defaults are §P7.

**Rollback:**
- Remove a word from `CUSTOMER_PHASE2_FEATURES` and redeploy. That path goes inert; the data stays.
- `ENGAGEMENT_TRACKING_ENABLED=false` stops all collection.
- Migration 151 needs no rollback. Nothing in Phase 2 alters a Phase 1 or security setting.

## P3. Database: migration 151 (additive)

**New tables** (RLS on, no policies, `REVOKE ALL FROM PUBLIC, anon, authenticated`, `service_role` only):

| Table | Purpose / key rules |
|---|---|
| `customer_saved_products` | Unique (customer, product), so there are never duplicates. A removal sets `removed_at`; a re-save clears it. Keeps `first_saved_at`, `saved_at`, and a price snapshot `saved_price_usd` (used for price-drop detection only). A name/image/category snapshot keeps an entry meaningful after the product is deleted (`product_id` ON DELETE SET NULL). `source` is web or guest_merge |
| `customer_jade_preferences` | One row per customer. Array columns have CHECK constraints against the catalog taxonomy (case-sensitive). `NULL` means not answered; `'{}'` means no preference. Range checks cover sizes and budgets |
| `customer_settings` | Birthday month/day with a validity check (Feb 29 allowed), plus first-provided, updated, change count and `locked_at`. Six `notify_*` flags default to false; frequency and consent source/time are recorded. `personalization_opt_out`(`_at`) and `browsing_history_cleared_at` |
| `customer_recent_views` | PK (customer, product). Trimmed to `recent_keep` by `record_customer_recent_view()` |
| `cart_interest` | PK (`shopper_key`, product). `shopper_key` is `c:<customer uuid>` or `v:<random visitor id>` (CHECK enforced). Holds `last_activity_at`, `removed_at` and `checkout_started_at`. It is a **signal only**: it never reserves stock and is not a cart |
| `product_engagement_stats` | Aggregates per product (no identities) |
| `product_affinity` | Co-view pairs, cosine-normalised, ≥3 co-viewers |
| `engagement_aggregation_runs` | Job health: trigger, status, counts, error code |

**`engagement_events` changes:**
- Adds `visitor_id`.
- The event allowlist now includes `cart_clear`, `save_add`, `save_remove`, `recommendation_view` and `recommendation_click`.
- No `purchase` event exists. Revenue stays in `orders`.

**Functions** (SECURITY DEFINER, `search_path` pinned, service role only):
- `record_customer_recent_view()`
- `refresh_product_engagement_stats(trigger, config)`: takes a transaction advisory lock, so concurrent runs skip.

Tests: `supabase/tests/migration_151_test.sql`.

## P4. Identity & privacy model for engagement

- **Identity priority:** signed-in customer, then `visitor_id`, then the tab session.
  - `visitor_id` is a random string in `localStorage` (`bbj_vid`). It rotates every 30 days and is deleted on browsing-stats opt-out.
  - It is not a fingerprint, contains nothing about the device, and is never shown to staff.
- **Cart and checkout:** cart add, remove and clear plus checkout start update `cart_interest`. A remove or clear acts under both the customer and visitor keys.
- **Signed-in opt-out** (`personalization_opt_out`):
  - Their events are dropped at ingest.
  - Recently Viewed is not recorded, and it is deleted along with `customer_id` on past events.
  - Personalised sections fall back to New Arrivals.
  - Saved Pieces and declared preferences keep working.
- **Staff:** staff sessions are not recorded in Recently Viewed (Phase 1 already excluded staff events).
- **Public responses** carry only display-ready text. `/api/products/interest` returns `{indicators:[{kind,text}]}`, with no raw counts, ids, emails or session data.
  - The current shopper is excluded from each count, including all of their own keys (account + this browser).
- **Who sees what** (clarified at finalization):

| Viewer | Can see |
|---|---|
| Public / any visitor | Display text only (e.g. "In 2 other shoppers’ carts"). Never counts behind thresholds, never identities |
| A signed-in customer | Only their own Saved Pieces, preferences, birthday, notification choices and Recently Viewed (every account API takes the customer from the verified session, never from the request) |
| **Admin** (`isAdmin`, the single admin role) | `/admin/engagement`: product-level aggregates only, never who viewed, carted or saved. `/customers-admin/[id]`, an extra server-rendered panel: that customer's **declared** data (preferences, birthday + change history, notification consent, personalisation opt-out) and their **Saved Pieces** (newest 50, linked, with saved-at price). This supports manually prepared birthday and private offers |
| Partner (legacy approved user) | The existing customer detail view only. The Phase 2 panel is not rendered and its data is not sent (gated server-side by `isAdmin`) |
| Employee (catalog contributor) | No customer pages (middleware) |
| Nobody (no UI) | Recently Viewed of another customer, raw `engagement_events`, `cart_interest` rows, visitor ids |

  Saved Pieces are an explicit customer action, so the admin sees them even if the customer opted out of browsing personalisation. Browsing behaviour (views, carts) is never shown per customer.
- **Never stored:** tokens, OTPs, card data, sourcing tokens, full addresses, costs, birth year, fingerprints.

## P5. Aggregation, popularity & trending

### Freshness and storefront impact (reviewed at finalization)

| Signal | How it is kept current | Effective freshness |
|---|---|---|
| Active cart interest | **Live** indexed query per product-page request (`cart_interest_product_active_idx`, ≤200 rows) | Immediate: removals, cleared carts (incl. after purchase via `ClearCartOnSuccess`) and the 24 h expiry apply on the next request. Sold/reserved pieces return nothing at once |
| Views (24 h), active saves | Aggregate | ≤ `refresh_interval_minutes` (10) while there is traffic. **Hidden** when the last run is > `stats_fresh_minutes` (30) old |
| Popularity, trending | Aggregate | ≤ 10 min with traffic; sections hidden when the last run is > 24 h old |
| Affinity | Same run (cheap at this catalog size) | ≤ 10 min with traffic; daily cron backstop |
| Retention | Daily cron | Daily |

- **No added latency.** The aggregation never runs inside a storefront response. Public reads schedule it with `after()`, which runs after the response is sent (on Vercel via `waitUntil`).
- **Duplicate jobs.**
  - Per instance: at most one attempt per minute (in-process guard).
  - Across instances: the last run is re-read uncached before starting.
  - In the database: `pg_try_advisory_xact_lock` makes a concurrent call return `{"skipped": true}` immediately.
- **Scope.** The job reads raw events in the 30-day window, current `cart_interest` and current saves, and upserts rows only for products that have signals. The only catalog-wide read is the published/available eligibility filter, about 2.5k rows. It does not scan the full catalog per product.
- **Failures** are caught, recorded in `engagement_aggregation_runs`, and shown on `/admin/engagement`. Storefront sections then hide themselves; browsing is unaffected.
- **Scheduler.** All `vercel.json` crons are daily, which works on every Vercel plan. On a plan that allows more frequent crons, `"*/30 * * * *"` for `/api/cron/engagement-aggregate` would keep popularity fresh during quiet periods. It is not required, because with no traffic there is nothing to show.
- **Per-person counting.** A shopper who added a piece as a guest and then again after signing in is counted once: the add closes their browser-key row. Opting out of personalisation closes their active cart rows.

The job runs from:
- the daily cron `/api/cron/engagement-aggregate` (04:45 UTC);
- a lazy refresh via `after()` when a storefront request finds the last run older than `refresh_interval_minutes` (10);
- the admin "Refresh aggregates now" button.

It is idempotent: it recomputes from the raw window and deletes rows for products that no longer have signals.

**Popularity**
- Each (product, identity, signal) counts **once**: view 1, returning (views on 2+ distinct days) 2, save 4, cart 6, checkout 10.
- Each signal decays by 0.5^(age / 14 days) over 30 days.
- A piece is labelled popular only with ≥5 distinct identities and a score ≥15, and only if it is published and purchasable.

**Trending**
- recent = 7 days, half-life 3 days. baseline = days 8–14.
- score = recent × min(3, (recent + 5) / (baseline + 5)).
- Requires ≥4 identities and a score ≥12. The top 12 eligible pieces qualify.

**Abuse bounds**
- Identities viewing >400 distinct products in the window are excluded as scrapers.
- One identity cannot add more than its single per-signal weight, so 50 cart adds still count 6.
- Events are deduplicated at ingest (Phase 1), with IP rate limits (600/h) and bot user-agents dropped.

**Affinity**
- Only identities that viewed 2–30 products count.
- A pair needs ≥3 co-viewers. Each product keeps its top 12.

## P6. Recommendation rules (no AI, no paid services)

**Similarity weights (`lib/discovery/scoring.ts`):**

| Anchor | Category | Size | Price | Texture | Color |
|---|---|---|---|---|---|
| Bangle | .30 | .25 | .20 | .15 | .10 |
| Bracelet | .30 | .20 | .25 | .15 | .10 |
| Other | .35 | — | .30 | .20 | .15 |

- **Bangle size**
  - Same shape only (round vs oval are not interchangeable).
  - Δ ≤0.5 mm → 1, ≤1 → .8, ≤2 → .5, ≤3 → .2.
- **Price**
  - Log scale, 0 at 3× apart.
  - A hidden price is neutral (0.3) and is never exposed.
- **More in Your Size** uses the declared range ±0.5 mm and the declared shapes.
- **More in Similar Sizes** uses the viewed bangle, same shape, ±1 mm.
- **Curated for You** is shown only when there are personal signals: declared preferences, saved pieces, or ≥2 recent views when allowed.
  - Each card shows only reasons that are true for it (e.g. "Matches your preferred colors").
  - Bangles outside the declared size are pushed down.
  - Otherwise the section is titled **New Arrivals**.
- **All sections:** published, purchasable pieces only. Deduplicated against each other on the page. 8 cards each.

## P7. Configuration thresholds (defaults)

`cart_min_display` 2, `views_min_generic_display` 3, `views_min_count_display` 5, `saves_min_display` 3, `max_indicators` 2, `stats_fresh_minutes` 30, `refresh_interval_minutes` 10, `cart_active_hours` 24, `popular_min_products` 4, `trending_min_products` 3, `affinity_min_display` 3, `recent_keep` 30, `recent_display` 12, `recent_history_days` 30, `section_length` 8.

Overrides via `ENGAGEMENT_CONFIG` are clamped. For example, the view thresholds cannot go below 2.

## P8. Retention

The daily `customer-data-retention` cron also:
- purges `customer_recent_views` older than `recent_history_days`;
- purges `cart_interest` rows idle for 35 days;
- purges aggregation runs older than 30 days.

Raw events keep Phase 1's `ENGAGEMENT_RETENTION_DAYS` (90).

## P9. Privacy policy

**Applied** to `app/privacy-policy/page.tsx` (owner-approved 2026-12-15; effective date December 2026). The reasoning is in `docs/privacy-policy-phase2-draft.md`. This replaces the earlier claim of "no third-party analytics", which was inaccurate.

**Privacy controls and their exact scope:**

| Control | Where | Scope |
|---|---|---|
| Analytics on this device | `/privacy-policy` (everyone), account Settings | First-party browsing statistics, Google Analytics, Vercel Web Analytics + Speed Insights in that browser. Clears the local Recently Viewed list and the visitor id. Stored as `localStorage.bbj_eng_optout`. GPC / DNT have the same effect and cannot be overridden by the switch |
| Remember pieces I view | `/account/recently-viewed` | The account's Recently Viewed (deleted on switch-off), behavioural personalisation, and the customer's own engagement events and cart presence (dropped / closed) |
| Notification Preferences | `/account/notifications` | Consent only, all off by default; nothing is sent in Phase 2 |
| Not affected by any control | — | Essential cookies (cart, sign-in), Saved Pieces, declared preferences |

The summary below is superseded by the page.

### Original summary

> **Saved pieces, preferences and birthday.** If you create an account, we store the pieces you save, the jade preferences you choose to share, and your birthday month and day (never the year). We use them to show your collection and suggest pieces you may like. You can change or delete them at any time in your account.
>
> **Browsing on our site.** We record which pieces are viewed, saved and added to carts using a random identifier stored in your browser. It is not linked to your name unless you are signed in. We use this to show aggregate information, such as how many shoppers recently viewed a piece, and to recommend pieces. We never show other shoppers who you are. You can turn this off in your account settings, which also clears your history. We keep this data for up to 90 days.
>
> **Email.** We only send marketing email for the categories you turn on. Order and sign-in emails are always sent.

## P10. Tests

- **Vitest**
  - `__tests__/customer-platform/phase2-logic.test.ts`: price, merge planner, preferences, birthday, notifications, social proof, similarity, personalisation, config clamps, events.
  - `__tests__/customer-platform/phase2-security.test.ts`: flags-off 404s, session required, cross-origin refused, public responses free of ids/emails, current shopper excluded, sold/reserved shows nothing, no `Math.random`, no urgency wording, consent defaults off, migration additive.
  - The migration ≥150 convention guard in `__tests__/security/remediation.test.ts` now covers 151.
- **SQL:** `supabase/tests/migration_151_test.sql`. `production_security_summary.sql` now has rows 11–12 for Phase 2.

**Final results (2026-12-15, executed at finalization):**

| Check | Result |
|---|---|
| Vitest | 68 files, **1,233 passed** |
| Typecheck (`tsc --noEmit`) | 0 errors |
| Production build (`next build`) | Success, after all changes |
| SQL tests 148 / 150 / 151 (local PostgreSQL 14 copy) | all passed |
| `production_security_summary.sql` (local) | 12/12 PASS |
| ESLint on changed files | 2 errors + 8 warnings, **all pre-existing on main**: `CartContext.tsx` setState-in-effect, `products/page.tsx` `any`, `layout.tsx` unused `CLARITY_ID`, `<img>`/unused-import warnings in `ProductForm.tsx` / `EditForm.tsx` |

Not executed: browser, device or Preview testing (§P14), and any test against production other than the read-only checks in §P13.

## P11. Known limitations

- Social proof and popularity need real traffic. With `engagement_events` empty in production today, those sections will correctly stay hidden for a while after tracking is enabled.
- The Vercel cron is daily. Between runs, storefront traffic triggers the background refresh (§P5).
- The guest lists are per-browser by design. Merging is explicit, never automatic.
- **Bracelet sizing.** `products.wrist_size` is free text (migration 094).
  - The add/edit forms now offer it, optionally, for bracelets as well as oval bangles. The placeholder is "e.g. fits wrist 15–16 cm", and the product page shows it as entered.
  - It is never parsed and never used to claim a fit, and existing products are left as they are.
  - Bracelet matching uses bead diameter (`size_mm`) only.
  - Wrist-based matching would need structured numeric columns (e.g. `wrist_min_cm` / `wrist_max_cm`) in a future additive migration.
- `product_engagement_stats.active_carts` (admin table only) is the aggregate count and may briefly include a person's older guest row. The public indicator uses the live, per-person count.
- Notification categories are consent capture only. No sender exists.

## P12. Phase 3 readiness

Ready to build on:
- **`customer_settings`**
  - `birthday_locked_at` and correction requests are in place for birthday benefits. Phase 3 must key issuance on (customer, year).
  - The `notify_*` consent and frequency columns, plus `customer_jade_preferences` and `product_engagement_stats`, give targeting for new-arrival, size and price-drop alerts.
  - `saved_price_usd` and current `effectivePublicPrice` provide price-drop detection.
- **Missing before any Phase 3 email:**
  - a sender plus a suppression list from Resend bounce/complaint webhooks;
  - per-email unsubscribe links bound to `customer_settings`;
  - an admin preview → test → batch flow, mirroring Phase 1 invitations.
- **Not started:** birthday benefits, private offers, alert emails, loyalty tiers.

## P13. Production verification of migration 151 (2026-12-15)

The owner applied migration 151 and ran `migration_151_test.sql`. The test output was not shared with this review, so it is not counted as passed here.

**Read-only checks (service-role reads and public-key reads, no writes):**

| Check | Result |
|---|---|
| 8 Phase 2 tables exist and are readable by the server | ok, all 0 rows |
| Public key reading any of the 8 tables | denied (42501) |
| Public key calling `refresh_product_engagement_stats` / `record_customer_recent_view` | denied (42501) |
| `engagement_events.visitor_id` column | present |
| `engagement_events` via public key | 0 rows (RLS on, no policy; covered by summary row 3) |
| Test fixtures left behind (`@example.test` customers, `A1/A2 bangle`, `filler` products) | none: the test's rollback worked |
| Aggregation runs | none yet (tracking is off) |

**Compatibility with the deployed app (main):**
- main sends `product_view`, `cart_add`, `cart_remove`, `checkout_start` and `account_activated`; all are in the new event-type CHECK.
- main writes no `visitor_id`, and the column is nullable.
- Nothing in 151 alters an existing table's privileges.

**Confirmed by the owner (2026-12-15):** `supabase/tests/production_security_summary.sql` returned **12/12 PASS** in production, including the new rows 11 (Phase 2 tables server-only) and 12 (event types compatible).

**No additional migration is required.**

## P14. Acceptance testing (Preview)

**Preview shares the production database (owner decision, 2026-12-15).** It is made safe by the safeguards in **§P17**. Run on Preview only the items §P17.2 marks "Preview". Checkout, webhook, coupon/credit and staff-upload items are **local-only** (§P17.8): they are refused on Preview.

Check each item on desktop and on a phone (≤ 390 px wide).

**Saved Pieces**
- [ ] As a guest: heart a piece → toast "Saved to this device…"; reload → still saved; `/saved` lists it.
- [ ] Sign in with guest saves → prompt → **Add them** → appears in `/account/saved`. Repeat in another browser and choose **Not now** → account list unchanged, prompt doesn't return.
- [ ] Save on desktop → visible on phone after sign-in.
- [ ] Remove from `/account/saved` → gone on both devices.
- [ ] Sign out → hearts revert to this device's guest list only; `/account/saved` redirects to login.
- [ ] A saved piece marked sold → moves to "Unavailable Pieces" with Discover similar / Ask us to source one. An unpublished piece shows its snapshot name.
- [ ] Lower the price of a saved test piece → "Price reduced since you saved this piece: $X → $Y". Raise it → no message.

**Profile**
- [ ] Preferences: several categories and colors, known bangle size 54–55 + round, custom budget → save, reload, edit.
- [ ] Errors are shown for: min > max, a size of 120, custom budget with no numbers.
- [ ] "No preference" chips save as no preference (the completion count goes up).
- [ ] Birthday: Feb 29 saves. Remove works. (Locked-correction flow: set `birthday_locked_at` on the *test* customer in the staging DB → a change shows "request received" and creates a correction request.)
- [ ] Notifications: all off on first visit. Toggle and save. "Unsubscribe from all" turns everything off. **No email arrives; no coupon is created.**

**Engagement** (`ENGAGEMENT_TRACKING_ENABLED=true` in Preview)
- [ ] Guest Recently Viewed fills in on the home and product pages. Account Recently Viewed lists views while signed in.
- [ ] Clear history empties it.
- [ ] Turning off "Remember pieces I view" clears it and stops recording.
- [ ] `/privacy-policy` "Turn off" stops events; check the network tab: `/api/engagement` is no longer called.
- [ ] Social proof (staging DB):
  - [ ] Use 3 browsers to add the same piece to cart → the 4th browser sees "In 3 other shoppers’ carts", and a cart holder sees "In 2…".
  - [ ] Remove from one cart → the count drops on the next load.
  - [ ] Mark the piece sold/reserved → nothing shows.
- [ ] Stale stats: with no aggregation run for > 30 min (or an empty stats table), only the live cart line can appear. With fewer than 2 other carts, nothing shows.
- [ ] Production `/admin/engagement` still shows only real events.

**Discovery**
- [ ] A round 54 mm bangle → You Might Also Like is led by round bangles near 54. An oval bangle never gets round "similar size" picks.
- [ ] With preferences 54–55 round: home "Curated for You" shows truthful reasons, and the product page shows "More in Your Size". A fresh account with no data shows **New Arrivals**.
- [ ] Popular / Trending / Most Popular sort are absent while there is no data.
- [ ] A sold product page shows "Discover Similar Pieces" + Request sourcing.
- [ ] Once popular is visible, the "Most Popular" sort keeps category/color/price filters.

**Regression**
- [ ] Guest checkout and signed-in checkout (Stripe test card).
- [ ] Cart add/remove/clear.
- [ ] Rewards page.
- [ ] A coupon code.
- [ ] Store-credit code redemption.
- [ ] A reserved piece can't be bought by others.
- [ ] Admin login.
- [ ] `/add` with photo + video upload, and a bracelet with "Suitable for wrist size".
- [ ] `/edit` of an oval bangle keeps its wrist size.

## P15. Production rollout (from the current state)

Done already: migrations 146–151 applied, Phase 1 deployed with flags off, admin password changed.

1. ~~Read-only check~~: done, 12/12 PASS.
2. **Commit** the Phase 2 branch (after your authorization), open a PR, and let Vercel build the Preview.
3. **Preview** (shared database, §P17):
   - Apply migration 153.
   - Designate the two test profiles.
   - Set the Preview variables (§P17.5) and redeploy the Preview.
   - Run the Preview items of §P14.
   - Run the local-only items locally (§P17.8).
4. **Merge and deploy to production with Phase 2 off.** Leave `CUSTOMER_PHASE2_FEATURES` unset. The only visible change is the improved "You Might Also Like". Spot-check: the home page, a product page, the shop page, and checkout in beta/live mode as configured.
5. **Customer accounts (Phase 1)** must be on for the account features. Production currently has `CUSTOMER_ACCOUNTS_ENABLED` off.
   - First, run the deferred Phase 1 checks on Preview: real OTP email, sign-in, a Stripe test order linked to the customer.
   - Then set `CUSTOMER_ACCOUNTS_ENABLED=true` in production.
6. **Privacy policy:** already applied in this branch, so it is published by the step-4 deploy. Check that `/privacy-policy` shows the new text and the analytics switch.
7. **Production stage A:** set `CUSTOMER_PHASE2_FEATURES=saved_pieces,jade_preferences,birthday,notifications,recently_viewed,personalized` and redeploy.
   - Verify: a heart appears on `/products`, `/account/saved` works, `/account/preferences` saves.
8. **Tracking:** set `ENGAGEMENT_TRACKING_ENABLED=true` and redeploy.
   - Verify after a few page views: `/admin/engagement` → "Events (24 h)" > 0, and "Aggregates" shows a recent run (lazy or cron).
9. **Production stage B** (after about 1–2 weeks, once `/admin/engagement` shows "popular N/4" and "trending N/3" reached): append `,popular,trending,affinity` and redeploy.
   - Sections appear only when the thresholds are met.
10. **Production stage C:** append `,social_proof` and redeploy.
    - Verify on a piece that is in other carts.
11. **Monitor for 2 weeks:**
    - `/admin/engagement`: run failures, events/day, excluded identities.
    - Vercel → Observability: latency of `/api/products/interest` and `/api/discovery`, and function duration of the lazy runs.
    - Rollback: drop the word and redeploy (§P2).

## P15a. Production launch (completed 2026-12-22)

Phase 2 is live in production, at **stage A** of §P15.

- **Release:** `df09e04` merges `feat/customer-platform-phase2` into `main`. Its tree is identical to the validated Phase 2 head `a8632c5`.
  - Validation: 1,361 tests (151 security), typecheck clean, `next build` 98/98.
- **Fixes shipped first:** `578ab57` (contributor sessions refused on customer, order and store-credit admin APIs) and `7c4d8b2` (referral and coupon record kept on orders fully paid by store credit).
  - Read-only audit: no historical order needed correcting.
- **Migrations:** 146–154 applied. 154 lets the aggregation functions run through the API (§P17.4a).
- **Deploy sequence:**
  1. `df09e04` deployed with no Phase 2 features.
  2. Smoke test passed: home, shop and filters, product pages, sign-in, every account page, Rewards and offers, analytics control, guest and signed-in checkout pages (no order placed), admin password gate.
  3. Stage A set and production redeployed.
- **Privacy policy:** published with effective date December 22, 2026.
- **Production variables:**
  - `CUSTOMER_ACCOUNTS_ENABLED=true`, `ENGAGEMENT_TRACKING_ENABLED=true`, `CUSTOMER_INVITATIONS_ENABLED=false` (unchanged).
  - `CUSTOMER_PHASE2_FEATURES=saved_pieces,jade_preferences,birthday,notifications,recently_viewed,personalized`.
  - `ENGAGEMENT_CONFIG` unset; the default thresholds (§P7) apply.
- **Separate Preview and Production records:** `CUSTOMER_PHASE2_FEATURES` and `ENGAGEMENT_CONFIG` each have their own Preview record. Never give one record both environments: the Preview value turns on every feature with lowered thresholds.
- **Verified after activation:**
  - The six features are on: account menu, Saved Pieces, Recently Viewed, preferences, birthday, notifications, and the personalized home and product sections.
  - The other four are off: no Trending or Popular sections, no badges, no Most Popular sort, no Shoppers Also Viewed, and no interest indicators.
- **Engagement:**
  - Genuine events are recorded (238 in the 24 h before launch), with 0 test events.
  - The public stats tables were empty at launch.
  - The first public aggregation is the 04:45 UTC cron after launch. Confirm an `ok` run on `/admin/engagement`.
- **Next:** stage B (`,popular,trending,affinity`) once `/admin/engagement` shows enough real data, then stage C (`,social_proof`) once public statistics are fresh and accurate. Phase 3 has not started.

## P16. Phase 1 operational items (status 2026-12-15)

| Item | Status | Class |
|---|---|---|
| Admin password change | Done by owner | Completed |
| Partner/employee password rotation (3 accounts) | **Done by owner** (2026-12-15) | Completed. A password change through `/approved-users` also signs the person out everywhere |
| Sourcing-link rotation (2–3 links) | Not confirmed | Security follow-up, owner action. Links readable before 148 still work until rotated |
| Supabase log export | Not confirmed. The Vercel export exists in `~/Documents/bbj-incident-evidence/` | **Time-sensitive** evidence preservation (Supabase log retention is short). Not a launch blocker |
| Staff smoke test (admin login, `/add` photo+video, partner/employee login) | Not confirmed | Operational. Do it with step 4 of §P15 |
| Legacy $50 referral credit | Implemented: never auto-applied at checkout, balance intact (read-only: one balance of $50). Redeemable only via staff-issued code credit to the verified email (security-remediation §6.3) | Non-blocking: decide when the customer next buys |

## P17. Testing on the shared production database (migration 153)

**Decision (owner, 2026-12-15):** no separate Supabase project. Preview uses the production database, the existing Stripe test keys and two designated test customer profiles. This is the reusable way to test customer-platform features, Phase 3 included.

**Finding that limits scope:** 62 files read `orders`; only the sales report excludes test orders. Finalizing an order:
- upserts the customer record and its counters;
- marks pieces sold;
- writes shipments and order payments;
- writes the sourcing, credit and coupon ledgers.

Making test checkout safe in the shared database would mean changing accounting, inventory, payouts, referrals and rewards. As instructed, shared-database testing is therefore limited to the **customer-account features and read-only checks**. Financial and inventory workflows are refused on Preview and tested locally (§P17.8).

### P17.1 How a deployment is classified (`lib/test-environment.ts`)

| `VERCEL_ENV` (set by Vercel on the server) | Kind | Behaviour |
|---|---|---|
| `production` | production | Unchanged |
| `preview`, `development`, or missing on a production build | **test (restricted)** | Everything in §P17.2 |
| missing, with `next dev` / vitest | local | Unchanged (owner's machine) |

`SHARED_DB_TEST_GUARD=on` forces the restrictions. No `NEXT_PUBLIC_*` value or client input is ever trusted. The project exposes system variables (`autoExposeSystemEnvs: true`, verified 2026-12-15). **If that setting is ever turned off, production would fail closed and refuse checkout**, so keep it on.

### P17.2 What a restricted deployment allows

`middleware.ts` refuses every non-GET request except this allowlist, with 403 before any route runs. A few state-changing GETs are also refused.

| Area | Preview | Guard |
|---|---|---|
| Browsing, product pages, discovery, privacy page | ✅ | Read-only |
| Customer sign-in (OTP) | ✅ test accounts only | `request-code` / `verify-code` refuse any address whose customer records are not **all** designated. The linked record is re-checked. `getCustomerSession` returns null for a non-test customer |
| `/api/account/*` (Saved Pieces, preferences, birthday, notifications, recently viewed, addresses, profile, requests) | ✅ test accounts only | Needs a session, which only a test account can hold |
| Engagement events | ✅ recorded as test activity | `is_test = true`; read back only from the `…_test` aggregates |
| Staff sign-in / sign-out | ✅ | For read-only smoke tests. It creates a revocable `staff_sessions` row |
| Checkout (all payment routes), Stripe webhooks, `verify-admin` | ❌ | Middleware, plus an in-route guard in `/api/stripe/checkout` |
| Admin/staff mutations, `/add`, `/edit`, uploads, employee portal actions | ❌ | Middleware |
| Coupon/credit validation, subscribe, unlock-reservation | ❌ | Middleware |
| Crons, unsubscribe links, rewards verify links, revalidate | ❌ (any method) | Middleware. Vercel also runs crons only on production |

**Second layer, independent of route matching (`lib/supabase-write-guard.ts`).** On a restricted deployment the service client (`supabaseAdmin`) is wrapped. Reads are unrestricted. Writes (insert / update / upsert / delete) reach the database only for the customer-account, engagement and staff-session tables listed in `TEST_DEPLOYMENT_WRITABLE_TABLES`; RPCs only for `TEST_DEPLOYMENT_CALLABLE_FUNCTIONS` (sign-in linking, rate limit, recently viewed, the **test** aggregation, and three read-only functions); storage uploads and removals never. Anything else resolves to an error without contacting the database. This catches what middleware cannot: pages that write while rendering (campaign auto-expiry, SKU backfill on edit pages), server actions, GET side effects. No order, payment, product, inventory, credit, coupon, campaign or public-aggregate table is writable.

Also:
- Sign-in on a restricted deployment calls `customer_account_link` with `p_backfill = false`: it never attaches orders or store credits by email. It only sets the test customer's own `auth_user_id`, activation and `last_login_at` (not order counters).
- `/api/stripe/webhook` and `/api/stripe/checkout` refuse inside the route as well as in middleware.
- Staff sign-in is allowed, but every staff mutation is refused by middleware and by the write guard.

### P17.3 Test customer accounts

`customers.is_test_account` (migration 153), keyed by the permanent customer id, is the only authority. There is no hard-coded email list.

**Effect:**
- On Preview, only these accounts can sign in or receive email.
- Everywhere, their engagement is test activity: excluded from public statistics, popularity, trending, affinity and (Phase 3) customer analytics.

**No effect on:** orders, rewards, credits, balances, referral codes or any other field. Past orders keep the classification they were created with: payment mode comes from the Stripe session id Stripe assigned (`cs_live_` / `cs_test_`), never from the customer's test status. A test account can still make genuine purchases in production.

**Who can change it:**
- an admin, at `/customers-admin/[id]` → "Mark as test account": admin-only, same-origin, audited in `audit_logs`. Partners and employees can't. The badge appears on the customer list and detail pages, never on the storefront;
- or the SQL below.

The owner's two existing test profiles were checked read-only on 2026-12-15 (their ids and emails are kept out of the repository; they were given to the owner directly). One has a single historical live order (`cs_live_`, cancelled): it stays a real order, because order classification comes from the Stripe session, never from the customer's test flag. Neither profile has store credits or a linked sign-in, and the two records stay separate. Designation changes no order, counter, credit or reward.

Designation SQL (SQL editor, after migration 153). Fill in the two customer ids and emails; it changes exactly those two rows, or nothing:
```sql
BEGIN;
UPDATE public.customers
   SET is_test_account = true, test_account_changed_at = now(), test_account_changed_by = 'owner (SQL)'
 WHERE id IN ('<customer id 1>', '<customer id 2>')
   AND lower(btrim(customer_email)) IN ('<email 1>', '<email 2>');
-- Expect exactly 2. If not, run ROLLBACK instead of COMMIT.
SELECT id, customer_email, is_test_account FROM public.customers WHERE is_test_account;
COMMIT;
```
To undo: the same statement with `is_test_account = false`, or the admin button.

### P17.4 Migration 153

It is additive and changes no existing row:
- `customers.is_test_account` (+ changed-at/by);
- `engagement_events.is_test`, `cart_interest.is_test`;
- the `product_engagement_stats_test`, `product_affinity_test` and `engagement_aggregation_runs_test` tables;
- `refresh_product_engagement_stats()` replaced by migration 151's function **plus exclusion filters only** (a test proves the rest is identical);
- a new `refresh_product_engagement_stats_test()` that reads only test activity and writes only test tables.

Locally, it applies twice cleanly; `migration_151_test.sql` and `migration_153_test.sql` pass.

Apply it in the SQL editor by pasting `supabase/migration_153.sql`. Its final SELECT must return one row with every column `t`. Then rerun `supabase/tests/production_security_summary.sql`: all rows must still be PASS.

**Apply it before Phase 2 reaches production.** Without it, engagement writes fail safely (nothing is recorded) and Preview sign-in refuses everyone.

### P17.4a Migration 154

Found in Preview acceptance: every aggregation run from the app failed with 21000 "DELETE requires a WHERE clause" (visible as `failed` rows in `engagement_aggregation_runs_test`). Supabase's `pg_safeupdate` refuses a bare `DELETE FROM t;` on API connections, and both aggregation functions cleared the affinity table that way, so no popularity, trending, affinity or social-proof statistics were ever written, public or test. The SQL editor does not load `pg_safeupdate`, which hid it.

Migration 154 replaces both functions with migration 153's bodies, changing only that statement to `DELETE ... WHERE true` (a test proves the rest is identical). It changes no row.

Apply it in the SQL editor by pasting `supabase/migration_154.sql`. Its final SELECT must return one row with every column `t`. **Apply it before Phase 2 reaches production**, and before testing social proof, popular, trending or affinity on Preview.

### P17.5 Preview environment variables

Unchanged and shared: the Supabase URL and keys, `CUSTOMER_AUTH_SECRET`, `RESEND_*`, `CUSTOMER_INVITATIONS_ENABLED=false`.

Checked 2026-12-15 by key prefix only (values never displayed):
- `STRIPE_SECRET_KEY` = `sk_test_…`
- `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` = `pk_test_…`

Preview now uses these whatever `NEXT_PUBLIC_CHECKOUT_MODE` says, and disables Stripe if that key were ever live.

To change (Vercel → Settings → Environment Variables):
1. `CUSTOMER_ACCOUNTS_ENABLED` and `ENGAGEMENT_TRACKING_ENABLED` are each one variable for "Preview, Production" (value `false`). Edit each so it is **Production only, value unchanged**. Then add a Preview value `true` (optionally limited to the branch).
2. Add, Preview only:
   - `CUSTOMER_PHASE2_FEATURES=saved_pieces,jade_preferences,birthday,notifications,recently_viewed,personalized,social_proof,popular,trending,affinity`
   - `ENGAGEMENT_CONFIG={"cart_min_display":1,"views_min_generic_display":2,"views_min_count_display":2,"saves_min_display":2,"popular_min_identities":2,"popular_min_score":2,"popular_min_products":1,"trending_min_identities":2,"trending_min_score":2,"trending_min_products":1,"affinity_min_coviewers":2,"affinity_min_display":1,"refresh_interval_minutes":2}`. Lower thresholds, so two testers can see social proof and rankings. They apply only to test aggregates.
3. Optional, Preview only:
   - `NEXT_PUBLIC_CHECKOUT_MODE=beta`, so the storefront honestly says checkout is off.
   - `NEXT_PUBLIC_SITE_URL=<the branch's Preview URL>`. This requires splitting that all-environment variable the same way.
   - `TEST_EMAIL_RECIPIENTS=<comma list>`, only if a staff inbox should also get Preview mail.
4. Redeploy the Preview.

Not needed: a Preview webhook endpoint or secret (webhooks are refused on Preview), a new `CUSTOMER_AUTH_SECRET`, or any paid service.

### P17.6 Isolation summary

- **Payments:** Preview cannot reach live Stripe (key-prefix check). It cannot create checkouts at all, and refuses webhooks.
- **Webhooks, all deployments:** a valid signature is required except under local `next dev` (no `VERCEL_ENV` and `NODE_ENV` development/test; every Vercel deployment sets `VERCEL_ENV`, and a deployed build has `NODE_ENV=production`, so the exception cannot activate there). A missing secret or invalid signature returns 400. Redeliveries stay idempotent (`stripe_webhook_events`).
  - The unsigned path existed before this change only when `NEXT_PUBLIC_CHECKOUT_MODE` was not `live`. Production runs in live mode (every recent order has a `cs_live_` session), where signatures were already required, so production was not exposed and no separate hotfix is needed. The fix ships with Phase 2. Before the handlers run, `rejectCrossModeEvent` rejects an event whose `livemode` differs from the deployment's, or that refers to an order of the other mode. Orders with no session count as real. Each rejection is written to `audit_logs` as `stripe_webhook_rejected_cross_mode`.
- **Financial reports:** no test order can be created from Preview. The sales report keeps excluding `cs_test_` orders. Production has **0** `cs_test_` orders (read-only, 2026-12-15).
- **Engagement:**
  - Public aggregates exclude `is_test` events and carts, and test accounts' events and saves.
  - Preview writes only test activity and reads only the `…_test` tables. Its cache keys carry the scope, so test results never reach a public cache.
  - `/admin/engagement` on Preview is labelled "Test deployment: test activity only".
- **Email:** every Resend client comes from `lib/email/guarded-resend.ts`. On Preview it drops all recipients except designated test accounts and `TEST_EMAIL_RECIPIENTS`, and refuses broadcasts. OTP mail (Supabase Auth) is gated in `request-code`.
- **Analytics:** Preview loads no Google Analytics, Vercel Analytics or Speed Insights, and shows a "Test deployment" notice.

### P17.7 Phase 3 rule

Every new analytics, AI or marketing reader must:
- exclude `customers.is_test_account` and `is_test` activity by default;
- read aggregates through `engagementTables()`;
- send email only through `createResend()`.

`__tests__/security/shared-db-testing.test.ts` enforces the last two.

### P17.8 Local-only tests (refused on Preview)

These need a database that is not production:
- guest and signed-in checkout;
- Stripe test webhooks;
- coupons, store credit and referral redemption;
- reservation purchase;
- `/add`, `/edit` and media uploads;
- cron jobs.

Free option: a local Supabase stack. Docker is installed.
1. `npx supabase init && npx supabase start`.
2. Load the schema only: `supabase db dump --schema-only --db-url <production connection string>`. The dump only reads production.
3. Run `next dev` with the local Supabase URL and keys plus the existing Stripe test keys.
4. Run `stripe listen --forward-to localhost:3000/api/stripe/webhook`.

Never point `next dev` at production while testing these flows.

## P18. Sign-in experience, default avatars and profile customization (migrations 156–157)

> Numbering: written as migrations 155 and 156, renumbered to 156 and 157 at the merge because main had meanwhile taken 155 (custom sourcing authorization hold). Same SQL; both already applied, and both are safe to run again.

Branches `feat/customer-auth-ux` and `feat/customer-profile-customization` (built on it). Not merged into `main` at the time of writing.

### P18.1 Sign-in (`app/login/LoginClient.tsx`)

- After a verified code: a brief success state (checkmark draws in; ~1.1 s, 0.8 s and static for `prefers-reduced-motion`). "You're signed in!" / "Welcome back to your jade journey ♡", or "Welcome to BingBing Jade!" / "Welcome to your personal jade journey ♡" when `verify-code` reports `firstVisit` (first activation). Then the existing redirect: `?next=`, checkout and protected-page flows are unchanged.
- The navbar switches to the signed-in avatar as soon as the response sets the cookies (`bbj:auth-change` window event), before navigation.
- Code step: full-code paste (digits are pulled from "123 456" or "Code: 123456"), `autocomplete="one-time-code"`, numeric keyboard; spinner while verifying; a wrong code turns the field red and keeps focus in it; an expired code offers "Send a new code" in the alert. A "Can't find your email?" reminder (spam, junk, promotions) sits by the resend row. Cooldowns and rate limits are unchanged. The OTP email template is unchanged.

### P18.2 Default avatars

- A person silhouette on one of eight muted jade tones (`lib/customer-platform/avatar.ts`, `app/components/JadeAvatar.tsx`, local SVG). Never derived from a name or email.
- The colour is the customer's chosen one (`customers.avatar_color`), else FNV-1a of the customer id mod 8: the same on every session and device, with no write needed for existing customers.
- Shown in the desktop navbar (opens the account menu), the menu header, the mobile top bar (opens the menu), the mobile menu and the account dashboard. Visitors keep the generic icon.
- `bbj_avatar` (non-httpOnly, 30 days, cleared on sign-out) carries the index to the navbar. It is set at sign-in, by `GET /api/customer-auth/avatar` for older sessions, and by `PATCH /api/account/identity`. **Display only, never authorization.**
- Account menu greeting: "Hi <first name>," (else "Hi there,"), the private `@username` if set, "Glad you're back ♡". The name and username come from `GET /api/customer-auth/avatar` once per tab (sessionStorage `bbj_greeting`); sign-in, sign-out and saving the profile or identity clear it.

### P18.3 Optional profile prompt

On the dashboard, "Make it yours ♡" links to Account Settings when the customer has no first or last name and no username. Dismissing sets `bbj_profile_prompt_dismissed` (cookie, Path=/account, one year), read server-side; no database write.

### P18.4 Username and avatar colour (migration 156)

- `customers.username`: private @handle, lowercase, 3–20 of `a–z 0–9 . _`, starting and ending with a letter or digit, no `..`/`__`; unique (`customers_username_unique`, NULLs excluded). Reserved names (admin, bingbingjade, support, …) are refused by the app.
- `customers.avatar_color`: one of `jade, sage, rose, champagne, lavender, teal, honey, celadon`; NULL means id-derived.
- Written only by `PATCH /api/account/identity` (service role; only these two columns; same-origin + verified session; 30 changes/hour per account; taken → 409). Allowed on Preview for test accounts (`/api/account` is in the test-deployment allowlist).
- The username is **private**: shown only to the customer (menu, dashboard, Account Settings), never on reviews or elsewhere. Making it public later would need a moderation filter.
- Read through `getCustomerIdentity()` (`lib/customer-platform/identity-server.ts`), outside `getCustomerSession`'s select, so a missing column fails soft. The Account Settings card is hidden until the columns exist.

**Migration 156 (filed as `migration_155` until the merge) was applied in production on 2026-12-22** (owner, SQL editor). It adds the two columns, their checks and the unique index, and changed no existing row: afterwards no customer had a username or colour.

### P18.5 Verification (2026-12-22)

Local `next dev` with `SHARED_DB_TEST_GUARD=on` (Preview rules: only designated test accounts), opened on 127.0.0.1 so no other local session was involved.

- Unit and route tests: 1,402 passing; typecheck clean. Production build verified on `feat/customer-auth-ux`.
- A non-test address was refused at `request-code` before any email.
- Real sign-in with test account `d5b9aab7…` from a protected page (`/account/orders`); the owner entered the code. Success state, immediate navbar avatar and redirect confirmed by the owner.
- Dashboard and navbar showed the id-derived colour (jade green) before any choice.
- Saved dusty rose and `Tam.Test` from Account Settings: stored as `tam.test` / `rose`, no other column changed; navbar, menu ("Hi Tam," / "@tam.test") and dashboard updated without a reload and after a full reload.
- Sent directly to the endpoint and refused (400), nothing written: a username with a space, `BingBingJade`, a hex colour, and an attempt to change `customer_email`.
- Database: a duplicate username on the second test account was refused (`23505`, unique index) and a malformed one by the check (`23514`); that account is unchanged.

Not yet verified: the first-activation wording with a real new account, sign-out clearing `bbj_avatar` in a browser, light/dark and mobile on a real phone, and a Preview or production deployment. Test account `d5b9aab7…` keeps `@tam.test` and the rose colour.

### P18.6 Portrait avatars (migration 157)

- Six illustrated portraits a customer can choose (`PORTRAIT_AVATARS` in `lib/customer-platform/avatar.ts`): `public/avatars/<key>.webp` (256px, cropped round the face, 8–14 KB) for every avatar spot, and `public/avatars/full/<key>.webp` (512px, uncropped, 20–28 KB) for the large preview in Account Settings. Made from the owner's 1254px PNG originals, which are not in the repository. Portraits are never assigned automatically.
- `customers.avatar_image` (migration_157): portrait key, NULL = colour avatar. The check allows any short lowercase key so adding a portrait needs only the image files and one line of code; the API accepts only shipped keys, and an unknown stored key falls back to the colour.
- Precedence: chosen portrait, else chosen colour, else id-derived colour. Choosing a colour in settings clears the portrait; choosing a portrait keeps the stored colour.
- Avatars are named by a stable key (colour or portrait) everywhere, including `bbj_avatar`. The navbar refetches when that cookie is missing or holds an unknown value, even if the greeting is cached.
- `getCustomerIdentity()` degrades by migration: without 157 it reads username and colour and hides the portraits; without 156 it hides the whole card.

**Migration 157 (filed as `migration_156` until the merge) was applied in production on 2026-12-22** (owner). It changed no existing row.

Verified the same day (local, Preview rules, test account `d5b9aab7…`): portrait choices appear only after the migration; choosing and saving "Red hair" from the settings UI stored `avatar_image = redhair` and switched the navbar immediately; after a full reload the portrait showed in the navbar, the menu and the dashboard; the full portrait preview shows on desktop (right of the choices) and phone width (below them). Sent directly to the endpoint: an unknown key (`../../secret`) was refused; choosing a colour cleared the portrait; choosing the portrait again kept the colour; a username-only save kept the portrait. Test account left with `@tam.test`, colour `lavender`, portrait `redhair`; it is the only customer with a portrait.


## P19. Birthday reward protection (Phase 2.1, migration 158)

**What it is.** An automatic, once-a-year birthday coupon. Its terms are configurable (migration 159, below); the defaults are **$20 off merchandise of $100 or more, single use, valid 30 days**, issued 7 days before the birthday by the existing daily coupon job (`/api/cron/send-scheduled-coupons`, no new cron). It appears in Rewards & Offers; it is emailed only if the customer opted in to *Birthday surprises*. Off until both `birthday` and `birthday_rewards` are in `CUSTOMER_PHASE2_FEATURES`.

**Rules** (`lib/customer-platform/birthday-rewards.ts`, enforced again in SQL):

| Rule | Detail |
|---|---|
| Timezone | America/Los_Angeles calendar days throughout |
| Correction window | 24 h from the **first** save (`birthday_first_provided_at`); edits never extend it |
| Lock | after the window, or immediately once any birthday reward exists; customers can never remove a birthday; only an admin can change a locked one |
| 10-day notice | the birthday as it stands (`birthday_updated_at`) must be saved ≥ 10 calendar days before the occurrence; exactly 10 qualifies; a correction restarts the count; no account-age rule |
| Once per year | `customer_birthday_rewards`: UNIQUE (customer_id, reward_year) and UNIQUE (email_hash, reward_year); kept whatever happens to the coupon; reward year = the occurrence's year (a Jan 3 birthday issued Dec 27 is next year's) |
| Leap day | Feb 29 is celebrated Feb 28 in non-leap years (notice and issuance follow that date) |
| Grandfathered | a birthday with no registration date (pre-tracking) is exempt from the 10-day rule and locked |
| Admin | correct / lock / suspend / restore / waive the 10-day rule for one year / issue now — all with a reason, audited with the admin session, previous and new values |

**Atomicity.** `customer_save_birthday`, `admin_birthday_action` and `issue_birthday_reward` each take a row lock on the customer's settings. Issuance re-checks the birthday snapshot the app judged (`stale` if it changed), suspension, account status and both uniqueness keys, then inserts the coupon and the ledger row in one transaction. Retries and concurrent runs return `exists` (tested with 8 parallel calls locally: 1 issued). Emails go through `sendCouponEmail` (send lock; never changes `ends_at`); a failed email is retried on the next run until the birthday. Birthday coupons get no 30/60-day reminders.

**Identity.** Since migration 159, a keyed fingerprint (below). The ledger holds no raw email. An email change, or deleting and recreating an account with the same email, does not reopen that year. Shared addresses, households and payment methods are not considered.

**Retention.** The retention job deletes ledger rows for reward years more than two years back; deleting a customer or coupon keeps the ledger row (FKs `ON DELETE SET NULL`).

**Tests.** `__tests__/customer-platform/birthday-rewards.test.ts` (rules, routes, settings, Preview isolation, migration shape), `__tests__/customer-platform/birthday-job.test.ts` (paging, retries, recovery), `supabase/tests/migration_158_test.sql` and `supabase/tests/migration_159_test.sql` (run against a local database only).

### P19.1 Migration 159: configurable terms, keyed identities, bounded job

Applied after 158 (158 was applied to production manually on 2026-12-23 and is never edited). Additive and idempotent; the deployed app keeps working before and after it, because it never calls the issuance function this migration replaces.

**Settings.** `birthday_reward_settings` is a single row (service role can read it; changes go through `admin_update_birthday_reward_settings`, which requires a reason and writes `audit_logs` action `admin.birthday_reward_settings` with the previous and new values). Edited in **Coupons → Birthday reward**.

| Setting | Default | Allowed |
|---|---|---|
| Discount | fixed $20 | fixed $0.01–$1,000 (never more than the minimum) or percent 1–100 |
| Minimum merchandise | $100 | none, or up to $100,000 |
| Issued before the birthday | 7 days | 1–8 days |
| Valid | 30 days | 1–365 days, and at least one day longer than the lead |

Always single use, this customer only, and not combinable: the store accepts one discount per order, and discounts and minimums are computed on the item subtotal, so tax, shipping and insurance are never discounted. The coupon system has no category or fulfilment scoping, so none is offered. The lead is capped at 8 days so the latest qualifying save (10 days ahead) and its 24-hour correction window are settled before the first issuance day. The 10-day rule and once per year are not configurable.

**Never retroactive.** Issuance reads the settings at that moment and copies them onto the new coupon; each ledger row also keeps a `terms` snapshot. Changing the settings never alters a coupon already issued.

**Keyed fingerprint.** `email_hash` is now HMAC-SHA256 of the trimmed, lower-cased email, with a random 32-byte key generated inside the database (`birthday_private.identity_key`; the `birthday_private` schema is not readable by anon, authenticated or service_role). A copied ledger can't be matched against a list of emails. Losing the key would only reopen the once-per-year guard for past years. `customer_birthday_reward_identities` ties each reward to every fingerprint of that customer: the email at issuance, every address in `customer_emails`, and any address the account later changes to (triggers on `customers.customer_email` and `customer_emails`). A link that fails never blocks the email change: it is recorded in `audit_logs` (action `birthday_identity.link_failed`, customer id and SQLSTATE only, no address), and `reconcile_birthday_reward_identities()`, run at the start of every daily job, re-links every rewarded customer's current addresses. Issuance refuses (`email_used`) when any of the customer's addresses already holds that year's reward. That covers: email A → reward → change to B → close account → new account with B or with A.

**Key backup and exposure.** The key is an ordinary row in the database, so every full backup or point-in-time restore of the database carries it, together with the fingerprints it protects. A logical dump limited to `public` would leave it out: include schema `birthday_private` in any such dump. If the key were ever lost and migration 159 re-run, a new key would be generated, earlier fingerprints would stop matching, and only the email-based guard for past reward years would reopen (the one-per-customer-per-year key is unaffected). The key is never selected by the application, returned by the API (the schema is not exposed and no API role has a grant), placed in statement text (it is generated by `gen_random_uuid()` inside the INSERT) or included in any error or log message.

**Bounded job.** The daily run pages through birthday settings by customer id (keyset, 500 per page, deterministic order, no row limit), handles each customer separately (one failure is counted and doesn't stop the run), and stops at a time budget (250 s of the route's 300 s) with `incomplete: true`; the next run resumes. Issuance is idempotent, so retries and missed days (any day from the lead up to the birthday) never create a duplicate. Unsent birthday emails are retried on every run, up to 30 days after the birthday. **Catch-up:** if every run in a birthday's issue window was missed or failed, the coupon is issued on the next run, up to 30 days after the birthday (the same limit as the admin's late "Issue now"), with actor `cron:birthday-rewards:catch-up`. Catch-up only covers birthdays whose issue window opened after the job's first recorded run, so switching `birthday_rewards` on never back-fills earlier birthdays; switching it off and on again does catch up eligible birthdays from the last 30 days. Every run writes one `audit_logs` row (action `birthday_reward.job_run`) with its counts; failures also go to the server log.

**Percentage rewards.** Supported end to end: settings, coupon, checkout (computed on the item subtotal, after the minimum check), email and Rewards & Offers labels. There is no cap on the amount a percentage can take off one order, so a percentage on a high-value piece can exceed the fixed default.
