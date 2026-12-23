import Link from "next/link";
import Image from "next/image";
import type { Metadata } from "next";
import { requireCustomer } from "@/lib/customer-platform/session";
import { collectionCover, getCustomerCollection, type CollectionPiece } from "@/lib/customer-platform/account-data";
import { EmptyState, JadePlaceholder, PageHeader, fmtShortDate } from "../ui";

export const metadata: Metadata = { title: "My Jade Collection" };

/**
 * Listing photos are stored square, so the gallery gives the tiles a repeating
 * mix of frames; columns then stagger like a masonry wall. Photos fill each frame.
 */
const TILE_SHAPES = ["aspect-[4/5]", "aspect-square", "aspect-[3/4]", "aspect-square", "aspect-[4/5]", "aspect-[3/4]"];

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
        <>
          {/* Pieces are dealt into columns in order, so the newest read first, left to right. */}
          <div className="flex gap-4 md:hidden">
            {dealIntoColumns(pieces, 2).map((col, c) => (
              <ul key={c} className="flex-1 min-w-0 flex flex-col gap-4">
                {col.map(({ piece, index }) => <GalleryTile key={piece.orderItemId} piece={piece} index={index} />)}
              </ul>
            ))}
          </div>
          <div className="hidden md:flex gap-6">
            {dealIntoColumns(pieces, 3).map((col, c) => (
              <ul key={c} className="flex-1 min-w-0 flex flex-col gap-6">
                {col.map(({ piece, index }) => <GalleryTile key={piece.orderItemId} piece={piece} index={index} />)}
              </ul>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function dealIntoColumns<T>(items: T[], columns: number): { piece: T; index: number }[][] {
  const out: { piece: T; index: number }[][] = Array.from({ length: columns }, () => []);
  items.forEach((piece, index) => out[index % columns].push({ piece, index }));
  return out.filter((col) => col.length > 0);
}

function GalleryTile({ piece, index }: { piece: CollectionPiece; index: number }) {
  return (
    <li>
      <Link
        href={`/account/collection/${piece.orderItemId}`}
        className="group relative block overflow-hidden rounded-2xl bg-gray-50 dark:bg-gray-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-600"
      >
        <div className={`relative ${TILE_SHAPES[index % TILE_SHAPES.length]}`}>
          {piece.images[0] ? (
            <Image
              src={collectionCover(piece.images[0])}
              alt={piece.name}
              fill
              sizes="(min-width: 768px) 30vw, 50vw"
              unoptimized
              loading="lazy"
              className="object-cover group-hover:scale-[1.03] transition-transform duration-500"
            />
          ) : (
            <JadePlaceholder className="w-full h-full" />
          )}
        </div>
        {!piece.delivered && (
          <span className="absolute top-2 left-2 rounded-full bg-white/90 dark:bg-gray-950/80 px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-800 dark:text-emerald-300">
            On its way
          </span>
        )}
        <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-gray-950/85 via-gray-900/45 to-transparent px-3 sm:px-4 pt-12 pb-3 sm:pb-4">
          <p className="text-sm font-medium leading-snug text-white line-clamp-2 [text-shadow:0_1px_2px_rgb(0_0_0/0.4)]">{piece.name}</p>
          <p className="mt-1 text-[11px] text-white/75">Acquired {fmtShortDate(piece.acquiredAt)}</p>
        </div>
      </Link>
    </li>
  );
}
