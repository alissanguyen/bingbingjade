import type { Metadata } from "next";
import { Montserrat } from "next/font/google";
import Link from "next/link";
import Script from "next/script";
import { FooterSubscribeForm } from "./components/FooterSubscribeForm";
import { ThemeProvider } from "./components/ThemeProvider";
import { Navbar } from "./components/Navbar";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { headers } from "next/headers";
import { CategoryBar } from "./components/CategoryBar";
import { CartProvider } from "./components/CartContext";
import { CartDrawer } from "./components/CartDrawer";
import { AnalyticsPageView } from "./components/analytics/AnalyticsPageView";
import { AnnouncementBanner } from "./components/AnnouncementBanner";
import { BannerErrorBoundary } from "./components/BannerErrorBoundary";
import { WhatsAppFloatingButton } from "./components/WhatsAppFloatingButton";
import { SiteHeader } from "./components/mobile/SiteHeader";
import { MobileDock } from "./components/mobile/MobileDock";
import { STAFF_PREFIXES } from "./components/mobile/dock-routes";
import { RefCapture } from "./components/RefCapture";
import { EngagementConfig } from "./components/EngagementConfig";
import { customerAccountsEnabled, engagementTrackingEnabled, phase2Enabled } from "@/lib/customer-platform/flags";
import { SavedProvider, type Phase2ClientFeatures } from "./components/saved/SavedProvider";
import { ConsentAwareAnalytics } from "./components/analytics/ConsentAwareAnalytics";
import { isSharedDataTestDeployment } from "@/lib/test-environment";
import { Suspense } from "react";
import "./globals.css";

const montserrat = Montserrat({
  variable: "--font-montserrat",
  subsets: ["latin"],
  weight: ["100", "200", "300", "400", "500", "600", "700", "800", "900"],
});

const SITE_URL = "https://bingbingjade.com";

export const metadata: Metadata = {
  title: {
    default: "BingBing Jade — Authentic Jade Jewelry",
    template: "%s | BingBing Jade",
  },
  description: "Shop authentic, handpicked jade jewelry — bracelets, bangles, rings, pendants, and necklaces. Direct from trusted vendors.",
  metadataBase: new URL(SITE_URL),
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "any" },
      { url: "/icon.svg", type: "image/svg+xml" },
    ],
  },
  openGraph: {
    siteName: "BingBing Jade",
    type: "website",
    locale: "en_US",
    url: SITE_URL,
    title: "BingBing Jade — Authentic Jade Jewelry",
    description: "Shop authentic, handpicked jade jewelry — bracelets, bangles, rings, pendants, and necklaces.",
    images: [{ url: "/og-default.jpg", width: 1200, height: 630, alt: "BingBing Jade" }],
  },
  twitter: {
    card: "summary_large_image",
    title: "BingBing Jade — Authentic Jade Jewelry",
    description: "Shop authentic, handpicked jade jewelry — bracelets, bangles, rings, pendants, and necklaces.",
    images: ["/og-default.jpg"],
  },
};

const ADMIN_PREFIXES = STAFF_PREFIXES;

const GA_ID = process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID;
const CLARITY_ID = process.env.NEXT_PUBLIC_CLARITY_PROJECT_ID;

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const headersList = await headers();
  const pathname = headersList.get("x-pathname") ?? "";
  // Preview / test deployments: no third-party analytics (keeps production
  // Google Analytics and Vercel Analytics free of test traffic) and a
  // visible notice that writes are restricted (lib/test-environment.ts).
  const testDeployment = isSharedDataTestDeployment();
  const isAdmin = ADMIN_PREFIXES.some((p) => pathname === p || pathname.startsWith(p + "/"));
  const isStudio = headersList.get("x-is-studio") === "1";
  const accountsEnabled = customerAccountsEnabled();
  // Never collect engagement on staff pages.
  const engagementEnabled = engagementTrackingEnabled() && !isAdmin && !isStudio;
  // Phase 2 storefront features (CUSTOMER_PHASE2_FEATURES); never on staff pages.
  const storefront = !isAdmin && !isStudio;
  const phase2: Phase2ClientFeatures = {
    saved: storefront && phase2Enabled("saved_pieces"),
    accountSaved: storefront && accountsEnabled && phase2Enabled("saved_pieces"),
    recent: storefront && phase2Enabled("recently_viewed"),
    accountRecent: storefront && accountsEnabled && phase2Enabled("recently_viewed"),
    socialProof: storefront && phase2Enabled("social_proof"),
    discovery: storefront && (["recently_viewed", "personalized", "affinity", "popular", "trending"] as const).some((f) => phase2Enabled(f)),
    accountsEnabled,
  };

  const { data: navCollections } = await supabaseAdmin
    .from("collections")
    .select("id, name, slug, status")
    .order("sort_order")
    .order("created_at", { ascending: false });

  return (
    <html lang="en" suppressHydrationWarning style={{ scrollbarGutter: "stable" }}>
      <body className={`${montserrat.variable} antialiased min-h-screen flex flex-col bg-white dark:bg-gray-950 text-gray-900 dark:text-gray-100`}>
        <ThemeProvider>
          <CartProvider>
          <SavedProvider features={phase2}>
          <EngagementConfig enabled={engagementEnabled} />
          {isStudio ? (
            <>{children}</>
          ) : (
            <>
              <SiteHeader
                banners={<>
                {/* New drop / announcement banner */}
                <BannerErrorBoundary><AnnouncementBanner /></BannerErrorBoundary>
                {testDeployment && (
                  <div className="bg-amber-100 border-b border-amber-300 px-4 py-1.5 text-center text-[12px] text-amber-900">
                    <span className="font-semibold">Test deployment.</span> Shares production data: checkout, staff edits and emails are disabled; only designated test accounts can sign in.
                  </div>
                )}
                {/* Beta banner — only shown in beta mode */}
                {process.env.NEXT_PUBLIC_CHECKOUT_MODE !== "live" && (
                  <div className="bg-amber-50 dark:bg-amber-950/40 border-b border-amber-200 dark:border-amber-800 px-4 py-2 text-center text-[12px] sm:text-xs text-amber-800 dark:text-amber-300">
                    <span className="font-semibold">Site under beta testing.</span>
                    {" "}Online checkout is temporarily disabled — to purchase, please inquire directly via{" "}
                    <a
                      href={`https://wa.me/${process.env.NEXT_PUBLIC_WHATSAPP_NUMBER ?? ""}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline underline-offset-2 font-semibold hover:text-amber-900 dark:hover:text-amber-200 transition-colors"
                    >
                      WhatsApp
                    </a>
                    .
                  </div>
                )}
                </>}
              >
                <div className="border-b border-gray-200 dark:border-gray-800">
                  <Navbar collections={navCollections ?? []} accountsEnabled={accountsEnabled} />
                </div>
                {!isAdmin && <CategoryBar />}
              </SiteHeader>

              {/* CartDrawer must be outside the header so it sits in the root stacking context,
                  allowing the sticky header (z-40) to always render above it (z-30) */}
              <CartDrawer />

              <main className="flex-1">{children}</main>

              <WhatsAppFloatingButton />
              <Suspense><RefCapture /></Suspense>

              <footer className="border-t border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-950">
                {/* ── Main footer body ── */}
                <div className="mx-auto max-w-6xl px-6 pt-14 pb-12 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-10">

                  {/* Brand */}
                  <div className="lg:col-span-1">
                    <p className="text-sm font-bold tracking-widest uppercase text-gray-900 dark:text-gray-100 mb-3">BingBing Jade</p>
                    <p className="text-xs text-gray-400 dark:text-gray-500 leading-relaxed max-w-[200px]">
                      Natural Type A jadeite jewelry — no dye, no heat, no polymer. Certified &amp; guaranteed.
                    </p>
                  </div>

                  {/* Shop */}
                  <div>
                    <p className="text-[10px] sm:text-[11px] font-semibold uppercase tracking-widest text-gray-400 dark:text-gray-500 mb-4">Shop</p>
                    <ul className="space-y-2.5">
                      {[
                        { href: "/products", label: "All Pieces" },
                        { href: "/products?category=bracelet", label: "Bracelets" },
                        { href: "/products?category=bangle", label: "Bangles" },
                        { href: "/products?category=pendant", label: "Pendants" },
                        { href: "/products?category=ring", label: "Rings" },
                        { href: "/custom-sourcing", label: "Custom Sourcing" },
                      ].map(({ href, label }) => (
                        <li key={href}>
                          <Link href={href} className="text-xs text-gray-500 dark:text-gray-400 hover:text-emerald-700 dark:hover:text-emerald-400 transition-colors">
                            {label}
                          </Link>
                        </li>
                      ))}
                    </ul>
                  </div>

                  {/* Help */}
                  <div>
                    <p className="text-[10px] sm:text-[11px] font-semibold uppercase tracking-widest text-gray-400 dark:text-gray-500 mb-4">Help</p>
                    <ul className="space-y-2.5">
                      {[
                        { href: "/faq", label: "FAQ & Shipping" },
                        { href: "/size-guide", label: "Size Guide" },
                        { href: "/policy", label: "Store Policy" },
                        { href: "/privacy-policy", label: "Privacy Policy" },
                        { href: "/rewards", label: "Client Rewards" },
                        { href: "/bingbing-gallery", label: "BingBing Gallery" },
                      ].map(({ href, label }) => (
                        <li key={href}>
                          <Link href={href} className="text-xs text-gray-500 dark:text-gray-400 hover:text-emerald-700 dark:hover:text-emerald-400 transition-colors">
                            {label}
                          </Link>
                        </li>
                      ))}
                    </ul>
                  </div>

                  {/* Newsletter */}
                  <div>
                    <p className="text-[10px] sm:text-[11px] font-semibold uppercase tracking-widest text-gray-400 dark:text-gray-500 mb-4">Newsletter</p>
                    <p className="text-xs text-gray-500 dark:text-gray-400 leading-relaxed mb-4">
                      New arrivals, restocks, and a welcome discount for first-time subscribers.
                    </p>
                    <FooterSubscribeForm />
                    <p className="text-[11px] sm:text-[14px] text-gray-400 dark:text-gray-600 mt-2.5">No spam. Unsubscribe anytime.</p>
                  </div>
                </div>

                {/* ── Bottom bar ── */}
                <div className="border-t border-gray-100 dark:border-gray-800">
                  <div className="mx-auto max-w-6xl px-6 py-5 flex flex-col sm:flex-row items-center justify-between gap-3 text-[11px] sm:text-[15px] text-gray-400 dark:text-gray-600">
                    <span>© {new Date().getFullYear()} BingBing Jade. All rights reserved.</span>
                    <span className="hidden sm:block">Natural Type A Jadeite · Certified · US Based</span>
                  </div>
                </div>
              </footer>
              <MobileDock />
            </>
          )}
          </SavedProvider>
          </CartProvider>
        </ThemeProvider>

        {/* ── Analytics — loaded only when env vars are set ── */}
        {GA_ID && !testDeployment && (
          <>
            <Script
              src={`https://www.googletagmanager.com/gtag/js?id=${GA_ID}`}
              strategy="afterInteractive"
            />
            <Script id="ga4-init" strategy="afterInteractive">{`
              // Respect the device analytics choice (/privacy-policy) and GPC / Do Not Track.
              try {
                var n = navigator;
                if (n.globalPrivacyControl === true || n.doNotTrack === '1' || localStorage.getItem('bbj_eng_optout') === '1') {
                  window['ga-disable-${GA_ID}'] = true;
                }
              } catch (e) { window['ga-disable-${GA_ID}'] = true; }
              window.dataLayer = window.dataLayer || [];
              function gtag(){dataLayer.push(arguments);}
              gtag('js', new Date());
              gtag('config', '${GA_ID}', { send_page_view: true });
            `}</Script>
          </>
        )}
        {!testDeployment && <AnalyticsPageView />}
        {!testDeployment && <ConsentAwareAnalytics />}
      </body>
    </html>
  );
}
