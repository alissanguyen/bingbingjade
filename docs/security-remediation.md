# Security remediation — production website (December 2026)

Owner: BingBing Jade. Branch: `feat/customer-accounts-phase1`. Last updated: 2026-12-15.

This document is the single source of truth for the December 2026 security work. It is meant for the business owner and for any security or legal professional reviewing the incident. It contains no secrets, password hashes, tokens, coupon codes or customer personal data. Every count below comes from read-only, aggregate queries.

Status vocabulary used throughout:

| Term | Meaning |
|---|---|
| **Implemented locally** | Code or SQL written in this repository, not deployed |
| **Tested locally** | Automated tests and/or a local Postgres run passed |
| **Applied to production** | SQL migration executed on the production database |
| **Deployed to production** | Application code live on the production site |
| **Verified in production** | Confirmed against production with read-only checks |
| **Awaiting manual action** | Requires the owner (dashboard, credentials, decisions) |

---

## 1. Current production status (2026-12-15)

| Item | Status |
|---|---|
| Migrations 146, 147 (customer platform Phase 1 schema) | Applied to production (2026-12-14) |
| Migration 148 (lock internal tables, privileged functions, review fields) | **Applied to production** and **verified** (summary checks 1–7) |
| Migration 149 (`site_banners` RLS) | **Applied to production** and **verified** (summary check 3 PASS, banner still shows) |
| Production verification SQL (`production_security_summary.sql`) | Executed by owner; all rows PASS except row 8 (storage), which is fixed by migration 150 |
| Administrator password | **Changed by owner** (exact time not recorded here) |
| Environment variables (incl. `CUSTOMER_AUTH_SECRET`) | Updated by owner; values not visible to this review |
| Deployed application | **Security hotfix + Phase 1 (flags off) deployed to production** 2026-12-15 (merge `e739ea3`). Verified read-only: storefront 200, staff pages require the new session, legacy cookies rejected, `verify-admin` 404, `/login` 404, `/account` → home, engagement 204 |
| Migration 150 (staff sessions, storage policies, deny-by-default) | **Applied to production** (2026-12-15) and **verified** (summary 10/10 PASS) |
| Feature flags (Production) | Owner confirmed accounts, invitations and engagement are **off** |
| Partner/employee passwords | **Rotated by owner** (2026-12-15) |
| Remaining owner actions | Staff smoke test, sourcing link rotation, Supabase log export (§13 steps 6–9) |

---

## 2. Timeline (facts only)

| When | What |
|---|---|
| March 2026 onwards | Internal tables are created without RLS over time. With Supabase's default grants, they are readable through the public (anon) API key. The exact start of exposure varies per table and is not recorded. |
| 2026-03 | Legacy public storage buckets `product-images` / `product-videos` are created with "anyone may upload" policies (migration 002). |
| 2026-12-14 | Migrations 146 and 147 applied (Phase 1). |
| 2026-12-15 | The Phase 1 security review finds 14 publicly readable internal tables, an anon-executable credit function, exposed internal review fields and public storage uploads. |
| 2026-12-15 | Owner applies migration 148 and runs the verification SQL (148 PASS; `site_banners` FAIL). |
| 2026-12-15 | Owner applies migration 149; the summary is re-run and is all PASS except the known storage item. |
| 2026-12-15 | Owner changes the administrator password. |
| 2026-12-15 | Read-only incident investigation (§7). Remaining remediation implemented on this branch (§4–6). |

---

## 3. Compatibility of the deployed application with migrations 148/149

**Verified (read-only).**

- In the deployed `main` code, the browser (anon key) touches only `products`, `product_options` and `campaign_events`, and calls no RPC. 148/149 did not change these tables.
- Every other workflow uses the server's service-role client, which bypasses RLS and keeps EXECUTE on the locked functions (summary check 6 PASS). That covers checkout, coupons, referral credit, store credits, subscriptions, sourcing, private checkout links, reviews, admin, partners, employees, inventory, fulfilment and shipping.
- Live GET checks returned 200 for `/`, `/products`, `/api/banner`, `/api/search` and `/contact`.
- **No compatibility fix was required.** No permission was restored.

---

## 4. Vulnerabilities and remediation status

Severity is the practical impact for this business.

### 4.1 Previously identified (Phase 1 review)

| # | Vulnerability | Severity | Status |
|---|---|---|---|
| V1 | 14 internal tables readable via the public API key, among them `approved_users` (staff password hashes), `email_subscribers`, `coupon_campaigns`, `coupon_redemptions`, `referrals`, `shipments*`, `sourcing_*`, `store_credit_ledger` and `token_requests` | Critical | Fixed by 148. Applied and verified in production |
| V2 | `adjust_store_credit_balance` (and other SECURITY DEFINER functions) executable by anon | Critical | Fixed by 148. Applied and verified |
| V3 | `reviews.order_id` / `customer_id` publicly readable | Medium | Fixed by 148. Applied and verified |
| V4 | `site_banners` readable and **writable** by anon | High | Fixed by 149. Applied and verified |
| V5 | Admin cookie `admin_session` contains the raw admin password; partner cookies are signed with the admin password | Critical | Fixed in code (staff sessions, §5). **Deployed** 2026-12-15 (`e739ea3`) |
| V6 | Legacy referral credit is auto-applied to any checkout that types the owner's email | High | Fixed in code (§6). **Deployed** 2026-12-15 (`e739ea3`) |
| V7 | Public storage policies let anyone upload to `product-images` / `product-videos` | Medium | Fixed by migration 150. **Not applied** |

### 4.2 Additional vulnerabilities found in this remediation

| # | Vulnerability | Severity | Status |
|---|---|---|---|
| A1 | **Legacy referral credit is never deducted** when it is used: `commitDiscount` returns without touching `customers.store_credit_balance`, so the same balance could be spent on every order. Production: 0 orders have ever used it. | High | Fixed in code (auto-apply removed). **Deployed** 2026-12-15 (`e739ea3`) |
| A2 | `/api/stripe/verify-admin` checks the admin password with no rate limit in every checkout mode, making it an online brute-force endpoint | High | Fixed in code (404 in live mode; rate limited otherwise). **Deployed** 2026-12-15 (`e739ea3`) |
| A3 | No login rate limiting for admin or partner/employee logins; non-constant-time password comparisons | High | Fixed in code. **Deployed** 2026-12-15 (`e739ea3`) |
| A4 | Changing a staff password via the admin page does **not** sign out that person's existing sessions (`session_version` was bumped only by "revoke sessions" or suspension) | High | Fixed in code. **Deployed** 2026-12-15 (`e739ea3`) |
| A5 | Staff password hashes would be written into `audit_logs.new_value` whenever an admin changes a password. Production: 0 such rows. | Medium | Fixed in code (redacted). **Deployed** 2026-12-15 (`e739ea3`) |
| A6 | Customer-specific codes bypass ownership when there is no checkout email (Stripe-hosted checkout validates before the email is typed). This affects personal coupons, welcome codes and referral first-order checks. Personal coupons are never checked against their owner's email at all. | Medium | Fixed in code (§6). **Deployed** 2026-12-15 (`e739ea3`) |
| A7 | `/orders/BBJ-####` shows the customer's first name, items, prices and carrier tracking numbers to anyone, and order numbers are sequential | Medium | Fixed in code (view key, §6.4). **Deployed** 2026-12-15 (`e739ea3`) |
| A8 | Admin login `redirectTo` accepts absolute URLs (open redirect after login) | Low | Fixed in code. **Deployed** 2026-12-15 (`e739ea3`) |
| A9 | Staff password hashing used PBKDF2-SHA256 with 100,000 iterations | Low | Raised to 600,000; legacy hashes upgrade on next login. **Deployed** 2026-12-15 (`e739ea3`) |
| A10 | Newly created tables and functions are automatically granted to anon and authenticated (Supabase default privileges): the root cause of V1, V2 and V4 | High (systemic) | Fixed by migration 150 (deny-by-default) and a CI guard (§9). **Not applied** |
| A11 | `product-images` / `product-videos` can be **listed** by anyone (37 and 6 legacy files from March 2026). Product-cost receipts and expense invoices live in the public `jade-images` bucket. That bucket is not listable, and its paths are unguessable, but anyone holding a URL can open a receipt. | Low | Listing: accepted, public product media only. Receipts: **recommended** move to a private bucket (§12). |

### 4.3 Remaining known risks (not fixed in this change)

- **Bearer codes.** Codes that were readable before 148 are still valid until rotated (§8): 9 live personal coupons, 14 unredeemed welcome codes and 2–3 sourcing links.
- **Beta checkout mode.** `x-admin-password` header checks in beta mode (`NEXT_PUBLIC_CHECKOUT_MODE` ≠ `live`) are constant-time but not rate limited. Never run beta mode against production data.
- **Admin identity.** There is a single shared admin password: no per-person admin identity and no MFA (§5.4).
- **Products policy.** The pre-existing `USING (true)` products policy is unchanged. Column privileges from 143 protect the sensitive columns.
- **Receipts.** Accounting receipts are stored in a public bucket (A11).

---

## 5. Staff authentication (V5, A2–A4, A8, A9)

### 5.1 Architecture

- **Cookie.** `__Host-bbj_staff_session` in production (`bbj_staff_session` in development). It holds 32 random bytes (base64url). Attributes: httpOnly, Secure (production), **SameSite=Strict**, Path=/, 7-day absolute lifetime.
- **Server-side record.** `public.staff_sessions` (migration 150) stores only the **sha256** of the token, plus: type (`admin` / `approved`), user, credential version, coarse user agent, created, last seen, expiry, revoked at and revoke reason. RLS is on; access is service-role only.
- **Verification on every request.** Middleware checks the record on protected paths, and so does `getSessionUser()` on every staff page and API. The checks:
  - not revoked
  - not expired
  - idle for less than 48 hours
  - for partners and employees: `is_active` is true, `session_version` matches the one stored at login, and the role comes from the database
  - for the admin: the stored credential version must equal HMAC(server secret, current `ADMIN_PASSWORD`). Changing the admin password therefore invalidates every admin session. The password, and any unkeyed hash of it, is never stored.
- **Legacy cookies.** `admin_session` and `approved_session` are **ignored everywhere** and cleared on login and logout. After deployment every staff member must sign in once more.
- **Login.**
  - DB-backed rate limits: 10 attempts per 15 minutes per IP, and 8 per 15 minutes per account (HMAC-keyed, shared limiter from migration 146). The limiter fails closed.
  - Constant-time comparisons, and the same PBKDF2 work whether or not the email exists.
  - Same-origin required (the server action has Next's built-in origin check; the API route uses `isSameOrigin`).
  - Session fixation: any presented session is revoked and a fresh token issued.
  - Safe relative redirects only.
- **CSRF.** SameSite=Strict on the staff cookie, plus explicit same-origin checks on the login, logout and session-management APIs.
- **Logout** revokes the server record, not just the cookie.
- **Separation from customers.** Customer sessions use a different table (`customer_sessions`) and cookie, and can never satisfy a staff check (tested).
- **Logs.** No passwords, tokens or hashes are logged. Login events are written to `audit_logs` with the session id only.
- **Password hashing.** PBKDF2-SHA256 with 600,000 iterations and a 16-byte salt, in the versioned format `pbkdf2_sha256$600000$salt$hash`. Legacy `salt:hash` values (100k) still verify and are re-hashed on the next successful login.

### 5.2 Revocation procedures (after deployment and migration 150)

| Goal | Where | Effect |
|---|---|---|
| Sign out one session | `/approved-users` → *Active staff sign-ins* → **Sign out** | That session is revoked |
| Sign out one person everywhere | Same panel → **Sign out everywhere**, or the existing "Revoke sessions" action | Revokes rows and bumps `session_version` |
| Sign out all staff | **Sign out all other sessions** | Revokes every staff session except the admin's current one |
| Revoke all admin sessions | Change `ADMIN_PASSWORD` in Vercel and redeploy | Every admin session is invalid immediately |
| Password change | `/approved-users` → set new password | Always signs the person out everywhere (A4 fix) |
| Restrict an account | Deactivate, suspend or terminate | Existing sessions stop working on the next request |

### 5.3 Partner and employee accounts (3 accounts)

Read-only facts:

- 1 partner account (created 2026-03) and 2 catalog-contributor accounts (created 2026-08). All are active.
- `session_version` = 0 for all three.
- `updated_at` equals the creation month, so no password has been changed since the hashes became readable.

Conclusions:

- **Password rotation is still required for all three**, because their PBKDF2 hashes were publicly readable before 148. Hashes can be attacked offline; this matters most for short or reused passwords. Ask each person to stop reusing the old password elsewhere.
- **Existing sessions are already invalid**: the old partner/employee cookies were signed with the old admin password, which has been changed. After this deployment they are rejected outright. Rotation must still happen after deployment, so that the new passwords are hashed at 600k and sign the person out automatically.
- The administrator password does **not** need another rotation.

### 5.4 Administrator MFA (recommendation, not implemented)

1. **Short term.** Use a long random admin password (≥ 20 characters, stored in a password manager) and enable Vercel/Supabase dashboard MFA for the owner accounts that can read `ADMIN_PASSWORD`.
2. **Recommended next step.** Add TOTP (RFC 6238) as a second factor for the admin login only:
   - store an encrypted TOTP secret in a service-role-only table, using the existing AES-GCM helper pattern from `lib/tax-id.ts`
   - require a 6-digit code after the password
   - keep 10 hashed recovery codes
   - this fits the new staff-session architecture without other changes
3. **Longer term.** Give the administrator a named account in `approved_users` with an `admin` role, so actions are attributable per person, then retire the shared `ADMIN_PASSWORD`.

---

## 6. Credits, coupons and customer-specific benefits

### 6.1 Ownership model after this change

| Benefit | Before | After |
|---|---|---|
| Legacy referral credit (`customers.store_credit_balance`) | Auto-applied when the checkout email matches; **never deducted** | **Not applied at checkout.** Balance untouched. Redeemed only by staff (§6.3) |
| Code-based store credit (`store_credits`) | Code + checkout email must match; atomic `reserve_store_credit` / `restore_store_credit`; idempotent on webhook retries | Unchanged (already correct). Codes were not in the exposed tables |
| Personal coupon (`coupon_campaigns.customer_email` set) | Bearer code; any email | Checkout email must equal the issued email, **or** the verified signed-in customer must own it (`customer_id`, which survives approved email changes). Requires an email. |
| Welcome code (`email_subscribers`) | Bound to email only when an email was present | Always requires the subscriber's email |
| Email-only welcome discount (legacy subscribers without a code) | Auto-applied by typed email | Disabled. 0 such unredeemed subscribers existed, so there is no customer impact |
| Referral code | First-order and self-referral checks skipped without an email | Requires an email |
| General promotional campaigns | Existing rules | Unchanged |

Unchanged:

- Issuance dates, expiry dates, redemption history, usage limits and amounts.
- `redeem_coupon_campaign` (row lock, limits) and `reserve_store_credit` (row lock, idempotent).
- The Stripe authorization, capture and refund flow.
- Guest checkout. No registration is required.

### 6.2 Why the legacy credit is disabled rather than moved to account-verified redemption

The legacy path has no reservation and no deduction (A1). Making it safe would require a new reservation, deduction and restoration flow for a single balance. The existing code-based store credit already has that flow: atomic, idempotent, refunds restore it, and it is bound to email + code. Customer accounts are also not enabled in production. Disabling auto-apply removes the double-spend and email-impersonation risk immediately, without touching the balance.

### 6.3 Preserving the $50 balance (1 customer) — manual decision

Facts (read-only):

- 1 customer holds $50.00, from a single `referral_reward` ledger entry (July 2026).
- 0 orders have ever used legacy credit (`orders.discount_source = 'store_credit'`).

The balance stays as it is. Options for the owner (nothing has been changed):

1. **Recommended.** When the customer next buys, an admin issues a $50 code-based store credit to them via **Store Credits → Issue**. It is delivered to their email and works with the existing secure flow. The admin then records the conversion with a manual `reversal` entry in the legacy ledger. Both steps are visible in the history.
2. Leave the balance and honour it manually on request.

### 6.4 Order page privacy (A7)

- `/orders/BBJ-####` without a key shows status, items and totals only. The customer's first name, carrier tracking numbers and tracking links are hidden.
- **What unlocks full details:**
  - the key `?k=…` (HMAC of the order number, computed with the server secret; no schema change), now included in every order email and the checkout success link
  - a staff session
  - confirming the order's email in a small form (`/api/orders/[n]/view-access`), which is rate limited per IP and per order with a generic error. Links in emails sent before deployment therefore keep working.
- Rotating `CUSTOMER_AUTH_SECRET` invalidates all keys. Customers can still use the email form.

---

## 7. Incident investigation (read-only)

**Method.**

- Aggregate SELECT queries with the service-role key.
- Anon-key permission probes, which are reads only.
- Status-code-only GETs against the live site.

No production data was modified. No sensitive values were extracted into this report.

### 7.1 Findings

| Area | Finding | Classification |
|---|---|---|
| Exposed tables (V1) | Readable before 148: `approved_users` 3 rows incl. password hashes; `email_subscribers` 250 (emails, welcome codes, unsubscribe tokens); `coupon_campaigns` 42 (codes and recipient emails); `coupon_redemptions` 8; `referrals` 1; `shipments` 177 / `shipment_items` 171 / `shipment_events` 992 (tracking numbers, destination country; no street addresses); `sourcing_requests` 3 (names, emails, private link tokens); `sourcing_attempts` / `_options` / `sourcing_credit_ledger` 2 each; `store_credit_ledger` 1; `token_requests` 1 | **Confirmed vulnerability.** Access by third parties **cannot be confirmed or excluded** without API logs |
| Legacy credit | $50 balance intact; never redeemed; no adjustments besides the original reward | **No evidence** of misuse |
| `adjust_store_credit_balance` (V2) | `store_credit_transactions`: issued (admin) 11, redeemed (checkout) 6, reserved / released 1 / 1, adjusted (admin) 1, revoked (admin) 1. All are consistent with admin and checkout activity. 5 active credits, $1,014.84 remaining | **No evidence** of unauthorized adjustment in the ledger. Direct balance writes that bypass the ledger cannot be ruled out from the database alone; reconcile each active credit with its issuance record (§11, R4) |
| Coupon redemptions | 8 redemptions (Jun 3, Jul 2, Aug 1, Dec 2), all confirmed and linked to orders; **0** personal-coupon redemptions by an email other than the issued one | **No evidence** of misuse |
| Welcome codes | Redemptions per month: Apr 5, May 8, Jun 7, Jul 7, Aug 2, Sep 2, Oct 1, Dec 3. These match orders with `discount_source = welcome`; redemption always required the matching email | **No evidence** of misuse |
| Referrals | 1 referral (May 2026), rewarded once | **No evidence** of misuse |
| Storage uploads (V7) | `product-images`: 37 files, `product-videos`: 6 files, all created in March 2026 (newest 2026-03-17); nothing later. Top-level listing only | **No evidence** of unauthorized uploads in these buckets |
| `site_banners` (V4) | 1 row. Content looked normal at review time; no change history exists | **Cannot be investigated** (no history). Owner should confirm the banner content is theirs |
| Vercel runtime logs (2026-12-08 09:19 → 2026-12-15 09:19 UTC, exported) | 1,198 function log lines (console output only — Vercel does not record every request, and **direct Supabase API access never passes through Vercel**). No log lines from login, admin, `verify-admin`, sourcing or credit endpoints (those routes do not log on success or failure). 9 orders and 1 sourcing deposit created normally. 2 `POST /` requests (2026-12-10, 2026-12-12) with an invalid Server Action id — typical automated framework-exploit scanning; the installed Next 16.1.6 / React 19.2.3 are newer than the patched releases for the known React Server Components issues | **No evidence** of misuse; **cannot confirm or exclude** table reads or password guessing (wrong log source / not logged) |
| Staff logins | Logins were never audited before this change. `audit_logs` (oldest entry 2026-08-04) since October shows only admin and cron actions consistent with normal operations | **Cannot be investigated** from application data. Requires hosting logs |
| Password hashes in `audit_logs` | 0 rows | **No exposure** |
| Sourcing links | 3 requests: 2 paid with open credit (Aug and Dec 2026), 1 awaiting payment (Apr 2026). 0 private checkout offers | Tokens **exposed**; use **cannot be investigated** without hosting logs |
| Livestream checkout tokens, rewards tokens, code-based store-credit codes | Not in the publicly readable set at review time; 0 unexpired rewards tokens | Not exposed (by the 2026-12-15 probe) |
| Customer accounts | 0 customer sessions (never enabled in production) | Not affected |

### 7.2 Evidence that must be preserved now (Awaiting manual action)

Log retention on Supabase and Vercel is short and depends on the plan. Export **today**:

1. **Supabase → Logs → API (PostgREST/Edge) logs.**
   - Filter: requests with the `anon` role to `/rest/v1/approved_users`, `email_subscribers`, `coupon_campaigns`, `coupon_redemptions`, `sourcing_requests`, `shipments`, `site_banners`, and `/rest/v1/rpc/adjust_store_credit_balance`.
   - Note the plan's retention window in the export.
   - Requests from the owner's own probes on 2026-12-15 are expected.
2. **Supabase → Logs → Storage.** Look for `POST /object/product-images/…` or `product-videos/…` uploads.
3. **Supabase → Logs → Postgres.** Look for errors around 148/149.
4. **Vercel → Project → Logs** — *done for 2026-12-08 → 2026-12-15 via `vercel logs` (stored outside the repo by the owner).* Export runtime logs for `/api/stripe/verify-admin`, `/admin-login`, `/api/approved/login` and `/api/admin/*`, and for the private sourcing pages.
5. **Stripe → Payments**, for the period since the store credits were issued. Reconcile against the 6 store-credit redemptions and 8 coupon redemptions above.

Store exports outside Git (they contain IPs and emails).

### 7.3 Incident summary for the owner and advisers

Between the creation of several internal tables (from March 2026) and 2026-12-15, a configuration gap let anyone holding the public website key read those tables:

- staff account data, including password hashes
- newsletter subscriber emails with their welcome codes
- coupon codes with recipient emails
- sourcing requests with names, emails and private links
- shipment tracking data

The same gap let anyone call a store-credit adjustment function, edit the site banner and upload files to two legacy media buckets.

The read paths were closed on 2026-12-15 (migrations 148 and 149, verified), and the administrator password was changed. The database shows **no evidence** of misuse of credits, coupons, referrals or uploads. Whether anyone actually *read* the exposed data **cannot be determined** without the API logs listed in §7.2, which may already be outside their retention window.

Decisions on customer or staff notification belong to the owner and their legal adviser. Nothing has been sent.

---

## 8. Exposed tokens and codes: classification and rotation plan

Nothing has been rotated automatically. Run the read-only `supabase/tests/exposed_tokens_review.sql` to see the affected rows with values redacted.

| Token / code | Grants | Expiry | Revocable / regenerable | Exposed | Recommendation |
|---|---|---|---|---|---|
| Partner/employee password hashes | Staff access (internal data, inventory, orders for partners) | n/a | Yes (admin sets a new password) | Yes (3) | **Rotate all 3 now**, after the hotfix deploy (§13 step 7) |
| Sourcing `public_token` | Customer name/email, sourcing details, checkout of sourcing options | No | Regenerate by SQL (old link stops working) | Yes (3) | **Rotate** the 2 paid/open requests (and the queued one if still active); send the new link manually |
| Personal coupon codes | Discount (now also bound to the recipient email, A6) | `ends_at` | Change `code` by SQL (history keeps `campaign_id`) | Yes (9 live, unredeemed) | **Review individually.** After this deploy a code works only with its owner's email, so leaked codes are low value. Rotate high-value ones and re-send manually |
| Welcome codes | First-order $10/$20 (bound to the subscriber email) | Yes | Regenerable | Yes (14 unexpired, unredeemed) | **No rotation needed:** use always requires the subscriber's email and first-order status. Optional: let them expire |
| Unsubscribe tokens | Unsubscribe one subscriber (no data access) | No | Regenerable, but breaks links in sent emails | Yes (250) | **Do not rotate** (low impact; rotating breaks legitimate unsubscribe links). Monitor for unexpected unsubscribes |
| Referral codes | Shareable by design (first-order discount) | No | — | Partially (in exposed rows) | No action |
| Code-based store credit codes, livestream checkout tokens, rewards magic links | Money / checkout / rewards view | Varies | — | **No** (not publicly readable) | No action |
| `admin_session` / `approved_session` cookies | Staff access | — | — | n/a | Rejected after deploy |

**Sourcing token rotation SQL.** Run only after deploying, one request at a time. It is copied to the clipboard on request and is not stored with real ids:

```sql
-- Replace :id with the request id from the admin page. Old link stops working immediately.
UPDATE public.sourcing_requests
   SET public_token = gen_random_uuid()::text, updated_at = now()
 WHERE id = ':id'
RETURNING id;  -- then open /sourcing-admin/<id> to copy the new customer link
```

**Personal coupon code rotation SQL** (per coupon, after review):

```sql
-- New code must be unique and uppercase. Redemptions reference campaign_id, so history is kept.
UPDATE public.coupon_campaigns SET code = ':NEW-CODE' WHERE id = ':id' RETURNING id;
```

---

## 9. Database permission matrix and conventions

### 9.1 Access matrix (after 148, 149 and 150)

| Resource | anon (public site) | authenticated (Supabase Auth users) | Customer account (app session) | Partner | Employee | Admin | service_role (server) |
|---|---|---|---|---|---|---|---|
| `products` (non-cost columns), `product_options`, `campaign_events`, collections | SELECT | SELECT | via server | via server | via server | via server | ALL |
| Product cost / supplier columns (143) | — | — | — | via server (partner pages) | — | via server | ALL |
| Approved reviews (allowlisted columns), `review_images` | SELECT | SELECT | — | — | — | via server | ALL |
| `approved_users`, `staff_sessions` | — | — | — | own row via server | own row via server | via server | ALL |
| Customers, orders, addresses, sessions | — | — | **own** rows via server (ownership checked) | via server (partner scope) | — | via server | ALL |
| Coupons, redemptions, referrals, credits, ledgers | — | — | **own** via server | — | — | via server | ALL |
| Subscribers | — | — | — | — | — | via server | ALL |
| Sourcing tables | — | — | via private link (server) | via server | — | via server | ALL |
| Shipments | — | — | own orders via server | via server | — | via server | ALL |
| Financial / accounting / inventory investment tables | — | — | — | partial via server | — | via server | ALL |
| SECURITY DEFINER functions | — | — | — | — | — | — | EXECUTE |
| Storage: public buckets (`jade-images`, `product-*`, `review-images`, `bingbing-gallery`) | read by URL | read by URL | — | upload via server / signed URL | upload via server / signed URL (drafts bucket) | upload via server / signed URL | ALL |
| Storage: private buckets (claim evidence, inventory documents, drafts, service requests, `jade-videos`) | — | — | own claim evidence via signed URL | via server | own drafts via server | via server | ALL |

"via server" means a Next.js route that verifies the staff or customer session server-side before using the service role. The browser never receives the service-role key.

### 9.2 Migration conventions (enforced by `__tests__/security/remediation.test.ts` for migrations ≥ 150)

Every new migration must:

1. `ALTER TABLE … ENABLE ROW LEVEL SECURITY` for each new table.
2. Avoid `GRANT … TO anon / authenticated / PUBLIC` unless the table is meant for the public storefront. In that case, grant column-level SELECT only, with a comment explaining why. The test fails on any such grant, so a deliberate exception needs a test update that gets reviewed.
3. For each `SECURITY DEFINER` function: `SET search_path = public` and `REVOKE ALL ON FUNCTION … FROM PUBLIC, anon, authenticated`.
4. Create no storage policy for writes (INSERT/UPDATE/DELETE) except `TO service_role`. Uploads go through the server or signed upload URLs.
5. Be additive. Never edit an applied migration.
6. Be followed by a run of `supabase/tests/production_security_summary.sql` (all rows PASS).

Since migration 150, tables and functions created by `postgres` in `public` are **not** granted to anon or authenticated by default. A forgotten RLS line no longer exposes data.

---

## 10. Environment and feature flags

Verified from code (values not read):

| Variable | Purpose | Notes |
|---|---|---|
| `ADMIN_PASSWORD` | Admin login. Its keyed fingerprint binds admin sessions | Server-only; already rotated. Changing it signs out every admin session |
| `CUSTOMER_AUTH_SECRET` | HMAC key for rate-limit identifiers, the admin credential fingerprint and order view keys | Server-only; set by owner. Rotating it invalidates admin sessions and order view keys (customers can re-confirm by email). Falls back to the service-role key if unset |
| `SUPABASE_SERVICE_ROLE_KEY` | Server database access | Server-only; never sent to the browser (checked) |
| `CUSTOMER_ACCOUNTS_ENABLED`, `CUSTOMER_INVITATIONS_ENABLED`, `ENGAGEMENT_TRACKING_ENABLED` | Phase 1 features | **Must be unset or `false` in production.** Production values cannot be read from here; check in Vercel (§13 step 2). If any is `true` in production, set it to `false` and redeploy before anything else |

- **No new environment variable is required.**
- `.env*` files are git-ignored. No secret uses a `NEXT_PUBLIC_` prefix. The `NEXT_PUBLIC_*` values are public by design: Supabase URL and anon key, Stripe publishable keys, analytics IDs, EmailJS public IDs.
- **Supabase Auth / Resend (customer sign-in, not needed for the hotfix).** The previously documented settings still need confirmation in the dashboard: email OTP with 6 digits and 600 s expiry, templates, Resend SMTP sender, rate limits and Site URL / redirects. Real OTP delivery has **not** been tested. See `customer-platform-architecture.md` §8.

---

## 11. Tests

### 11.1 Automated (executed 2026-12-15, local)

| Suite | Result |
|---|---|
| Full Vitest suite | **65 files, 1,110 tests passed, 0 failed, 0 skipped** (previously 64 files, 1,079) |
| New: `__tests__/security/remediation.test.ts` | 35 tests. Covers: staff sessions (legacy cookies, revocation, password change, restriction, admin password change, roles); constant-time admin check; repo-wide guards (no raw-password cookies or comparisons, rate limits on every password endpoint); benefit ownership (legacy credit, personal coupons, welcome codes, verified owner, general campaigns); order view keys; migration 150; future-migration conventions |
| Updated | `__tests__/lib/approved-auth.test.ts`: password policy and legacy hash upgrade, replacing the old cookie-signing tests. `__tests__/discount.test.ts`: email-only welcome and legacy credit are no longer auto-applied; resetAllMocks fixes cross-test leakage. `__tests__/api/orders-refund.test.ts`: admin gate stub |
| Type check (`tsc --noEmit`) | Pass |
| ESLint (changed files) | 0 errors in changed code. 2 errors in untouched lines predate this change (`app/api/stripe/checkout/route.ts` prefer-const; `app/orders/[orderNumber]/OrderTimeline.tsx` set-state-in-effect) |
| Production build (`next build`) | Pass (existing workspace-root and middleware→proxy deprecation warnings) |

### 11.2 Local database (PostgreSQL 14 scratch cluster with a stub schema and stub `storage` schema)

| Test | Result |
|---|---|
| Migration 150 applied twice | Idempotent; dropped exactly "Allow upload to product-images", "Allow upload to product-videos" and a deliberately planted anon read policy on a private bucket; kept public read policies and a service_role write policy |
| `supabase/tests/migration_150_test.sql` (role-based, rollback-wrapped) | **Passed.** anon/authenticated cannot read or modify `staff_sessions`; anon cannot upload to, overwrite or delete in either legacy bucket; customer (authenticated) cannot upload to `jade-images`; private bucket hidden; public bucket readable; service_role reads, writes and uploads; future tables and functions deny-by-default with service_role keeping access; `approved_users` still locked |
| `supabase/tests/migration_148_test.sql` after 150 | Passed |
| `production_security_summary.sql` (now 10 checks) | All PASS locally |

The local stub does not run the Supabase Storage API. Signed-upload behaviour is verified by code review only: uploads use server-issued signed URLs, which do not depend on these policies. It must be confirmed in production with the upload smoke test (§13 step 5).

### 11.3 Local HTTP smoke tests (`next start` with flags as in `.env.local`; requests that never write to the database)

All passed:

- `/add` with no cookie, and with `admin_session=<real admin password>`: redirect to login
- `/employee` with a legacy `approved_session`: redirect
- `/orders-admin` with a forged well-formed token: redirect
- `/api/admin/approved-users` with the legacy admin cookie: 401
- `/api/admin/staff-sessions` with no session: 401; cross-site POST: 403
- `/api/admin/customers/<id>` with a customer cookie: 401
- `/api/approved/login` cross-site or with no Origin: 403
- `/api/approved/logout` cross-site: 403
- `/api/orders/<n>/view-access` cross-site: 403
- `/api/stripe/verify-admin` in live mode: 404
- `/api/upload-image`, `/api/product-images` and `/api/create-upload-url` with no staff session: 401
- `/admin-login` and `/approved-login`: 200
- Storefront `/`, `/products`, `/checkout`, `/contact`, `/api/banner`: 200

**Not executed**, because they would write to production through `.env.local`: successful admin, partner and employee login, session listing and revocation, rate-limit lockout, the order-page email form, and real uploads. They are in the Preview checklist (§14).

---

## 12. Recommended follow-ups (not implemented)

1. Move accounting receipts and expense invoices from public `jade-images` to a private bucket served through short-lived signed URLs (A11).
2. Admin TOTP MFA (§5.4).
3. Optionally remove the legacy public-read policies on `product-images` / `product-videos` if those 43 March 2026 files are no longer referenced. They stay readable by URL either way.
4. Re-run `production_security_summary.sql` after every migration, and quarterly.
5. Add an alert when `audit_logs` records `staff.login` from a new user agent.
6. Rename `middleware.ts` to `proxy.ts` (Next 16 deprecation) in a separate change.

---

## 13. Deployment sequence (from the current state)

Already done by the owner (do not repeat): migrations 146–149 applied; verification SQL executed; admin password changed; environment variables updated.

| Step | Action | Who | Depends on |
|---|---|---|---|
| 1 | **Backup.** Supabase → Database → Backups: confirm a backup from today exists (or take one on plans that support it). Note the time. | Owner | — |
| 2 | **Flags.** Vercel → Project → Settings → Environment Variables (Production): confirm `CUSTOMER_ACCOUNTS_ENABLED`, `CUSTOMER_INVITATIONS_ENABLED` and `ENGAGEMENT_TRACKING_ENABLED` are unset or `false`. Confirm `CUSTOMER_AUTH_SECRET` is set for Production **and** Preview. | Owner | — |
| 3 | **Preview isolation check.** Vercel → Settings → Environment Variables: does Preview use the **same** `NEXT_PUBLIC_SUPABASE_URL` as Production? If yes, Preview shares the production database. Only read-only and staff-login tests may run there (§14). | Owner | — |
| 4 | **Apply migration 150** (Supabase → SQL Editor → paste `supabase/migration_150.sql` → Run). Record the NOTICE lines (dropped policies). Then run `production_security_summary.sql`: rows 1–10 should be PASS. **Compatible with the currently deployed app**: the deployed code never uses the dropped storage policies or `staff_sessions`, and default privileges affect only future objects. | Owner, when authorized | 1 |
| 5 | **Deploy the hotfix** (this branch's security commits, Phase 1 flags off) to Preview, run §14 part A, then promote to Production. Every staff member is signed out once (legacy cookies rejected). | Owner | 4 (the new code needs `staff_sessions`; deploying it before 150 would break staff login) |
| 6 | **Production smoke test** (read-only plus own accounts): admin login; `/add` with one photo and one short video upload; `/edit` save; partner login; employee login and draft upload; *Active staff sign-ins* lists the sessions; storefront pages; one order email link opens with details. | Owner | 5 |
| 7 | **Rotate partner/employee passwords.** `/approved-users` → each of the 3 accounts → set a new password (≥ 12 characters; share it out of band, never by the same email thread). This signs each person out automatically. | Owner | 5 |
| 8 | **Rotate sourcing links** for the open requests (§8 SQL) and send the new links personally. Review the 9 live personal coupons and rotate if warranted. | Owner | 5 |
| 9 | **Evidence.** Export the logs listed in §7.2 (do this as early as possible, ideally before step 4). | Owner | — |
| 10 | **Final verification.** Re-run `production_security_summary.sql` (rows 1–10 PASS) and the anon probe from §11. | Owner / Claude | 4–8 |
| 11 | **Phase 1 Preview acceptance** (§14 part B). Requires an **isolated** database for state-changing tests. | Owner + Claude | 10 |
| 12 | Enable `CUSTOMER_ACCOUNTS_ENABLED` in Production only after step 11 passes. Then `ENGAGEMENT_TRACKING_ENABLED` (privacy notice reviewed). `CUSTOMER_INVITATIONS_ENABLED` **last**. | Owner | 11 |

### Rollback

- **Code (step 5).** Redeploy the previous Vercel deployment. It works with 148, 149 and 150 because it never used the dropped policies. **Caveat:** the previous build accepts the legacy cookie containing the admin password. Because that password was rotated, old stolen cookies remain useless. If you roll back, keep the new admin password.
- **Migration 150.** Do **not** recreate the "Allow upload…" policies. If uploads break, the cause is elsewhere: signed URLs do not use them. Forward-fix instead.
  - `staff_sessions` can stay even if the code is rolled back.
  - To undo deny-by-default for future objects, run `ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT … TO anon, authenticated`. This is **not recommended**.
- **Migrations 148 and 149 must never be reversed.** If a workflow ever needs data from a locked table, add a server route using the service role.
- **Disabling features without reopening anything.** Phase 1 features are controlled by the three flags. The order-page key gate and the coupon ownership checks have no flag. To revert them, redeploy the previous build, which is safe database-wise.

---

## 14. Preview acceptance checklist

### Part A — security hotfix (Preview may share the production database: only these tests)

| # | Test | Expected | How |
|---|---|---|---|
| A1 | Admin login with the current password | Lands on `/add`; cookie `__Host-bbj_staff_session` (httpOnly, Secure, Strict) | Browser devtools |
| A2 | Old `admin_session` cookie (from an earlier session) | Redirected to login | Devtools |
| A3 | Partner login and employee login | Correct areas only (partner never reaches `/employee`; employee never reaches `/orders-admin`) | Two accounts |
| A4 | 11 wrong admin passwords from one IP | Rate-limit message | Browser |
| A5 | *Active staff sign-ins*: sign out another browser | That browser is redirected to login on next click | Two browsers |
| A6 | Change a test employee's password | The employee's open session ends | Test account only |
| A7 | `/add`: select ~25 photos, crop, place the logo, upload 1 video, save | Same speed and behaviour as today | Admin |
| A8 | `/edit`: replace and delete an image | Works; images of sold pieces are kept (148 snapshot protection) | Admin |
| A9 | Logout | Cookie cleared; the session is gone from the list | Browser |
| A10 | Open an order email link (new) and an old one | New: full details. Old: limited view plus email form | Own test order or staff |

### Part B — Phase 1 customer platform (needs an isolated Supabase project or branch, Stripe **test** mode and test accounts)

- **Authentication:**
  - real OTP email (Supabase + Resend)
  - new and returning customer sign-in; historical linking
  - invalid, expired and resent OTP
  - mobile sign-in
  - sign-out and session persistence
  - restricted customer
  - staff/customer separation
- **Account:**
  - dashboard, historical orders and prices
  - rewards balances, coupons and expiry
  - My Jade Collection
  - profile, addresses, privacy settings, assistance requests
- **Checkout:**
  - guest checkout
  - authenticated checkout; different contact email; gift
  - personal coupon (owner email ✓, other email ✗, signed-in owner after email change ✓)
  - welcome code; code-based store credit
  - cart preserved after login
  - Stripe test authorization, capture and webhook; purchase snapshot created; correct order ownership
- **Business workflows:**
  - admin, partner and employee login
  - product creation and editing; image and video uploads
  - inventory, sourcing requests and private checkout links
  - order management, shipping and refunds
  - rewards and coupons
- **Performance and accessibility:**
  - desktop and mobile navigation; keyboard use of the sign-in forms; error messages
  - Lighthouse on storefront, account and checkout pages
  - upload timing for 25 photos
  - database request counts (staff pages add 1 session lookup per navigation)

Who runs what: Claude can script the automated HTTP checks. Everything involving email delivery, real devices, Stripe test mode and the isolated database needs the owner.

---

## 15. Files changed in this remediation

- **New:**
  - `lib/staff-session.ts`, `lib/staff-login-guard.ts`, `lib/order-view-access.ts`
  - `app/api/admin/staff-sessions/route.ts`, `app/approved-users/StaffSessionsPanel.tsx`
  - `app/api/orders/[orderNumber]/view-access/route.ts`, `app/orders/[orderNumber]/OrderViewAccessForm.tsx`
  - `supabase/migration_150.sql`, `supabase/tests/migration_150_test.sql`, `supabase/tests/exposed_tokens_review.sql`
  - `__tests__/security/remediation.test.ts`, this document
- **Staff authentication:**
  - `lib/approved-auth.ts`, `middleware.ts`
  - `app/admin-login/actions.ts`, `app/api/approved/login/route.ts`, `app/api/approved/logout/route.ts`
  - `app/api/admin/approved-users/route.ts`
  - 10 admin routes that compared the cookie to the password: `customers/[id]` (+ addresses, emails, phones, assign-order, send-referral-invite), `orders/[id]` (cancel, refund, resend-confirmation), `approved-users`
  - `app/api/stripe/verify-admin/route.ts`, `app/api/stripe/checkout/route.ts`, `app/api/stripe/hosted-checkout/route.ts`
  - `app/api/engagement/route.ts`
  - `app/approved-users/page.tsx`
- **Benefits:** `lib/discount.ts`, both checkout routes (verified customer id)
- **Order privacy:** `app/orders/[orderNumber]/page.tsx`, `app/checkout/success/page.tsx`, `lib/orders.ts`, `lib/claim-emails.ts`
- **Comments only:** 7 routes whose doc comments referenced `admin_session`
- **Tests:** `__tests__/lib/approved-auth.test.ts`, `__tests__/discount.test.ts`, `__tests__/api/orders-refund.test.ts`
- **SQL checks:** `supabase/tests/production_security_summary.sql` (checks 9–10)
