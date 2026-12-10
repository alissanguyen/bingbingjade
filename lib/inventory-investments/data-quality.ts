/**
 * Data quality & financial reliability — deterministic checks run on the
 * shared engine's output BEFORE anything is shown to (or interpreted by)
 * the AI analyst.
 *
 * Reliability is a state, not a made-up confidence percentage:
 *   reliable        no known issue affects the metric
 *   incomplete      the metric is computed, but a known gap biases it
 *                   (the issue says which way: e.g. margin overstated)
 *   not_assessable  there isn't enough underlying data to compute it
 *                   meaningfully (e.g. no received dates at all)
 */

import type { ComputedItem, InvestmentSummary, TripSummary } from "./metrics";
import type { MetricId } from "./metric-definitions";
import { METRIC_DEFINITIONS } from "./metric-definitions";

export type DataQualityIssueId =
  | "missing_acquisition_cost"
  | "unallocated_supplier_cost"
  | "unlinked_inventory"
  | "unlisted_inventory"
  | "missing_retail_price"
  | "missing_purchase_date"
  | "missing_received_date"
  | "estimated_listing_date"
  | "incomplete_order_attribution"
  | "missing_exchange_rate"
  | "missing_selling_expense"
  | "unrecorded_trip_expenses"
  | "unrecorded_items"
  | "provisional_cost_allocation"
  | "sales_data_sync";

export type Severity = "high" | "medium" | "low";
export type Reliability = "reliable" | "incomplete" | "not_assessable";

export interface EntityRef {
  type: "batch" | "item" | "trip";
  id: string;
  /** Admin-entered name — untrusted text, display only. */
  name: string;
  /** How many affected items this entry stands for (item-level issues grouped by batch). */
  count?: number;
}

export interface IssueFix {
  /** What to do, in plain words. */
  fix: string;
  /** Where to do it when it isn't per-entity (entity links cover the rest). */
  action?: { label: string; href: string };
  /** Appended to entity links, e.g. "#allocation". */
  anchor?: string;
  /** Nothing to fix: shown as a note, not counted as an issue. */
  informational?: boolean;
}

/** How each issue is resolved. Every issue has a concrete fix or is marked informational. */
export const ISSUE_FIXES: Record<DataQualityIssueId, IssueFix> = {
  missing_acquisition_cost: { fix: "Open each item and enter its purchase price (or actual USD cost)." },
  unallocated_supplier_cost: { fix: "Open each batch → Cost Allocation → Preview allocation → Apply. Items without a price get an estimated share; you can refine them later.", anchor: "#allocation" },
  unlinked_inventory: { fix: "Open the batch and use Link product on each item once its listing exists. Until then, giving items a planned retail price keeps projections complete." },
  unlisted_inventory: { fix: "Publish the linked product (Products → edit → Publish), or unlink it if it isn't meant for sale." },
  missing_retail_price: { fix: "Link the item to a priced product, or set a planned retail price: on the batch page select the items → Planned retail $ → Apply. Linking unlinked items fixes both warnings." },
  missing_purchase_date: { fix: "Open the batch or item → Edit → set the purchase date." },
  missing_received_date: { fix: "Open the batch → Edit → set the received date." },
  estimated_listing_date: { fix: "Nothing to do: these products were published before publish times were recorded, so the creation date is used. New listings are recorded exactly.", informational: true },
  incomplete_order_attribution: { fix: "Run a Stripe sync first; unsynced fees then resolve on their own. A partial refund issued without a product/shipping split can't be split exactly — it's treated conservatively and needs no action if the amount is right.", action: { label: "Open Sales & Tax Reports → Sync", href: "/sales-tax-reports" } },
  missing_exchange_rate: { fix: "Open each item and enter the exchange rate used at purchase (or an actual USD cost)." },
  missing_selling_expense: { fix: "If shipping/packaging will cost something, set it: on the batch page select items → Expense $ → Apply. Leave $0 if intentional." },
  unrecorded_trip_expenses: { fix: "Open the trip → Travel & Sourcing Expenses → add flights, hotels, etc. If the trip really had no travel cost, this can be ignored." },
  unrecorded_items: { fix: "Open the batch → Cost Allocation → Create missing items (placeholders you can fill in later), or add the real items with + Add several.", anchor: "#allocation" },
  provisional_cost_allocation: { fix: "Open the batch → Cost Allocation → Preview: items marked \"estimated\" need a planned retail or reference price. Then re-apply and Finalize.", anchor: "#allocation" },
  sales_data_sync: { fix: "Run a Stripe sync; this clears once the records arrive.", action: { label: "Open Sales & Tax Reports → Sync", href: "/sales-tax-reports" } },
};

export interface DataQualityIssue {
  id: DataQualityIssueId;
  severity: Severity;
  title: string;
  message: string;
  /** Plain-English consequences for reported figures. */
  effects: string[];
  count: number;
  amountCents?: number;
  entities: EntityRef[];
  /**
   * Whether the gap is large enough to change the reliability of the metrics
   * it affects (thresholds below). Immaterial issues are still listed.
   */
  material: boolean;
  fix: IssueFix;
}

export interface DataQualityReport {
  issues: DataQualityIssue[];
  reliability: Record<MetricId, Reliability>;
}

const ref = (i: InvestmentSummary): EntityRef => ({ type: i.method === "individual" ? "item" : "batch", id: i.id, name: i.name });
const itemRef = (i: ComputedItem): EntityRef => (i.batchId ? { type: "batch", id: i.batchId, name: i.name } : { type: "item", id: i.id, name: i.name });
/** Group item-level refs by batch (with counts) so lists name batches, not "Untitled item" ×N. */
const groupRefs = (batchNames: Map<string, string>) => (refs: EntityRef[]) => {
  const m = new Map<string, EntityRef>();
  for (const r of refs) {
    const k = `${r.type}:${r.id}`;
    const cur = m.get(k);
    if (cur) cur.count = (cur.count ?? 1) + 1;
    else m.set(k, { ...r, name: r.type === "batch" ? batchNames.get(r.id) ?? r.name : r.name, count: 1 });
  }
  return [...m.values()].sort((a, b) => (b.count ?? 1) - (a.count ?? 1));
};

export function assessDataQuality(input: {
  investments: InvestmentSummary[];
  items: ComputedItem[];
  trips: TripSummary[];
  salesWarnings?: { code: string; message: string }[];
}): DataQualityReport {
  const live = input.investments.filter((i) => !i.archived && i.investmentCents > 0);
  const items = input.items.filter((i) => !i.archived);
  const uniq = groupRefs(new Map(input.investments.filter((i) => i.method !== "individual").map((i) => [i.id, i.name])));
  const issues: DataQualityIssue[] = [];
  const add = (x: Omit<DataQualityIssue, "material" | "fix">, material: boolean) => {
    if (x.count > 0) issues.push({ ...x, material: material && !ISSUE_FIXES[x.id].informational, fix: ISSUE_FIXES[x.id] });
  };
  // Materiality denominators.
  const purchased = live.reduce((s, i) => s + i.itemsPurchased, 0);
  const soldUnits = items.filter((i) => i.status === "sold").length;
  const heldUnits = items.filter((i) => i.status !== "sold" && !["damaged", "lost", "written_off", "returned_to_supplier"].includes(i.status)).length;
  const listedUnits = items.filter((i) => i.historicallyListed).length;
  const invested = live.reduce((s, i) => s + i.investmentCents, 0);
  const share = (n: number, d: number) => (d > 0 ? n / d : 0);

  const noCost = items.filter((i) => i.costBasis === "none");
  add({
    id: "missing_acquisition_cost", severity: "high", title: "Items with no acquisition cost",
    message: `${noCost.length} item${noCost.length === 1 ? " has" : "s have"} no purchase price recorded.`,
    effects: ["Capital invested is understated", "Margins on these items look higher than they are"],
    count: noCost.length, entities: uniq(noCost.map(itemRef)),
  }, noCost.length > 0);

  const unalloc = live.filter((i) => i.method === "supplier_batch" && i.unallocatedCents > 100);
  const understated = unalloc.filter((i) => i.cogsUnderstated);
  add({
    id: "unallocated_supplier_cost", severity: understated.length ? "high" : "medium", title: "Batch cost not allocated to items",
    message: `${unalloc.length} supplier batch${unalloc.length === 1 ? " has" : "es have"} cost not yet divided among their items${understated.length ? `. ${understated.length} of them have sold items carrying $0 cost` : ""}.`,
    effects: understated.length
      ? ["Realized COGS is understated", "Gross margin, contribution and ROI are overstated", "Allocated inventory at cost is understated (total capital held includes the unallocated share)"]
      : ["Allocated inventory at cost is understated (total capital held includes the unallocated share)"],
    count: unalloc.length, amountCents: unalloc.reduce((s, i) => s + i.unallocatedCents, 0), entities: unalloc.map(ref),
  }, understated.length > 0 || share(unalloc.reduce((s, i) => s + i.unallocatedCents, 0), invested) > 0.02);

  const unlinked = live.filter((i) => i.itemsUnlinked > 0);
  add({
    id: "unlinked_inventory", severity: "medium", title: "Inventory not linked to a product",
    message: `${unlinked.reduce((s, i) => s + i.itemsUnlinked, 0)} owned items aren't linked to a website product yet.`,
    effects: ["Their sales can't be attributed until linked", "Sell-through and listing completion are lower partly because of this"],
    count: unlinked.reduce((s, i) => s + i.itemsUnlinked, 0), entities: unlinked.map((i) => ({ ...ref(i), count: i.itemsUnlinked })).sort((a, b) => b.count - a.count),
  }, share(unlinked.reduce((s, i) => s + i.itemsUnlinked, 0), purchased) > 0.05);

  const linkedUnlisted = items.filter((i) => i.productId && !i.historicallyListed && i.status !== "sold");
  add({
    id: "unlisted_inventory", severity: "low", title: "Linked products never published",
    message: `${linkedUnlisted.length} linked product${linkedUnlisted.length === 1 ? " has" : "s have"} never been published, so they can't sell on the website.`,
    effects: ["Capital is held in stock that isn't for sale"],
    count: linkedUnlisted.length, entities: uniq(linkedUnlisted.map(itemRef)),
  }, share(linkedUnlisted.length, heldUnits) > 0.1);

  const heldNoPrice = items.filter((i) => i.status !== "sold" && !["damaged", "lost", "written_off", "returned_to_supplier"].includes(i.status) && i.projectedPriceCents === null);
  add({
    id: "missing_retail_price", severity: "low", title: "Unsold items with no price",
    message: `${heldNoPrice.length} unsold item${heldNoPrice.length === 1 ? " has" : "s have"} neither a listing price nor a planned retail price.`,
    effects: ["Projected retail value and projected contribution leave these items out"],
    count: heldNoPrice.length, entities: uniq(heldNoPrice.map(itemRef)),
  }, share(heldNoPrice.length, heldUnits) > 0.1);

  const noPurchase = live.filter((i) => !i.purchaseDate);
  add({
    id: "missing_purchase_date", severity: "medium", title: "Missing purchase dates",
    message: `${noPurchase.length} investment${noPurchase.length === 1 ? " has" : "s have"} no purchase date.`,
    effects: ["Purchase-based durations and inventory age can't be measured for these"],
    count: noPurchase.length, entities: noPurchase.map(ref),
  }, noPurchase.length > 0);

  const noReceived = live.filter((i) => !i.receivedDate && i.method !== "individual" && i.batchStatus !== "draft" && i.batchStatus !== "in_transit");
  add({
    id: "missing_received_date", severity: "low", title: "Missing received dates",
    message: `${noReceived.length} batch${noReceived.length === 1 ? " has" : "es have"} no received date.`,
    effects: ["Received → Break-Even can't be measured for these (the purchase date is never substituted)"],
    count: noReceived.length, entities: noReceived.map(ref),
  }, noReceived.length > 0);

  const estListing = items.filter((i) => i.listedDateEstimated);
  add({
    id: "estimated_listing_date", severity: "low", title: "Estimated listing dates",
    message: `${estListing.length} item${estListing.length === 1 ? "'s" : "s'"} first-listing date is estimated (the publish time wasn't recorded).`,
    effects: ["Listing-based durations for these are approximate"],
    count: estListing.length, entities: uniq(estListing.map(itemRef)),
  }, share(estListing.length, listedUnits) > 0.1);

  const incompleteAttr = items.filter((i) => i.incomplete && i.costBasis !== "none");
  add({
    id: "incomplete_order_attribution", severity: "medium", title: "Sales with incomplete financial detail",
    message: `${incompleteAttr.length} item${incompleteAttr.length === 1 ? " has" : "s have"} a sale, refund or fee that couldn't be split exactly (for example a partial refund with no product/shipping split, or an unsynced fee).`,
    effects: ["Proceeds for these are conservative estimates", "Break-even dates may be slightly off"],
    count: incompleteAttr.length, entities: uniq(incompleteAttr.map(itemRef)),
  }, share(incompleteAttr.length, soldUnits) > 0.05);

  const noRate = items.filter((i) => i.originalAmount !== null && i.currency && i.currency !== "USD" && !i.exchangeRate);
  add({
    id: "missing_exchange_rate", severity: "high", title: "Missing exchange rates",
    message: `${noRate.length} foreign-currency purchase${noRate.length === 1 ? " has" : "s have"} no exchange rate.`,
    effects: ["USD cost can't be computed for these"],
    count: noRate.length, entities: uniq(noRate.map(itemRef)),
  }, noRate.length > 0);

  const noSelling = items.filter((i) => i.sellingExpenseCents === 0 && i.status !== "sold");
  add({
    id: "missing_selling_expense", severity: "low", title: "Unsold items with $0 selling expense",
    message: `${noSelling.length} unsold item${noSelling.length === 1 ? " has" : "s have"} a $0 estimated selling expense (fine if intentional).`,
    effects: ["Projected contribution may be slightly overstated if these will cost something to ship"],
    count: noSelling.length, entities: uniq(noSelling.map(itemRef)),
  }, share(noSelling.length, heldUnits) > 0.25);

  const tripsNoTravel = input.trips.filter((t) => !t.trip.archived_at && t.investmentIds.length > 0 && t.travelExpenseCents === 0);
  add({
    id: "unrecorded_trip_expenses", severity: "low", title: "Trips with no travel expenses",
    message: `${tripsNoTravel.length} sourcing trip${tripsNoTravel.length === 1 ? " has" : "s have"} purchases but no travel expenses recorded.`,
    effects: ["Full-trip break-even and trip ROI look better than they are if travel costs exist"],
    count: tripsNoTravel.length, entities: tripsNoTravel.map((t) => ({ type: "trip" as const, id: t.trip.id, name: t.trip.name })),
  }, tripsNoTravel.length > 0);

  // Allocation done, but on estimated references / with unrecorded units — not $0 COGS (that's
  // unallocated_supplier_cost above), but still an estimate that can change.
  const provisional = live.filter((i) => i.costProvisional && !i.cogsUnderstated);
  add({
    id: "provisional_cost_allocation", severity: "medium", title: "Provisional cost allocations",
    message: `${provisional.length} batch${provisional.length === 1 ? "'s" : "es'"} item costs are allocated provisionally (estimated reference prices or purchased items not yet recorded).`,
    effects: ["Realized COGS, gross margin, contribution and ROI are estimates and may change once prices are known", "Capital recovery is unaffected"],
    count: provisional.length, entities: provisional.map(ref),
  }, provisional.length > 0);

  const missingItems = live.filter((i) => i.missingItems > 0);
  add({
    id: "unrecorded_items", severity: "medium", title: "Purchased items not yet recorded",
    message: `${missingItems.reduce((s, i) => s + i.missingItems, 0)} purchased item${missingItems.reduce((s, i) => s + i.missingItems, 0) === 1 ? " is" : "s are"} counted on a batch but not entered as inventory rows.`,
    effects: ["Item-level counts are lower than what was bought", "Their cost stays unallocated"],
    count: missingItems.reduce((s, i) => s + i.missingItems, 0), entities: missingItems.map((i) => ({ ...ref(i), count: i.missingItems })),
  }, share(missingItems.reduce((s, i) => s + i.missingItems, 0), purchased) > 0.05);

  const salesWarnings = (input.salesWarnings ?? []).filter((w) => w.code !== "stripe_test_mode");
  add({
    id: "sales_data_sync", severity: "low", title: "Sales data sync notices",
    message: salesWarnings.map((w) => w.message).join(" ").slice(0, 400),
    effects: ["Refund, chargeback or fee detail may be incomplete until Stripe is synced"],
    count: salesWarnings.length, entities: [],
  }, salesWarnings.length > 0);

  // ── Reliability per metric ──
  const present = new Map(issues.filter((i) => i.material).map((i) => [i.id, i]));
  const reliability = {} as Record<MetricId, Reliability>;
  for (const id of Object.keys(METRIC_DEFINITIONS) as MetricId[]) {
    const affected = METRIC_DEFINITIONS[id].affectedBy.filter((x) => present.has(x));
    reliability[id] = affected.length ? "incomplete" : "reliable";
  }
  // Not assessable: no underlying data at all.
  const anySales = live.some((i) => i.itemsSold > 0);
  const anyRecovered = live.some((i) => i.recovery.firstBreakEvenDate);
  if (!anySales) for (const m of ["realized_cogs", "realized_gross_profit", "gross_margin", "realized_contribution", "contribution_margin", "roi", "days_to_sell"] as MetricId[]) reliability[m] = "not_assessable";
  if (!anyRecovered) for (const m of ["breakeven_purchase", "breakeven_received", "breakeven_listed"] as MetricId[]) reliability[m] = "not_assessable";
  if (anyRecovered && !live.some((i) => i.recovery.firstBreakEvenDate && i.receivedDate)) reliability.breakeven_received = "not_assessable";
  // When most sold units sit in batches with understated COGS, margins can't be judged at all.
  const soldTotal = live.reduce((s, i) => s + i.itemsSold, 0);
  const soldUnderstated = understated.reduce((s, i) => s + i.itemsSold, 0);
  if (soldTotal > 0 && soldUnderstated / soldTotal > 0.5) {
    for (const m of ["gross_margin", "roi", "contribution_margin"] as MetricId[]) reliability[m] = "not_assessable";
  }

  const order: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
  issues.sort((a, b) => order[a.severity] - order[b.severity]);
  return { issues, reliability };
}
