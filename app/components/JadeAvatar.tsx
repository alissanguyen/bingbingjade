"use client";

import { useId } from "react";
import Image from "next/image";
import { JADE_AVATARS, resolveAvatar } from "@/lib/customer-platform/avatar";

/**
 * Default customer avatar: a plain person silhouette on a muted jade-toned
 * disc. Gradient ids are per-instance (useId), so a copy hidden inside a
 * closed menu never breaks a visible one.
 */
export function JadeAvatar({ index, size = 28, className = "", title }: { index: number; size?: number; className?: string; title?: string }) {
  const p = JADE_AVATARS[((index % JADE_AVATARS.length) + JADE_AVATARS.length) % JADE_AVATARS.length];
  const grad = `ja${useId().replace(/:/g, "")}`;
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
        <linearGradient id={grad} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={p.light} />
          <stop offset="100%" stopColor={p.bg} />
        </linearGradient>
        <clipPath id={`${grad}c`}>
          <circle cx="20" cy="20" r="20" />
        </clipPath>
      </defs>
      <circle cx="20" cy="20" r="20" fill={`url(#${grad})`} />
      <g clipPath={`url(#${grad}c)`} fill="#ffffff" fillOpacity="0.95">
        <circle cx="20" cy="15.2" r="6.4" />
        <path d="M7.5 34.5c0-6.6 5.6-11.2 12.5-11.2s12.5 4.6 12.5 11.2V40h-25Z" />
      </g>
    </svg>
  );
}

/**
 * Any customer avatar by key: a chosen portrait (round-cropped image, served
 * as is: the 256px files are small, and re-encoding them made them soft) or a
 * colour silhouette. Unknown keys draw the first colour rather than nothing.
 */
export function CustomerAvatar({ avatarKey, size = 28, className = "" }: { avatarKey: string | null | undefined; size?: number; className?: string }) {
  const a = resolveAvatar(avatarKey);
  if (a.kind === "portrait") {
    return (
      <Image
        src={a.portrait.src}
        alt=""
        width={size}
        height={size}
        unoptimized
        className={`rounded-full object-cover ${className}`}
      />
    );
  }
  return <JadeAvatar index={a.index} size={size} className={`rounded-full ${className}`} />;
}
