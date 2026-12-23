import Link from "next/link";
import Image from "next/image";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { requireCustomer } from "@/lib/customer-platform/session";
import { collectionGallery, collectionThumb, getCollectionPiece } from "@/lib/customer-platform/account-data";
import { formatUsd, lineTotalCents } from "@/lib/customer-platform/order-view";
import { Card, CardTitle, JadePlaceholder, fmtDate } from "../../ui";

export const metadata: Metadata = { title: "Collection piece" };

export default async function CollectionPiecePage({ params }: { params: Promise<{ itemId: string }> }) {
  const session = await requireCustomer("/account/collection");
  const { itemId } = await params;
  const piece = await getCollectionPiece(session.customer.id, itemId);
  if (!piece) notFound();

  const facts: [string, string | null][] = [
    ["Category", piece.category],
    ["Color", piece.colors.length ? piece.colors.join(", ") : null],
    ["Texture / quality", piece.tier.length ? piece.tier.join(", ") : null],
    ["Size", piece.size],
    ["Dimensions", piece.dimensions],
    ["Suitable wrist size", piece.wristSize],
    ["Option", piece.option],
    ["Origin", piece.origin],
  ];

  return (
    <div className="space-y-6">
      <Link href="/account/collection" className="inline-block mb-5 text-xs text-gray-500 dark:text-gray-400 hover:text-emerald-700 dark:hover:text-emerald-400">&larr; My Jade Collection</Link>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6 md:gap-10">
        <div className="space-y-3">
          <div className="relative aspect-square rounded-2xl overflow-hidden bg-gray-50 dark:bg-gray-900">
            {piece.images[0] ? (
              <Image src={collectionGallery(piece.images[0])} alt={piece.name} fill sizes="(min-width: 768px) 45vw, 100vw" unoptimized priority className="object-cover" />
            ) : (
              <JadePlaceholder className="w-full h-full" />
            )}
          </div>
          {piece.images.length > 1 && (
            <ul className="grid grid-cols-5 gap-2">
              {piece.images.slice(1, 11).map((img, i) => (
                <li key={i} className="relative aspect-square rounded-lg overflow-hidden">
                  <a href={collectionGallery(img)} target="_blank" rel="noopener noreferrer" aria-label={`Open photo ${i + 2}`}>
                    <Image src={collectionThumb(img)} alt="" fill sizes="80px" unoptimized loading="lazy" className="object-cover" />
                  </a>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div>
          <p className="text-[10px] sm:text-xs font-semibold uppercase tracking-[0.2em] text-emerald-700 dark:text-emerald-400">From your collection</p>
          <h1 className="mt-2 text-2xl sm:text-3xl font-light tracking-tight text-gray-900 dark:text-gray-100">{piece.name}</h1>
          <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">
            Acquired {fmtDate(piece.acquiredAt)}
            {piece.orderNumber && <> · <Link href={`/account/orders/${piece.orderNumber}`} className="hover:underline">Order {piece.orderNumber}</Link></>}
          </p>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">Purchase price {formatUsd(lineTotalCents({ price_usd: piece.priceUsd, quantity: 1 }))}</p>
          {piece.returnInProgress && <p className="mt-2 text-sm text-amber-700 dark:text-amber-400">A return is in progress for this piece.</p>}

          <dl className="mt-6 grid grid-cols-2 gap-x-6 gap-y-3 text-sm">
            {facts.filter(([, v]) => v).map(([k, v]) => (
              <div key={k}>
                <dt className="text-[10px] font-semibold uppercase tracking-widest text-gray-400 dark:text-gray-500">{k}</dt>
                <dd className="mt-0.5 text-gray-900 dark:text-gray-100 capitalize">{v}</dd>
              </div>
            ))}
          </dl>

          {piece.description && <p className="mt-6 text-sm text-gray-600 dark:text-gray-300 leading-relaxed whitespace-pre-line">{piece.description}</p>}
          {piece.blemishes && (
            <p className="mt-3 text-xs text-gray-500 dark:text-gray-400 leading-relaxed"><span className="font-semibold">Natural characteristics: </span>{piece.blemishes}</p>
          )}
          {piece.dataSource === "none" && (
            <p className="mt-4 text-xs text-gray-400 dark:text-gray-500">Detailed photos and measurements weren&rsquo;t recorded for this older purchase.</p>
          )}
          {piece.publicSlug && (
            <Link href={`/products/${piece.publicSlug}`} className="inline-block mt-6 text-sm font-semibold text-emerald-700 dark:text-emerald-400 hover:underline underline-offset-2">View original listing &rarr;</Link>
          )}
        </div>
      </div>

      <Card>
        <CardTitle>Caring for your jade</CardTitle>
        <ul className="space-y-2 text-sm text-gray-600 dark:text-gray-300 leading-relaxed list-disc pl-5">
          <li>Wipe gently with a soft, damp cloth; avoid harsh chemicals, perfumes and ultrasonic cleaners.</li>
          <li>Remove your piece for sports, heavy lifting or housework to avoid knocks against hard surfaces.</li>
          <li>Store it separately in a soft pouch so harder gems and metals can&rsquo;t scratch it.</li>
          <li>Wearing jade regularly is good for it — natural skin oils help maintain its lustre.</li>
        </ul>
        <p className="mt-4 text-xs text-gray-400 dark:text-gray-500">
          Need polishing or protective wrapping? <Link href="/restoration" className="underline underline-offset-2">Explore our preservation services</Link>.
        </p>
      </Card>
    </div>
  );
}
