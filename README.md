# BingBing Jade — Full-Stack E-Commerce Platform

A production e-commerce application for an authentic jade jewelry business, built from the ground up. The platform handles the complete commerce lifecycle — product management, image processing, payment processing, order fulfillment, inventory tracking, customer marketing, and referral programs — with a polished customer-facing storefront and a full-featured admin CMS.

**Live site:** [bingbingjade.com](https://www.bingbingjade.com)

---

## Tech Stack

| Layer | Technology |
|---|---|
| Framework | Next.js 16 (App Router, React Server Components) |
| Language | TypeScript 5 |
| Database | Supabase (PostgreSQL) |
| Storage | Supabase Storage (private buckets, signed URLs) |
| Payments | Stripe Checkout + Webhooks + Stripe Tax |
| Transactional Email | Resend (branded HTML templates) |
| AI / LLM | Anthropic Claude API (claude-opus-4-6, vision + text) |
| Image Processing | Sharp (native Node.js) |
| CMS | Sanity (headless, embedded Studio at `/studio`) |
| Styling | Tailwind CSS 4 |
| Testing | Vitest |
| Deployment | Vercel (with ISR and serverless functions) |

> **Note:** EmailJS was removed. All transactional emails (order confirmation, status updates, delivery notifications, subscriber welcome, referral invite/reward) are sent via Resend with custom branded HTML templates.

---

## Architecture Overview

```
┌─────────────────────────────────────────────────────────────┐
│                      Next.js App Router                     │
│                                                             │
│  ┌──────────────┐   ┌──────────────┐   ┌────────────────┐  │
│  │  Storefront  │   │  Admin CMS   │   │  API Routes    │  │
│  │  (RSC + ISR) │   │  (protected) │   │  (serverless)  │  │
│  └──────────────┘   └──────────────┘   └────────────────┘  │
│           │                 │                    │          │
└───────────┼─────────────────┼────────────────────┼──────────┘
            │                 │                    │
     ┌──────▼──────┐   ┌──────▼──────┐     ┌──────▼──────┐
     │  Supabase   │   │  Supabase   │     │   Stripe    │
     │  Database   │   │  Storage    │     │   Payments  │
     │ (PostgreSQL)│   │(priv.bucket)│     │  + Webhooks │
     └─────────────┘   └─────────────┘     └─────────────┘
```

The application is split into a **customer storefront** and a **password-protected admin panel**, both served from the same Next.js deployment. Server Components handle data fetching and rendering; Client Components handle interactivity (cart, filters, media upload). API routes act as the backend for Stripe payments, image processing, email delivery, and cache invalidation.

---

## Features

### Customer Storefront

- **Product catalog** with multi-faceted filtering (category, availability status, origin, color, price range, size, clearance) and sorting (newest, price ascending/descending); multi-category URL params (e.g. `?category=ring,earring`) display combined category views from nav links
- **Product detail pages** with full image gallery (lightbox), inline video preview, variant selection (product options with per-option pricing), and add-to-cart
- **Oval bangle support** — `size` is a flexible text field (holds a single number, a range like "7.2–7.5", or "Varies") rather than a strict numeric column; oval-shaped bangles show a dedicated 4-dimension measurement layout plus wrist-size guidance instead of the standard single-diameter display
- **Persistent cart** stored in localStorage with a slide-out cart drawer
- **Zone-based flat-rate international shipping** (`lib/shipping.ts`) across 29 countries — Domestic (US) free; Canada $15; UK/EU/Nordics/Switzerland $20; Australia/NZ/Saudi Arabia/Israel/UAE $30; Mexico $35; Argentina/Chile/Peru $45; Colombia $50; East/Southeast Asia + South Africa $55; Brazil $60; shipping address collected in the storefront UI (Stripe `AddressElement`) before redirecting to Stripe so customers never re-enter it; address passed to `payment_intent_data.shipping` for Stripe records
- **Recipient tax ID for customs-required countries** — Brazil, Mexico, Argentina, Chile, Peru, Indonesia, and Saudi Arabia require a national tax ID (CPF/CNPJ, RFC, CUIT, RUT, NIK/NPWP) to clear customs; checkout shows the field only for those countries and blocks submission until it's filled in. Encrypted (AES-256-GCM) the instant it reaches the server — plaintext never touches Stripe metadata, logs, or the database; only ciphertext and a last-4 preview are stored (`lib/tax-id.ts`, migration 128)
- **Stripe fee gross-up** — transaction fee is computed as `⌈(subtotal + 30) / (1 − rate)⌉ − subtotal` (domestic 2.9%, international 4.4%) so the seller nets exactly the item price after Stripe deducts their cut; displayed as a single "Transaction Fee" line with no formula exposed to customers
- **Automatic WA sales tax** — Stripe Tax (`automatic_tax: { enabled: true }`) with `tax_behavior: "exclusive"` on all line items; triggers only for Washington-state shipping addresses where business nexus is registered; WA customers see an in-cart notice before checkout
- **Shipping insurance option** — 5% of item subtotal (before discount), covers declared value; opt-in toggle in checkout
- **Expedited / Priority Sourcing toggle** in cart drawer with link to `/faq#expedited-shipping` policy
- **Discount code entry** in cart drawer — validated live against `/api/validate-discount`; supports welcome, referral, campaign, and store credit sources
- **Stripe Checkout** integration — cart contents are re-validated server-side before the Stripe session is created, preventing price manipulation; discount is re-validated server-side too; customer email collected in the checkout UI and passed to the checkout API for restriction checks and order confirmation
- **Announcement banner** (`AnnouncementBanner`) — configurable site-wide banner managed from `/admin`:
  - Presets: New Drops, Mother's Day, Valentine's Day, Black Friday, Custom
  - Supports multiple rotating messages displayed as a seamless right-to-left ticker (CSS `translateX(0→-50%)` loop over doubled content — no fade, true marquee)
  - Optional CTA button scrolls with the ticker as the last item per pass
  - Optional start/end dates; banner stays active until manually removed if no end date set
  - Per-preset theming: dark/light/auto mode, custom hex background + text + accent colors
  - `prefers-reduced-motion` support — first message shown statically; countdown mode renders a static centered layout
  - Dismiss button sits outside the overflow container; right-edge gradient mask prevents overlap
  - Config type in `lib/banner-config.ts`; stored in `site_config` table
- **Subscribe popup** — appears 2.5 seconds after first visit to homepage; localStorage-gated (shows once per browser); auto-dismisses 1.8s after successful subscription
- **Order tracking page** at `/orders/[orderNumber]` — animated timeline with staggered fade-in, ping ripple on the current step, shimmer flowing down connector lines; cancelled orders show a tailored full-width banner instead of the timeline:
  - `piece_unavailable` — warm apology, refund notice, custom sourcing CTA linking to `/custom-sourcing`
  - `customer_cancelled` — confirmation tone, refund notice, re-engagement CTA linking to `/products`
  - Wine/burgundy palette (distinct from the generic red) with variant-specific iconography and messaging
- **Hash-based accordion navigation** on `/faq` and `/policy` — clicking an accordion section updates the URL hash; sharing a hash link auto-opens and scrolls to that section
- **WhatsApp inquiry** links that auto-compose a message with product details and a deep link
- **BNPL payment messaging** — `PaymentMessaging` component shows estimated monthly payments using Afterpay (orders < $500) and Affirm, with tiered calculation (4 payments at 5% APR / 12 / 24 months depending on order size); compact one-line variant on product cards, full logo row on product detail pages; hides for inquiry-priced and sold items
- **Campaign event sale pages** — `/sale/[slug]` landing pages per campaign event (e.g. Black Friday, Mother's Day): full-bleed hero with banner message, discount badge, and product grid scoped to that event's tagged products; category-filtered tabs; draft preview mode for admin
- **Clearance section** — products flagged `is_clearance` (independent boolean from status) appear with an amber "Clearance" badge on product cards and are filterable via `?clearance=1`; clearance pricing uses `sale_price_usd` for the marked-down amount
- **Size guide** at `/size-guide` — bangle and ring measurement guides with visual diagrams
- **Jade Preservation service** at `/restoration` — inquiry form for jade bangle polishing and protective metal wrapping (silver/gold); intake collects service type, piece details, contact info, and uploads; request sent to admin via email
- **Rewards portal** at `/rewards` — no-login customer dashboard accessed via magic link emailed on request:
  - Email lookup form requests a time-limited token (15-minute TTL, 32 bytes entropy)
  - Token-authenticated dashboard shows referral code with one-click copy, store credit balance, total earned, total used, successful referral count, and pending referral count
  - Full-height split-screen layout on desktop (editorial photo + form); centered card in token mode
- **Fully responsive** design with dark mode support (next-themes)
- **SEO-optimised** product pages with dynamic `<meta>` tags, OpenGraph images, and structured keywords

### Collections / Lookbook

A luxury editorial system for curated collections with shoppable lifestyle photography.

- **Collection pages** at `/collections/[slug]` — each collection has a full-bleed hero banner (with focal-point control via CSS `object-position` driven by per-collection `hero_focal_x/y` percentages; separate mobile focal points), an optional description, and a customisable hero banner image or a selected scene image as the banner
- **Editorial section** — a `CollectionStory` component sits between the description and the lifestyle grid: deep navy (dark mode) / warm stone (light mode) full-width section with serif heading, luxury-editorial body copy, staggered `IntersectionObserver` fade-in animations, and gradient fades top and bottom. Reusable with optional `title`, `paragraphs`, and `footer` props for per-collection customisation
- **Lifestyle photo gallery** — CSS masonry grid (`columns-1/2/3`) of scenes; each scene is an `<picture>` element with a desktop image and optional mobile-specific image
- **Shoppable scene tags** — circular dot overlays positioned by percentage coordinates on each scene image; hover (desktop) or tap (mobile) opens a product card:
  - Desktop: absolute edge-aware popup card (`w-52`) that flips left/right and up/down based on tag position relative to the 60%/65% thresholds; 200ms hover debounce keeps the card open while moving between dot and card
  - Mobile: fixed-to-viewport bottom overlay card (`w-56`, `z-[9999]`) rendered at the `CollectionScene` level rather than inside the `TagDot`'s CSS `transform` container — avoids the browser rule that `position: fixed` inside a `transform` ancestor anchors to that ancestor instead of the viewport; close × button + Escape key dismissal
  - Separate mobile coordinate overrides (`mobile_x`, `mobile_y`) allow repositioning dots for the mobile image crop
- **Product grid ("Shop the Collection")** — responsive card grid with sale badge overlay (red "Sale" + amber `−N%` pill on image top-left), sold badge, category + tier row, product name, amber sale price with original struck-through, and size · origin in the price row; sold products dim the info section but retain pricing for reference
- **Admin CMS** at `/collections-admin` — create/edit/delete collections; manage scenes (upload desktop + mobile images, set captions, reorder); tag products onto scenes with drag-to-position dot placement; assign products to the "Shop the Collection" grid; set hero image / hero scene; control focal points

### Educational Blog (Sanity CMS)

- **Headless CMS integration** — Sanity Studio embedded at `/studio` (localhost-only; middleware redirects all non-localhost traffic to `/`; full site chrome stripped so the Studio renders full-screen without navbar interference)
- **Blog listing page** (`/blog`) — featured post rendered as a large split-panel hero; remaining posts in a responsive card grid with 16:9 cover images, category pills, author name, and subtle hover animations; cover images resolved via `urlFor()` builder against Sanity CDN
- **Post detail page** (`/blog/[slug]`) — category badges, author avatar + name + date, full-bleed hero image (rounded on desktop, edge-to-edge on mobile), portable text body, numbered sources section, author bio, "Continue Reading" recommended posts strip, related products grid
- **Portable text renderer** — custom components for `h2`/`h3`/`h4`, paragraphs, blockquotes, bullet/numbered lists, inline code, internal and external links; plus rich content blocks: `articleImage` (inline / wide / full-width layouts with caption), `pullQuote` (left emerald border + optional attribution), `callout` (info / tip / warning / luxury tones), `productReference` (linked product card with thumbnail + price)
- **Rich post schema** — title, slug, excerpt, hero image (with alt + caption + hotspot), portable text body, author reference, categories, related products, **recommended posts** (up to 3 cross-links to other articles), sources (label + URL), SEO object (metaTitle, metaDescription, OG image, canonical URL, noIndex), featured flag
- **Full SEO** — `generateMetadata()` per post using Sanity SEO fields; `generateStaticParams()` for build-time static generation; `revalidate: 3600` for hourly ISR refresh

### Admin CMS (Password-Protected)

- **Add product** — rich form with media upload, image crop (react-easy-crop), video trim, category/origin/color/tier tagging, pricing, and vendor attribution. Photos are processed and uploaded **in the background as each crop is confirmed**, so Add Product only waits for whatever is still in flight (see *Background Image Uploads* below)
- **AI-assisted copy generation** — admin can click "Generate Copy" to have Claude analyse the actual uploaded product photos (via vision API) alongside structured product facts and raw vendor notes (Vietnamese or English). Claude generates an elevated product title, a luxury single-paragraph description, and a trust-building blemishes note. All fields are editable before saving. Claude also extracts size, dimensions, origin, and imported price from the vendor notes. A pre-flight token-count check enforces a per-request cost cap ($0.20) before any tokens are billed
- **Edit product** — same full-featured form, pre-populated with existing data; includes lightbox for existing images and inline video preview; pending images (pre-background-processing) are also saved to the listing when the form is submitted. New and re-cropped photos upload in the background; published photos are never touched until Save, and re-cropping one starts from its clean pre-watermark original so the logo is never doubled
- **Draft/publish workflow** — products default to draft and are hidden from the storefront until explicitly published; `published_at` timestamp set only on first publish
- **Product status values** — `available`, `on_sale`, `sold`, `archived`; `is_clearance` boolean is independent from status and can coexist with any status
- **Bulk operations** — select multiple products to batch-update status (available / on sale / sold) or bulk delete
- **Order management** — admin panel at `/orders-admin` lists all orders sorted by order number descending; two-column amount display separates "Items" (sum of `order_items.price_usd × quantity`) from "Total" (full `amount_total` including shipping/fees/tax); search, status filtering, Ship Now / Sourced for You fulfillment-type filter pills, and pagination; each order has a full detail/edit page supporting:
  - Status updates with optional email notification to customer; changing status to `order_cancelled` opens a mandatory reason picker modal — `piece_unavailable` or `customer_cancelled` — stored on the order and used to render the correct cancellation state on the tracking page
  - Estimated delivery date (triggers automatic delivery-date email)
  - Inline editing of order items (price, quantity) with auto-recalculated total; each item image links through to the live product page
  - Shipping address edit (create or update linked `customer_addresses` record)
  - Fee breakdown editor (shipping, tax, PayPal, BNPL installment fee, insurance, discount, custom line); store credit applied vs. amount actually charged through Stripe shown separately when relevant
  - Customer info edit (name, email, phone, order number, order date)
  - Notes field
  - Mark-as-paid / mark-as-refunded controls for manually-tracked (non-Stripe) orders; Stripe-dashboard-issued refunds sync in automatically via webhook — a **partial** refund now only reduces net revenue by the refunded amount instead of cancelling the whole order (see Key Engineering Decisions)
  - Delete order (admin-only, for genuine data-entry mistakes)
  - Close/reopen the post-delivery review window on a per-order basis
  - **Recipient tax ID, masked by default** — orders shipped to a customs-required country show only the last 4 characters; a "Reveal" button decrypts server-side on demand and writes an audit row (`tax_id_reveals` — who, when, which order) every time
- **Accounting dashboard** (`/accounting-admin`) — financial reporting page with:
  - **KPI cards** — Total Collected (all payments including shipping/fees/tax), Item Revenue (jade product prices only), COGS, and Gross Profit with margin %
  - **Pending Revenue** — orders authorized but not captured yet (`capture_status = 'authorized'`), kept out of every collected total
  - **COGS (Estimate)** — rough figure from each product's imported price (`lib/estimated-cogs.ts`), with a count of pieces that have one. Admin-only, this page only, never stored; not used for taxes or Full Detailed Accounting
  - **Pure SVG bar chart** — no chart library dependencies; dual-series (emerald for revenue, rose for COGS) with year filter; overflow-scroll on mobile
  - **Annual summary table** — Total Collected / Item Revenue / COGS / Gross Profit / Margin % per year
  - **By payment source breakdown** — horizontal progress bars showing revenue split across Stripe, PayPal, Cash, Zelle, Wire, Manual
  - **COGS tracking** — snapshotted per order line at order creation (`order_items.unit_cost_cents` + `cost_basis`, summed into `orders.cogs_cents`) and never recomputed: products with a recorded `acquisition_cost_usd` use it; legacy products (VND cost, no recorded rate) use the pre-existing estimate `imported_price_vnd ÷ VND_PER_USD_RATE` (default 26,000) and are tagged `legacy_vnd_estimate`. Orders placed before migration 139 keep their stored `cogs_cents`. Profit columns gracefully hidden for orders without COGS data (`hasCogs` flag)
- **Full detailed accounting** (`/full-detailed-accounting`) — expanded P&L dashboard built on a dedicated schema:
  - `order_payments` universal ledger anchors all payment methods (Stripe, PayPal, Zelle, bank, cash, other) to BBJ order codes
  - `product_costs` tracks per-product import cost; `order_fulfillment_costs` tracks per-order variable costs (shipping, packaging, label)
  - `business_expenses` for fixed overhead
  - `accounting_summaries` cached pre-computed P&L per month/quarter/year; a "Recalculate" button in the admin triggers a fresh aggregation
  - `accounting_settings` — single-row config for default supplies cost estimate method
  - **Canonical net-revenue calculation** (`lib/revenue.ts`) — every revenue surface (legacy dashboard, Full Detailed Accounting, Orders admin table, order detail page) derives "new revenue" from one shared function: external payments actually collected (ledger-sourced when rows exist) minus successful claim refunds, store credit never counted as revenue, cancelled orders always $0
  - **Store credit refund-adjustment tracking** — when a credit is issued in place of a cash refund against an already-paid order (damage, loss, return, cancellation, or a Claims resolution), redeeming it elsewhere would otherwise double-count that revenue; `accounting_summaries.store_credit_refund_adjustments` backs it out in the period the credit was issued, surfaced as its own stat card; issuing a refund-equivalent credit now requires linking the source order
- **Sales & Tax Reports** (`/sales-tax-reports`) — transaction-level report with one row per financial event (sale, refund, store-credit refund, chargeback, dispute reversal), dated when the money moved (America/Los_Angeles). Stripe rows reconcile against Stripe balance transactions (actual fees, refunds and disputes) synced into migration 133's cache tables. Shows sales tax, shipping, customer transaction fee revenue and processing expense separately, with WA / state / country / jurisdiction breakdowns and data-completeness flags. Orders with no recorded Stripe payment ID are matched to their Stripe charge by exact amount + date (or a unique deposit + balance pair), so they are never counted twice; refunded orders where the shop kept part of the payment show as dated partial refunds. CSV exports: itemized (Version 1: all transactions; Version 2: excluding Zelle), financial summary, tax breakdown, WA-only, refunds & chargebacks, and tax-treatment review. Design, audit findings and limitations: `docs/sales-tax-report.md`
- **Custom order entry** — admin can create manual orders (Cash/Zelle/PayPal/Stripe/Wire Transfer source); order numbers prefixed `BBJ-` with a minimum value enforced; customer and address records created or linked automatically
  - **Fulfillment selector** — admin picks Ship Now (4-step shipment timeline) or Sourced for You (7-step, including a "Packing" stage) per manual order instead of always defaulting to Sourced for You; both paths share the same event templates as the Stripe checkout flow (`lib/shipment-event-templates.ts`)
  - **Store credit on manual orders** — an existing store-credit code can be applied toward the total through the same reserve → redeem RPC flow Stripe checkout uses
  - **Real partial-payment tracking** — manual orders record actual cash collected into the `order_payments` ledger rather than a binary paid/unpaid toggle, so deposits and store-credit-covered sales are both visible to accounting
- **Vendor management** — CRUD for supplier records
- **Campaign Events** (`/campaigns-admin`) — named sale events (Black Friday, Mother's Day, etc.) with:
  - Category, description, banner message, date range, status (draft / active / ended)
  - Optional discount type (fixed / percent) and amount applied to event-tagged products
  - Products explicitly tagged to an event via `campaign_event_products` join table
  - Event pricing takes priority over `sale_price_usd` on the product listing; `Sale` badge replaced with the campaign name badge (emerald) on product cards
  - Public landing page at `/sale/[slug]` with full-bleed hero, discount callout, and product grid with category tabs; admin-only draft preview mode
  - **Labor Day** added as a category/preset/banner image/email template alongside the existing 12
  - **Campaign product picker** — "Ship Now only" filter on the Add Products panel plus an "Add all N Ship Now" bulk-attach button
- **Collections admin** (`/collections-admin`) — full CMS for the lookbook/collections system (see Collections section above)
- **Item Origin Lookup** (`/item-origin-lookup`) — admin tool to retrieve original (pre-watermark) vendor images for any product by 8-digit SKU:
  - Looks up `product_original_images` by SKU; generates signed URLs (1-hour TTL) for each original
  - Displays vendor name, platform, and contact alongside product metadata
  - Individual delete (removes from DB + storage) and **bulk delete** — checkbox-select multiple images, single `DELETE ?ids=...` request removes all from both DB and Supabase storage
  - Originals are stored in a separate private bucket path (`originals/`) during the upload pipeline; vendor provenance snapshot stored in `product_originals` at upload time
- **Coupon campaign management** (`/coupons-admin`) — create seasonal/promotional codes with configurable discount type (fixed, percent, or tiered $10/$20), active date window, minimum order amount, per-customer and global redemption caps, and new-customer restriction; toggle active/inactive; live redemption count per campaign. Each coupon shows its **effective status** (Active / Expired / Redeemed / Inactive / Scheduled — see *Coupon status & email lifecycle*), with filter tabs including *Expiring soon*, an **Edit expiration** dialog, a **Send Email** dialog and a per-coupon email/expiration history
- **Subscriber management** (`/subscribers-admin`) — view all email subscribers with their coupon code, expiry, and status (Active / Used / Expired / No code); filter tabs; resend welcome coupon email to individual subscriber; bulk email with custom subject and message body targeting all or unused-coupon subscribers; backfill coupon codes for pre-migration subscribers
- **Admin profile** (`/profile`) — at-a-glance action items: pending product approvals and pending partner token requests with inline approve/deny and adjustable grant amount
- **Beta checkout mode** — checkout locked to admin during soft-launch; toggle to public with `NEXT_PUBLIC_CHECKOUT_MODE=live`

### Livestream Selling (Instagram / TikTok)

A complete end-to-end "claim it live" selling system for running real-time sales during Instagram or TikTok livestreams, built entirely in this project. Admin interface at `/livestreams-admin`; buyer-facing checkout at `/livestream-checkout/[token]`.

**Admin side**

- Admin creates a livestream session with a configurable code prefix and item count; items are auto-generated with padded codes (e.g. `TEO1`–`TEO40`), each with a title, optional size, asking price, optional price floor, and an optional link to an existing Ship Now product in the catalog
- **Detail view** (`/livestreams-admin/[id]`) — full item table with inline edit on every item regardless of status (title, size, price, min price, linked product via name/SKU search combobox filtered to published Ship Now products), status badges, buyer info, checkout expiry, and per-item action buttons
- **Add items after going live** — `POST /api/admin/livestreams/[id]/items` appends items to a draft or live session (blocked once ended), continuing the code sequence from the highest existing code (`TEO40` → `TEO41`) and keeping `item_count` in sync. The detail view has a count + **Add Items** control for bulk top-ups; live mode has a **+ New Item** tile that creates a titled, sized, priced item and drops the admin straight into the claim modal for it — so an unplanned piece a viewer asks about can be sold in seconds
- **Re-pricing an open checkout** — the inline edit exposes a Checkout Price field on `checkout_sent` items. Changing it expires the buyer's existing Stripe session and clears the stored checkout URL, so the buyer's token link builds a fresh session at the new price on their next visit (no stale session can be paid at the old amount). Unchanged prices are a no-op; every change logs a `checkout_price_changed` event with the previous price
- **Live mode** (`/livestreams-admin/[id]/live`) — mobile-first dark-UI card grid optimised for use on a phone during a live session; available items shown as tappable cards, active checkouts and sold items in their own sections; auto-refreshes every 30 seconds
- **Claim modal** — admin enters buyer handle, platform (Instagram / TikTok / Other), and an optional price override with a required note; submitting marks the item `checkout_sent`, reserves the linked product with a 24-hour expiry timestamp, and returns a pre-written DM message with the buyer's token link for the admin to copy and send
- **Copy DM / Copy Link** buttons are permanently visible on `checkout_sent` rows — admin can re-send at any time without reopening the claim modal
- **Release** — admin can release any active checkout back to `available` at any time, which expires the Stripe session (if one was created), releases the product reservation, and logs a `released` event
- Full **event log** per item (`checkout_sent` / `checkout_started` / `paid` / `released` / `cancelled_by_buyer`) — visible in the detail view for audit and troubleshooting
- Checkout price can differ from the announced asking price (live negotiation) with a required override note for the record; price floor enforcement prevents accidental underselling
- **Backup-buyer queue** — if the first claimant doesn't pay, admin can offer the item to the next person in line without losing track of who asked first

**Buyer-facing checkout**

- Buyer receives an opaque token URL (`/livestream-checkout/[token]`) — never the raw Stripe URL — with `/expired` and `/invalid` fallback states for stale or unknown links
- Token page renders a branded BingBing Jade checkout page showing the claimed item (name, code, size, price) and a **shipping destination form**: country dropdown (29 supported countries) and a state field that appears only for US addresses
- **Live pricing breakdown** computed client-side via `lib/livestream-pricing.ts` as the buyer fills in their location — four line items: item price, zone-based flat-rate shipping (free for US), 5% transaction fee on (item + shipping), and 10.5% WA Sales Tax (Washington state residents only, applied on top of the full subtotal including the fee)
- **"Proceed to Checkout"** button creates a Stripe Checkout session server-side with those exact line items and redirects the buyer to pay; Stripe collects the full shipping address for fulfillment records
- Stripe sessions use **manual capture** (`capture_method: "manual"`) — the buyer's card is authorized immediately but not charged, giving a 24-hour change-of-mind window; admin captures from the order detail page after the window passes, or cancels the hold at zero cost if the buyer changes their mind
- If the buyer returns to the token link after starting Stripe checkout (e.g. clicked back or wants to change their country), the existing Stripe session is expired and a fresh one is created from their new selection — no duplicate charges possible
- **"Cancel my claim"** button with a confirmation step — buyer confirms, the claim is released (Stripe session expired, product reservation cleared, item reset to `available`), and a `cancelled_by_buyer` event is logged so the admin can see what happened and re-offer the item
- **Post-payment success page** shows livestream-specific copy ("your piece is reserved, ships shortly; email contact@bingbingjade.com within 24 hours to cancel") distinct from the Sourced-for-You authorization copy ("confirming availability with overseas partner")

**Webhook & fulfillment integration**

- Stripe `checkout.session.completed` fires on buyer payment → webhook creates an order (`source: 'livestream'`, `status: 'unpaid'`, `capture_status: 'authorized'` with `authorized_amount`, `authorized_at`, and `authorization_expires_at` for manual-capture sessions), records the shipping address and a `fee_breakdown` (shipping / transaction fee / tax) reconstructed from the Stripe session's line items, marks the item `paid`, marks the linked product `sold`, and logs a `paid` event. No `order_payments` row is written until the money is actually captured. Duplicate webhook deliveries are idempotent
- **Order-placed email** (`buildLivestreamOrderPlacedHtml` / `sendLivestreamOrderPlacedEmail` in `lib/orders.ts`) — subject `[Order Placed] Livestream piece {code} Reserved`; thanks the buyer for joining the livestream and supporting a small business, confirms the piece is secured, explains the 24-hour change-of-mind window (email contact@bingbingjade.com for a full refund; fees may apply after), lists the item and total authorized, shows the Stripe-collected shipping address for the buyer to verify, and links to the order tracking page. The same email is BCC'd to the shop, which doubles as the admin new-order notification (mirroring the Sourced-for-You flow)
- **Capture or release from `/orders-admin/[id]`** — livestream orders get channel-specific actions: *Capture Payment (after 24h window)* records the payment and creates the shipment; *Buyer Cancelled — Release Authorization* cancels the PaymentIntent (the buyer is never charged and Stripe keeps no fee), marks the order `customer_cancelled`, returns the linked product to `available`, marks the livestream item `cancelled` with an audit event, and skips the "piece unavailable" email used for sourcing orders. Capture is always a deliberate admin action, never automatic
- **Order tracking page** (`/orders/[orderNumber]`) shows a "Your Livestream Piece Is Secured" banner with cancellation instructions while the hold is open, normal fulfillment progress after capture, and a "you were never charged" message after a released hold
- Orders appear in `/orders-admin` alongside all other channels and support the same status updates, shipping timeline, and fulfillment tools
- **Product page reservation notice** — while an item's linked product is reserved, the public product page shows an amber banner informing visitors the piece is currently reserved, and hides the Add to Cart / WhatsApp / Contact buttons until the reservation expires or the item is released

### Reserved Listings & Deposit Reservations

Lets an admin hold a specific one-of-a-kind piece for a specific customer, gated by a code, with an optional deposit.

- Admin creates a reservation from the product record: recipient name/email/note, deposit amount, and an expiry
- The reservation code is **never stored in plaintext** — only its SHA-256 hash — and is shared with the customer out of band (DM, email, text)
- The product page shows a "Reserved" state with a code-entry unlock panel; only a correct code reveals the checkout flow for that customer
- Admin can optionally generate a real Stripe checkout link for the deposit; once paid, the deposit amount is credited against the item's final price at checkout (applied as a coupon reduction — the fee is still calculated on the pre-deposit subtotal so the deposit never distorts the transaction fee)
- Only one active (non-cancelled) reservation is allowed per product, enforced at the database level
- **Multi-installment deposits** — a reservation can be paid off across any number of Stripe checkout links of any size; each installment is tracked individually and idempotently (`reservation_deposit_payments`), so a second or third deposit link is never silently dropped; the deposit credit applied at final checkout is always re-derived server-side from the reservation's actual recorded payments, never trusted from the client

### Claims, Returns & Issue Resolution

A full post-delivery claims workflow — missing packages, damage, "not as described," and Ship Now sizing issues — spanning a customer-facing wizard, a dedicated admin queue, and a returns/inspection/resolution pipeline.

- **Customer submission wizard** at `/orders/[orderNumber]/claims/new` (`NewClaimWizard.tsx`) — four claim types: missing package, damaged item, not as described, doesn't fit (Ship Now items only — hidden automatically when every item on the order is Sourced for You, since sizing doesn't apply there)
  - **48-hour reporting window from delivery**, enforced for all four claim types (configurable per-type in `claim_windows`) — a countdown/deadline banner on the form, computed from the order's delivery date
  - Evidence requirements are data-driven per claim type (`claim_evidence_requirements`): damaged-item and not-as-described claims require photos (with a tips list, e.g. "shine your phone's flashlight through the stone to show cracks") and a written explanation; damaged-item claims also require packaging photos and an explicit packaging-retention acknowledgment before submitting
  - Real photo thumbnails (not just filenames) for staged uploads, with per-file upload-failure visibility rather than a silent/generic error
- **Customer claim status page** at `/orders/[orderNumber]/claims/[claimId]` — claim number, status, affected items, evidence thumbnails, action timeline, return-shipment tracking, and the resolution summary once issued; customers can report a return drop-off from this page
- **Admin queue** at `/claims-admin` — filterable by responsibility (Needs BBJ Action / Waiting on Customer / Waiting on Carrier / Waiting on Insurance / Waiting on Vendor / Returns In Transit / Inspecting / Resolution Needed / Closed), plus free-text search across claim #, order #, customer, tracking number, SKU, and certificate ID
- **Admin claim detail** at `/claims-admin/[claimId]` — full evidence gallery, editable status/priority/assignment, the returns sub-workflow (record a prepaid return label, track drop-off, confirm carrier acceptance, record inspection result, restock the item), and a financial ledger (`claim_financial_events`) covering refunds, credit issuance, restocking fees, and reimbursements
- **Resolution issuance** (admin-only) — one action records the decision (full/partial cash refund, store credit, exchange credit, replacement merchandise, repair/restoration, a combination, or denied) and, in the same call, issues a real Stripe refund against the order's original PaymentIntent and/or store/exchange credit via the existing Store Credit ledger
- **Reopen** — admin can reopen a closed/resolved claim with a required reason, tracked for audit visibility
- **Access control** — `/claims-admin` is gated the same way as `/orders-admin` (admin or the legacy "partner" approved-user role); a Catalog Contributor employee session is explicitly blocked, since this is financial/customer-dispute data outside that role's scope
- **Eligibility engine** — computed automatically at submission (eligible / ineligible / requires admin review), admin-overridable with a required reason
- **Immutable snapshots** — each claim snapshots the order's shipment state and affected items' names/prices/SKUs at the moment it's opened, so the claim stays accurate even if the underlying listing or shipment changes later

### Inventory Investments & Performance Management

A capital-tracking system for inventory, at `/inventory-investments`. It answers questions a sales report can't: how much capital is tied up in stock, how fast each purchase paid itself back, and which sourcing approach earns the most. It extends the original Inventory Batches feature instead of replacing it. Existing batches, allocations and partner settlements kept working unchanged.

**Three sourcing methods, one model**

| Method | What it is | Cost basis |
|---|---|---|
| **Supplier Batches** (`/inventory-batches`, the original system) | Merchandise bought through a supplier or overseas purchasing partner | One batch total, allocated to products (manual / proportional / equal) |
| **Self-Sourced Individual Items** | A piece bought on its own on a sourcing trip (a market stall, a single vendor) | That piece's own purchase price |
| **Self-Sourced Batches** | A group bought directly, with every piece's price known | Each piece's own price, plus an allocated share of shared shipping, duties and certification |

Every physical unit is one row in `inventory_batch_items`, whatever the method. A unit with no batch is an individual item. A partial unique index on `product_id` guarantees a product can only carry acquisition cost in one place, and moving a unit between batches only changes the row's parent. Its original purchase date, currency, amount, exchange rate, product link and sales history all stay as they were.

**Capabilities**

- **Multi-currency acquisition cost with historical rates.** A purchase stores the original amount, its currency (CNY / VND / USD), and the exchange rate used at the time. Default rates (CNY 6.45, VND 25,000 per USD) are admin-configurable internal rates, not live market rates. They only pre-fill new purchases, so changing a default never rewrites history. An optional *actual USD paid* overrides the rate-converted estimate while the original amount and estimate are kept, and the UI labels every cost as either "paid" or "est.".
- **Landed cost and shared-cost allocation.** Landed cost is goods + allocated shared costs + item expenses classified as *capitalized*. Shared batch costs can be split equally, by item cost, or manually. Allocation uses a largest-remainder split so the parts always add up to the total exactly, and any manual allocation that leaves money unassigned (or assigns too much) is reported rather than silently dropped. Item expenses each carry an explicit accounting classification (capitalized / selling / operating) instead of everything being treated as COGS.
- **Retail pricing calculator.** It computes contribution profit, margin, ROI, the retail-to-cost multiplier, the break-even price, and a suggested price for a target margin. It runs on the same formula module as server-side reporting. Customers pay a transaction fee, so the card processing fee isn't assumed to be a cost: the unrecovered selling-cost % is configurable. Suggestions never change a live product price.
- **Capital recovery and break-even reconstruction.** Each investment's dated money events (sales, refunds, store-credit refunds, chargebacks, supplier refunds on returned stock) are replayed in order. The break-even date is the first moment cumulative net proceeds reach the investment, and it is never estimated from today's totals. If refunds later push the total back under, the first break-even date is kept, the status becomes *reversed*, and any later re-recovery is tracked separately. Each investment gets a step-chart timeline against its investment threshold.
- **Realized vs. projected, kept apart.** The system tracks total investment, realized merchandise revenue, realized COGS (landed cost of units actually sold), gross profit, net attributable proceeds, contribution, remaining inventory at cost, and a cost reconciliation (sold + held + written off + unallocated = investment). Projected retail and projected contribution are labelled as projections. The legacy "revenue − entire batch cost" figure is kept for backward compatibility and relabelled as a capital-recovery view.
- **Order-line attribution.** Money events come from the Sales & Tax report engine, the same Stripe-reconciled, refund-aware event stream used for tax reporting. Each event is split across an order's lines by line value, so a multi-item order never credits its whole total to every product. Sales tax, shipping and insurance are excluded, and the customer-paid fee is netted against the actual processing fee so it is neither assumed absorbed nor counted twice. Authorized-only, failed and unpaid payments never produce an event, so they can't count as proceeds.
- **Multi-stage break-even: purchase, receipt and listing.** The break-even *date* is computed once. Elapsed time is then measured from three starting points, each answering a different question. **Received → Break-Even** is the headline operational measure: time from stock physically on hand to capital recovered. **Purchase → Break-Even** measures capital efficiency: how long the money was out. **Listed → Break-Even** measures selling efficiency. A selector applies the chosen basis consistently to KPIs, comparison tables and the CSV export. A missing received date is shown as N/A and never replaced with the purchase date. Presales that recover capital before the stock arrives are labelled "recovered before receipt" instead of producing negative durations. Investments still recovering show time elapsed since receipt and are never averaged in as 0 days. Every duration statistic reports its sample size, missing-date count and pending count.
- **Listing efficiency vs. selling performance.** Inventory is often listed in waves over weeks, so a low sell-through can mean slow *listing* rather than weak *demand*. The two are separated. **Listing completion** is units ever published ÷ units purchased. **Listed sell-through** is sold listed units ÷ units ever listed. **Total sell-through** is sold ÷ purchased. Also tracked: capital parked in unpublished stock, the median age of unlisted and listed-unsold stock, listing preparation time (received → listed) and selling time (listed → sold) per unit, and the days to reach 50% and 100% listed and to sell out. "Linked to a product" and "actually published" are counted separately. Units sold without a public listing (DM, livestream) are reported on their own instead of inflating listed sell-through. A returned-then-resold unit is counted once, at the sale that stands.
- **Physical inventory independent of storefront products.** A purchased piece is inventory from the moment it's recorded, before it's photographed, listed or even linked to a website product. Four counts are tracked separately: purchased, linked to a product, published, and sold. Linking is never treated as publishing, and an unlinked piece is never treated as missing. When a batch's cost hasn't been allocated to its items yet, those items are marked *allocation pending* rather than "$0, free". Held-capital and aging figures add their equal share of the unallocated cost (an estimate for reporting only, never saved as an allocation). Allocated cost, unallocated cost and sold cost always reconcile to the batch total. On the production portfolio, this showed that capital held in stock was several times higher than the allocated-cost figure alone had suggested.
- **Item-level inventory management and bulk operations.** Every batch line item can be edited in place: description, certificate, allocation method, allocated cost, selling expense, internal planned retail, notes, and product link / unlink / replace. Edits keep the same inventory id, history and audit trail, and a product can't back two items. Items can be added in bulk from a list of certificate numbers. Checkbox selection supports bulk updates of selling expense or allocation method, with confirmation before customized values are overwritten.
- **Configurable financial defaults.** New items default to *Proportional* cost allocation and an admin-configurable estimated selling expense ($20 for shipping + packaging). An explicit $0 is kept, and existing items are never changed. The selling expense is never part of acquisition cost. It counts in projected contribution while an item is unsold and is deducted only when the item sells.
- **Hybrid cost allocation (supplier batches).** "Preview allocation" on a batch runs one deterministic planner (`lib/inventory-investments/allocation.ts`) for every method: manual and locked costs are kept first, the rest of the batch cost is the pool, and the pool is split by weight. Proportional items weigh by their reference price. Equal items get the neutral weight, the average of the proportional weights, so they are equal to each other. Rounding uses a largest-remainder split, so totals reconcile to the cent and can never exceed the batch cost. Reference price order: manual reference → preserved original retail (never the sale price; saved the first time it's used) → planned retail → batch estimate for items without a price (average by default; median, default price, hold back, or equal). When no item has a price, all items get an equal share. Purchased units that aren't recorded yet keep their share reserved at batch level. Use "Create missing items" to make idempotent placeholders for them. The preview shows every item's current price, reference, source, previous → proposed cost, and the effect on sold items' COGS and profit. Apply writes everything in one database transaction (`apply_inventory_allocation`) and adds a row to `inventory_allocation_runs`. Changing a sold item's cost requires a confirmation and a reason.
- **Allocation statuses.** Unallocated → Provisional (allocated, but uses estimates or has unrecorded units) → Finalized (reviewed; requires 100% allocated) → Locked (frozen). Finalized and locked batches refuse cost, method, reference and lock edits until reopened with a reason. Completeness (% allocated) is shown separately from reliability (status). Batch cards, the overview, the CSV export, data quality ("Provisional cost allocations") and the AI analyst all show provisional costs as estimates. "Recalculation recommended" appears when prices, items or methods have changed since the last apply.
- **Historical milestone reconstruction.** Each investment shows a lifecycle timeline (Purchased → Received → First Listed → First Sale → Break-Even → Sold Out) rebuilt from recorded dates, with elapsed days between stages. Milestones that haven't happened yet are shown as pending, never as estimated dates. First-listing dates come from the product's first-publish timestamp, which renewals don't change, so relisting never resets a listing age. Where a publish time was never recorded or was backfilled by an older migration, the date is flagged as an estimate. A draft's creation date is never treated as a listing date.
- **Sourcing trips.** A trip groups individual items, self-sourced batches and supplier batches, plus travel expenses. Trip expenses are stored in the existing `business_expenses` ledger (linked, never duplicated), so they appear in the P&L exactly once and `business_use_percent` keeps personal portions out. Each trip reports two milestones: *inventory break-even* (landed cost only) and *full-trip break-even* (plus the business share of travel).
- **Inventory aging and lifecycle.** Unsold stock is bucketed by age since purchase and since listing (0–30 … 365+ days), with drill-down to the pieces, plus flags for stagnant listings and pieces bought but never listed. Lifecycle status is derived from the linked product and its orders, so the store stays the single source of truth for availability. Only outcomes the store can't express (damaged, lost, written off, returned to supplier) are recorded on the inventory record. Age alone never changes availability.
- **Portfolio analytics.** Sourcing methods are compared with revenue-weighted margins (not averages of percentages), alongside per-investment and per-unit medians. Break-even durations show their sample size, and investments that haven't recovered yet are reported with their age rather than silently left out. There are also comparisons by product category and by trip. Filters keep *purchase cohort* ("stock bought in November and how it performed since") separate from *sales period* ("money that moved in November").
- **Bulk entry.** A spreadsheet-style grid supports shared defaults, per-row overrides, duplicate rows, paste from Excel / Google Sheets, CSV import with a preview step, row-level validation, and duplicate-certificate detection. Saving is all-or-nothing, and every row carries a client-generated id with a unique constraint, so a retry or double-click can't create duplicate units.
- **Audit trail and documents.** Cost corrections, rate overrides, product link/unlink, transfers, dispositions, archival and allocation changes are written to `audit_logs` with before/after values and an optional reason. Receipts, invoices, remittances, certificates and customs papers are uploaded straight to a private bucket via signed upload URLs, and downloads use 5-minute signed URLs.
- **CSV export** of units (original currency, historical rate, USD cost, landed cost, sale outcome) and investments. It reuses the Sales & Tax CSV writer, which handles formula-injection escaping and Excel-compatible encoding.
- **Safe deletion.** Records whose products have order history can only be archived, not deleted. Archiving never touches the linked product listing.

**Supplier batches (the original system, still in place)**

- A batch represents one shipment or partner order. It tracks total batch cost, partner payments (money a sourcing partner contributes to or draws from the batch), item count, and per-item expenses (e.g. absorbed shipping). Partner money is shown separately and never treated as sales revenue or inventory cost.
- Batch cards now also show capital recovered, the remaining amount to recover, days to break even (or current age), and recovery status. A "missing items" banner still appears when the declared item count doesn't match the products linked.
- **Certificate ID per item**: required when adding a product to a batch, editable inline afterward (`inventory_batch_items.certificate_id`).
- Products that sold before they were linked to a batch are still attributed correctly, because attribution follows the product's order history, not the link date.
- When a batch's cost hasn't been allocated to its products, sold units carry $0 COGS. The system flags this as *COGS understated*, so an inflated margin can't be mistaken for a real one.

```mermaid
flowchart LR
  subgraph Sourcing["Inventory sourcing methods"]
    SB[Supplier batches]
    II[Self-sourced individual items]
    SSB[Self-sourced batches]
    TR[Sourcing trips + travel expenses]
  end
  subgraph Engine["lib/inventory-investments (pure, cents-based)"]
    M[money.ts<br/>conversion · allocation]
    A[attribution.ts<br/>order-line split]
    R[recovery.ts<br/>chronological break-even]
    X[metrics.ts<br/>landed cost · realized/projected · aging · trips]
  end
  subgraph Existing["Existing systems (unchanged)"]
    P[(products)]
    O[(orders · order_items)]
    S[Sales & Tax report engine<br/>Stripe-reconciled money events]
    BE[(business_expenses)]
  end
  SB & II & SSB --> M --> X
  TR --> BE --> X
  O --> S --> A --> X
  P --> X
  X --> R
  X --> UI[Admin: overview · batches · items · trips · analytics · CSV]
```

**Engineering highlights**

- Built a unified inventory investment model covering three procurement methods by extending the existing schema (`migration_134`, additive only: nullable columns, a DB default that classified every historical batch automatically, a partial unique index to stop the same product's cost being counted twice). Existing records needed no manual migration; the only backfill gives each existing unit an `INV-` code.
- Implemented chronological, refund-aware capital-recovery reconstruction from order-level transaction events. It keeps the original break-even date when refunds reverse a recovery, and flags incomplete historical data instead of guessing.
- Made all financial math exact: integer cents throughout, BigInt-scaled currency conversion (no floating-point drift on VND amounts), and largest-remainder allocation that always reconciles to the total.
- Reused the existing Sales & Tax event engine for order-line attribution, which avoided a second, divergent definition of revenue and refunds.
- Before release, ran the engine read-only against all production supplier batches. Every batch's costs reconciled to the cent, and "sold" status matched recorded sales for every unit. The run also surfaced batches whose cost had never been allocated to products.
- Separated listing delays from demand. Received-, purchase- and listing-based break-even durations, listing completion and listed sell-through are computed from historical milestones with explicit sample sizes and missing-data counts. On real data this showed that a large share of unsold capital sat in stock that hadn't been listed yet, rather than stock that wasn't selling.
- Separated physical inventory from storefront associations and made unallocated acquisition cost visible in capital-held reporting without double counting. On production data, verified against a batch of 11 unlinked, unallocated pieces: every count, average and reconciliation matched the expected values exactly.
- Built an AI analysis layer grounded in the deterministic financial engine. The model only interprets a validated analytics snapshot. Its schema-constrained output passes a validator that drops figures, metrics, records and links it can't match to computed data. Analyses are cached by snapshot hash, deduplicated, rate-limited and cost-logged. 31 tests cover the trust boundary: fabricated figures, invalid structures, prompt injection, admin-only access, cache reuse, in-flight dedup, read-only behaviour, and graceful degradation when the provider is unavailable.
- Added 117 Vitest tests: unlinked inventory counts, pending allocation, selling-expense defaults and overrides, in-place line-item edits, bulk create idempotency, reconcilable proportional allocation, currency precision, missing received dates, presales, staggered listings, estimated listing dates, returned-then-resold units, allocation rounding, every break-even and reversal scenario, multi-product attribution, write-offs, trip double-counting, CSV formula injection, admin-only authorization on all 16 new endpoints, bulk-save atomicity and idempotency, and a static check that every new table has RLS enabled.

### AI Inventory Analyst

A plain-English analysis layer over Inventory Investments, for an owner who isn't an accountant. It explains what the numbers mean, flags problems and suggests next steps. It never calculates or changes anything.

```mermaid
flowchart LR
  D[(Inventory, orders,<br/>refunds, expenses)] --> E[Deterministic<br/>financial engine]
  E --> Q[Data-quality &<br/>reliability checks]
  Q --> S[Structured analytics<br/>snapshot + hash]
  S -->|unchanged hash| C[(Cached analysis)]
  S -->|on demand| M[Claude: interpret only]
  M --> V[Validator: schema,<br/>metric ids, entity refs,<br/>figure verification]
  V --> C
  C --> UI[Admin: executive summary,<br/>action center, Q&A]
```

- **Grounded in the deterministic engine.** The model gets a structured analytics snapshot: metric values with units, calculation definitions, a reliability state for each metric, a like-for-like period comparison, entity references, and data-quality findings. It is told to interpret, not calculate. Its output is JSON constrained by a schema (structured outputs). Before anything is stored or shown, a validator removes unknown metric ids and unknown entity references. It also strips any sentence whose `$` or `%` figure doesn't match a number the engine produced (within rounding). Links in the Action Center are never taken from model text; they're built server-side from a fixed destination list and validated record ids. Figures in the metric chips beside each insight come from the current snapshot, not from the model.
- **Executive summary and Action Center.** These sit on the Overview and on every batch, item and sourcing-trip page. The summary is split into what's going well, concerns, opportunities, data limitations and next steps. Each recommendation has a priority, the supporting metrics, the records involved and a direct link. Built-in rules keep the language honest: contribution and recovery are never called net profit; nothing is graded without a target, comparison period or reference point; cash or solvency is never inferred from inventory metrics; and recent trips aren't judged before their stock has been on sale long enough.
- **Financial reliability engine (deterministic, no AI).** Thirteen checks run before anything reaches the model: unallocated batch cost (COGS understated, so margins overstated), unlinked or unrecorded items, missing prices, missing dates, estimated listing dates, estimated refund splits, missing exchange rates, trips with no travel expenses, and Stripe sync notices. Each metric is marked *reliable*, *incomplete* or *not assessable* under explicit materiality rules rather than an invented confidence score. The checks are shown on the dashboard even when the AI is off.
- **Metric explanations.** KPI info popovers are deterministic content from one shared definitions module, the same text the model receives. Each covers what the metric means, why it matters, how it's calculated, its limits, and whether it's realized or projected.
- **Ask your analyst.** A Q&A box backed by eight narrow read-only tools over the engine's output: portfolio summary, ranked investments, investment detail, trip detail, categories, aging, period comparison and data quality. There's no SQL access and no write path. Answers state their scope, period and limitations. When the data can't answer a question, the reply says what information would be needed instead of guessing.
- **Like-for-like history.** Comparison periods are week, month, quarter, year or custom. Each compares the current period to date with the same elapsed length of the previous period. Sales-period and purchase-cohort figures are kept apart, and stock levels at each period end are rebuilt from recorded dates.
- **Cost control.** Analysis runs only when an admin clicks Generate. The result is stored with a hash of the snapshot's financial content, deliberately ignoring fields that change just because a day passed. While the data is unchanged, clicking again reuses the stored analysis with no model call; when it changes, the panel shows a "data changed" indicator instead of regenerating automatically. A partial unique index stops two identical runs at once, and hourly request caps apply. Every call is logged with its token usage and estimated cost. The stable system prompt is prompt-cached.
- **Safety and degradation.** The analyst is admin-only on every endpoint and the API key stays on the server. Only aggregated figures are sent: no customer names, emails, addresses, order contents or documents. Admin-typed names are sanitized and fenced as untrusted data, and the prompt says never to follow instructions found in the data. Model refusals reroute through server-side fallback. If the AI is disabled, misconfigured, rate-limited or down, every financial page keeps working and the panel says why.

### Listing Health (`/admin/products/review`, migration_142)

Keeps the catalog honest. Sourced For You pieces belong to suppliers and can sell elsewhere, so each one comes up for an availability check 60 days after it was listed or last confirmed. Nothing is ever delisted automatically, and a pending review never hides a listing.

- **Queue** — metric cards, filters (age band, category, supplier, price, sale, premium), sorting and search, all paged in the database
- **Actions, single or bulk** — confirm, delist with a reason, snooze, exempt, relist. "Select all matching" is re-resolved on the server; if more pieces match than the admin confirmed, nothing runs. Each action carries an operation id, so a retry never applies twice
- **Mark sold** (migration_144) — marks a sourced listing and every size on it as sold. It stays on the storefront as sold; no order or revenue is recorded. Refused for owned stock (Ship Now or in an inventory batch), which needs an order instead. The sizes it changed are kept in the history
- **Over 30 days unconfirmed** (migration_145) — card and view for public, available Sourced For You listings not confirmed in 30+ days, alongside the 90 and 120 day ones
- **Protection** — reserved, deposit held, claimed in a livestream, in checkout, payment authorized or on an active order: can't be delisted or marked sold. Checked in the database under a row lock
- **Delisted ≠ sold ≠ archived** — delisting clears `is_published` and records why in `product_listing_state`. The URL stays and says the piece is unavailable (noindex, no price or cart). Both checkouts refuse it, including stale carts. No revenue, cost or order is touched. A sale through the shop is still recorded as an order
- **Inventory refresh tab** — Ship Now pieces that haven't been moved up in 90 days. Refreshing sets `renewed_at` (catalog order) and changes no original date
- **Fulfillment mismatch** — `quick_ship` decides what customers see; `inventory_type` is an older copy. The "Check fulfillment type" view sets both at once, and the add form, edit form and bulk Ship Now toggle keep them in step
- **Settings** — review interval, refresh interval, premium threshold, and optional intervals by regular price (off by default)
- **AI summary** — optional and on demand; explains counts computed by the database, and sentences with any other number are dropped. It can't take actions
- **History** — every action in `product_lifecycle_events` (append-only)

Review state is calculated (`listing_health` view), never stored. Code: `lib/listings/`, `app/api/admin/listing-health/`. The old `auto-archive-products` cron, which archived anything older than 30 days, is retired.

### Customer Reviews

- Customers can submit a review (rating, description, optional photo) tied to a delivered order; the post-delivery review window can be closed per-order from the admin order detail page once no longer wanted
- **Photo uploads go through an approval gate** — new reviews (and any photo) default to unapproved and are invisible on the public storefront until an admin approves them from `/reviews-admin` (All / Pending / Approved tabs)
- Admin review photo upload includes a crop step (fixed square aspect ratio) before saving
- Public display via `ReviewsCarousel` — responsive card grid (2/3/4 columns by viewport width, driven by inline style rather than CSS breakpoints to avoid rem-based drift), customer shown by initials rather than full name, click-to-expand modal for the full review and photo

### Business Expense Tracking

Part of `/full-detailed-accounting`, for fixed overhead separate from per-product COGS.

- **Vendor and payment-method autocomplete** — `expense_vendors` / `expense_payment_methods` lookup tables (separate from jade-sourcing vendors) are seeded from existing expense history and suggested as you type, so spend keeps rolling up under one canonical name instead of fragmenting across typos and variants
- **Summary view** grouped by vendor, payment method, and category, with CSV export
- **Manage panel** — merge two vendor/method entries into one (re-points all existing expense rows) or delete an unused one

### Customer Restriction System

A server-side fraud prevention layer that screens customers at checkout based on multiple identity signals.

- **Admin UI** at `/restricted-customers` — create, edit, and deactivate restriction records; each record stores email, phone, name, address fields, reason (fraud / chargeback / policy violation / manual admin review), severity, internal notes, and status
- **Multi-signal matching** in `lib/customer-restrictions.ts` at checkout time:
  - **Strong singles** (any single match sufficient): `customer_id`, `normalized_email`, `normalized_phone`, `full_address` fingerprint (`line1|city|postal|country`)
  - **Two-signal combinations** (both required): `name + address_line1`, `name + postal + city`, or `address_line1 + postal`
  - Signals not sufficient alone: name, city, postal, state, country
  - All inputs normalised before comparison (lowercase, strip punctuation, collapse whitespace)
- **Severity levels**:
  - `blocked` — checkout is hard-rejected with an error message; customer cannot proceed
  - `review` — checkout proceeds normally but the attempt is logged for admin visibility; useful for monitoring without disrupting orders
- **Attempt logging** — every match (blocked or review) writes a record to `blocked_checkout_attempts` with the matched signals, customer snapshot, and cart snapshot; accessible in the restriction detail panel
- Restriction check runs after cart validation, before Stripe session creation — no Stripe calls for blocked customers

### Partner Portal (Approved Users)

A separate authenticated portal for trusted vendor partners with a distinct `approved_session` cookie and HMAC-signed user ID.

- **Scoped product creation** — partners can add new listings; products are saved as `pending_approval = true` and hidden from the storefront until admin approves
- **Scoped product editing** — proposed edits are stored in a `pending_data` JSONB column; the live listing is untouched until admin approves; dismissed edits discard `pending_data`
- **Pending approval queue** — admin sees a dedicated section in `/products-admin` with approve/dismiss actions; dismissed new listings record `rejected_at` so partners can see why
- **Partner profile** (`/profile`) — shows pending submissions, rejected submissions with admin notes, token balance, token request history, and a Tasks placeholder
- **AI copy generation with token budget** — partners share the same Claude generation feature as admin but consume from a personal token balance (default 10); requests are blocked at 0 tokens with a clear error message; each successful generation atomically decrements the balance
- **Token request flow** — partner submits a request with an optional message; admin sees it in `/admin` profile with inline approve/deny, adjustable grant amount, and optional admin note; only one pending request allowed at a time
- **Access levels** — `standard` and `senior` (reserved for future expansion); `imported_price_vnd` (profit margin) is always stripped from partner-facing responses
- **Partner navbar** — full admin bar with links scoped to partner-accessible pages; logout redirects to `/approved-login`

### Employee Portal (Catalog Contributor Role)

A second, far more restricted authenticated role alongside the existing Partner Portal — for in-house staff who list products but shouldn't see vendor financials, approve their own work, or touch the legacy partner flow. Shares the same `approved_session` cookie infrastructure (`lib/approved-auth.ts`) via a new `role` column rather than a parallel auth system.

- **Employee listing workflow** at `/employee/[employeeId]` — an employee drafts a listing, submits it for approval, and it moves through awaiting-approval to approved-unpublished/published, or back to needs-adjustment/rejected on admin feedback. Status lives on `products.listing_status`, fully additive to the existing `is_published`/`pending_approval` columns the legacy partner flow uses
- **Versioned submissions** — every "Submit for Approval" click creates an immutable `listing_submissions` row (a JSONB snapshot of the full listing, including image/video paths, at that moment) rather than overwriting anything; `listing_reviews` records each admin decision (approve / approve & publish / request adjustment / reject / duplicate) against a submission, with employee-visible feedback required on anything but a clean approval
- **Atomic workflow transitions** — submit, review, publish, and payout actions are all `SECURITY DEFINER` Postgres functions, row-locked the same way the store-credit RPCs are, so two concurrent submits/reviews on the same listing can't race
- **Private draft media bucket** (`jade-employee-drafts`) — employee-uploaded images/videos live here while a listing is in any pre-publish state; on publish, the server copies the approved objects into the public product buckets and rewrites the product's paths
- **Employee compensation** — approving a listing creates exactly one compensation credit at the employee's current per-listing rate (snapshotted, so later rate changes never retroactively affect already-approved listings); a uniqueness constraint plus an atomic insert makes this immune to double-payment no matter how many times a listing is adjusted, resubmitted, or re-reviewed
- **Payouts** at `/admin/payouts` and `/employee/[employeeId]/pay` — admin creates a payout for an employee over a custom date range; creating it locks and claims every eligible unpaid, unrevoked credit in that window so it can't be claimed by two overlapping payouts, and pins the exact credit/product rows included. Payouts carry bonus/adjustment/deduction amounts; marking one paid locks its items, cancelling an unpaid one frees its credits back to unpaid — a paid payout can only be corrected via a new payout, never edited retroactively
- **Admin-only product financials** — minimum acceptable price, estimated fees/profit/margin, and private review notes live in a separate table with no public read policy, never queried by any employee-facing code path
- **Account management** — admin can suspend/terminate an employee, toggle per-employee vendor-list visibility (defaults off), revoke all of an employee's active sessions instantly (a per-user session-version check against the signed cookie — no global secret rotation needed), and reassign another employee's in-progress drafts when an account is suspended mid-work
- **Generic audit log** (`audit_logs`) — actor/action/entity/before/after/metadata, written on every role/status change, submission/review transition, credit revocation, and payout transition; intentionally generic so other admin flows (the Service Request platform also uses it) can reuse it rather than building their own

### Restoration & Preservation Services (Generalized Service Request Platform)

A config-driven service workflow underneath the `/restoration` intake form — adding a new paid service line is a database row, not new code.

- **Service catalog** (`services` table) — each row fully describes one service's pricing, timeline, and workflow: instant purchase, authorization hold, or quote required. Seeded with the three real services: Standard Polishing ($100, or $50 for verified existing clients — authorization-hold), Silver Protective Wrapping, and Gold Protective Wrapping (both quote-required, custom pricing per piece)
- **Image-before-payment invariant** — a service request and its photo attachments must exist and be validated server-side (image count, each storage object confirmed to actually exist) *before* any Stripe interaction; the webhook only ever updates a pre-existing request, never creates one
- **Existing-client verification discount** — a customer claiming the discounted rate must supply a prior order number, looked up and confirmed against the `orders` table before the discount is applied
- **Authorization-hold payment** (Standard Polishing) — reuses the same manual-capture Stripe pattern as Sourced for You orders: admin reviews the uploaded photos and either captures payment or releases the hold (never a refund) before the customer is actually charged
- **Quote-required flow** (Silver/Gold Wrapping) — admin reviews photos and sends a custom quote (amount + notes + expiry); the customer accepts it from their tracker page, generating a Stripe checkout session for the exact quoted amount
- **Request More Images** — admin can bounce a request back to the customer for additional photos without declining it outright
- **Customer tracker page** at `/service-requests/[token]` — capability-token link (no login), mirroring the order-tracking page pattern
- **Admin queue** at `/admin/service-requests` — list + detail view per request with the full photo set, internal notes, and an audit-logged status timeline
- Request numbers are human-friendly (`SR-1001`, `SR-1002`, …), generated the same way as `BBJ-` order numbers

### BingBing Gallery

A public, brand-only masonry photo gallery at `/bingbing-gallery` — separate from the shoppable Collections/Lookbook system — for pure brand/lifestyle imagery with the BingBing logo baked directly into each photo.

- **Admin upload tool** at `/upload-bingbing-gallery` — upload raw images, then click/drag to choose the exact logo position per image as x/y percentage coordinates (not the fixed category-based position used for product photos)
- **Shared watermark pipeline** — reuses the same Sharp-based compositor (`lib/watermark.ts`) as product images, just with an arbitrary position instead of the bangle/necklace-vs-everything-else rule
- **Public masonry display** — responsive CSS masonry grid served from a dedicated public storage bucket; tap/click a tile to expand into a lightbox; images render non-draggable in both views as light right-click/drag-save deterrence
- Each row supports a publish flag (draft/hide without deleting) and manual sort order

### Image Processing Pipeline

Every product photo goes through one server-side Sharp pipeline (`lib/watermark.ts`):

1. **EXIF rotation correction** — eliminates sideways iPhone photos
2. **Resize to 2000px max** — reduces 15–20 MB originals by ~70%
3. **Watermark compositing** — SVG logo rasterized by Sharp (cached per output width) at 70% opacity; placement is chosen per listing (see below):
   - **Center** — center-right (right edge 30% in from the right, vertically centered); default for bangles and necklaces
   - **Bottom left** — 10% from the left and bottom edges; default for every other category
4. **Single WebP encode at quality 90** — one-pass pipeline, no double compression
5. Watermarked output stored at `wm/<id>.webp` in the public `jade-images` bucket; the clean (pre-watermark) source sits next to it at `originals/<id>`, so any published image can be re-processed later without watermarking a watermark
6. **SKU assignment** — each product gets a unique 8-digit SKU on creation; every original photo added to the listing is recorded in `product_original_images` against that SKU for vendor provenance

### Background Image Uploads (`/add`, `/edit`)

The admin still crops every photo by hand, but uploading no longer waits for the Add Product click. Previously every image was sent one at a time through a Vercel function at submit, followed by a second sequential loop re-uploading every original; a 30-photo listing meant ~60 sequential requests and 1–3 minutes of waiting.

- **On crop confirm** the crop modal closes instantly and returns crop coordinates; the image is rendered in a **Web Worker** (`OffscreenCanvas` + `createImageBitmap`, EXIF-oriented; main-thread fallback), uploaded **straight to Storage** via a single-use signed URL (no Vercel body-size limit), then watermarked on the server with the pipeline above
- **Bounded queue** (`lib/product-images/queue.ts`) — at most 2 images rendering and 4 uploading at once; originals upload once each at low priority. Measured server-side: watermarking 30 real photos takes 3.0s at 4-way concurrency vs 11.4s sequentially, with byte-identical output
- **Quality** — crops keep full source resolution at JPEG 0.95 before the single WebP encode; no automatic enhancement (saturation / vibrance stay manual)
- **Per-image lifecycle** — Awaiting crop → Queued → Processing → Uploading → Uploaded (or Failed), shown on each tile with a progress summary (selected / cropped / uploading / uploaded / failed), per-image retry and *Retry all failed*. Photos with no crop chosen can be uploaded with **Use as-is**
- **Listing-level logo placement** — Center / Bottom left selector, defaulting by category; a manual choice is never overridden by a later category change, and *Reset to category default* restores it. Changing it re-watermarks finished photos **from their clean source on the server** — nothing is re-uploaded and the logo is never applied twice. Tiles preview where the logo will go
- **Revisions** — re-crop (always from the untouched original), placement change and retry each bump the image's revision; a result for an older revision is discarded on both the client and the server, so a slow stale upload can never replace a newer crop
- **Remove / reorder** — remove cancels in-flight work and the server refuses any late completion and deletes the files; reorder only changes order (index 0 = cover)
- **Fast, safe finalize** — Add Product / Save verifies every path is the latest finished upload of the caller's session (`verifySessionImages`), blocks on anything uncropped or failed, then writes the product row and links the session (`finalizeSession`). A duplicate submit of the same listing (same SKU + same image paths) completes idempotently instead of creating a second product; the SKU is regenerated after each successful add
- **Draft recovery (`/add`)** — originals, crop settings and form fields are kept in IndexedDB; after a refresh a banner offers *Restore* (finished uploads are recovered from the server, not re-sent) or *Discard* (deletes the session's files). The tab warns before closing while uploads are running
- **Unsaved listings on every device (`/add`, migration_141)** — the same snapshot (no image bytes) is mirrored to `listing_drafts`, so a listing started on a phone is offered on the laptop too ("started on your iPhone"). Restoring there brings back finished photos as uploaded and re-downloads the untouched originals for cropping; photos still mid-upload on the other device can't come along and are reported. Discarding or saving closes it everywhere. Open drafts keep their uploads past the cleanup TTL for 7 days. Without the migration, drafts stay on the device as before
- **Works on phones with 30+ photos** — tiles show small thumbnails (≤ 480px, made one at a time, `lib/product-images/thumbs.ts`) instead of decoding every full-resolution photo, which used to run iPhone Safari out of memory while cropping or scrolling. Finished crops are released from memory once their source is uploaded. Uploaded quality is unaffected
- **`/edit`** — published photos stay as they are until Save and are never re-watermarked; *Re-apply logo placement to published photos* re-processes them from their clean originals when available, using the source path recorded for each upload (file names only pair up as a fallback for older photos). Leaving without saving discards the session's uploads
- **Catalog contributors** — same flow, writing only to the private `jade-employee-drafts` bucket with no separate originals copy (unchanged rules)
- **Cleanup** — `/api/cron/cleanup-image-uploads` (daily) expires sessions untouched for `IMAGE_UPLOAD_SESSION_TTL_HOURS` (default 72) and deletes their files. Nothing is ever deleted while a product, product option, pending partner edit or employee submission references it (`image_path_is_referenced()`), and finalized images are never touched
- **Security** — tracking table `product_image_uploads` (migration 138) has RLS on with no policies (service role only); the browser only ever receives single-use signed upload URLs, and each session is bound to the account that created it

### Payment & Order Processing

- **Server-side cart validation** — every item re-fetched from DB; sold-out items rejected before reaching Stripe
- **Server-side discount validation** — `validateDiscount()` runs at checkout time; client-reported discount amount is ignored; only the server's recomputed amount is used
- **Compact metadata encoding** — cart items serialised as `{p, o?, $}` chunked across `items_0`, `items_1`, … keys (≤500 chars/value Stripe limit)
- **Idempotent webhook handler** — `orders.stripe_session_id` UNIQUE constraint; `23505` error code handled to prevent Stripe retry loops
- **Automatic inventory update** — webhook marks purchased options sold, auto-marks parent product sold when all options are sold
- **ISR cache invalidation** — webhook triggers `/api/revalidate` to clear Next.js cache for product pages immediately
- **Manual capture (authorize-then-capture) for every product checkout** — the customer's payment method is authorized at checkout (`payment_intent_data.capture_method: "manual"`) and charged only when an admin captures it:
  - **Sourced for You** — overseas one-of-a-kind pieces start as *Awaiting Vendor Confirmation*; admin actions: **Confirm Available & Capture Payment** (sends the order-confirmed email) or **Piece Unavailable — Release Authorization**
  - **Ship Now** — the piece is in hand, so the order is *Order Confirmed* immediately and the customer gets the order-confirmed email worded as an authorization ("Your piece is secured", total authorized, 24-hour cancellation window). Admin actions: **Capture Payment (after 24h window)** — sends **no** email — or **Customer Cancelled — Release Authorization** (records `customer_cancelled`, puts the piece back on sale, sends an "Order cancelled — no charge" email). A mistaken order is cancelled by releasing the hold, so no Stripe fee is incurred. The checkout success page and order tracking page show a "Your piece is secured" hold notice
  - Admin sees a **Payment** card on the order detail page with a live-countdown capture deadline (color-coded Normal / Warning `<48h` / Urgent `<24h` / Expired); releasing cancels the hold, never a refund — nothing was charged
  - **Capture is always manual — no auto-capture.** The admin dashboard widget (*Authorized Payments to Capture or Release*) lists every held order with its type and stage (*Ready to capture* / *In 24h window · ready …* / *Awaiting vendor*) and deadline badge, and a **daily reminder email** (`/api/cron/authorization-reminders`, 8 AM Pacific) is sent to the shop when something needs action — Ship Now / livestream orders past the 24-hour window, Sourced for You orders awaiting the vendor, or any hold within 48 hours of expiring. Read-only: it never captures or releases. Shared logic in `lib/authorization-reminders.ts`
  - Card, Klarna, Afterpay/Clearpay, and Affirm are **all** manual-capture capable in this integration (verified end-to-end per method); each has its own real authorization window tracked on the order (card 7 days, Afterpay/Clearpay 13, Klarna 28, Affirm 30) — used for the admin deadline badge only, never to gate the actual capture/cancel decision, which always re-verifies the live Stripe PaymentIntent status first
  - Ship Now and Sourced for You items can't be mixed in one checkout — the two flows confirm, email and fulfil differently; blocked client- and server-side with a clear explanation
  - Fulfillment (shipment creation, inventory sold-marking follow-through, order-confirmation email) is deferred until capture; releasing an authorization restores the linked product to `available`
  - Idempotent throughout: admin capture/release routes use an atomic conditional DB update plus a Stripe `idempotencyKey`; a `payment_intent.succeeded`/`payment_intent.canceled` webhook reconciliation path catches the rare case where the admin route's own write didn't land
- **Shipping insurance acknowledgement** — customers must either opt in or explicitly acknowledge declining insurance before checkout submits; silently proceeding without a choice is blocked client-side with a scroll-to-and-highlight prompt; both states are persisted on the order (`shipping_insurance_accepted` / `shipping_insurance_declined_acknowledged`)
- **Server-side sales tax (WA only)** — computed authoritatively server-side via `stripe.tax.calculations.create()` right before the Stripe session is built; the client-submitted tax figure (`/api/stripe/calculate-tax`, used only for the cart preview) is never trusted, same trust boundary as price/discount elsewhere in checkout. Stripe Tax resolves the correct combined state+local rate per exact address; the taxable base passed in includes merchandise **and** shipping **and** shipping insurance, since WA law treats delivery charges and seller-added fees as part of the taxable "selling price" (RCW 82.08.010 / WAC 458-20-110) — omitting either under-collects tax. Applied identically in the main checkout route and the private sourcing offer pay route. Non-fatal on failure: an address Stripe Tax can't resolve falls back to $0 tax rather than blocking checkout or guessing a rate.

### Simplified Stripe-Hosted Checkout (feature-flagged)

Behind `NEXT_PUBLIC_CHECKOUT_FLOW=hosted`; the legacy checkout stays the default and the rollback path.

- **Cart page** (`app/checkout/HostedCheckoutClient.tsx`) shows only items, subtotal, a complimentary U.S. shipping and shipping-protection notice, a destination-country selector (plus a customs tax ID for the few countries that require one), a collapsed discount / referral / store-credit section, the Proceed button, a secure-checkout note and the Zelle/wire contact link. No transaction fee, insurance line or address form (an address is asked for only when store credit or a reservation deposit is applied, because those are payments and must not reduce the sales-tax base).
- **Stripe Checkout** (`/api/stripe/hosted-checkout`) collects email, name, shipping/billing address and payment; offers card, Apple Pay / Google Pay (via card), Link and, for U.S. orders, Klarna / Afterpay / Affirm; computes destination tax with Stripe Tax; and **authorizes only** (`capture_method: manual`). Shipping is limited to the selected country, so an international buyer can never pick complimentary U.S. shipping. All amounts are computed on the server from the database.
- **Piece holds** (`checkout_holds`, `claim_checkout_holds()`): claiming a cart is atomic. Two customers can't both authorize the same piece. A hold lasts the 31-minute session plus 5 minutes and is released when the session expires, is cancelled, or completes; a returning customer's previous session is expired.
- **After authorization** the order is created exactly as before (pieces marked sold = held while awaiting approval). `lib/order-review.ts` then checks the blacklist (email, unit-aware address, phone, customer) and possible first-order discount reuse, storing `orders.review_flags`. The admin sees a red **Blacklisted customer detected** or amber **Potential first-order discount abuse** banner, and a list badge. Approval of a blacklisted customer needs explicit confirmation, and the capture route re-checks the blacklist on the server. Nothing is auto-declined and no discount is removed.
- **Authorization lifecycle**: the real deadline comes from Stripe (`capture_before`) where available, otherwise an estimate labelled as such. An authorization that expires or is cancelled on Stripe sets `authorization_expired` / `authorization_canceled` and releases the piece, store credit, coupon redemption and pending referral exactly once (`lib/order-resources.ts`, guarded by `orders.resources_released_at`).
- **Webhook**: signature verified whenever a signature is present (always in live), events logged in `stripe_webhook_events` so a fully processed event is never re-run, PaymentIntent status verified before an order is treated as paid.

### Pricing Engine & Exchange Rates

- One module, `lib/pricing/engine.ts` (exact BigInt arithmetic), used by the add/edit forms, the server actions, the employee portal and accounting defaults.
- **Suggested price**: cost ÷ rate → × markup tier (unrounded USD cost; lower bound inclusive) → ÷ (1 − total buffer) → round **up** to the next price ending in 25 / 49 / 75 / 99. Tiers: <$1k 3.00, <$2k 2.70, <$3k 2.50, <$4k 2.30, <$5k 2.00, <$6k 1.90, <$8k 1.85, <$15k 1.70, <$20k 1.60, ≥$20k 1.50. Buffers (transaction 5%, insurance 3.5%, tax-related processing 0.5%, contingency 1% = 10%) are editable under Inventory Investments → Defaults. They are estimates baked into new prices and are not recorded as expenses. Every saved price also stores its **base selling price** (the price before the buffer, regular and sale independently), and each order line snapshots retail and base so reports can show *adjusted merchandise revenue* (actual × base ÷ retail) next to actual revenue. Legacy prices are re-priced only through the reviewed one-time migration in `scripts/legacy-price-migration.ts`; see `docs/checkout-pricing-rollout.md` §6.
- **Suggest only**: the add/edit forms show the suggestion with a breakdown. Only **Apply suggested price** copies it into the Display Price; nothing is auto-saved and sale prices are never touched. Existing prices never change automatically.
- **Per product**: imported currency (VND/CNY), amount, both rates used, USD acquisition cost and `pricing_model_version` (`v2_2026_12` when the saved price equals the server's suggestion, else `manual`; legacy products keep NULL). The add form remembers the last currency (localStorage) and optionally the rates for the session; the edit form loads the product's own currency and rates and re-saves cost only when it is changed.

### Discount & Referral System

A production-hardened discount engine with no stacking (exactly one discount source per order) and full abuse prevention. All validation is server-side — the client is never trusted for discount amounts.

**Sources (priority order):**

| Priority | Source | Amount | Eligibility |
|---|---|---|---|
| 1 | Explicit code → referral | Tiered ($10/$20) | New customers only, no self-referral, no duplicate |
| 2 | Explicit code → subscriber welcome coupon | Tiered ($10/$20) | Code tied to subscriber email, 30-day expiry, first order only |
| 3 | Explicit code → campaign | Configurable | Per campaign rules |
| 4 | Store credit — legacy auto-applied (`store_credit_ledger`) | Full balance (capped at subtotal) | Any customer with a positive balance, matched by email |
| 5 | Welcome (auto, legacy) | Tiered ($10/$20) | Pre-migration subscribers without a code |

**Tiered discount:** subtotal ≥ $150 → $20 off; subtotal < $150 → $10 off. Computed server-side at checkout time so cart-size manipulation cannot lock in the higher tier.

**Welcome coupon codes:**
- Each new subscriber receives a unique 6-digit numeric code (100000–999999) via the welcome email
- Code is cryptographically generated (`crypto.randomInt`), stored with a 30-day expiry in `email_subscribers`
- Validated by matching code to subscriber email — prevents sharing between accounts
- Collision-safe: up to 10 retry attempts on duplicate code generation
- **Abuse prevention:** after redemption, a shipping fingerprint (`phone|city|postal|country`) is stored on the subscriber record; duplicate fingerprints on separate redeemed coupons emit a server-side warning log; order still completes (no silent blocking)
- Backward compat: subscribers without a code (pre-migration) still receive auto-applied welcome discount; admin can generate codes for them via "Backfill Coupons" in `/subscribers-admin`
- **Soft-delete on unsubscribe** — unsubscribing sets `unsubscribed_at` rather than deleting the row; prevents a user from re-subscribing with the same email to receive a fresh coupon code
- **Per-recipient unsubscribe tokens** — each subscriber record has a `uuid` token used in email footers; unsubscribe links use this token rather than a base64-encoded email

**Referral program:**
- After a customer's first delivered order, they receive a referral code and an invite email
- Referred friend gets tiered discount on their first order
- Referrer earns $10 store credit when the referred friend's order is delivered (idempotent — reward issued exactly once, checked by referral status field)
- Self-referral and duplicate referral use are blocked server-side

**Campaign coupons:** `coupon_campaigns` table supports fixed/percent/tiered discount types, active date windows, new-customer restrictions, per-customer and global redemption caps. Created and managed from `/coupons-admin`.

**Personal customer coupons:** admin can issue one-time coupons to specific customers from `/coupons-admin` → "Customer Coupon":
- Customer field is a live search combobox (debounced, searches by name or email via `/api/admin/customers`)
- Purpose: "Thank You Note" or "Retention Encourage" — each generates distinct email copy
- Auto 3-month validity — `ends_at` is set to 90 days from creation, once, when the coupon is created; it is never recomputed afterwards (resending an email no longer resets it). Admins can change it intentionally with **Edit expiration** (see below)
- Optional scheduled send — leave blank to send immediately, or pick a future datetime; a Vercel cron job picks up pending sends daily (09:00 UTC)
- **Automatic reminder emails** — sent at 30 days ("still waiting", green) and 60 days ("expires soon", amber warning) after the original send, only if the coupon is still Active (unredeemed, unexpired, switched on); tracked via `reminder1_sent_at` / `reminder2_sent_at`. Because sends no longer overwrite `email_sent_at`, the schedule doesn't restart after a manual resend

**Giveaway coupons:** admin can issue never-expiring single-use coupons to anyone (including non-clients) from `/coupons-admin` → "Giveaway":
- Free-text recipient email — no customer search required; works for contest winners, influencers, or anyone not yet in the system
- Optional recipient name for internal labelling
- `never_expires: true` flag bypasses the 3-month auto-expiry that normally applies to customer coupons; `ends_at` is stored as `null`
- Sends the thank-you coupon email immediately on creation
- Shown with an amber "Giveaway" badge in the campaign table (distinguished from "Thank You" by `ends_at IS NULL`)

**Coupon status & email lifecycle** (`lib/coupon-status.ts`, `lib/coupon-lifecycle.ts`):
- **Effective status is computed, not stored** — the `active` flag is only the admin's on/off switch. Every surface (admin list, API routes, checkout validation, email eligibility, cron) derives the same status from the row and the clock: *Scheduled* (before `starts_at`), *Active*, *Expired* (past `ends_at`, even if `active` is still true), *Redeemed* (redemption cap reached) or *Inactive*. Checkout rejects anything not Active
- **Business timezone** — admin-chosen expiration dates are calendar days in America/Los_Angeles, stored as the last millisecond of that day; dates in emails and the admin UI are formatted in the same timezone
- **Edit expiration** — extend by 7 / 14 / 30 / 60 / 90 days (from the current expiry, or from today if already expired), pick a custom date, or remove the expiration; every change is written to `audit_logs` with the old/new date and reason. Toggling active never touches `ends_at`, and vice versa
- **Send Email** — *Initial*, *Reminder* or *Expiring soon*, all built from the stored row (the preview and the sent email are the same builder). Sending is refused for expired, redeemed, inactive or scheduled coupons; *Expiring soon* is refused for coupons with no expiry and warns when expiry is more than 7 days away. A short send lock prevents double sends, and delivery tracking (`last_email_sent_at`, `last_email_type`, per-type counters) never changes the coupon's expiry, status or redemptions
- **Race-safe redemption** — the redemption cap is enforced inside `redeem_coupon_campaign()` with a row lock (migration 137), so two simultaneous checkouts can't both use the last redemption
- **History** — `GET /api/admin/coupons/[id]` returns the coupon with its live redemption count and its email/expiration history

**Email subscribers (`/api/subscribe`):**
- Upserts email into `email_subscribers`; returns `{ alreadySubscribed: true }` for duplicates (idempotent, handles `23505` race)
- Generates and assigns a 6-digit coupon code with 30-day expiry (non-blocking; email failure does not fail subscription)
- Syncs `marketing_opt_in` on matching customer record

**Discount commit (`commitDiscount`):**
- Called from Stripe webhook after payment confirmed — never before
- Uses `.is("welcome_discount_redeemed_at", null)` guard for idempotency
- Inserts `coupon_redemptions` or `referrals` record; links IDs back to order
- On welcome source: stores shipping fingerprint for abuse detection

**Post-delivery flows (non-fatal, in admin orders PATCH):**
1. Set `first_delivered_order_at` on customer
2. If order has `referral_id`: call `processReferralRewardOnDelivery()`, send reward email to referrer
3. If first delivery: generate referral code via `ensureReferralCode()`, send referral invite email to customer

### Store Credit (Admin-Issued, Code-Redeemed)

A second, distinct store-credit system — separate tables, separate admin surface, and deliberately **not** the same mechanism as the legacy auto-applied `store_credit_ledger` balance above. Built for goodwill resolutions, cancellations, damaged/lost packages, returns, price adjustments, and VIP/loyalty credit, where an admin needs to issue a specific amount with specific conditions against a specific customer, redeemed by code rather than by email match alone.

- **Admin issuance** — `/store-credits-admin`, or an "Issue Store Credit" button directly on any order's detail page (pre-fills customer email, name, order number, currency). Required: amount, customer email, reason. Optional conditions: expiration date, valid-starting date, minimum merchandise subtotal, max line items in cart (`= 1` for single-item-only), Ship Now / Sourced for You / either, eligible or excluded products, sale/clearance exclusion, discount-code and other-store-credit stacking rules, single-use vs. reusable-until-zero, max $ or % of order per redemption
- **One shared condition formatter** — `getStoreCreditDisplayConditions()` generates the plain-English condition list from the structured fields; used identically by the admin issuance preview, the customer email, and checkout display, so wording can never drift between what's promised and what's enforced
- **Email preview** — both the issuance form (from in-progress draft fields, before the credit even exists) and the credit's detail page (for an already-issued credit) can render the exact email HTML a customer would receive, via a shared `buildStoreCreditEmailHtml()` builder
- **Checkout redemption** — a separate "Store credit code" field from the discount-code field; validated live, then fully re-validated server-side against current DB state (never trusts client-echoed amounts); reduces only the final amount sent to Stripe — merchandise subtotal, promotional discounts, shipping, insurance, and tax are computed exactly as normal and are unaffected by store credit
- **Concurrency-safe redemption** — a Postgres RPC function (`reserve_store_credit`, using `SELECT ... FOR UPDATE`) reserves the balance atomically at checkout-session creation, converts to a redemption on order completion, and releases automatically if the checkout session expires or fails — two simultaneous checkouts can't both spend the same balance
- **Orders fully covered by credit skip Stripe entirely** — no $0 PaymentIntent; the order is created through the same shared order-finalization path the webhook uses, just without a Stripe session
- **Refunds/cancellations restore credit before touching Stripe** — a goodwill credit can never be converted into a cash refund; only the amount actually charged through Stripe is ever refunded through Stripe
- **Full audit trail** — every issuance, reservation, redemption, release, restoration, admin adjustment, and revocation is an immutable row in `store_credit_transactions`; the cached balance on `store_credits` is always reconcilable by replaying the ledger
- **Admin management** — search/filter by email, code, order number, or reason; view full transaction history; resend the notification email; extend or remove expiration; increase/decrease balance with a required reason; revoke unused credit; transfer to another email with a required reason; export credits and the full ledger to CSV
- **Custom subject line** — admin can set one at issuance (falls back to an auto-generated "... — {Reason}" subject); reused automatically on resend
- **Refund-equivalent issuance requires a linked source order** — when the reason is a stand-in for a cash refund (canceled order / damaged or lost package / return), the form requires linking the original order so the accounting adjustment above can find it

**Note on the legacy system:** `store_credit_ledger` / `customers.store_credit_balance` (earned via referral rewards, auto-applied by email match, no code or conditions) is untouched and still earning-only — the reasoning below about unauthenticated spending risk still applies to *that* system specifically. It doesn't apply to the new code-based system, since redemption there requires possession of an unguessable, securely-generated code rather than just knowledge of an email address.

### Email System (Resend)

All transactional emails use custom branded HTML templates and are BCC'd to `contact@bingbingjade.com`. Subject lines are prefixed for Gmail filter-based sorting:

| Subject prefix | Emails |
|---|---|
| `[Order Placed]` | Order confirmation |
| `[Order Update]` | Status change, delivery date update, referral invite, referral reward |
| `[Subscriber]` | Welcome newsletter email |

**Admin broadcast email templates** (all with branded hero banners — full-bleed jade background image, dark gradient overlay, emerald eyebrow + white heading):
- **New Drops** (`/custom-emails-admin/new-drops`) — 1200px wide product showcase with photo grid; hero auto-cycles through caption variants
- **Blog Announcement** (`/custom-emails-admin/new-blog`) — 1200px wide; blog thumbnail used as hero background; title displayed as large h1 in the banner
- **Order Delay** (`/custom-emails-admin/order-delays`) — 600px transactional email with jade hero banner, order number displayed in banner, "Track My Order" button linking to customer's `/orders/[orderNumber]` page; supports multi-order batch send
- **Care Tips** (`/custom-emails-admin/care-tips`) — 600px transactional email with jade hero banner "Caring Tips for Your New Piece"; sent to customers with recently delivered orders (last 90 days by `created_at`)
- **Product Showcase** (`/product-email-admin`) — admin selects from recent published products and sends a curated showcase email to all subscribers; product cards rendered with image, name, category, and price
- **Collection Drops** (`/custom-emails-admin/collection-drops`) — announces a BingBing exclusive collection; compose UI selects a collection, pulls its hero image and featured scenes, and sends to all or selected subscribers with a full-width editorial hero and scene imagery
- **Customer coupon emails** — initial send (thank you / retention copy), plus automated reminders at 30 and 60 days
- **Campaign emails** (`/custom-emails-admin/campaign`) — seasonal and promotional broadcast emails with a 4-step compose UI:
  - **Step 1 — Preset picker:** 12 presets (Black Friday, Cyber Monday, Valentine's Day, Mother's Day, Women's Day, Birthday, Lunar New Year, Christmas, Anniversary, Flash Sale, VIP, Last Chance); each auto-populates subject, headline, intro, urgency line, CTA, and banner image; all fields editable
  - **Step 2 — Content editor:** subject, headline, intro paragraph, urgency line, CTA button text + link; optional discount block (fixed $ off or % off) with discount value, optional code, and optional expiry — displayed in the email as a luxury gold-bordered offer box with serif amount and dashed code box; on send, the discount code is automatically upserted into `coupon_campaigns` (`ignoreDuplicates: true` so existing codes are not overwritten)
  - **Step 3 — Featured products (optional):** multi-select grid of available products; selected products rendered as a 2-column card grid below the hero
  - **Step 4 — Recipients:** all subscribers or a manually selected subset via `SubscriberPicker`
  - Full-width hero banner: each preset has a corresponding image from `public/campaign_banners/` (JPEG); relative paths are resolved to absolute URLs at render time; falls back to the default jade Unsplash photo if no image is set
  - Preview modal before send; per-recipient HTML rendering (personalised unsubscribe tokens)

**Unsubscribe:** `/api/unsubscribe?token=<uuid>` sets `unsubscribed_at` on the subscriber record (soft delete) and renders a confirmation page. A subtle 10px light-gray link is embedded in welcome email footers (CAN-SPAM compliant, intentionally unobtrusive). Soft-deletion preserves coupon history and prevents re-subscribe coupon abuse.

---

## Project Structure

```
jade-shop/
├── app/
│   ├── page.tsx                        # Homepage — subscribe popup + featured carousel
│   ├── products/
│   │   ├── page.tsx                    # Listing — RSC, ISR, multi-filter, event pricing
│   │   └── [slug]/page.tsx             # Detail — SSG + ISR, SEO metadata
│   ├── collections/
│   │   └── [slug]/page.tsx             # Collection/lookbook — hero, editorial, scenes, product grid
│   ├── collections-admin/
│   │   ├── page.tsx                    # Collections list
│   │   └── [id]/CollectionAdminClient.tsx  # Scene + tag + product CMS
│   ├── sale/
│   │   └── [slug]/page.tsx             # Campaign event landing page
│   ├── campaigns-admin/
│   │   └── CampaignsAdminClient.tsx    # Campaign event CRUD
│   ├── orders/[orderNumber]/
│   │   ├── page.tsx                    # Order status page (server)
│   │   └── OrderTimeline.tsx           # Animated timeline (client component)
│   ├── rewards/
│   │   ├── page.tsx                    # Magic-link rewards portal
│   │   └── RewardsClient.tsx           # Token-authenticated dashboard
│   ├── restricted-customers/
│   │   └── RestrictedCustomersClient.tsx  # Customer restriction management
│   ├── item-origin-lookup/
│   │   └── ItemOriginLookupClient.tsx  # SKU → original images + vendor lookup
│   ├── restoration/
│   │   └── RestorationClient.tsx       # Jade preservation service intake
│   ├── size-guide/page.tsx             # Bangle + ring sizing guides
│   ├── faq/page.tsx                    # FAQ — accordion with hash navigation + IDs
│   ├── policy/page.tsx                 # Policy — accordion with hash navigation + IDs
│   ├── checkout/
│   │   ├── success/page.tsx
│   │   └── cancel/page.tsx
│   ├── contact/
│   ├── orders-admin/
│   │   ├── page.tsx                    # Order list — sorted by order number, Items+Total split
│   │   ├── [id]/page.tsx               # Order detail / edit (strips cogs_cents before client)
│   │   └── new/page.tsx                # Create manual order
│   ├── accounting-admin/
│   │   ├── page.tsx                    # Server wrapper (force-dynamic)
│   │   └── AccountingClient.tsx        # KPI cards, SVG chart, annual table, source breakdown
│   ├── full-detailed-accounting/
│   │   └── AccountingDashboard.tsx     # Expanded P&L — ledger, COGS, expenses, summaries cache
│   ├── customers-admin/
│   ├── product-email-admin/
│   │   └── ProductEmailClient.tsx      # Product showcase email composer
│   ├── custom-emails-admin/
│   │   ├── page.tsx                    # Email type picker
│   │   ├── new-drops/
│   │   ├── new-blog/
│   │   ├── order-delays/
│   │   ├── care-tips/
│   │   ├── campaign/                   # 4-step campaign email composer
│   │   └── collection-drops/           # Collection announcement email
│   ├── studio/
│   │   └── [[...tool]]/page.tsx        # Sanity Studio (force-dynamic; localhost-only via middleware)
│   │
│   ├── api/
│   │   ├── stripe/
│   │   │   ├── checkout/route.ts       # Cart + discount + restriction check → Stripe session
│   │   │   └── webhook/route.ts        # Order creation + COGS capture + inventory + discount commit
│   │   ├── admin/
│   │   │   ├── orders/route.ts         # Order list — joins order_items for item_subtotal
│   │   │   ├── orders/[id]/route.ts    # Order CRUD + email triggers + delivery flows
│   │   │   ├── accounting/route.ts     # Monthly/annual revenue, COGS, by-source aggregation
│   │   │   ├── customer-restrictions/route.ts        # List + create restrictions
│   │   │   ├── customer-restrictions/[id]/route.ts   # Get + update + delete restriction
│   │   │   ├── item-origin-lookup/route.ts            # SKU lookup + image delete (single + bulk)
│   │   │   ├── emails/collection-drops/route.ts       # Collection drop email send
│   │   │   └── ...
│   │   ├── subscribe/route.ts          # Email list signup + welcome email
│   │   ├── validate-discount/route.ts  # Read-only discount preview for cart drawer
│   │   ├── unsubscribe/route.ts        # Soft-delete unsubscribe (token param)
│   │   ├── generate-product-copy/route.ts
│   │   ├── upload-image/route.ts
│   │   ├── create-upload-url/route.ts
│   │   └── revalidate/route.ts
│   │
│   └── components/
│       ├── CartContext.tsx
│       ├── CartDrawer.tsx              # Shipping toggle, discount UI, fee breakdown
│       ├── SubscribeForm.tsx           # Full + compact variants; onSuccess callback
│       ├── SubscribePopup.tsx          # localStorage-gated modal (first visit only)
│       ├── Accordion.tsx               # Hash-aware accordion (URL sync + auto-scroll)
│       ├── Navbar.tsx
│       ├── FeaturedCarousel.tsx
│       ├── collection/
│       │   ├── CollectionScene.tsx     # Shoppable scene: tag dots, hover/tap cards, mobile overlay
│       │   └── CollectionStory.tsx     # Luxury editorial section with IntersectionObserver fade-in
│       └── ...
│
├── lib/
│   ├── inventory-investments/          # Inventory Investments engine (pure, integer cents)
│   │   ├── data-quality.ts             #   Deterministic reliability checks (reliable / incomplete / not assessable)
│   │   ├── metric-definitions.ts       #   Plain-English metric definitions (tooltips + AI context)
│   │   ├── periods.ts                  #   Like-for-like period comparisons, cohort vs sales period
│   │   ├── ai/                         #   AI analyst: snapshot, prompt, contract/validator, read-only tools, cache
│   │   ├── money.ts                    #   Currency conversion, cost basis, allocation
│   │   ├── attribution.ts              #   Order-line split of Sales & Tax money events
│   │   ├── recovery.ts                 #   Chronological break-even, aging buckets, stats
│   │   ├── metrics.ts                  #   Landed cost, realized/projected, trips, portfolio
│   │   ├── pricing.ts                  #   Retail pricing calculator (shared client + server)
│   │   ├── load.ts / service.ts        #   Server I/O, validation, link integrity, audit
│   │   └── csv.ts / parse.ts           #   CSV export, bulk paste / CSV import parsing
│   ├── discount.ts                     # Validation, commit, referral reward, code gen
│   ├── discount-emails.ts              # Welcome, referral invite, referral reward emails
│   ├── orders.ts                       # Confirmation, status, delivery date emails; helpers
│   ├── authorization-reminders.ts      # Held-payment classification + daily admin reminder email
│   ├── sales-report/                   # Sales & Tax report engine (see docs/sales-tax-report.md)
│   ├── stripe-metadata.ts              # Compact encode/decode + discount metadata
│   ├── customer-restrictions.ts        # Multi-signal restriction check + attempt logging
│   ├── active-event-prices.ts          # Resolves live campaign event pricing per product
│   ├── collection-email.ts             # Collection drop email HTML rendering
│   ├── claude.ts
│   ├── watermark.ts                    # Sharp pipeline; listing-level logo placement
│   ├── product-images/                 # Background uploads: queue, crop worker, thumbnails, IndexedDB drafts, server lib
│   ├── listing-drafts/                 # Unsaved /add listings shared across devices: client + server
│   ├── coupon-status.ts                # Effective coupon status, expiry math, email eligibility (pure)
│   ├── coupon-lifecycle.ts             # Coupon email send/track, audited expiration changes
│   ├── storage.ts
│   ├── stripe.ts
│   ├── supabase.ts
│   ├── supabase-admin.ts
│   ├── slug.ts
│   ├── price.ts
│   └── sanity/
│       ├── client.ts                   # Sanity client + urlFor image builder
│       └── queries.ts                  # GROQ queries (post list, post by slug, related posts)
│
├── sanity/
│   ├── schemaTypes/                    # Post, Author, Category, Product Reference schemas
│   └── sanity.config.ts
│
├── __tests__/
│   └── ...                             # Vitest suite — discount/referral abuse, reservations,
│                                        #   revenue calc, claims, employee workflow, and more
│
├── supabase/
│   └── migration_001.sql → migration_150.sql
│
├── middleware.ts
└── next.config.ts
```

---

## Data Flows

### Checkout with Discount, Store Credit, and Manual Capture

```
Customer fills email + optional discount code + optional store-credit code in cart/checkout
  → POST /api/validate-discount (read-only preview)          — promotional discount
  → POST /api/validate-store-credit (read-only preview)      — separate field, separate system
      → validateDiscount() — checks referral, campaign, legacy auto store credit, welcome
      → validateStoreCredit() — checks code/email/dates/subtotal/fulfillment-type/
        product & collection scope/sale-clearance exclusion/stacking rules/usage caps
  → Cart displays: subtotal → discount → shipping → insurance → tax → store credit
    (store credit never affects tax/shipping/insurance — applied last, to the final total only)
  → Customer clicks Checkout → POST /api/stripe/checkout
      → Re-validate all items (price + sold status) — client amounts never trusted
      → Re-run validateDiscount() and validateStoreCredit() server-side
      → checkCustomerRestriction() — email + address matched against restrictions
          → blocked: reject with 403 and log attempt
          → review: log attempt, continue checkout
      → Build line items: items + shipping + insurance + tax + transaction fee
      → If store credit applied: reserveStoreCredit() — row-locked Postgres RPC,
        atomically decrements the cached balance and writes a 'reserved' ledger row
      → Every checkout uses payment_intent_data.capture_method = "manual" (authorize only):
        Ship Now: order is confirmed immediately ("piece secured" email, worded as an
          authorization); admin captures after the 24-hour change-of-mind window, with no
          further email. A customer cancel = release the hold, so no Stripe fee.
        Sourced for You: awaiting vendor confirmation; admin captures once available
          (sends the order-confirmed email).
          (mixing the two fulfillment types in one cart is blocked — they confirm,
          email and fulfil differently)
      → If store credit covers the full remaining amount: skip Stripe entirely —
        finalizeProductOrder() runs synchronously (same shared logic the webhook
        uses below), reservation is redeemed immediately, customer redirects
        straight to /checkout/success
      → Else: fold discount + store credit into one Stripe coupon (Stripe doesn't
        support negative line items), encode both into separate, non-overlapping
        session metadata keys, stripe.checkout.sessions.create(...)
  → Redirect to Stripe hosted checkout → customer pays (or authorizes, if manual capture)
  → Stripe fires checkout.session.completed
      → POST /api/stripe/webhook
          → Decode discountMeta and store-credit metadata separately
          → Prefer metadata.cust_email over Stripe-collected email
          → finalizeProductOrder() — shared with the zero-balance path above:
              → INSERT order (discount + store-credit columns tracked independently)
              → commitDiscount() — idempotent writes to coupon_redemptions/referrals
              → redeemStoreCreditReservation() if a reservation is attached
              → Create shipments + mark inventory sold (skipped if manual capture —
                deferred until an admin captures payment)
              → Send order confirmation email, or the "confirming availability"
                email instead if manual capture
          → Trigger ISR revalidation
  → Admin later reviews the Payment card on the order (daily reminder email +
    dashboard widget list what is ready / waiting / expiring):
      Sourced for You:
      → Confirm Available & Capture Payment — captures the PaymentIntent, then
        runs the deferred shipment creation + confirmation email
      → Piece Unavailable — Release Authorization — cancels the PaymentIntent
        (never a refund), restores product to available, restores any store
        credit used, sends the "authorization released" email
      Ship Now:
      → Capture Payment (after 24h window) — captures + creates shipments, no email
      → Customer Cancelled — Release Authorization — same release steps,
        cancellation_reason customer_cancelled, "Order cancelled — no charge" email
  → checkout.session.expired (abandoned checkout) → releaseStoreCreditReservation()
    so the reserved balance doesn't stay locked with nothing to redeem it
```

### Post-Delivery Referral Flow

```
Admin marks order as "delivered"
  → PATCH /api/admin/orders/[id]
      → Update order_status
      → Send status email if requested
      → Send delivery date email if date changed
      → (if orderStatus === "delivered" && customer_id)
          → Set first_delivered_order_at on customer (if null)
          → (if order.referral_id)
              → processReferralRewardOnDelivery()
                  → Check referral.status not already "rewarded" (idempotency)
                  → INSERT store_credit_ledger (type: referral_reward)
                  → UPDATE customers SET store_credit_balance += 10
                  → UPDATE referral SET status = "rewarded"
              → Send referral reward email to referrer
          → (if first delivery && customer has name)
              → ensureReferralCode() — 8-char code, no 0/1/I/O/L, retry on collision
              → Send referral invite email to customer
```

### AI Copy Generation

```
Admin uploads photos + fills product facts + pastes vendor notes
  → Click "Generate Copy"
  → Client resizes each image to 1024px JPEG (Canvas API)
  → POST /api/generate-product-copy
      → Auth check (admin_session cookie)
      → Build content array: [image blocks…, text prompt]
      → anthropic.messages.countTokens(content)  ← free, no billing
      → Estimate cost = (input_tokens / 1M) × $15 + (1024 / 1M) × $75
      → Reject with 400 if estimate > $0.20
      → anthropic.messages.create(claude-opus-4-6, content)
      → Validate + return strict JSON: { title, description, blemishes,
                                         size, width, thickness, origin,
                                         imported_price_vnd }
  → Client prefills form fields → admin edits → saves normally
```

### Image Serving

```
Product added → path stored in DB (e.g. "wm/abc123.jpg")
  ↓
Page renders (RSC) → resolveImageUrl("wm/abc123.jpg")
  → supabase.storage.from("jade-images").createSignedUrl(..., 86400)
  → Signed URL (24h TTL) served directly from Supabase CDN
  → Bypasses Vercel image optimizer (avoids 1,000/month free quota)
```

---

## API Reference

| Endpoint | Method | Auth | Description |
|---|---|---|---|
| `/api/stripe/checkout` | POST | Beta: `x-admin-password` header | Validates cart + discount + restriction check, creates Stripe session |
| `/api/stripe/webhook` | POST | `Stripe-Signature` header | Handles `checkout.session.completed` |
| `/api/admin/orders/[id]` | GET | `admin_session` cookie | Fetch order details |
| `/api/admin/orders/[id]` | PATCH | `admin_session` cookie | Update order — status, delivery date, items, address, fees |
| `/api/subscribe` | POST | — | Add email to subscribers list; generate 6-digit coupon; fire welcome email |
| `/api/validate-discount` | POST | — | Preview discount (read-only); returns amount + message |
| `/api/unsubscribe` | GET | — | Soft-delete subscriber by token (`?token=<uuid>`) |
| `/api/upload-image` | POST | `admin_session` cookie | Legacy single-request watermark + upload (kept for older open tabs; the product forms now use `/api/product-images`) |
| `/api/product-images` | POST | admin / partner / contributor session | Background uploads: `slot` (signed upload URL), `raw-done`, `process` (watermark a session source with a logo placement), `remove`, `discard` (whole session), `clean-sources` (look up the clean original behind published photos) |
| `/api/product-images?session=<id>` | GET | admin / partner / contributor session | The caller's upload rows for a session (draft recovery); `&raw=1` returns short-lived signed URLs for the untouched originals |
| `/api/listing-drafts` | GET / PUT / DELETE | admin / partner / contributor session | List (`?key=add` or `employee-add`), save, or close unsaved listings; each login only sees its own |
| `/api/cron/cleanup-image-uploads` | GET | `CRON_SECRET` bearer | Expire abandoned upload sessions and delete their unreferenced files |
| `/api/create-upload-url` | POST | `admin_session` cookie | Signed URL for direct video upload |
| `/api/generate-product-copy` | POST | session cookie | Claude vision → title, description, blemishes, facts; token-gated for partners |
| `/api/revalidate` | POST | `?secret=` query param | Clear Next.js ISR cache for product pages |
| `/api/admin/coupons` | GET / POST | `admin_session` cookie | List campaigns with redemption counts / create campaign |
| `/api/admin/coupons/[id]` | GET | `admin_session` cookie | Coupon with live redemption count + email/expiration history |
| `/api/admin/coupons/[id]` | PATCH | `admin_session` cookie | Update campaign (toggle active, edit fields); `ends_at` + `expiration_reason` for an audited expiration change |
| `/api/admin/coupons/[id]/resend` | POST | `admin_session` cookie | Send `initial` / `reminder` / `expiring_soon` email, subject to eligibility rules |
| `/api/admin/subscribers` | GET | `admin_session` cookie | List subscribers filtered by status |
| `/api/admin/subscribers/[id]/resend` | POST | `admin_session` cookie | Resend welcome coupon email to subscriber |
| `/api/admin/subscribers/bulk-email` | POST | `admin_session` cookie | Send broadcast email to all or unused-coupon subscribers |
| `/api/admin/subscribers/backfill-coupons` | POST | `admin_session` cookie | Generate codes for all pre-migration subscribers without one |
| `/api/admin/token-requests/[id]` | PATCH | `admin_session` cookie | Approve or deny partner token request |
| `/api/approved/login` | POST | — | Partner login → sets `approved_session` cookie |
| `/api/approved/logout` | POST | — | Partner logout |
| `/api/approved/token-request` | POST | `approved_session` cookie | Submit token request to admin |
| `/api/admin/products/[id]/approve` | PATCH | `admin_session` cookie | Approve or dismiss a pending product submission |
| `/api/admin/accounting` | GET | `admin_session` cookie | Monthly/annual revenue + COGS aggregation; by-source breakdown; `hasCogs` flag |
| `/api/admin/orders` | GET | `admin_session` cookie | Paginated order list with joined `item_subtotal` (sum of `price_usd × quantity`) |
| `/api/admin/customer-restrictions` | GET / POST | `admin_session` cookie | List active restrictions / create restriction |
| `/api/admin/customer-restrictions/[id]` | GET / PUT / DELETE | `admin_session` cookie | Fetch restriction + attempts / update / delete |
| `/api/admin/item-origin-lookup` | GET | `admin_session` cookie | Lookup original images + vendor by SKU; generates signed URLs |
| `/api/admin/item-origin-lookup` | DELETE | `admin_session` cookie | Delete single (`?id=`) or bulk (`?ids=id1,id2,...`) original images from DB + storage |
| `/api/admin/emails/collection-drops` | POST | `admin_session` cookie | Send collection drop announcement email to selected subscribers |
| `/api/admin/orders/[id]/reveal-tax-id` | POST | `admin_session` or `approved_session` cookie | Decrypt and return a recipient's tax ID; writes an audit row every call |
| `/api/orders/[orderNumber]/claims` | GET / POST | — (order-number-keyed) | List a customer's claims on an order / submit a new claim |
| `/api/orders/[orderNumber]/claims/[claimId]` | GET | — (order-number-keyed) | Full claim detail for the customer status page |
| `/api/orders/[orderNumber]/claims/[claimId]/evidence` | POST | — | Upload claim evidence (photo/video) |
| `/api/orders/[orderNumber]/claims/[claimId]/dropoff` | POST | — | Customer reports a return shipment drop-off |
| `/api/admin/claims` | GET | `admin_session` or partner `approved_session` | Claims queue, filterable by responsibility + search |
| `/api/admin/claims/[claimId]` | GET | `admin_session` or partner `approved_session` | Full claim detail incl. returns, evidence, financial ledger |
| `/api/admin/claims/[claimId]/resolution` | POST | `admin_session` | Issue resolution — refund and/or credit, one call |
| `/api/admin/claims/[claimId]/reopen` | POST | `admin_session` | Reopen a closed claim with a required reason |
| `/api/service-requests/draft` | POST | — | Create a draft service request for a given service slug |
| `/api/service-requests/track/[token]` | GET | capability token | Customer tracker: fetch request status + timeline |
| `/api/service-requests/track/[token]/accept-quote` | POST | capability token | Customer accepts a sent quote → creates Stripe checkout session |
| `/api/admin/service-requests` | GET | `admin_session` cookie | List all service requests |
| `/api/admin/service-requests/[id]/approve` | POST | `admin_session` cookie | Approve request (captures payment if authorization-hold) |
| `/api/admin/service-requests/[id]/quote` | POST | `admin_session` cookie | Send/revise a custom quote for a quote-required service |
| `/api/admin/listing-approvals` | GET | `admin_session` cookie | List pending employee listing submissions |
| `/api/admin/listing-approvals/[listingId]` | PATCH | `admin_session` cookie | Record a review decision on an employee listing submission |
| `/api/admin/listing-health` | GET | `admin_session` cookie | Listing Health queue page, or totals with `?metrics=1` |
| `/api/admin/listing-health/action` | POST | `admin_session` cookie | Preview or run confirm / delist / relist / snooze / exempt / refresh |
| `/api/admin/listing-health/settings` | GET / PUT | `admin_session` cookie | Review policy |
| `/api/admin/listing-health/history` | GET | `admin_session` cookie | Lifecycle events for one product |
| `/api/admin/listing-health/ai` | GET / POST | `admin_session` cookie | Latest AI summary / generate one |
| `/api/admin/payouts` | GET / POST | `admin_session` cookie | List payouts / create a payout for an employee + period |
| `/api/admin/payouts/[payoutId]` | PATCH | `admin_session` cookie | Mark a payout paid or cancel it |

---

## Environment Variables

```bash
# Supabase
NEXT_PUBLIC_SUPABASE_URL=
NEXT_PUBLIC_SUPABASE_ANON_KEY=
SUPABASE_SERVICE_ROLE_KEY=          # Server-only — never expose to client

# Admin
ADMIN_PASSWORD=                     # Protects /add, /edit, beta checkout, admin API routes

# Exchange rates. The business rates (25,200 VND and 6.45 CNY per USD by
# default) live in accounting_settings, edited under Inventory Investments →
# Defaults, and are used by every pricing / cost conversion (lib/pricing/engine.ts).
VND_PER_USD_RATE=26000              # LEGACY ONLY — COGS estimate for old products with no recorded rate. Do not change: it reproduces historical COGS
# CNY_TO_VND_RATE                   # RETIRED — CNY now converts through USD (¥ ÷ CNY/USD × VND/USD); no separate CNY→VND rate

# Checkout (see "Simplified Stripe-Hosted Checkout")
NEXT_PUBLIC_CHECKOUT_FLOW=legacy    # "hosted" = new Stripe-hosted checkout; anything else = legacy custom checkout (rollback)
STRIPE_AUTOMATIC_TAX=on             # "off" disables Stripe Tax on hosted sessions (emergency only)
STRIPE_DISABLE_LINK=                # "1" removes Link from hosted sessions

# Stripe — test mode
STRIPE_SECRET_KEY=
NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=
STRIPE_WEBHOOK_SECRET=

# Stripe — live mode
STRIPE_LIVE_SECRET_KEY=
NEXT_PUBLIC_STRIPE_LIVE_PUBLISHABLE_KEY=
STRIPE_LIVE_WEBHOOK_SECRET=

# Toggle: "beta" = admin-only | "live" = public
NEXT_PUBLIC_CHECKOUT_MODE=beta

# Resend (transactional email)
RESEND_API_KEY=
RESEND_FROM_EMAIL=BingBing Jade <orders@bingbingjade.com>

# Site
NEXT_PUBLIC_SITE_URL=https://www.bingbingjade.com
NEXT_PUBLIC_WHATSAPP_NUMBER=        # E.164 format, no +

# Anthropic Claude API (server-only)
ANTHROPIC_API_KEY=
# AI Inventory Analyst (optional; defaults shown)
INVENTORY_AI_ENABLED=true            # "false" hides the analyst; financial pages are unaffected
INVENTORY_AI_MODEL=claude-opus-5-5
INVENTORY_AI_EFFORT=medium           # low | medium | high
INVENTORY_AI_MAX_OUTPUT_TOKENS=8000

# ISR
REVALIDATE_SECRET=                  # Shared secret for /api/revalidate

# Vercel Cron — REQUIRED in production. Vercel sends it as "Authorization: Bearer <secret>"
# on every scheduled call; each /api/cron/* route rejects calls without it (401).
# Generate with: openssl rand -hex 32
CRON_SECRET=
ADMIN_REMINDER_EMAIL=               # Optional; daily authorized-payment reminder recipient (default contact@bingbingjade.com)

# Background image uploads (optional)
IMAGE_UPLOAD_SESSION_TTL_HOURS=72   # Unsaved upload sessions older than this are cleaned up (minimum 24)

# Customer accounts (Phase 1) — all off by default; see docs/customer-platform-architecture.md
CUSTOMER_ACCOUNTS_ENABLED=false          # /login, /account, navbar account link, account APIs, post-purchase invite
CUSTOMER_HISTORICAL_LINKING_ENABLED=true # link past orders / store credits by verified email on first sign-in
CUSTOMER_INVITATIONS_ENABLED=false       # allow admin-sent activation invitations (never automatic)
ENGAGEMENT_TRACKING_ENABLED=false        # first-party product_view / cart / checkout_start events
ENGAGEMENT_RETENTION_DAYS=90             # engagement event retention (minimum 7)
CUSTOMER_AUTH_SECRET=                    # Server-only HMAC secret for sign-in rate limiting (openssl rand -hex 32)
```

**Scheduled jobs** (`vercel.json`, all daily, UTC): `cleanup-image-uploads` 03:30, `customer-data-retention` 04:15 (engagement events, auth rate-limit rows, old customer sessions only), `send-scheduled-coupons` 09:00, `authorization-reminders` 16:00 (8 AM PST).

---

## Database Migrations

All schema changes are tracked as numbered SQL files in `/supabase/`. Run them in order via the Supabase SQL editor.

| Migration | Change |
|---|---|
| 001 | Add `videos`, `is_featured`; add ring/pendant/necklace categories |
| 002 | Create public storage buckets |
| 003 | Convert `color` from `text` to `text[]` |
| 004 | Add `status` column (`available` / `sold`) |
| 005 | Add `on_sale` status value |
| 006 | Add `sale_price_usd` |
| 007 | Add pendant & necklace category constraints |
| 008 | Add `size_detailed` (numeric array for multi-dimension measurements) |
| 009 | Convert `tier` from `text` to `text[]` |
| 010 | Add `slug` and `public_id` for SEO URLs |
| 011 | Switch to private storage buckets (`jade-images`, `jade-videos`) |
| 012 | Add `product_options` table (variants with per-option price/images/status) |
| 013 | Add `origin` column (default: Myanmar) |
| 014 | Add `orders` and `order_items` tables |
| 015 | Performance indexes + Row Level Security on `orders`, `order_items`, `product_options` |
| 016 | Add `is_published` (default: `false`) — draft/publish workflow |
| 017 | Make `jade-images` bucket publicly readable (eliminates signed-URL expiry on ISR pages) |
| 018 | Widen `imported_price_vnd` from `integer` to `bigint` (supports values > 2.1B VND) |
| 019–025 | Customer records, `customers` table, `customer_addresses`; order tracking fields; order number (`BBJ-XXXX`); admin order CRUD schema; `source` column (Cash/Zelle/PayPal/Stripe/Wire/Manual) |
| 026 | Add `quick_ship` flag to products; `order_type` (standard/custom); fee breakdown JSON on orders |
| 027 | Add `stripe_payment_intent_id`; expand order status values (`in_production`, `polishing`, `quality_control`, `certifying`, `inbound_shipping`, `outbound_shipping`, `delivered`, `order_cancelled`) |
| 028 | Admin order editable fields: `customer_phone_snapshot`, `created_at`, `order_type`, `fee_breakdown`, `order_items` inline editing |
| 029 | `referral_id` column on orders; link manual orders to referral/coupon records |
| 030 | Full discount & referral schema: `email_subscribers`, `coupon_campaigns`, `coupon_redemptions`, `referrals`, `store_credit_ledger`; customer columns: `marketing_opt_in`, `referral_code`, `store_credit_balance`, `paid_order_count`, `first_paid_order_at`, `first_delivered_order_at`, `welcome_discount_redeemed_at`; order columns: `discount_source`, `discount_amount_cents`, `subtotal_before_discount_cents`, `coupon_redemption_id`, `referral_id` |
| 031 | Partner portal: `approved_users` table (email, full_name, access_level, password_hash, is_active); `orders.created_by` column |
| 032 | Pending approval workflow: `products.pending_approval`, `products.pending_data`, `products.created_by` |
| 033 | Rejection tracking: `products.rejected_at`, `products.rejection_note` |
| 034 | Partner token system: `approved_users.generation_tokens` (default 10); `token_requests` table (user_id, message, requested_amount, status, granted_amount, admin_note, resolved_at) |
| 035 | Subscriber coupon codes: `email_subscribers.welcome_coupon_code` (CHAR 6, unique), `welcome_coupon_expires_at`, `used_fingerprint`; `coupon_campaigns.created_by`, `coupon_campaigns.notes` |
| 036–047 | Partner portal refinements, sourcing workflow, approved-user access controls, shipment tracking, token request improvements |
| 048 | Add `cogs_cents integer` to `orders` — stores cost of goods sold in USD cents, captured at webhook time from `imported_price_vnd` at a fixed 1 USD = 26,000 VND rate |
| 049 | Add scheduled send and reminder tracking columns to `coupon_campaigns` (`scheduled_send_at`, `reminder1_sent_at`, `reminder2_sent_at`) |
| 050 | Allow `on_sale` status on `product_options` (previously only `available` / `sold`) |
| 051 | Replace per-option `images[]` array with a single `image_index` pointer; variants reference parent product images by index rather than duplicating paths |
| 052 | Add `shipping_address_json` JSONB fallback on orders for orders without a `customer_id` |
| 053 | Rewards magic-link tokens — `reward_tokens` table with 15-minute TTL for the no-login `/rewards` portal |
| 054 | Full accounting schema: `acct_vendors`, `product_costs`, `order_fulfillment_costs`, `business_expenses`, `stripe_accounting_snapshots` |
| 055 | Add `show_price boolean` to products — controls public price visibility independently from `price_display_usd` |
| 056 | `order_payments` universal payment ledger — anchors all payment methods to BBJ order codes |
| 057 | `accounting_summaries` cache table — pre-computed P&L per month/quarter/year |
| 058 | `accounting_settings` — single-row config for supplies cost estimate method |
| 059 | Add supplies reconciliation columns to `accounting_summaries` for estimated vs. actual comparison |
| 060 | Product SKU column (unique 8-digit); `product_original_images` table — original unwatermarked images keyed by SKU |
| 061 | Backfill `product_original_images` for all existing listings from `wm/` storage paths |
| 062 | Add `vendor_id` to `product_original_images` and backfill |
| 063 | `product_originals` table — SKU → vendor mapping snapshot (denormalised `vendor_name` survives vendor record changes) |
| 064–065 | Add then corrected `label_cost_usd` to `product_costs`; remove from `total_cogs_usd` (label cost tracked separately from COGS) |
| 066 | Rename product color "purple" → "lavender" across all `color[]` arrays |
| 067 | Add `unsubscribe_token uuid` to `email_subscribers` for per-recipient unsubscribe links |
| 068 | Soft-delete unsubscribes — replace hard-delete with `unsubscribed_at` timestamp; prevents coupon re-issuance via re-subscribe |
| 069 | Add `cancellation_reason` to orders (`piece_unavailable` / `customer_cancelled`) for tracking-page variant messaging |
| 070 | Add `messages jsonb` array to `site_banners` for multi-message rotating ticker support |
| 071 | Extend `site_banners` with full banner system: rename `target_date` → `start_date`, add `end_date`, `is_active`, `theme`, `bg_color`, `text_color`, `accent_color` |
| 072 | Add `giveaway` as a valid `coupon_purpose` value |
| 073 | Add `archived` to product status constraint; add `published_at` timestamp |
| 074 | `campaign_events` table — named sale events with category, date range, discount type/amount, status; `campaign_event_products` join table |
| 075 | Add `countdown_label` to `site_banners` (`Starting in` / `Ends in`) for countdown mode |
| 076 | Add `campaign_event` to `orders.discount_source` allowed values |
| 077 | Collections system: `collections`, `collection_scenes`, `collection_scene_tags`, `collection_products` tables |
| 078 | Add `mobile_x` / `mobile_y` position overrides to `collection_scene_tags` for mobile image crops |
| 079 | Convert `is_clearance` from a `status` value to an independent boolean flag on products |
| 080 | Add `hero_scene_id` to `collections` — allows selecting an existing scene as the hero banner |
| 081 | Add hero focal point columns to `collections` (`hero_focal_x/y`, `hero_mobile_focal_x/y`, `hero_crop_*`) for CSS `object-position` control |
| 082 | Customer restriction system: `customer_restrictions` table (email, phone, address, severity, reason, status); `blocked_checkout_attempts` table |
| 083 | Inventory batch tracking: `inventory_batches`, `inventory_batch_items`; order-level inventory expense columns replacing flat COGS entry |
| 084 | Review photo approval workflow: `reviews.is_approved` (default false, admin must approve); `review_images` table |
| 085 | Make `reviews.order_id` nullable; seed hardcoded historical testimonials |
| 086 | Add partner payment tracking (`partner_payment_usd`) to `inventory_batches` |
| 087 | Simplify review images: `reviews.image_path` single column, drop `review_images` table |
| 088 | Add `item_expense_usd` to `inventory_batch_items` — per-product expense (e.g. absorbed shipping) tracked separately from batch cost |
| 089 | Add `item_count` to `inventory_batches` for average-cost calculation |
| 090 | Expense vendor/payment-method lookup tables (`expense_vendors`, `expense_payment_methods`) — autocomplete + merge support, separate from jade-sourcing vendors |
| 091 | Add `renewed_at` to products — lets a listing be "bumped" to appear first in sort order without changing `created_at` |
| 092 | Backfill missing shipments + shipment events for manual (Zelle/cash/admin) orders created before the shipment system existed |
| 093 | Add `receipt_storage_path` to `product_costs` — attach a receipt/invoice file to a cost record |
| 094 | Flexible size field (`products.size` → `text`, holds ranges/"Varies") + oval bangle support: `is_oval` boolean, `wrist_size`, 4-dimension measurement columns |
| 095 | Livestream selling workflow: `'reserved'` product status, `'livestream'` order source; `livestreams`, `livestream_items`, `livestream_item_events`, `livestream_backup_buyers` tables |
| 096 | Add generated column `effective_date = COALESCE(renewed_at, created_at)` for single-`ORDER BY` chronological sort across renewed and new listings |
| 097 | Product reservation system: `product_reservations` — SHA-256-hashed code, deposit tracking, one active reservation per product enforced by a partial unique index |
| 098 | Add `shipping_insurance_accepted` / `shipping_insurance_declined_acknowledged` to orders — persists the customer's explicit choice |
| 099 | Add `review_window_closed` to orders — admin can end a delivered order's review eligibility early |
| 100 | Manual capture (authorize-then-capture) support for Sourced for You orders: `capture_status` and related timestamps on orders, new order-status value `awaiting_vendor_confirmation` |
| 101 | Track which payment method (card/Klarna/Afterpay/Affirm) was used for a manual-capture authorization, so the real per-method authorization window can be shown instead of a guess |
| 102 | Store credit system (admin-issued, code-redeemed, conditional credits): `store_credits`, `store_credit_transactions` tables; row-locked Postgres RPC functions for atomic reserve/release/redeem/restore/adjust; `store_credit_id`, `store_credit_used_cents`, `merchandise_subtotal_cents`, `stripe_amount_cents` on orders |
| 103 | Preserve AI copy-generation source/vendor notes per listing |
| 104 | Fix size range filtering — `.gte()`/`.lte()` against the text `size` column (migration 094) was comparing lexicographically, not numerically |
| 105 | Catalog Contributor role: `approved_users.role` (`partner`/`catalog_contributor`); `employee_profiles` (bio, avatar, start date, pay rate, status) |
| 106 | Employee-authored listing tracking on `products`: `created_by_employee_id`, `listing_status`, `current_submission_version` — additive, NULL for all pre-existing rows |
| 107 | `admin_product_financials` — minimum price, estimated fees/profit/margin, private notes; never exposed to employee-facing code |
| 108 | `listing_submissions` (versioned, immutable content snapshots) and `listing_reviews` (admin decisions) — the employee approval workflow |
| 109 | `listing_approval_credits` — one compensation credit per approved product, unique per product for anti-double-pay, rate snapshotted at approval |
| 110 | `employee_payouts` + `employee_payout_items` — per-period payout records with bonus/adjustment/deduction and a generated final amount |
| 111 | `audit_logs` — generic actor/action/entity/before/after audit trail, reused by later features (Service Request platform) |
| 112 | `jade-employee-drafts` private storage bucket for in-progress employee listing media |
| 113 | Employee-listing workflow as `SECURITY DEFINER` Postgres functions (submit/review/publish/payout create/mark-paid/cancel), row-locked for concurrency safety |
| 114 | `approved_users.session_version` — per-user session revocation without rotating the global HMAC secret |
| 115 | Allow employee-created products with no `vendor_id` (admin can attach one later) |
| 116 | `employee_profiles.can_view_vendors` — per-employee vendor-list visibility toggle, defaults off |
| 117 | Generalized Service Request platform: `services` catalog (config-driven pricing/workflow), `service_requests`, `service_request_attachments`; reuses `audit_logs` (111) and the order `capture_status` vocabulary (100) |
| 118 | Add a "Packing" stage to the Sourced for You shipment pipeline, between "Arriving at Our Studio" and "Shipped" |
| 119 | Backfill missing product SKUs left NULL by two write paths added after migration 060's original backfill |
| 120 | BingBing Gallery: public storage bucket + table for brand/lifestyle images (storage path, per-image logo x/y position, publish flag, sort order) |
| 121 | Multi-installment reservation deposits — `reservation_deposit_payments` child table; links deposits into accounting as real cash collected, not folded into Stripe's net session total |
| 122 | Add `custom_subject` to `store_credits` for admin-settable store-credit email subject lines |
| 123 | Delivered Order Claims/Returns/Issue Resolution workflow: `claims`, `claim_items`, `claim_evidence`, `claim_timeline_events`, `returns`, `return_shipments`, `return_inspections`, `claim_resolutions`, `claim_refunds`, `claim_financial_events`, `claim_communications`, plus config tables `claim_evidence_requirements` and `claim_windows`; extends `store_credits` with claim-linked reasons |
| 124 | Add `store_credit_refund_adjustments` to `accounting_summaries` — backs out revenue double-counted when a refund-equivalent store credit is redeemed on a different order |
| 125 | Damage-claim reporting window tightened to 48 hours (was 14 days) |
| 126 | 48-hour reporting window extended to missing-package and sizing claims too |
| 127 | Allow `labor_day` as a `campaign_events` category |
| 128 | Recipient tax ID for customs-required countries (Brazil, Mexico, Argentina, Chile, Peru, Indonesia, Saudi Arabia) — `customer_addresses.tax_id_ciphertext`/`tax_id_last4`; `tax_id_reveals` audit table |
| 129 | `inventory_batch_items.certificate_id` — lab certificate ID tracked per linked product |
| 133 | Sales & Tax Reports cache — `stripe_balance_transactions`, `stripe_checkout_breakdowns`, `sales_report_sync_runs` (additive, RLS service-role only; see `docs/sales-tax-report.md`) |
| 134 | Inventory Investments — `inventory_batches.sourcing_type` (existing rows default to supplier batches) and self-sourced batch settings; `inventory_batch_items` becomes the per-unit table for every sourcing method (`batch_id` nullable, original currency/amount/historical rate, actual-USD override, disposition, archival, `INV-` codes, unique active `product_id`); `inventory_item_expenses` with capitalized/selling/operating classification; `sourcing_trips`; trip links on `business_expenses`; default rates in `accounting_settings`; private `inventory-documents` bucket + `inventory_documents`. Additive only, rollback block included |
| 135 | AI Inventory Analyst — `inventory_ai_analyses` (cached analyses + usage/cost log, unique pending index for in-flight dedup, RLS service-role only) and optional business-target columns on `accounting_settings`. Additive only |
| 136 | Hybrid cost allocation: item reference price / preserved original / source / lock / placeholder columns, batch allocation status + missing-price strategy + input hash, `inventory_allocation_runs` history (RLS service-role only), transactional `apply_inventory_allocation()` function. Existing supplier batches with any assigned cost are backfilled as `provisional`. Additive only |
| 137 | Coupon email lifecycle — `coupon_campaigns.last_email_sent_at` / `last_email_type` / `reminder_email_count` / `expiring_soon_email_count` / `email_send_lock_until`; `redeem_coupon_campaign()` enforces the redemption cap under a row lock. No existing expiration dates changed |
| 138 | Background image uploads — `product_image_uploads` tracking table (session, revision, crop, logo placement, status, storage paths; RLS on, service role only) and `image_path_is_referenced()` used before any file delete. Additive only |
| 139 | Checkout simplification & pricing engine: pricing buffers + 25,200 VND default on `accounting_settings` (only an untouched 25,000 default is updated); product cost/currency/rate/pricing-version columns; `order_items.unit_cost_cents`/`cost_basis`; order review flags, authorization deadline source, checkout flow, `resources_released_at`; `checkout_holds` + `claim_checkout_holds()`; `stripe_webhook_events`. Additive only, no backfill, rollback block included |
| 140 | 10% pricing buffer & base selling prices: `accounting_settings.pricing_contingency_buffer_pct` (1%); product/option base price, source, buffer breakdown, rounding adjustment and migration markers; `order_items` pricing snapshot (retail, base, basis, discount, actual and adjusted merchandise); `product_price_migration_runs` / `_items` log; `legacy_price_migration_blocker()`, `apply_legacy_price_migration()`, `rollback_legacy_price_migration()` (service role only). Additive, changes no price |
| 141 | Cross-device listing drafts — `listing_drafts` (one row per unsaved listing session: owner, device label, form snapshot, status open / discarded / finalized; RLS on, service role only). Additive only |
| 142 | Listing lifecycle — `product_listing_state`, `product_lifecycle_events` (append-only), `listing_review_settings`; `listing_health` view and queue / metrics / preview / apply functions; storefront filter counts; index on `order_items.product_id`; a delisted product can't be published or held for checkout. Additive, changes no product |
| 143 | Limits the public API key to the product columns the storefront uses, so supplier cost, vendor and notes can't be read with it. Run after deploying the app version that ships with it |
| 146 | Customer accounts (Phase 1) — account columns on `customers` (`auth_user_id`, `account_status`, activation/login dates, profile name/phone), `orders.placed_by_customer_id`, purchase-time `order_items.product_snapshot` (trigger + labelled backfill), `customer_sessions`, `customer_auth_rate_events`, `customer_link_reviews`, `customer_saved_addresses`, `customer_account_requests`, `customer_invitations`, `customer_account_link()`, `customer_admin_overview` view. RLS on, service role only. Additive, changes no price, total or balance. See `docs/customer-platform-architecture.md` |
| 147 | `engagement_events` (first-party, deduplicated, 90-day retention) + `purge_engagement_events()`. Additive |
| 148 | **Security hardening of the public API key**: RLS on + public grants revoked for internal tables that were readable with the browser key (staff users, subscribers, coupons, shipments, sourcing, referrals, ledgers); public review columns limited; EXECUTE on every `SECURITY DEFINER` function restricted to the service role. Plus `coupon_campaigns.customer_id` (display only), purchase-snapshot images protected from image cleanup, `inventory_type` dropped from future snapshots. Privileges + additive only — rotate staff passwords after applying |
| 149 | Lock `site_banners` to the server: it had no RLS, so the public key could rewrite the site banner. Privileges only |
| 150 | **Security remediation** (`docs/security-remediation.md`): `staff_sessions` table for server-side, revocable admin/partner/employee sessions (replaces the `admin_session` / `approved_session` cookies); removes every storage write policy for the public/anon/authenticated roles (incl. migration 002's public upload policies) and anon reads of private buckets; future tables/functions no longer granted to anon/authenticated by default. Additive. Apply **before** deploying the matching code |
---

## Local Development

```bash
npm install
cp .env.example .env.local   # fill in all variables
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). Draft products are visible on the storefront in development and labelled with a grey "Draft" badge.

**Stripe webhooks locally:**
```bash
stripe listen --forward-to localhost:3000/api/stripe/webhook
```
The CLI prints a signing secret — use it as `STRIPE_WEBHOOK_SECRET` locally.

**Tests:**
```bash
npx vitest run
```

---

## Deployment

Deployed on Vercel with the following non-default configuration:

- `serverExternalPackages: ["sharp"]` — Sharp is native and must not be webpack-bundled; required at runtime from the Node.js layer
- `experimental.serverActions.bodySizeLimit: "25mb"` — raised from 1 MB to accommodate full-resolution iPhone photos
- `<Image unoptimized>` on product images — signed URLs expire and regenerate each ISR cycle; Vercel's optimizer treats each new URL as a new image and would exhaust the 1,000/month free quota within days

---

## Key Engineering Decisions

**Why private storage buckets with signed URLs instead of public buckets?**
Public bucket URLs are permanent and predictable — watermarked product images could be hotlinked or scraped by knowing the path. Private buckets require a signed URL (24-hour TTL) to access any file. The tradeoff is a small latency cost on cache misses when signed URLs must be generated at render time.

**Why upload images while the admin is still cropping instead of at submit?**
Cropping is the slow, human part of listing a piece, and the network sat idle during it. Doing all the work at submit meant every photo was sent one after another through a Vercel function, then every original was sent again. Starting each image's work the moment its crop is confirmed overlaps that work with the admin's own time, so by the time the form is filled in there is usually nothing left to wait for. Watermarking stays on the server with the same Sharp code, so output is identical and nothing depends on browser image encoders (Safari can't encode WebP from a canvas). Uploads go straight to Storage via signed URLs, which also removes Vercel's request-size limit from the path. Revisions plus conditional updates make stale results harmless, and permanent paths from the start mean saving the product never moves or copies a file.

**Why is coupon status computed instead of stored?**
The old model trusted an `active` flag plus whatever date happened to be in `ends_at`, and resending an email recomputed `ends_at` from "now", silently extending coupons. Deriving status from the row and the clock on every read means a coupon expires exactly when its date passes, with no job that has to flip a flag. The admin UI, checkout, the email rules and the cron job can't disagree, because they call the same pure function. Expiration only changes through an explicit, audited admin action.

**Why a single Sharp pipeline instead of two passes?**
An early implementation resized to a JPEG buffer first, then composited the watermark onto that buffer and encoded again. This caused visible degradation (each JPEG encode is lossy). The final implementation computes post-resize dimensions analytically from original metadata, positions the watermark against those dimensions, then runs a single pipeline: rotate → resize → composite → JPEG. One encode, no quality loss.

**Why compact Stripe metadata with chunked keys?**
Stripe limits each metadata value to 500 characters. A cart with 3+ items serialised as JSON in a single `items` key will silently truncate. The compact format (`{p, o?, $}` — UUIDs + price, ~97 chars/item) fits 4 items per key well under the limit; additional `items_1`, `items_2`, … keys handle larger carts. The webhook handler reads all `items_N` keys and also handles the legacy `items` format.

**Why is the discount re-validated server-side at checkout time?**
The cart drawer calls `/api/validate-discount` for a live preview, but this result is never trusted at checkout. The checkout route calls `validateDiscount()` independently from the fresh cart. This prevents a class of attack where a user inflates their subtotal to lock in the $20 tier in the preview, then reduces their cart before submitting — the server recomputes from the validated item prices. Similarly, the client never sends a discount amount; it only sends the email and optional code.

**Why use `commitDiscount()` from the webhook rather than the checkout API?**
Committing a discount (marking it redeemed, inserting a coupon_redemption row) must happen only after payment is confirmed. If it happened at session creation time, a user could repeatedly start checkout sessions to exhaust a campaign's global redemption cap without paying. The webhook fires on `checkout.session.completed` — confirmed payment — and the `23505` idempotency guard means duplicate webhook deliveries do not double-count redemptions.

**Why is the legacy referral-reward store credit (`store_credit_ledger`) still earning-only?**
Without a session-based auth system, any email-based claim at checkout is unauthenticated — an attacker who knows a customer's email could claim their store credit. Earning is fully implemented (referral reward → `store_credit_ledger`). Spending that balance at checkout would require the customer to be logged in (verified identity), which is deferred to when account creation is added. This constraint is specific to *that* system's email-only matching — it's why the newer admin-issued store credit (see Store Credit section above) was built as a **separate, code-based** system instead of extending this one: possession of an unguessable code is its own authentication, so it can be safely spent today without waiting on account login.

**Why `revalidatePath("/products/[slug]", "page")` on every webhook?**
When a product sells, its detail page must show "Sold" as close to immediately as possible. The `"page"` variant purges the ISR cache for every cached page matching that pattern at once, rather than waiting for each page's TTL to expire.

**Why is the checkout idempotency check not sufficient on its own?**
The pre-check (`SELECT id WHERE stripe_session_id = ?`) has a TOCTOU race: two concurrent webhook deliveries can both pass the check before either commits. The UNIQUE constraint on `orders.stripe_session_id` is the actual guard — the application code just avoids returning `500` when it fires (`23505`), so Stripe does not retry unnecessarily.

**Why resize images to 1024px for Claude instead of sending originals?**
iPhone photos are 15–20 MB and encode to hundreds of KB in base64. Sending originals would produce tens-of-megabyte request bodies and add API latency. Claude's vision model does not need 20-megapixel resolution to analyse colour, translucency, and surface quality — 1024px provides sufficient fidelity. The resize happens client-side via Canvas before the API call; upload quality is completely unaffected.

**Why use `countTokens` before calling Claude?**
The generate-copy endpoint includes up to three product photos as base64 image blocks, which can significantly inflate input token counts. A pre-flight `countTokens` call (free, not billed) allows the server to estimate full request cost before issuing it. Requests estimated above $0.20 are rejected, protecting against runaway costs if unusually large images are submitted.

**Why obfuscate prices above $20,000?**
High-value jade pieces attract buyers who expect a personal relationship before committing. Showing an exact price publicly invites comparison shopping and low-ball offers. The obfuscated format (`$2X,XXX`) communicates the price range for self-qualification while directing buyers toward an inquiry flow. "Contact for price" alone tends to be ignored; a visible but inexact price is more informative and still encourages contact.

**Why capture COGS at webhook time rather than reading it from the products table on demand?**
`imported_price_vnd` on a product record can change at any time — the vendor's price fluctuates, we re-negotiate, or the product is deleted after it sells. Storing `cogs_cents` on the order at the moment of sale creates an immutable snapshot of what the piece actually cost us for that transaction. Historical profit calculations then remain accurate regardless of how the product record changes afterward. This mirrors how Stripe captures the price on each PaymentIntent rather than re-reading the price table later.

**Why authorize-only (manual capture) for livestream checkouts?**
Livestream purchases are impulse buys, and buyers are promised a 24-hour change of mind. If the card were charged immediately, every cancellation would be a refund — and Stripe does not return its processing fee on refunds, so each change of mind would cost the shop money. Authorizing instead holds the funds without charging; cancelling the PaymentIntent within the window costs nothing. Capture is deliberately manual (no cron) so the admin confirms no cancellation request arrived before money moves; the stored `authorization_expires_at` guards against the hold lapsing (~7 days).

**Why authorize-only for Ship Now too — and why reminders instead of auto-capture?**
Same reasoning as livestream: a customer who orders by mistake or changes their mind within 24 hours can be cancelled by releasing the hold, so the shop never pays a Stripe fee on a refund. Capture stays a deliberate admin action so a cancellation request can't be missed; to keep holds from lapsing (~7 days for cards), the dashboard widget and a daily reminder email list every order that is ready to capture or close to its deadline. The reminder only reads — it never moves money.

**Why expire the Stripe session when an admin re-prices a livestream checkout?**
A Stripe Checkout session freezes its line items at creation. If the buyer had already opened checkout at the old price, that session stays payable until it expires — editing the database price alone would let the buyer pay the stale amount. Expiring the session and nulling the stored URL forces the token page to create a new session from the current `checkout_price`, so the database and Stripe can never disagree about what the buyer owes.

**Why use a fixed VND/USD rate (26,000) rather than a live exchange API?**
Importing costs are negotiated and recorded in VND weeks before products sell. The actual FX rate on any given sale date introduces noise that doesn't reflect the economics of the specific batch. A fixed operational rate also means the accounting dashboard stays deterministic — reloading the page always produces the same profit figure. If the rate drifts significantly, a single migration updating the constant is cheaper than debugging time-varying P&L.

**Why strip `cogs_cents` in the server component before passing to the client, rather than relying on RLS?**
RLS governs database-level access; it does not prevent an authenticated server component from leaking data to a client component via props. The orders admin page used `select('*')` which included `cogs_cents` in the serialised order object sent to `<OrderDetailClient>` — and client component props are visible in React DevTools and the Next.js RSC payload. Destructuring the field on the server before passing `orderForClient` to the client component ensures it never appears in the network payload, regardless of what future wildcard selects might add to the table.

**Why detect `/studio` with a dedicated middleware header (`x-is-studio`) instead of reading `x-pathname` in the root layout?**
The initial implementation conditionally rendered the navbar by checking `pathname.startsWith("/studio")` from `x-pathname`. This worked in development but broke in production: the studio page had `export const dynamic = "force-static"`, so Next.js served it from the build cache without re-running middleware on each request. The root layout's `headers()` call then received stale headers from the last non-studio request, and the navbar rendered over the Sanity UI. The fix has two parts: (1) change the studio page to `force-dynamic` so middleware always runs, and (2) set a dedicated `x-is-studio: "1"` header in middleware so the signal is unambiguous and does not depend on pathname string parsing in the layout.

**Why subject-line prefixes for Gmail sorting instead of custom headers?**
Custom email headers (`X-BBJ-Category: Order Update`) are not surfaced in Gmail's filter UI and cannot be used to create label rules without raw message parsing. Subject-line prefixes (`[Order Update]`, `[Order Placed]`, `[Subscriber]`) work with Gmail's built-in filter UI — create a filter for `Subject contains [Order Update]` and apply a label. Simple, reliable, no tooling required.

**Why 6-character alphanumeric codes for subscriber coupons?**
Six characters from a 32-character unambiguous alphabet (no 0/O/1/I/L) yields 32⁶ = ~1 billion combinations, making collision essentially impossible at any realistic subscriber count. The charset excludes visually similar characters to prevent transcription errors when customers type the code from an email. Campaign codes use freeform uppercase strings (e.g. `BLACKFRI25`) which are manually chosen, human-readable, and deliberately memorable.

**Why is the subscriber coupon tied to the subscriber's email?**
Without tying the code to an email, customers could share their coupon with anyone. Binding it means validation requires both the correct email and the correct code, maintaining first-time-customer intent. The tradeoff is that the code cannot be used as a "gift" code — that use case is served by campaign coupons.

**Why does abuse fingerprinting warn rather than block?**
Blocking an order post-payment would create a refund workflow and a hostile customer experience for false positives (e.g. two siblings in the same house who both subscribe). A log warning gives the admin visibility to investigate manually without taking irreversible automated action. Phone-number verification (future) will provide a more reliable signal to block on.

**Why use HMAC-signed cookies for partner sessions instead of JWTs or DB sessions?**
The HMAC approach (`userId.HMAC-SHA256(userId, ADMIN_PASSWORD)`) verifies authenticity without a DB lookup in middleware, reducing latency on every request. The cookie is still validated against the `approved_users` table (checking `is_active`) on each protected page — the HMAC just proves the cookie wasn't forged. JWTs would add serialization overhead; DB sessions would require a sessions table and GC logic.

**Why store `pending_data` as JSONB instead of creating a separate edit-proposals table?**
A separate table would require schema parity with `products` and a merge step that knows about every column. JSONB stores only the fields the partner changed — the approve handler iterates its keys and applies them to the live columns directly. New product fields added in future migrations automatically work without touching the approval flow.

**Why gate AI generation by tokens rather than a flat rate limit?**
Token budgets give admin fine-grained control per partner (a high-volume partner can be granted more; a low-trust partner stays at the default 10) without hard-coding rate limiting logic. It also makes the cost model transparent to partners — they know exactly how many generations they have left and can request more with justification.

**Why use two severity levels (blocked vs. review) for customer restrictions rather than a single block?**
Hard-blocking every flagged customer risks false positives — a suspicious address pattern could match a legitimate repeat buyer. Review-severity lets the admin monitor a customer's activity (all attempts are logged) without refusing their order. Only confirmed bad actors get the `blocked` flag. This mirrors fraud tooling patterns: flag first, block after evidence accumulates.

**Why render the mobile collection tag card at the `CollectionScene` level instead of inside `TagDot`?**
The `TagDot` wrapper applies `transform: translate(-50%, -50%)` to centre the dot on its coordinates. CSS specifies that `position: fixed` inside any element with a `transform`, `filter`, or `will-change` property creates a new containing block — so a `fixed` card inside `TagDot` anchors to the dot rather than the viewport, causing it to appear clipped at the tag position. Moving the overlay rendering to the parent `CollectionScene` figure (which has no transform) means `position: fixed` resolves to the viewport correctly, producing the intended bottom-of-screen overlay on mobile.

**Why soft-delete unsubscribes instead of hard-deleting the row?**
Hard-deleting allowed a user to re-subscribe with the same email and receive a fresh welcome coupon code, bypassing the single-use intent. Soft-deletion (`unsubscribed_at` timestamp) preserves the subscriber record and coupon history. The subscription API checks for an existing row (including soft-deleted ones) before generating a new code, so re-subscribers do not receive a second coupon.

**Why encrypt the recipient tax ID at the application layer instead of relying on Row Level Security?**
Every other sensitive column in this app relies solely on RLS (service-role-only access) for protection — there was no precedent for true encryption-at-rest. A national tax ID is different: it's a government identifier, not an internal operational field, so possession of the database alone shouldn't be enough to read it. The value is encrypted (AES-256-GCM) the instant it reaches the server — before it's ever written to the database *or* passed into Stripe checkout-session metadata — so even Stripe's own copy is ciphertext. The key lives only in an environment variable, never in the database. Admins see a masked last-4 preview by default and must take an explicit, audit-logged action to decrypt the full value.

**Why one canonical `computeOrderRevenue()` function instead of letting each accounting surface compute its own total?**
Before `lib/revenue.ts`, the legacy accounting dashboard, Full Detailed Accounting, the Orders admin table, and the order detail page each re-derived "revenue" from `orders.amount_total` independently — and `amount_total` is gross order value, not revenue, the moment store credit or a partial refund is involved. That drift caused a real bug: a partial Stripe refund used to cancel the whole order and zero its revenue, rather than reducing it by just the refunded amount. Centralizing the math means every surface agrees by construction, and the ledger (`order_payments`) is always the source of truth for money actually collected when rows exist, falling back to the gross-minus-store-credit formula only for orders that never touched it (e.g. zero-balance, or historical orders).

**Why reconstruct break-even from dated events instead of comparing current revenue to cost?**
"Revenue so far ≥ cost" can say *whether* an investment has paid back, but not *when*. It also gives the wrong answer after a refund: an investment that broke even in June and had a large refund in August would either lose its June date or never show that recovery reversed. Replaying each investment's dated events in order gives the actual first break-even date, the days from purchase (and from first listing) to break-even, how many pieces had sold at that point, and a reversal state that keeps the history. Events without a reliable date still count toward today's total, but they are flagged as incomplete instead of being given an invented date.

**Why store the exchange rate on every purchase instead of converting with the current setting?**
Overseas purchases are paid weeks before the pieces sell, and the rate the business budgets with changes. If cost were derived from the current setting, every historical margin would shift whenever the setting changed. Storing the original amount, currency and rate on each purchase makes cost a fact recorded at purchase time. An *actual USD paid* field (from a card or remittance statement) can override the estimate without losing the original amount, so the record shows both the estimate and the real payment.

**Why does the AI analyst interpret a snapshot instead of querying the database or doing the math?**
Language models are good at explanation and bad at arithmetic you can audit. Every figure the analyst sees has already been computed, reconciled and labelled with a reliability state by the deterministic engine. The model's job is to say what those figures mean. That makes its output checkable: any `$` or `%` it writes must match a computed number, any record it names must be one it was shown, and any link is built by the server, not typed by the model. Handing the model SQL or raw rows would have made all three guarantees impossible, and would have sent customer data to a third party for no benefit.

**Why cache by snapshot hash instead of regenerating on every page load?**
The dashboard loads often and the numbers change rarely. Hashing only the snapshot's financial content (not fields that change as days pass) means a repeat click on unchanged data costs nothing. A real change shows a "data changed" badge rather than starting a model call in the background, so the owner decides when to spend on a fresh read.

**Why one per-unit table for every sourcing method instead of a new table for self-sourced items?**
A separate table would need its own product-link rules, its own duplicate checks across tables, and a merge step in every report. Making `inventory_batch_items.batch_id` nullable means an individual item is simply a unit with no batch. The existing supplier screens (which filter by `batch_id`) never see these rows, and one partial unique index on `product_id` enforces "one physical piece, one acquisition cost" across every method. A transfer between an individual item and a batch is a single-column update that leaves the purchase history intact.

**Why compute sales tax server-side instead of trusting the client's `/api/stripe/calculate-tax` preview?**
The checkout routes originally took the tax amount straight from the client request, with no server-side verification — unlike every other dollar amount in checkout (price, discount, shipping). That was a trust gap on its own, but it also hid a real under-collection bug: WA sales tax was computed only on merchandise item prices, never on shipping charges or shipping insurance, even though both are part of the taxable "selling price" under WA law (RCW 82.08.010 / WAC 458-20-110). Every WA order that paid for shipping or bought insurance was taxed on too small a base. The fix moved the authoritative calculation server-side — `stripe.tax.calculations.create()` is called again, independently, right before the Stripe session is built, using the real address and the real server-computed shipping/insurance amounts, exactly like `validateDiscount()` re-running server-side rather than trusting the cart preview. The client-side `calculate-tax` endpoint still exists and was updated to include shipping + insurance too, so the cart preview matches what's actually charged — but it's a preview only now, same as the discount amount shown before checkout. No historical backfill was done for the prior shortfall; it was taken as a loss for that filing period, a business decision rather than a technical one.
