"use client";

import { usePathname } from "next/navigation";
import { useCart } from "../CartContext";
import { setMobileChrome, useMobileChrome } from "./mobileChrome";
import { mobileDockVisible } from "./dock-routes";

const WHATSAPP_NUMBER = process.env.NEXT_PUBLIC_WHATSAPP_NUMBER ?? "";
const WA_MESSAGE = "Hi, I'd like to inquire about your jade pieces. Could you help me?";

/**
 * Mobile-only floating glass dock: Filters (when the page has them), Cart,
 * WhatsApp and Menu. It replaces the header's cart and menu icons and the
 * floating WhatsApp / Filters buttons below `sm`.
 */
export function MobileDock() {
  const pathname = usePathname() ?? "";
  const { count, drawerOpen, openDrawer, closeDrawer } = useCart();
  const menuOpen = useMobileChrome((s) => s.menuOpen);
  const openFilters = useMobileChrome((s) => s.openFilters);
  const activeFilters = useMobileChrome((s) => s.activeFilters);
  const sheetOpen = useMobileChrome((s) => s.sheetOpen);

  if (!mobileDockVisible(pathname)) return null;
  const hidden = drawerOpen || sheetOpen;

  const btn =
    "relative flex h-11 w-11 items-center justify-center rounded-full text-gray-700 dark:text-gray-200 transition-colors active:bg-black/[0.06] dark:active:bg-white/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500";

  return (
    <>
      {/* Keeps the footer's last lines clear of the dock. */}
      <div aria-hidden className="h-20 sm:hidden" />
      <nav
        aria-label="Quick actions"
        className={`sm:hidden fixed left-1/2 z-40 -translate-x-1/2 transition-[opacity,transform] duration-300 ease-out ${
          hidden ? "pointer-events-none translate-y-4 opacity-0" : "opacity-100"
        }`}
        style={{ bottom: "max(14px, env(safe-area-inset-bottom))" }}
      >
        <div className="flex items-center gap-1 rounded-full border border-black/[0.06] dark:border-white/10 bg-white/70 dark:bg-gray-900/65 p-1 shadow-[0_8px_32px_rgba(0,0,0,0.14)] dark:shadow-[0_8px_32px_rgba(0,0,0,0.55)] backdrop-blur-xl backdrop-saturate-150">
          {openFilters && (
            <button
              type="button"
              onClick={() => { setMobileChrome({ menuOpen: false }); openFilters(); }}
              aria-label={activeFilters > 0 ? `Filters (${activeFilters} active)` : "Filters"}
              className={btn}
            >
              <svg aria-hidden width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
                <circle cx="16" cy="7" r="2" />
                <circle cx="10" cy="17" r="2" />
              </svg>
              {activeFilters > 0 && <Count n={activeFilters} />}
            </button>
          )}
          <button
            type="button"
            onClick={() => { setMobileChrome({ menuOpen: false }); openDrawer(); }}
            aria-label={`Open cart (${count} items)`}
            className={btn}
          >
            <svg aria-hidden width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z" />
              <line x1="3" y1="6" x2="21" y2="6" />
              <path d="M16 10a4 4 0 0 1-8 0" />
            </svg>
            {count > 0 && <Count n={count} />}
          </button>
          <a
            href={`https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(WA_MESSAGE)}`}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Chat on WhatsApp"
            className={`${btn} text-[#128C7E] dark:text-[#4FD1A5]`}
          >
            <svg aria-hidden width="19" height="19" viewBox="0 0 24 24" fill="currentColor">
              <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z" />
            </svg>
          </a>
          <button
            type="button"
            onClick={() => {
              if (!menuOpen) closeDrawer();
              setMobileChrome((s) => ({ menuOpen: !s.menuOpen }));
            }}
            aria-label={menuOpen ? "Close menu" : "Open menu"}
            aria-expanded={menuOpen}
            className={`${btn} ${menuOpen ? "bg-black/[0.06] dark:bg-white/10" : ""}`}
          >
            {menuOpen ? (
              <svg aria-hidden width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            ) : (
              <svg aria-hidden width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                <path d="M4 8h16M4 16h16" />
              </svg>
            )}
          </button>
        </div>
      </nav>
    </>
  );
}

function Count({ n }: { n: number }) {
  return (
    <span className="absolute right-1 top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-emerald-600 px-1 text-[9px] font-semibold leading-none text-white">
      {n}
    </span>
  );
}
