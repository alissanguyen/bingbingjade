import Link from "next/link";
import Image from "next/image";
import type { Metadata } from "next";
import { requireCustomer } from "@/lib/customer-platform/session";
import { collectionThumb, getCustomerCollection } from "@/lib/customer-platform/account-data";
import { EmptyState, JadePlaceholder, PageHeader, fmtShortDate } from "../ui";

export const metadata: Metadata = { title: "My Jade Collection" };

const CATEGORY_LABEL: Record<string, string> = {
  bracelet: "Bracelet", bangle: "Bangle", ring: "Ring", pendant: "Pendant", necklace: "Necklace",
  set: "Set", earring: "Earrings", raw_material: "Raw material", other: "Jadeite",
};

export default async function CollectionPage() {
  const session = await requireCustomer("/account/collection");
  const { pieces, pendingCount } = await getCustomerCollection(session.customer.id);

  return (
    <div>
      <PageHeader
        eyebrow="My Account"
        title="My Jade Collection"
        intro="Every piece you've welcomed home, kept here for you — even after it has left the shop."
      />

      {pendingCount > 0 && (
        <p className="mb-6 rounded-xl border border-gray-100 dark:border-gray-800 px-4 py-3 text-sm text-gray-600 dark:text-gray-300">
          {pendingCount} piece{pendingCount === 1 ? " is" : "s are"} awaiting confirmation and will join your collection once your order is confirmed and paid.
        </p>
      )}

      {pieces.length === 0 ? (
        <EmptyState
          title="Your collection is waiting for its first piece"
          body="Once you make your first purchase, your pieces will appear here to revisit any time."
          cta={{ href: "/products", label: "Explore the collection" }}
        />
      ) : (
        <ul className="grid grid-cols-2 md:grid-cols-3 gap-4 sm:gap-6">
          {pieces.map((p) => (
            <li key={p.orderItemId}>
              <Link href={`/account/collection/${p.orderItemId}`} className="group block">
                <div className="relative aspect-square rounded-2xl overflow-hidden bg-gray-50 dark:bg-gray-900">
                  {p.images[0] ? (
                    <Image src={collectionThumb(p.images[0])} alt={p.name} fill sizes="(min-width: 768px) 30vw, 50vw" unoptimized loading="lazy" className="object-cover group-hover:scale-[1.03] transition-transform duration-500" />
                  ) : (
                    <JadePlaceholder className="w-full h-full" />
                  )}
                  {!p.delivered && (
                    <span className="absolute top-2 left-2 rounded-full bg-white/90 dark:bg-gray-950/80 px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-800 dark:text-emerald-300">
                      On its way
                    </span>
                  )}
                </div>
                <p className="mt-3 text-[10px] font-semibold uppercase tracking-widest text-gray-400 dark:text-gray-500">
                  {p.category ? CATEGORY_LABEL[p.category] ?? p.category : "Jadeite"}
                  {p.colors.length > 0 ? ` · ${p.colors.join(", ")}` : ""}
                </p>
                <p className="mt-1 text-sm font-medium text-gray-900 dark:text-gray-100 group-hover:text-emerald-700 dark:group-hover:text-emerald-400 line-clamp-2">{p.name}</p>
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  Acquired {fmtShortDate(p.acquiredAt)}{p.size ? ` · Size ${p.size}` : ""}
                </p>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
