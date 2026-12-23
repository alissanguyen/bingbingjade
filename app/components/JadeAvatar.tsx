"use client";

import { useId } from "react";
import { JADE_AVATARS } from "@/lib/customer-platform/avatar";

/**
 * A jade Ping An Kou disc: translucent ring with a soft highlight, on a pale
 * backdrop. Gradient ids are per-instance (useId), so a copy hidden inside a
 * closed menu never breaks a visible one.
 */
export function JadeAvatar({ index, size = 28, className = "", title }: { index: number; size?: number; className?: string; title?: string }) {
  const p = JADE_AVATARS[((index % JADE_AVATARS.length) + JADE_AVATARS.length) % JADE_AVATARS.length];
  const uid = useId().replace(/:/g, "");
  const ring = `jr${uid}`;
  const shine = `js${uid}`;
  const hole = `jh${uid}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 40 40"
      className={className}
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      focusable="false"
    >
      {title && <title>{title}</title>}
      <defs>
        <radialGradient id={ring} cx="34%" cy="30%" r="78%">
          <stop offset="0%" stopColor={p.light} />
          <stop offset="55%" stopColor={p.mid} />
          <stop offset="100%" stopColor={p.dark} />
        </radialGradient>
        <linearGradient id={shine} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.85" />
          <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
        </linearGradient>
        <radialGradient id={hole} cx="50%" cy="42%" r="60%">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.95" />
          <stop offset="100%" stopColor={p.bg} />
        </radialGradient>
      </defs>
      <circle cx="20" cy="20" r="20" fill={p.bg} />
      {/* The disc: ring with a centre hole (even-odd), slightly translucent like jade. */}
      <path
        fillRule="evenodd"
        d="M20 6.5a13.5 13.5 0 1 1 0 27a13.5 13.5 0 1 1 0-27Zm0 8.3a5.2 5.2 0 1 0 0 10.4a5.2 5.2 0 1 0 0-10.4Z"
        fill={`url(#${ring})`}
        fillOpacity="0.93"
      />
      <circle cx="20" cy="20" r="5.2" fill={`url(#${hole})`} />
      {/* Rims: a faint outer edge and an inner bevel. */}
      <circle cx="20" cy="20" r="13.25" fill="none" stroke={p.dark} strokeOpacity="0.28" strokeWidth="0.5" />
      <circle cx="20" cy="20" r="5.45" fill="none" stroke={p.dark} strokeOpacity="0.35" strokeWidth="0.5" />
      {/* Glow on the upper-left of the ring. */}
      <path d="M10.4 16.2a10.4 10.4 0 0 1 7.4-7" fill="none" stroke={`url(#${shine})`} strokeWidth="2.2" strokeLinecap="round" />
      <circle cx="26.5" cy="27.2" r="0.9" fill="#ffffff" fillOpacity="0.35" />
    </svg>
  );
}
