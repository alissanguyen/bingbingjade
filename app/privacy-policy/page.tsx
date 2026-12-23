import type { Metadata } from "next";
import { BrowsingChoice } from "@/app/components/privacy/BrowsingChoice";

export const metadata: Metadata = {
  title: "Privacy Policy",
  description: "How BingBing Jade collects, uses, and protects your personal information.",
  robots: { index: false, follow: true },
};

type Section = { title: string; paragraphs: string[] };

const SECTIONS: Section[] = [
  {
    title: "Information We Collect",
    paragraphs: [
      "When you make a purchase or contact us, we collect the information you provide, such as your name, email address, shipping address and order details. Payment information is processed by Stripe and is never stored on our servers.",
      "If you create an account, we also store your sign-in email and any details you choose to add to your profile. We sign you in with a one-time code sent to your email; we do not store passwords for customer accounts.",
      "We collect limited technical data, such as browser type and pages visited, through server logs and the analytics described below, to keep the website working, secure and fast.",
    ],
  },
  {
    title: "Your Account and Saved Pieces",
    paragraphs: [
      "Saved Pieces. If you save pieces while signed in, we store which pieces you saved, when you saved them and the price shown at the time. We use that price only to tell you if it has since been reduced. If you are not signed in, saved pieces are kept only in your browser’s local storage on that device, and are added to your account only if you choose to do so after signing in.",
      "Jade preferences (optional). You may tell us the jewelry types, colors, textures, sizes, budget and styles you prefer. Every question is optional. We use your answers only to suggest pieces you may like while you are signed in; they do not change prices or what you are able to buy.",
      "Birthday (optional). You may give us the month and day of your birthday. We never ask for the year. We use it only for birthday-related messages you have chosen to receive.",
      "You can view, change or delete your saved pieces, preferences and birthday at any time in your account. Our staff can see this information in order to help you, for example when preparing a personal recommendation.",
    ],
  },
  {
    title: "Browsing Statistics and Recommendations",
    paragraphs: [
      "Recently viewed. If you are not signed in, your recently viewed pieces are kept only in your browser on that device. If you are signed in, we keep your 30 most recently viewed pieces in your account for up to 30 days. You can clear this history, or switch it off, under Recently Viewed in your account.",
      "Browsing statistics. To understand which pieces shoppers are interested in, we may record when pieces are viewed, saved, added to or removed from a cart, when checkout starts, and which suggested pieces are shown or clicked. If you are not signed in, these records use a random identifier stored in your browser, replaced every 30 days, that does not identify you or your device. If you are signed in, they are linked to your account. We do not record what you type and we do not use device fingerprinting.",
      "What other shoppers can see. On a product page we may show combined totals such as “In 2 other shoppers’ carts”, “Recently viewed by other shoppers” or “Saved by 3 other shoppers”. These appear only once enough different shoppers are involved, are never shown on sold or reserved pieces, and never reveal who those shoppers are. A piece in someone’s cart is not reserved.",
      "Recommendations. Sections such as “You Might Also Like”, “Trending Now”, “Popular Pieces”, “Shoppers Also Viewed” and “Curated for You” are based on product details and these combined statistics. “Curated for You” also uses your saved pieces and preferences and, unless you have switched browsing history off, your recently viewed pieces. We do not use third-party AI services for recommendations, and recommendations never change prices.",
    ],
  },
  {
    title: "How We Use Your Information",
    paragraphs: [
      "We use your information to process and fulfill orders, provide customer support, send order confirmations, shipping updates and sign-in codes, show your saved pieces and suggestions, understand which pieces are of interest as described above, and comply with legal, tax and accounting obligations. We do not sell your data.",
    ],
  },
  {
    title: "Email Preferences",
    paragraphs: [
      "We send marketing email only if you have asked for it — by subscribing to our newsletter, or by turning on individual email categories in your account’s Notification Preferences. Every category is off unless you turn it on, and you can turn any of them off, or unsubscribe from all promotional email, at any time. Order updates and sign-in codes are always sent because they are part of your purchases and account.",
    ],
  },
  {
    title: "Sharing of Information",
    paragraphs: [
      "We do not sell, rent, or trade your personal information. Your data is shared only with trusted service providers necessary to operate our business, such as Stripe for payment processing, our hosting, database, email and analytics providers, and shipping carriers for delivery. These providers are authorized to use your information only as necessary to perform their services on our behalf.",
    ],
  },
  {
    title: "Payment Security",
    paragraphs: [
      "All payments are processed securely through Stripe, a PCI-DSS Level 1 certified payment provider. Payment data is encrypted and transmitted using industry-standard TLS encryption. We do not store or have access to your full payment credentials at any time.",
    ],
  },
  {
    title: "Cookies, Local Storage & Analytics",
    paragraphs: [
      "Essential. We use cookies and browser storage that the website needs to work, such as your cart, your sign-in session and the saved and recently viewed lists kept on your device. These cannot be switched off without affecting the site.",
      "Analytics. We use Google Analytics and Vercel Web Analytics and Speed Insights to understand overall traffic and site performance, together with our own browsing statistics described above. We do not use advertising cookies.",
      "Your choice. You can switch analytics off for your browser at the bottom of this page (or in your account settings). This one setting turns off our browsing statistics, Google Analytics and Vercel Analytics in that browser and clears its recently viewed list. If your browser sends a Global Privacy Control or Do Not Track signal, all of them are off automatically. It does not affect essential cookies, your Saved Pieces or your account.",
    ],
  },
  {
    title: "Data Retention",
    paragraphs: [
      "We retain order and transaction records as long as necessary for accounting, tax, fraud-prevention and legal purposes. Raw browsing statistics are kept for up to 90 days, account recently-viewed history for up to 30 days, and cart-interest records are removed after 35 days without activity; combined totals contain no personal information. Google Analytics data is kept according to our Google Analytics retention setting. Saved pieces, preferences, birthday and email choices are kept until you remove them or your account is deleted.",
    ],
  },
  {
    title: "Your Rights and Requests",
    paragraphs: [
      "You can update your profile, saved pieces, preferences, birthday, email choices and browsing history yourself in your account. You can also ask us for a copy of your information, to correct it, or to delete your account, from your account settings or through our Contact page, and we will respond within a reasonable time. Some records, such as completed orders, may need to be kept for legal or accounting reasons.",
    ],
  },
  {
    title: "Third-Party Services",
    paragraphs: [
      "Our website may include links or integrations with third-party platforms such as Instagram, WhatsApp, or payment providers. We are not responsible for the privacy practices or content of these third-party services. We encourage you to review their respective privacy policies before engaging with them.",
    ],
  },
  {
    title: "Children’s Privacy",
    paragraphs: [
      "Our website is not intended for individuals under the age of 13, and we do not knowingly collect personal information from children. If such information is identified, we will take steps to delete it promptly.",
    ],
  },
  {
    title: "Data Security",
    paragraphs: [
      "We take reasonable administrative, technical, and organizational measures to protect your personal information. However, no method of transmission or storage is completely secure, and we cannot guarantee absolute security.",
    ],
  },
  {
    title: "Changes to This Policy",
    paragraphs: [
      "We may update this Privacy Policy from time to time to reflect changes in our practices or legal requirements. Updates will be posted on this page with a revised effective date. Continued use of the website constitutes acceptance of any changes.",
    ],
  },
  {
    title: "Contact",
    paragraphs: [
      "If you have any questions or concerns regarding this Privacy Policy or how your information is handled, please contact us through our Contact page. We are committed to providing clarity, transparency, and support.",
    ],
  },
];

export default function PrivacyPolicy() {
  return (
    <div className="mx-auto max-w-3xl px-6 py-16">
      <h1 className="text-2xl sm:text-3xl font-bold text-gray-900 dark:text-gray-100">Privacy Policy</h1>
      <p className="mt-2 text-gray-500 dark:text-gray-400 text-xs sm:text-sm italic leading-relaxed">
        Effective date: December 22, 2026. This policy describes how BingBing Jade collects, uses, and protects your personal information.
      </p>

      <div className="mt-10 space-y-8">
        {SECTIONS.map((s) => (
          <div key={s.title}>
            <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100 mb-2">{s.title}</h2>
            <div className="space-y-3">
              {s.paragraphs.map((t, i) => (
                <p key={i} className="text-sm text-gray-600 dark:text-gray-400 leading-relaxed">{t}</p>
              ))}
            </div>
          </div>
        ))}
      </div>

      {/* Device-level analytics choice (first-party statistics + Google Analytics + Vercel Analytics). */}
      <div id="analytics-choice" className="mt-8">
        <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100 mb-2">Your analytics choice</h2>
        <BrowsingChoice />
      </div>
    </div>
  );
}
