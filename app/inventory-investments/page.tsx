import Link from "next/link";
import { AdminBarServer } from "@/app/components/AdminBarServer";
import { loadInvestmentDataset, aggregate, agingReport } from "@/lib/inventory-investments/load";
import { SOURCING_METHOD_LABEL, type SourcingMethod } from "@/lib/inventory-investments/metrics";
import { InvestmentsNav } from "./_components/InvestmentsNav";
import { requireAdminPage } from "./_components/guard";
import { Card, Kpi, KpiGrid, Pill, RecoveryBadge, RecoveryBar, fmtCents, fmtDate, fmtDays, fmtPct } from "./_components/ui";
import { SettingsCard } from "./_components/SettingsCard";
import { loadPricingSettings } from "@/lib/pricing/settings";
import { BasisSelector } from "./_components/BasisSelector";
import { StatsLine } from "./_components/ui";
import { assessDataQuality } from "@/lib/inventory-investments/data-quality";
import { DataQualityCard } from "./_components/DataQualityCard";
import { AiAnalystPanel } from "./_components/AiAnalystPanel";
import { AskAnalyst } from "./_components/AskAnalyst";
import { TargetsCard } from "./_components/TargetsCard";
import { loadTargets } from "@/lib/inventory-investments/ai/store";
import { aiConfig } from "@/lib/inventory-investments/ai/provider";
import { BREAK_EVEN_BASIS_LABEL, isBreakEvenBasis, type BreakEvenBasis } from "@/lib/inventory-investments/recovery";

export const dynamic = "force-dynamic";
export const metadata = { title: "Inventory Investments — Admin", robots: "noindex, nofollow" };

const METHODS: SourcingMethod[] = ["supplier_batch", "self_sourced_batch", "individual"];

export default async function InventoryInvestmentsOverview({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  await requireAdminPage();
  const sp = await searchParams;
  // Received → Break-Even is the headline operational measure.
  const basis: BreakEvenBasis = isBreakEvenBasis(sp.basis) ? sp.basis : "received";
  const ds = await loadInvestmentDataset();
  const live = ds.investments.filter((i) => !i.archived);
  const all = aggregate(live);
  // Deterministic reliability checks — shown with or without the AI analyst.
  const dq = assessDataQuality({ investments: ds.investments, items: ds.items, trips: ds.tripSummaries, salesWarnings: ds.warnings });
  const targets = await loadTargets();
  const pricingSettings = await loadPricingSettings();
  const ai = aiConfig();
  const byMethod = METHODS.map((m) => ({ method: m, agg: aggregate(live.filter((i) => i.method === m)) }));
  const aging = agingReport(ds.items);
  const itemHref = (id: string) => {
    const it = ds.items.find((i) => i.id === id);
    return it?.method === "supplier_batch" ? `/inventory-batches/${it.batchId}` : it?.method === "self_sourced_batch" ? `/inventory-investments/batches/${it.batchId}` : `/inventory-investments/items/${id}`;
  };
  const invHref = (key: string, id: string) => key.startsWith("item:") ? `/inventory-investments/items/${id}` : ds.investments.find((i) => i.key === key)?.method === "supplier_batch" ? `/inventory-batches/${id}` : `/inventory-investments/batches/${id}`;
  const attention = [
    ...live.filter((i) => i.itemsUnlinked > 0).map((i) => ({ key: i.key + ":ul2", href: invHref(i.key, i.id), tone: "violet" as const, text: `${i.name}: ${i.itemsUnlinked} inventory item${i.itemsUnlinked === 1 ? "" : "s"} not yet linked to a product` })),
    ...live.filter((i) => i.recovery.status === "reversed").map((i) => ({ key: i.key, href: invHref(i.key, i.id), tone: "red" as const, text: `${i.name}: capital recovery reversed by refunds` })),
    ...live.filter((i) => i.unallocatedCents > 100).map((i) => ({ key: i.key + ":u", href: invHref(i.key, i.id), tone: i.cogsUnderstated ? "red" as const : "amber" as const, text: `${i.name}: ${fmtCents(i.unallocatedCents)} of cost not allocated to items${i.cogsUnderstated ? ", so sold items show $0 COGS" : ""}` })),
    ...live.filter((i) => i.unallocatedCents < -100).map((i) => ({ key: i.key + ":o", href: invHref(i.key, i.id), tone: "red" as const, text: `${i.name}: items allocated ${fmtCents(-i.unallocatedCents)} more than the batch cost` })),
    ...live.filter((i) => !i.receivedDate && i.method !== "individual" && i.batchStatus !== "draft" && i.batchStatus !== "in_transit").map((i) => ({ key: i.key + ":r", href: invHref(i.key, i.id), tone: "gray" as const, text: `${i.name}: no received date, so received-based break-even is unavailable` })),
    ...live.filter((i) => i.missingItems > 0).map((i) => ({ key: i.key + ":m", href: invHref(i.key, i.id), tone: "amber" as const, text: `${i.name}: ${i.missingItems} purchased item${i.missingItems === 1 ? "" : "s"} not yet recorded` })),
    ...aging.unlistedAgingItemIds.slice(0, 8).map((id) => {
      const it = ds.items.find((i) => i.id === id)!;
      return { key: id + ":ul", href: itemHref(id), tone: "violet" as const, text: `${it.name}: unlisted for ${fmtDays(it.daysSincePurchase)} (${fmtCents(it.landedCents)} at cost)` };
    }),
    ...aging.stagnantItemIds.slice(0, 8).map((id) => {
      const it = ds.items.find((i) => i.id === id)!;
      return { key: id + ":st", href: itemHref(id), tone: "gray" as const, text: `${it.name}: listed ${fmtDays(it.daysSinceListing)} without a sale (${fmtCents(it.landedCents)} at cost)` };
    }),
  ];
  const recent = [...live].sort((a, b) => (b.purchaseDate ?? "").localeCompare(a.purchaseDate ?? "")).slice(0, 8);

  return (
    <>
      <AdminBarServer />
      <div className="min-h-screen bg-gray-50 dark:bg-gray-950">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 py-8 space-y-6">
          <InvestmentsNav title="Overview" subtitle="Capital invested in inventory, how fast it comes back, and what it earns" />

          {ds.warnings.length > 0 && (
            <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 px-4 py-3 text-sm text-amber-800 dark:text-amber-300 space-y-1">
              {ds.warnings.slice(0, 4).map((w) => <p key={w.code}>⚠ {w.message}</p>)}
              <p className="text-xs">Sales data comes from the <Link className="underline" href="/sales-tax-reports">Sales &amp; Tax report</Link> engine{ds.lastStripeSyncAt ? ` — Stripe last synced ${fmtDate(ds.lastStripeSyncAt)}` : ""}.</p>
            </div>
          )}

          <Card title="Portfolio" actions={<BasisSelector />}>
            <KpiGrid cols={5}>
              <Kpi label="Capital Invested" def="capital_invested" reliability={dq.reliability.capital_invested} value={fmtCents(all.capitalInvestedCents)} sub={`${all.investments} investments`} />
              <Kpi label="Items Owned" def="linking_completion" reliability={dq.reliability.linking_completion} value={all.itemsPurchased} sub={`${all.itemsLinked} linked (${fmtPct(all.linkingCompletionPct, 0)}) · ${all.itemsUnlinked} unlinked`} tone={all.itemsUnlinked ? "warn" : null} title="Physical inventory, whether or not it's linked to a website product. Linking isn't publishing." />
              <Kpi label="Sold" value={all.itemsSold} def="sell_through" reliability={dq.reliability.sell_through} sub={`${fmtPct(all.sellThroughPct, 0)} total sell-through`} />
              <Kpi label="Listing Completion" def="listing_completion" reliability={dq.reliability.listing_completion} value={fmtPct(all.listingCompletionPct, 0)} sub={`${all.itemsHistoricallyListed} of ${all.itemsPurchased} ever listed`} tone={all.listingCompletionPct !== null && all.listingCompletionPct < 80 ? "warn" : null} />
              <Kpi label="Listed Sell-Through" def="listed_sell_through" reliability={dq.reliability.listed_sell_through} value={fmtPct(all.listedSellThroughPct, 0)} sub={`${all.itemsSoldListed} of ${all.itemsHistoricallyListed} listed sold${all.itemsSoldWithoutListing ? ` · +${all.itemsSoldWithoutListing} sold unlisted` : ""}`} title="Selling performance of what has actually been listed, so listing delays don't look like weak demand" />
              <Kpi label="Merchandise Revenue" def="merchandise_revenue" reliability={dq.reliability.merchandise_revenue} value={fmtCents(all.realizedMerchandiseCents)} sub="actual · after discounts & refunds" tone="good" />
              <Kpi label="Adjusted Merchandise" value={fmtCents(all.adjustedMerchandiseCents)} sub={`excl. ${fmtCents(all.realizedBufferCents)} embedded pricing buffer · ${fmtPct(all.adjustedInvestmentRecoveryPct, 0)} of capital`} title="Management metric, not accounting revenue: the part of actual merchandise revenue attributable to the preserved base selling prices. Sales made before prices embedded a buffer count in full. Available whether or not item costs have been allocated." />
              <Kpi label="Net Proceeds" def="net_proceeds" reliability={dq.reliability.net_proceeds} value={fmtCents(all.netProceedsCents)} sub="after fees, ex. tax/shipping" />
              <Kpi label="Realized COGS" def="realized_cogs" reliability={dq.reliability.realized_cogs} value={fmtCents(all.realizedCogsCents)} tone={all.cogsUnderstatedCount ? "warn" : null}
                sub={all.cogsUnderstatedCount ? `understated: ${all.cogsUnderstatedCount} batch${all.cogsUnderstatedCount === 1 ? "" : "es"} have unallocated cost` : all.costProvisionalCount ? `provisional: ${all.costProvisionalCount} batch${all.costProvisionalCount === 1 ? "" : "es"} use estimated costs` : undefined}
                title="Landed cost of sold units. Where a supplier batch's cost hasn't been allocated to its products yet, sold units carry $0 cost, so COGS is understated and margin overstated until you allocate." />
              <Kpi label="Realized Gross Profit" def="realized_gross_profit" reliability={dq.reliability.realized_gross_profit} value={fmtCents(all.realizedGrossProfitCents)} sub={`${fmtPct(all.realizedGrossMarginPct)} margin${all.costProvisionalCount || all.cogsUnderstatedCount ? " · provisional" : ""}`} tone={all.realizedGrossProfitCents >= 0 ? "good" : "bad"} />
              <Kpi label="Realized Contribution" def="realized_contribution" reliability={dq.reliability.realized_contribution} value={fmtCents(all.realizedContributionCents)} sub={`${fmtPct(all.realizedContributionMarginPct)} · not company net profit`} tone={all.realizedContributionCents >= 0 ? "good" : "bad"} />
              <Kpi label="Capital Recovery" def="capital_recovery" reliability={dq.reliability.capital_recovery} value={fmtPct(all.capitalRecoveryPct)} sub={`${fmtCents(all.remainingToRecoverCents)} still to recover`} />
              <Kpi label="Inventory Capital Held" def="capital_held" reliability={dq.reliability.capital_held} value={fmtCents(all.heldCapitalCents)} sub={all.heldCapitalCents !== all.remainingCostCents ? `${fmtCents(all.remainingCostCents)} allocated + ${fmtCents(all.heldCapitalCents - all.remainingCostCents)} not yet allocated` : "unsold, still held"} title="Owned, unsold inventory at acquisition cost, including the share of batch cost not yet allocated to items. Nothing is counted twice." />
              <Kpi label="Pending Selling Exp." value={fmtCents(all.pendingSellingExpenseCents)} sub="est. for unsold items · projected only" />
              <Kpi label="Broke Even" value={`${all.recoveredCount} / ${all.investments}`} sub={all.reversedCount ? `${all.reversedCount} reversed` : undefined} />
              <Kpi label={BREAK_EVEN_BASIS_LABEL[basis]} def={basis === "received" ? "breakeven_received" : basis === "listed" ? "breakeven_listed" : "breakeven_purchase"} reliability={dq.reliability[basis === "received" ? "breakeven_received" : basis === "listed" ? "breakeven_listed" : "breakeven_purchase"]} value={fmtDays(all.breakEven[basis].median)} sub={<StatsLine s={all.breakEven[basis]} />} title="Median days. Only investments that have broken even and have the start date recorded are included." />
              <Kpi label="Days to Sell" def="days_to_sell" reliability={dq.reliability.days_to_sell} value={fmtDays(all.medianDaysToSell)} sub={`median · avg ${fmtDays(all.avgDaysToSell)}`} />
              <Kpi label="Projected Retail" def="projected_retail" reliability={dq.reliability.projected_retail} value={fmtCents(all.projectedRetailCents)} sub="unsold items at current / planned price" />
              <Kpi label="Projected Contribution" def="projected_contribution" reliability={dq.reliability.projected_contribution} value={fmtCents(all.projectedContributionCents)} sub="if all priced stock sells" />
            </KpiGrid>
            <p className="text-xs text-gray-400 dark:text-gray-500 mt-4">
              Realized figures come only from recorded sales, refunds and chargebacks. Projected figures use current or planned prices of unsold stock. Contribution excludes overhead, payroll and income tax, so it is not company net profit. <Link href="/inventory-investments/analytics#methodology" className="underline">Methodology</Link>
            </p>
          </Card>

          <AiAnalystPanel kind="portfolio" scope="portfolio" title="AI Inventory Analyst" enabled={ai.enabled} disabledReason={ai.reason} periodSelectable />

          <DataQualityCard report={dq} />

          <Card title="By Sourcing Method" actions={<Link href="/inventory-investments/analytics" className="text-xs text-emerald-600 dark:text-emerald-400 hover:underline">Full comparison →</Link>}>
            <div className="overflow-x-auto -mx-5 px-5">
              <table className="w-full text-sm min-w-[720px]">
                <thead>
                  <tr className="text-left text-[11px] uppercase tracking-wide text-gray-400">
                    <th className="py-2 pr-3 font-medium">Method</th>
                    <th className="py-2 px-3 font-medium text-right">Invested</th>
                    <th className="py-2 px-3 font-medium text-right">Revenue</th>
                    <th className="py-2 px-3 font-medium text-right">Gross Margin</th>
                    <th className="py-2 px-3 font-medium text-right">Listed</th>
                    <th className="py-2 px-3 font-medium text-right">Sell-Through<span className="block normal-case font-normal">listed · total</span></th>
                    <th className="py-2 px-3 font-medium text-right">Recovery</th>
                    <th className="py-2 px-3 font-medium text-right">Median {BREAK_EVEN_BASIS_LABEL[basis]}</th>
                    <th className="py-2 pl-3 font-medium text-right">At Cost</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                  {byMethod.map(({ method, agg }) => (
                    <tr key={method} className="text-gray-700 dark:text-gray-300">
                      <td className="py-2 pr-3 font-medium text-gray-900 dark:text-gray-100">{SOURCING_METHOD_LABEL[method]}<span className="block text-xs font-normal text-gray-400">{agg.investments} investment{agg.investments === 1 ? "" : "s"}</span></td>
                      <td className="py-2 px-3 text-right tabular-nums">{fmtCents(agg.capitalInvestedCents)}</td>
                      <td className="py-2 px-3 text-right tabular-nums">{fmtCents(agg.realizedMerchandiseCents)}</td>
                      <td className="py-2 px-3 text-right tabular-nums">{fmtPct(agg.realizedGrossMarginPct)}</td>
                      <td className="py-2 px-3 text-right tabular-nums">{fmtPct(agg.listingCompletionPct, 0)}</td>
                      <td className="py-2 px-3 text-right tabular-nums">{fmtPct(agg.listedSellThroughPct, 0)} · {fmtPct(agg.sellThroughPct, 0)}</td>
                      <td className="py-2 px-3 text-right tabular-nums">{fmtPct(agg.capitalRecoveryPct, 0)}</td>
                      <td className="py-2 px-3 text-right tabular-nums">{fmtDays(agg.breakEven[basis].median)}<StatsLine s={agg.breakEven[basis]} /></td>
                      <td className="py-2 pl-3 text-right tabular-nums">{fmtCents(agg.remainingCostCents)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          <div className="grid gap-6 lg:grid-cols-2">
            <Card title={`Needs Attention (${attention.length})`}>
              {attention.length === 0 ? (
                <p className="text-sm text-gray-400 dark:text-gray-500">Nothing needs attention: all costs are allocated and nothing is stagnant.</p>
              ) : (
                <ul className="space-y-1.5 max-h-80 overflow-y-auto">
                  {attention.map((a) => (
                    <li key={a.key}><Link href={a.href} className="hover:underline"><Pill tone={a.tone}>{a.text}</Pill></Link></li>
                  ))}
                </ul>
              )}
            </Card>

            <Card title="Unsold Inventory" actions={<Link href="/inventory-investments/analytics#aging" className="text-xs text-emerald-600 dark:text-emerald-400 hover:underline">Aging detail →</Link>}>
              <KpiGrid cols={3}>
                <Kpi label="At Cost" value={fmtCents(aging.unsoldCostCents)} sub={`${aging.unsoldItems} items`} />
                <Kpi label="Unlisted" value={fmtCents(aging.unlistedCostCents)} sub={`${aging.unlistedCount} items · median ${fmtDays(all.unlistedAge.median)} since purchase`} tone={aging.unlistedCount ? "warn" : null} />
                <Kpi label="Listed, Unsold" value={fmtCents(aging.listedUnsoldCostCents)} sub={`${aging.listedUnsoldCount} items · median ${fmtDays(all.listingAge.median)} listed`} />
              </KpiGrid>
              <div className="mt-4 space-y-1.5">
                {aging.byPurchaseAge.map((b) => {
                  const pct = aging.unsoldCostCents > 0 ? (b.costCents / aging.unsoldCostCents) * 100 : 0;
                  return (
                    <div key={b.key} className="flex items-center gap-3 text-xs">
                      <span className="w-24 text-gray-500 dark:text-gray-400">{b.label}</span>
                      <div className="flex-1 h-2 rounded-full bg-gray-100 dark:bg-gray-800 overflow-hidden"><div className="h-full bg-emerald-500/70" style={{ width: `${pct}%` }} /></div>
                      <span className="w-28 text-right tabular-nums text-gray-600 dark:text-gray-300">{fmtCents(b.costCents)} · {b.count}</span>
                    </div>
                  );
                })}
              </div>
            </Card>
          </div>

          <Card title="Recent Investments">
            {recent.length === 0 ? (
              <p className="text-sm text-gray-400">No inventory investments yet. Use <strong>New Purchase</strong> to record one.</p>
            ) : (
              <ul className="divide-y divide-gray-100 dark:divide-gray-800">
                {recent.map((i) => (
                  <li key={i.key} className="py-2.5">
                    <Link href={invHref(i.key, i.id)} className="flex items-center justify-between gap-3 flex-wrap hover:opacity-80">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">{i.name}</p>
                        <p className="text-xs text-gray-400">{SOURCING_METHOD_LABEL[i.method]} · {fmtDate(i.purchaseDate)} · {i.itemsSold}/{i.itemsPurchased} sold</p>
                      </div>
                      <div className="flex items-center gap-3">
                        <span className="text-sm font-semibold tabular-nums text-gray-900 dark:text-gray-100">{fmtCents(i.investmentCents)}</span>
                        <RecoveryBar r={i.recovery} compact />
                        <RecoveryBadge r={i.recovery} />
                      </div>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <AskAnalyst enabled={ai.enabled} disabledReason={ai.reason} />

          <div id="settings" className="grid gap-6 lg:grid-cols-2">
            <SettingsCard initial={ds.settings} buffers={pricingSettings.buffers} />
            <TargetsCard initial={targets} />
          </div>
        </div>
      </div>
    </>
  );
}
