# Privacy policy update — draft for owner approval

**Status (2026-12-15):** approved by the owner and **applied** to `app/privacy-policy/page.tsx` on branch `feat/customer-platform-phase2`. It goes live when that branch is deployed. The page is the source of truth; this file records the reasoning.

Changes made while applying the draft, after checking it against the implementation:
- **The analytics control** now covers Google Analytics and Vercel Web Analytics / Speed Insights, as well as first-party statistics, and is always shown:
  - GA: `ga-disable-<id>` is set at load and on toggle;
  - Vercel: `beforeSend` drops events (`ConsentAwareAnalytics.tsx`);
  - GPC/DNT switch all three off.
- **Wording added:**
  - recommendation views/clicks are recorded;
  - staff can see account data;
  - customer sign-in uses one-time codes and no stored password;
  - hosting, database, email and analytics providers are listed among service providers;
  - GA retention follows the GA property setting.
- **Removed:** "offers" from the birthday sentence (Phase 3 is not built).

Nothing here is legal advice. Have it reviewed if you sell into regions with specific privacy laws.

**Publish before** you:
1. enable customer accounts / Phase 2 account features in production, and
2. set `ENGAGEMENT_TRACKING_ENABLED=true`.

## Pre-existing inaccuracy (fix regardless of Phase 2)

The current "Cookies & Site Functionality" section says *"We do not use advertising cookies, behavioral tracking, or unnecessary third-party analytics."*

The site already loads:
- **Google Analytics**, whenever `NEXT_PUBLIC_GA_MEASUREMENT_ID` is set. It is set in `.env.local`; check Vercel → Settings → Environment Variables for production.
- **Vercel Web Analytics and Speed Insights**, always (`app/layout.tsx`).

The replacement text below discloses them. If GA is not set in production, delete that sentence.

## How to apply

Replace the `SECTIONS` array in `app/privacy-policy/page.tsx` as follows:
- **Keep unchanged:** "Sharing of Information", "Payment Security", "Third-Party Services", "Children's Privacy", "Data Security", "Changes to This Policy" and "Contact".
- **Replace:** "Information We Collect", "How We Use Your Information", "Cookies & Site Functionality", "Data Retention" and "Your Rights" with the text below.
- **Insert as new:** the sections marked *(new)*.
- **Update the date:** change "Effective date: March 2025" to the publication date.

---

### Information We Collect
When you make a purchase or contact us, we collect the information you provide, such as your name, email address, shipping address and order details. Payment information is processed by Stripe and is never stored on our servers.

If you create an account, we also store your sign-in email and the details you choose to add to your profile.

We collect limited technical data, such as browser type and pages visited, through server logs and the analytics described below. We use it to keep the website working, secure and fast.

### Your Account and Saved Pieces *(new)*
**Saved Pieces.** If you save pieces while signed in, we store which pieces you saved, when you saved them, and the price shown at the time. We use the price only to tell you if it has since been reduced. If you are not signed in, saved pieces are kept only in your browser's local storage on that device. They are added to your account only if you choose to do so after signing in.

**Jade preferences (optional).** You may tell us the jewelry types, colors, textures, sizes, budget and styles you prefer. Every question is optional. We use your answers only to suggest pieces you may like while you are signed in. They do not change prices or what you are able to buy.

**Birthday (optional).** You may give us the month and day of your birthday. We never ask for the year. We use it only for birthday-related messages or offers you have agreed to receive.

You can view, change or delete your saved pieces, preferences and birthday at any time in your account.

### Browsing Statistics and Recommendations *(new)*
**Recently viewed.** If you are not signed in, your recently viewed pieces are kept only in your browser on that device. If you are signed in, we keep your 30 most recently viewed pieces in your account for up to 30 days. You can clear this history, or switch it off, in your account.

**Optional browsing statistics.** To understand which pieces shoppers are interested in, we record when pieces are viewed, saved, added to or removed from a cart, and when checkout starts. If you are not signed in, these records use a random identifier stored in your browser. It is replaced every 30 days and does not identify you or your device. If you are signed in, they are linked to your account.

We do not record what you type, and we do not use device fingerprinting. Browsing statistics are switched off automatically if your browser sends a Global Privacy Control or Do Not Track signal. You can also switch them off on this page or in your account settings.

**What other shoppers can see.** On a product page we may show combined totals, such as "In 2 other shoppers' carts", "Recently viewed by other shoppers" or "Saved by 3 other shoppers". These appear only once enough different shoppers are involved, and never on sold or reserved pieces. They never reveal who those shoppers are. Being in someone's cart does not reserve a piece.

**Recommendations.** Sections such as "You Might Also Like", "Trending Now", "Popular Pieces", "Shoppers Also Viewed" and "Curated for You" are based on product details and these combined statistics. "Curated for You" also uses your saved pieces and preferences, and, unless you have switched it off, your recently viewed pieces. We do not use third-party AI services, and recommendations do not change prices.

### How We Use Your Information
We use your information to:
- process and fulfill orders;
- provide customer support;
- send order confirmations, shipping updates and sign-in codes;
- show your saved pieces and suggestions;
- understand which pieces are of interest, as described above;
- comply with legal, tax and accounting obligations.

We do not sell your data.

### Email Preferences *(new)*
We send marketing email only if you have asked for it: by subscribing to our newsletter, or by turning on individual email categories in your account's Notification Preferences. All categories are off unless you turn them on. You can turn any of them off at any time, or unsubscribe from all promotional email at once. Order updates and sign-in codes are always sent, because they are part of your purchases and account.

### Cookies, Local Storage & Analytics
**Essential.** We use cookies and browser storage that the website needs to work, such as your cart, your sign-in session and your on-device saved and recently viewed lists.

**Analytics.** We use Google Analytics and Vercel Web Analytics to understand overall site traffic and performance. We also use the optional first-party browsing statistics described above. We do not use advertising cookies.

### Data Retention
We keep order and transaction records for as long as needed for accounting, tax, fraud-prevention and legal purposes.

Other data is kept for these periods:
- **Raw browsing statistics:** up to 90 days.
- **Account recently-viewed history:** up to 30 days.
- **Cart-interest records:** removed after 35 days without activity.
- **Combined totals:** contain no personal information.
- **Saved pieces, preferences, birthday and email choices:** until you remove them or your account is deleted.

### Your Rights and Requests
You can update your profile, saved pieces, preferences, birthday, email choices and browsing history yourself in your account.

You can also ask us for a copy of your information, to correct it, or to delete your account. Use your account settings or our Contact page. We will respond within a reasonable time. Some records, such as completed orders, may need to be kept for legal or accounting reasons.

---

## Notes for the owner
- The wording matches the implementation:
  - consent defaults are off;
  - no birth year is collected;
  - the social-proof thresholds and the sold/reserved rule hold;
  - GPC and DNT are honoured;
  - the retention periods are those in `lib/customer-platform/flags.ts` and `lib/engagement/config.ts`.
- If you change `ENGAGEMENT_RETENTION_DAYS` or `ENGAGEMENT_CONFIG`, update the numbers here too.
- "Birthday-related … offers" describes Phase 3. Remove those words if you publish before deciding on birthday benefits.
