import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireCustomer } from "@/lib/customer-platform/session";
import { phase2Enabled } from "@/lib/customer-platform/flags";
import { listSavedPieces } from "@/lib/customer-platform/saved";
import { PageHeader } from "../ui";
import { SavedPiecesView, type SavedViewItem } from "@/app/components/saved/SavedPiecesView";
import { MergePrompt } from "@/app/components/saved/MergePrompt";

export const metadata: Metadata = { title: "Saved Pieces" };

export default async function SavedPiecesPage() {
  if (!phase2Enabled("saved_pieces")) notFound();
  const session = await requireCustomer("/account/saved");
  const pieces = await listSavedPieces(session.customer.id);
  const items: SavedViewItem[] = pieces.map((p) => ({
    key: p.savedId,
    productId: p.productId,
    savedId: p.savedId,
    card: p.card,
    snapshot: p.snapshot,
    savedAt: p.savedAt,
    priceDrop: p.priceChange.kind === "drop" ? { from: p.priceChange.from, to: p.priceChange.to } : null,
  }));
  return (
    <div>
      <PageHeader eyebrow="My Account" title="Saved Pieces" intro="The pieces you love, kept in one place across all your devices." />
      <MergePrompt />
      <SavedPiecesView items={items} mode="account" />
    </div>
  );
}
