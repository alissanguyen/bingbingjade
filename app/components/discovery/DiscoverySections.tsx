"use client";

import { useEffect, useRef, useState } from "react";
import { usePhase2 } from "@/app/components/saved/SavedProvider";
import { getLocalRecent, signedInHint } from "@/lib/customer-platform/local-lists";
import type { RecommendationSection } from "@/lib/engagement/events";
import { ProductCarousel, type CarouselCard } from "./ProductCarousel";

type Section = {
  key: "recent" | "size" | "affinity" | "trending" | "popular" | "curated" | "new_arrivals";
  title: string;
  subtitle?: string;
  href?: string;
  cards: CarouselCard[];
};

const TRACK: Partial<Record<Section["key"], RecommendationSection>> = {
  recent: "recent", size: "size", affinity: "affinity", trending: "trending", popular: "popular", curated: "curated",
};

/**
 * Lazily loads optional discovery rows (POST /api/discovery) once the
 * placeholder approaches the viewport. Nothing renders — and nothing above
 * moves — until data arrives; any failure renders nothing.
 */
export function DiscoverySections({ context, productId, bordered = true, className }: { context: "product" | "home"; productId?: string; bordered?: boolean; className?: string }) {
  const { features } = usePhase2();
  const [sections, setSections] = useState<Section[]>([]);
  const ref = useRef<HTMLDivElement>(null);
  const started = useRef(false);

  useEffect(() => {
    if (!features.discovery || !ref.current) return;
    const el = ref.current;
    const load = async () => {
      if (started.current) return;
      started.current = true;
      try {
        const guestRecent = features.recent && !signedInHint() ? getLocalRecent() : [];
        const res = await fetch("/api/discovery", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ context, product_id: productId, recent_ids: guestRecent }),
          cache: "no-store",
        });
        if (!res.ok) return;
        const data = (await res.json()) as { sections?: Section[] };
        setSections(data.sections ?? []);
      } catch {
        /* optional */
      }
    };
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        io.disconnect();
        void load();
      }
    }, { rootMargin: "600px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [features.discovery, features.recent, context, productId]);

  if (!features.discovery) return null;
  return (
    <div ref={ref} className={className}>
      {sections.map((s) => (
        <ProductCarousel
          key={s.key}
          title={s.title}
          subtitle={s.subtitle}
          href={s.href}
          hrefLabel={s.key === "size" ? "Shop these sizes" : s.key === "recent" ? "See all" : "View all"}
          cards={s.cards}
          section={TRACK[s.key]}
          bordered={bordered}
        />
      ))}
    </div>
  );
}
