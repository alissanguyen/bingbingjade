"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { mobileDockVisible } from "./mobile/dock-routes";

const WHATSAPP_NUMBER = process.env.NEXT_PUBLIC_WHATSAPP_NUMBER ?? "";
const MESSAGE = "Hi, I'd like to inquire about your jade pieces. Could you help me?";
const DISMISSED_KEY = "wa_bubble_dismissed_at";
const DISMISS_DURATION_MS = 3 * 60 * 60 * 1000; // 3 hours

function isDismissed() {
  const val = localStorage.getItem(DISMISSED_KEY);
  if (!val) return false;
  return Date.now() - Number(val) < DISMISS_DURATION_MS;
}

export function WhatsAppFloatingButton() {
  const href = `https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(MESSAGE)}`;
  const btnRef = useRef<HTMLAnchorElement>(null);
  // The checkout page pins its Proceed button to the bottom on mobile/tablet;
  // sit above it there instead of covering it.
  const pathname = usePathname() ?? "";
  const onCheckout = pathname.startsWith("/checkout");
  // Below sm the mobile dock carries WhatsApp wherever it is shown.
  const dock = mobileDockVisible(pathname);
  const [dismissed, setDismissed] = useState(true); // start hidden to avoid flash

  useEffect(() => {
    setDismissed(isDismissed());
  }, []);

  useEffect(() => {
    if (dismissed) return;
    function vibrate() {
      const el = btnRef.current;
      if (!el) return;
      el.classList.add("wa-vibrate");
      el.addEventListener("animationend", () => el.classList.remove("wa-vibrate"), { once: true });
    }
    const initial = setTimeout(vibrate, 3000);
    const interval = setInterval(vibrate, 10000);
    return () => { clearTimeout(initial); clearInterval(interval); };
  }, [dismissed]);

  function dismiss(e: React.MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    localStorage.setItem(DISMISSED_KEY, String(Date.now()));
    setDismissed(true);
  }

  if (dismissed) return null;

  return (
    <div className={`fixed right-6 z-50 items-center gap-1.5 ${dock ? "hidden sm:flex" : "flex"} ${onCheckout ? "bottom-32 lg:bottom-6" : "bottom-6"}`}>
      <a
        ref={btnRef}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label="Chat on WhatsApp"
        className="flex items-center gap-2.5 bg-[#128C7E] hover:bg-[#0e7a6d] text-white text-sm font-semibold pl-4 pr-5 py-3 rounded-full shadow-lg hover:shadow-xl"
        style={{ transition: "background-color 0.2s, box-shadow 0.2s" }}
      >
        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
          <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/>
        </svg>
        <span className="hidden sm:inline">Chat on WhatsApp</span>
      </a>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss WhatsApp button"
        className="w-6 h-6 rounded-full bg-gray-400/80 hover:bg-gray-500 text-white flex items-center justify-center self-start -mt-1 -ml-3 shadow"
        style={{ fontSize: "14px", lineHeight: 1 }}
      >
        ×
      </button>
    </div>
  );
}
