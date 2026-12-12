/**
 * Admin-only merchandise revenue breakdown for one order: actual vs
 * adjusted merchandise, the embedded buffer, actual processing fees and
 * insurance expense, acquisition cost and contribution. Server component —
 * never shown to customers. Missing expenses are marked pending, never
 * assumed to be zero.
 */

export interface PricingBreakdown {
  recognized: boolean;
  hasSnapshot: boolean;
  actualCents: number;
  adjustedCents: number;
  bufferCents: number;
  processingFeeCents: number | null;
  customerFeeCents: number;
  insuranceExpenseCents: number | null;
  customerInsuranceCents: number;
  cogsCents: number | null;
  cogsComplete: boolean;
}

function Row({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <>
      <dt className="text-gray-500 dark:text-gray-400">{label}</dt>
      <dd className="text-right tabular-nums text-gray-900 dark:text-gray-100">{value}{note && <span className="ml-1 text-[11px] text-gray-400">{note}</span>}</dd>
    </>
  );
}

const usd = (c: number) => (c / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });

export function PricingBreakdownCard({ b }: { b: PricingBreakdown }) {
  const covered = b.processingFeeCents != null && b.insuranceExpenseCents != null
    ? (b.processingFeeCents - b.customerFeeCents) + (b.insuranceExpenseCents - b.customerInsuranceCents)
    : null;
  const contribution = covered != null && b.cogsCents != null && b.cogsComplete
    ? b.actualCents - covered - b.cogsCents
    : null;
  return (
    <section className="mx-auto max-w-5xl px-4 sm:px-6 pb-10">
      <div className="rounded-xl border border-gray-200 dark:border-gray-800 p-4">
        <h2 className="text-sm font-semibold text-gray-800 dark:text-gray-200">Merchandise revenue breakdown <span className="font-normal text-xs text-gray-400">(internal)</span></h2>
        <p className="text-xs text-gray-500 dark:text-gray-400 mb-3">
          {b.recognized ? "Captured order." : "Not captured yet: expected figures from the order snapshot, not recognized revenue."}
          {!b.hasSnapshot && " This order predates embedded pricing buffers, so adjusted revenue equals actual."}
        </p>
        <dl className="grid grid-cols-[1fr_auto] gap-x-6 gap-y-1 text-xs max-w-md">
          <Row label="Actual merchandise revenue" value={usd(b.actualCents)} note="after discounts, at order time" />
          <Row label="Adjusted merchandise revenue" value={usd(b.adjustedCents)} note="management metric" />
          <Row label="Embedded buffer realized" value={usd(b.bufferCents)} />
          <Row label="Actual processing fees" value={b.processingFeeCents == null ? "pending" : usd(b.processingFeeCents)} note={b.customerFeeCents ? `customer paid ${usd(b.customerFeeCents)}` : undefined} />
          <Row label="Actual insurance expense" value={b.insuranceExpenseCents == null ? "pending" : usd(b.insuranceExpenseCents)} note={b.customerInsuranceCents ? `customer paid ${usd(b.customerInsuranceCents)}` : undefined} />
          <Row label="Buffer surplus / shortfall" value={covered == null || !b.hasSnapshot ? "—" : usd(b.bufferCents - covered)} note={covered == null ? "expense data incomplete" : undefined} />
          <Row label="Recognized acquisition cost" value={b.cogsCents == null ? "pending" : usd(b.cogsCents)} note={!b.cogsComplete ? "incomplete: some lines have no cost" : undefined} />
          <Row label="Actual contribution profit" value={contribution == null ? "incomplete" : usd(contribution)} note="before other expenses" />
        </dl>
        <p className="mt-3 text-[11px] text-gray-400">Refunds after the order was placed are reflected in Sales &amp; Tax Reports, not here. Sales tax is calculated on the full selling price.</p>
      </div>
    </section>
  );
}
