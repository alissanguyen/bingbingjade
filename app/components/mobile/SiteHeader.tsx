"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { getMobileChrome, setMobileChrome, useMobileChrome } from "./mobileChrome";

const MOBILE_QUERY = "(max-width: 639.98px)";
// Hysteresis keeps the header from flickering around a single threshold.
const COMPACT_AFTER = 48;
const EXPAND_BEFORE = 12;

// useLayoutEffect warns during SSR; this component only measures in the browser.
const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/**
 * Site header. On ≥sm it is the usual sticky header. Below sm it is fixed over
 * a spacer of its full height, so it can shrink on scroll (banners fold away,
 * logo shrinks) without moving the page: more room to browse, no jump.
 */
export function SiteHeader({ banners, children }: { banners: React.ReactNode; children: React.ReactNode }) {
  const headerRef = useRef<HTMLElement>(null);
  const compact = useMobileChrome((s) => s.compact);
  const [mobileFixed, setMobileFixed] = useState(false);
  const [spacer, setSpacer] = useState(0);

  // Measure the full (expanded) header height for the spacer. The page renders
  // in normal flow first (SSR), then switches to fixed + spacer before paint.
  useIsoLayoutEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const measure = () => {
      if (!getMobileChrome().compact) setSpacer(el.offsetHeight);
    };
    measure();
    setMobileFixed(true);
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const mq = window.matchMedia(MOBILE_QUERY);
    let frame = 0;
    const update = () => {
      frame = 0;
      if (!mq.matches) return setMobileChrome({ compact: false });
      const y = window.scrollY;
      if (!getMobileChrome().compact && y > COMPACT_AFTER) setMobileChrome({ compact: true });
      else if (getMobileChrome().compact && y < EXPAND_BEFORE) setMobileChrome({ compact: false });
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", onScroll, { passive: true });
    mq.addEventListener("change", update);
    return () => {
      window.removeEventListener("scroll", onScroll);
      mq.removeEventListener("change", update);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <>
      {mobileFixed && <div aria-hidden className="sm:hidden" style={{ height: spacer }} />}
      <header
        ref={headerRef}
        data-compact={compact || undefined}
        className={`sticky top-0 z-40 bg-white dark:bg-gray-950 transition-shadow duration-300 ${
          mobileFixed ? "max-sm:fixed max-sm:inset-x-0" : ""
        } ${compact ? "shadow-[0_1px_12px_rgba(0,0,0,0.06)] dark:shadow-[0_1px_12px_rgba(0,0,0,0.5)]" : ""}`}
      >
        {/* Banners fold away on mobile once the shopper starts scrolling. */}
        <div className={`grid transition-[grid-template-rows] duration-300 ease-out ${compact ? "grid-rows-[0fr]" : "grid-rows-[1fr]"}`}>
          <div className="min-h-0 overflow-hidden">{banners}</div>
        </div>
        {children}
      </header>
    </>
  );
}
