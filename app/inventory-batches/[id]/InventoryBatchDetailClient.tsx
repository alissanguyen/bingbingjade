"use client";

import { useState, useRef } from "react";
import { useRouter } from "next/navigation";
import { ProductLinker } from "@/app/inventory-investments/_components/ProductLinker";
import { AiAnalystPanel } from "@/app/inventory-investments/_components/AiAnalystPanel";
import { AllocationPanel } from "./AllocationPanel";
import { REFERENCE_SOURCE_LABEL, type ReferenceSource } from "@/lib/inventory-investments/allocation";
import { allocateCents } from "@/lib/inventory-investments/money";
import Link from "next/link";
import Image from "next/image";
import { productSlug } from "@/lib/slug";
import type { CostReconciliation, InvestmentSummary } from "@/lib/inventory-investments/metrics";
import { InvestmentsNav } from "@/app/inventory-investments/_components/InvestmentsNav";
import { Kpi, KpiGrid, RecoveryKpis, RecoveryTimeline, IncompleteNote, LifecycleTimeline, ListingKpis, investmentMilestones, fmtCents, fmtPct } from "@/app/inventory-investments/_components/ui";

interface BatchItem {
  id: string;
  product_id: string | null;
  assigned_inventory_cost_usd: number;
  item_expense_usd: number;
  allocation_method: string;
  notes: string | null;
  certificate_id: string | null;
  created_at: string;
  item_name?: string | null;
  planned_retail_price_usd?: number | null;
  inventory_code?: string | null;
  /** Product ever published (linking alone is not publishing). */
  isPublished?: boolean;
  allocation_reference_price_usd?: number | null;
  original_reference_price_usd?: number | null;
  allocation_reference_source?: string | null;
  allocation_locked?: boolean;
  is_placeholder?: boolean;
  productName: string | null;
  productPublicId: string | null;
  productSku: string | null;
  productSlug: string | null;
  productImageUrl: string | null;
  listPriceUsd: number | null;
  salePriceUsd: number | null;
  isSold: boolean;
  /** Sold units: merchandise actually collected (after discounts and refunds). */
  soldMerchandiseUsd?: number | null;
  /** Sold units: customer-paid fees minus actual processing fees (negative = cost). */
  soldFeeAdjustmentUsd?: number | null;
  /** Sold units: collected merchandise net of processing fees. */
  soldNetProceedsUsd?: number | null;
}

interface Batch {
  id: string;
  name: string;
  batch_code: string | null;
  vendor: string | null;
  status: string;
  purchase_date: string | null;
  received_date: string | null;
  goods_cost_usd: number;
  freight_cost_usd: number;
  insurance_cost_usd: number;
  duties_cost_usd: number;
  certification_cost_usd: number;
  misc_cost_usd: number;
  total_batch_cost_usd: number;
  item_count: number | null;
  partner_payment_usd: number;
  payment_to_partner_usd: number;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

interface ProductSearchResult {
  id: string;
  name: string;
  public_id: string;
  sku: string | null;
  images: string[] | null;
}

const STATUS_LABELS: Record<string, string> = {
  draft: "Draft", in_transit: "In Transit", received: "Received", closed: "Closed",
};
const STATUS_COLORS: Record<string, string> = {
  draft:      "bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400",
  in_transit: "bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400",
  received:   "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400",
  closed:     "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400",
};

const COST_FIELDS: { key: keyof Batch; label: string }[] = [
  { key: "goods_cost_usd",         label: "Goods Cost" },
  { key: "freight_cost_usd",       label: "Int'l Freight" },
  { key: "insurance_cost_usd",     label: "Insurance" },
  { key: "duties_cost_usd",        label: "Duties / Tariffs" },
  { key: "certification_cost_usd", label: "Cert / Lab" },
  { key: "misc_cost_usd",          label: "Miscellaneous" },
];

function fmtUSD(n: number | null | undefined) {
  if (n == null) return "—";
  return n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2 });
}
function fmtDate(iso: string | null) {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

/**
 * Display order for the batch inventory list: certificate number ascending
 * (numeric-aware, so 998 comes before 1106), units without a certificate last,
 * then by when they were added.
 */
function sortByCertificate<T extends { certificate_id: string | null; created_at: string }>(list: T[]): T[] {
  return [...list].sort((a, b) => {
    const ca = a.certificate_id?.trim() || null;
    const cb = b.certificate_id?.trim() || null;
    if (ca && cb) {
      const c = ca.localeCompare(cb, undefined, { numeric: true, sensitivity: "base" });
      if (c !== 0) return c;
    } else if (ca || cb) {
      return ca ? -1 : 1;
    }
    return a.created_at.localeCompare(b.created_at);
  });
}

const ALLOC_LABELS: Record<string, string> = {
  manual: "Manual", proportional: "Proportional", equal: "Equal", legacy: "Legacy",
};

export function InventoryBatchDetailClient({
  batch: initialBatch,
  items: initialItems,
  revenue,
  sales,
  soldCount,
  totalCount,
  performance,
  defaultItemExpenseUsd = 20,
  ai = { enabled: false, reason: null },
}: {
  ai?: { enabled: boolean; reason: string | null };
  /** Configured default selling expense for new units (estimated shipping + packaging). */
  defaultItemExpenseUsd?: number;
  batch: Batch;
  items: BatchItem[];
  /** Net proceeds of sales (after discounts and processing fees). */
  revenue: number;
  sales?: { merchandiseUsd: number; feeAdjustmentUsd: number; netProceedsUsd: number };
  soldCount: number;
  totalCount: number;
  /** Inventory Investments engine output (capital recovery + realized profitability). */
  performance?: { inv: InvestmentSummary; reconciliation: CostReconciliation } | null;
}) {
  const router = useRouter();
  const [batch, setBatch] = useState(initialBatch);
  const defaultExpense = String(defaultItemExpenseUsd);
  const blankItemForm = () => ({ product_id: "", assigned_inventory_cost_usd: "", item_expense_usd: defaultExpense, allocation_method: "proportional", notes: "", certificate_id: "", item_name: "", planned_retail_price_usd: "" });

  // Line-item editing (modal), selection + bulk actions, bulk add
  const [editItem, setEditItem] = useState<BatchItem | null>(null);
  const [editItemForm, setEditItemForm] = useState<Record<string, string>>({});
  const [savingEdit, setSavingEdit] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkExpense, setBulkExpense] = useState("");
  const [bulkMethod, setBulkMethod] = useState("");
  const [bulkRef, setBulkRef] = useState("");
  const [bulkRetail, setBulkRetail] = useState("");
  const [showBulkAdd, setShowBulkAdd] = useState(false);
  const [bulkCerts, setBulkCerts] = useState("");
  const [bulkBusy, setBulkBusy] = useState(false);
  const [items, setItems] = useState(initialItems);
  const [editing, setEditing] = useState(false);
  const [editForm, setEditForm] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<{ type: "ok" | "err"; msg: string } | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Add item form
  const [showAddItem, setShowAddItem] = useState(false);
  const [itemForm, setItemForm] = useState(blankItemForm);
  const [savingItem, setSavingItem] = useState(false);

  // Inline certificate ID editing
  const [editingCertId, setEditingCertId] = useState<string | null>(null);
  const [certDraft, setCertDraft] = useState("");

  // Inline expense editing
  const [editingExpenseId, setEditingExpenseId] = useState<string | null>(null);
  const [expenseDraft, setExpenseDraft] = useState("");


  // Product search
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<ProductSearchResult[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchWrapperRef = useRef<HTMLDivElement>(null);

  function showToast(type: "ok" | "err", msg: string) {
    setToast({ type, msg });
    setTimeout(() => setToast(null), 3000);
  }

  function startEdit() {
    setEditForm({
      name:                    batch.name,
      batch_code:              batch.batch_code ?? "",
      vendor:                  batch.vendor ?? "",
      status:                  batch.status,
      purchase_date:           batch.purchase_date ?? "",
      received_date:           batch.received_date ?? "",
      goods_cost_usd:          String(batch.goods_cost_usd),
      freight_cost_usd:        String(batch.freight_cost_usd),
      insurance_cost_usd:      String(batch.insurance_cost_usd),
      duties_cost_usd:         String(batch.duties_cost_usd),
      certification_cost_usd:  String(batch.certification_cost_usd),
      misc_cost_usd:           String(batch.misc_cost_usd),
      partner_payment_usd:     String(batch.partner_payment_usd ?? 0),
      payment_to_partner_usd:  String(batch.payment_to_partner_usd ?? 0),
      item_count:              batch.item_count != null ? String(batch.item_count) : "",
      notes:                   batch.notes ?? "",
    });
    setEditing(true);
  }

  async function handleSave() {
    setSaving(true);
    try {
      const body: Record<string, unknown> = { ...editForm };
      for (const { key } of COST_FIELDS) body[key as string] = parseFloat(editForm[key as string] || "0") || 0;
      body.partner_payment_usd    = parseFloat(editForm.partner_payment_usd    || "0") || 0;
      body.payment_to_partner_usd = parseFloat(editForm.payment_to_partner_usd || "0") || 0;
      body.item_count             = editForm.item_count ? parseInt(editForm.item_count, 10) || null : null;
      const res = await fetch(`/api/admin/inventory-batches/${batch.id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Save failed."); return; }
      setBatch(data.batch);
      setEditing(false);
      showToast("ok", "Batch saved.");
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!confirm("Delete this batch? This cannot be undone.")) return;
    setDeleting(true);
    try {
      const res = await fetch(`/api/admin/inventory-batches/${batch.id}`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        showToast("err", data.error ?? "Delete failed.");
        return;
      }
      window.location.href = "/inventory-batches";
    } finally {
      setDeleting(false);
    }
  }

  // ── Product search handlers ──────────────────────────────────────────────

  function handleProductSearch(q: string) {
    setSearchQuery(q);
    setSearchOpen(true);
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    if (!q.trim()) { setSearchResults([]); setSearchOpen(false); return; }
    searchTimerRef.current = setTimeout(async () => {
      setSearching(true);
      try {
        const res = await fetch(`/api/admin/inventory-batches/product-search?q=${encodeURIComponent(q)}`);
        const data = await res.json();
        setSearchResults(data.products ?? []);
      } finally {
        setSearching(false);
      }
    }, 300);
  }

  function selectProduct(p: ProductSearchResult) {
    setItemForm((f) => ({ ...f, product_id: p.id }));
    setSearchQuery(`${p.name}  ·  ${p.sku ?? p.public_id}`);
    setSearchResults([]);
    setSearchOpen(false);
  }

  function clearProductSelection() {
    setItemForm((f) => ({ ...f, product_id: "" }));
    setSearchQuery("");
    setSearchResults([]);
    setSearchOpen(false);
  }

  // ── Add / remove items ───────────────────────────────────────────────────

  async function handleAddItem(ev: React.FormEvent) {
    ev.preventDefault();
    setSavingItem(true);
    try {
      const res = await fetch(`/api/admin/inventory-batches/${batch.id}/items`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          product_id: itemForm.product_id || null,
          assigned_inventory_cost_usd: parseFloat(itemForm.assigned_inventory_cost_usd || "0") || 0,
          // Blank → server default; an explicit 0 stays 0.
          item_expense_usd: itemForm.item_expense_usd === "" ? undefined : parseFloat(itemForm.item_expense_usd) || 0,
          allocation_method: itemForm.allocation_method,
          notes: itemForm.notes || null,
          certificate_id: itemForm.certificate_id.trim(),
          item_name: itemForm.item_name.trim() || null,
          planned_retail_price_usd: itemForm.planned_retail_price_usd === "" ? undefined : parseFloat(itemForm.planned_retail_price_usd),
        }),
      });
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Failed to add item."); return; }
      setItems((prev) => [...prev, data.item]);
      setShowAddItem(false);
      setItemForm(blankItemForm());
      router.refresh();
      setSearchQuery("");
      showToast("ok", "Item added.");
    } finally {
      setSavingItem(false);
    }
  }

  async function handleSaveCert(item: BatchItem) {
    const val = certDraft.trim();
    if (!val) { showToast("err", "Certificate ID is required."); return; }
    const res = await fetch(`/api/admin/inventory-batches/${batch.id}/items/${item.id}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ certificate_id: val }),
    });
    if (!res.ok) { showToast("err", "Save failed."); return; }
    setItems((prev) => prev.map((i) => i.id === item.id ? { ...i, certificate_id: val } : i));
    setEditingCertId(null);
    showToast("ok", "Certificate ID saved.");
  }

  async function handleSaveExpense(item: BatchItem) {
    const val = parseFloat(expenseDraft || "0") || 0;
    const res = await fetch(`/api/admin/inventory-batches/${batch.id}/items/${item.id}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ item_expense_usd: val }),
    });
    if (!res.ok) { showToast("err", "Save failed."); return; }
    setItems((prev) => prev.map((i) => i.id === item.id ? { ...i, item_expense_usd: val } : i));
    setEditingExpenseId(null);
    showToast("ok", "Expense saved.");
  }


  function openEdit(item: BatchItem) {
    setEditItem(item);
    setEditItemForm({
      item_name: item.item_name ?? "",
      certificate_id: item.certificate_id ?? "",
      allocation_method: item.allocation_method,
      assigned_inventory_cost_usd: String(item.assigned_inventory_cost_usd ?? 0),
      item_expense_usd: String(item.item_expense_usd ?? 0),
      planned_retail_price_usd: item.planned_retail_price_usd != null ? String(item.planned_retail_price_usd) : "",
      allocation_reference_price_usd: item.allocation_reference_price_usd != null ? String(item.allocation_reference_price_usd) : "",
      allocation_locked: item.allocation_locked ? "1" : "",
      notes: item.notes ?? "",
    });
  }

  /** PATCH one line item in place; merges the returned row (no re-create, same inventory id). */
  async function patchItem(itemId: string, body: Record<string, unknown>, okMsg: string) {
    const res = await fetch(`/api/admin/inventory-batches/${batch.id}/items/${itemId}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) { showToast("err", data.error ?? "Save failed."); return null; }
    const updated = { ...data.item, isSold: data.item.isSold } as BatchItem;
    setItems((prev) => prev.map((i) => (i.id === itemId ? { ...i, ...updated } : i)));
    setEditItem((cur) => (cur && cur.id === itemId ? { ...cur, ...updated } : cur));
    showToast("ok", okMsg);
    router.refresh();
    return updated;
  }

  async function saveEdit() {
    if (!editItem) return;
    const f = editItemForm;
    // Placeholders may not have a certificate yet; an existing one can't be blanked.
    if (editItem.certificate_id && !f.certificate_id.trim()) { showToast("err", "Certificate ID can't be removed."); return; }
    const body: Record<string, unknown> = {};
    const num = (v: string) => (v.trim() === "" ? 0 : Number(v));
    if ((editItem.item_name ?? "") !== f.item_name) body.item_name = f.item_name;
    if ((editItem.certificate_id ?? "") !== f.certificate_id && f.certificate_id.trim()) body.certificate_id = f.certificate_id;
    if (editItem.allocation_method !== f.allocation_method) body.allocation_method = f.allocation_method;
    if (Number(editItem.assigned_inventory_cost_usd) !== num(f.assigned_inventory_cost_usd)) body.assigned_inventory_cost_usd = num(f.assigned_inventory_cost_usd);
    if (Number(editItem.item_expense_usd) !== num(f.item_expense_usd)) body.item_expense_usd = num(f.item_expense_usd);
    const planned = f.planned_retail_price_usd.trim() === "" ? null : Number(f.planned_retail_price_usd);
    if ((editItem.planned_retail_price_usd ?? null) !== planned) body.planned_retail_price_usd = planned;
    if ((editItem.notes ?? "") !== f.notes) body.notes = f.notes;
    const ref = f.allocation_reference_price_usd.trim() === "" ? null : Number(f.allocation_reference_price_usd);
    if ((editItem.allocation_reference_price_usd ?? null) !== ref) body.allocation_reference_price_usd = ref;
    if (!!editItem.allocation_locked !== (f.allocation_locked === "1")) body.allocation_locked = f.allocation_locked === "1";
    if (Object.keys(body).length === 0) { setEditItem(null); return; }
    setSavingEdit(true);
    try {
      if (await patchItem(editItem.id, body, "Item saved.")) setEditItem(null);
    } finally {
      setSavingEdit(false);
    }
  }

  function toggleSelected(id: string) {
    setSelected((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  }

  async function bulkSet(body: Record<string, unknown>, label: string) {
    if (selected.size === 0) return;
    if (!confirm(`${label} on ${selected.size} item${selected.size === 1 ? "" : "s"}?`)) return;
    setBulkBusy(true);
    try {
      const res = await fetch(`/api/admin/inventory-batches/${batch.id}/items`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ item_ids: [...selected], ...body }) });
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Bulk update failed."); return; }
      const byId = new Map((data.items ?? []).map((r: { id: string }) => [r.id, r]));
      setItems((prev) => prev.map((i) => (byId.has(i.id) ? { ...i, ...(byId.get(i.id) as object) } : i)));
      showToast("ok", `Updated ${data.items?.length ?? 0} item${data.items?.length === 1 ? "" : "s"}.`);
      router.refresh();
    } finally {
      setBulkBusy(false);
    }
  }

  async function applyBulk(field: "item_expense_usd" | "allocation_method") {
    const ids = [...selected];
    if (ids.length === 0) return;
    const value = field === "item_expense_usd" ? bulkExpense : bulkMethod;
    if (value === "") { showToast("err", field === "item_expense_usd" ? "Enter an expense amount ($0 allowed)." : "Choose a method."); return; }
    const next = field === "item_expense_usd" ? Number(value) : value;
    if (field === "item_expense_usd" && (!Number.isFinite(next as number) || (next as number) < 0)) { showToast("err", "Expense must be zero or positive."); return; }
    const sel = items.filter((i) => selected.has(i.id));
    const differing = sel.filter((i) => (field === "item_expense_usd" ? Number(i.item_expense_usd) !== next : i.allocation_method !== next));
    if (differing.length === 0) { showToast("ok", "Nothing to change."); return; }
    const label = field === "item_expense_usd" ? `selling expense to ${fmtUSD(next as number)}` : `allocation method to ${ALLOC_LABELS[next as string] ?? next}`;
    if (!confirm(`Set ${label} on ${differing.length} item${differing.length === 1 ? "" : "s"}? This overwrites their current values.`)) return;
    setBulkBusy(true);
    try {
      const res = await fetch(`/api/admin/inventory-batches/${batch.id}/items`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ item_ids: differing.map((i) => i.id), [field]: next }),
      });
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Bulk update failed."); return; }
      const byId = new Map((data.items ?? []).map((r: { id: string }) => [r.id, r]));
      setItems((prev) => prev.map((i) => (byId.has(i.id) ? { ...i, ...(byId.get(i.id) as object) } : i)));
      showToast("ok", `Updated ${data.items?.length ?? 0} item${data.items?.length === 1 ? "" : "s"}.`);
      router.refresh();
    } finally {
      setBulkBusy(false);
    }
  }

  async function handleBulkAdd() {
    const rows = bulkCerts.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
      const [cert, ...rest] = l.split(/[,\t]/);
      return { certificate_id: cert.trim(), item_name: rest.join(",").trim() || undefined };
    });
    if (rows.length === 0) { showToast("err", "Enter at least one certificate number."); return; }
    const certs = rows.map((r) => r.certificate_id);
    const dupes = certs.filter((c, i) => certs.indexOf(c) !== i);
    const existing = new Set(items.map((i) => i.certificate_id));
    const already = certs.filter((c) => existing.has(c));
    if (dupes.length) { showToast("err", `Repeated certificate: ${[...new Set(dupes)].join(", ")}`); return; }
    if (already.length && !confirm(`${already.length} certificate number(s) already in this batch (${already.slice(0, 5).join(", ")}). Add anyway?`)) return;
    setBulkBusy(true);
    try {
      const res = await fetch(`/api/admin/inventory-batches/${batch.id}/items`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items: rows.map((r) => ({ ...r, client_row_id: crypto.randomUUID(), allocation_method: "proportional" })) }),
      });
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Bulk add failed — nothing was saved."); return; }
      setItems((prev) => [...prev, ...(data.items ?? [])]);
      setBulkCerts("");
      setShowBulkAdd(false);
      showToast("ok", `Added ${data.items?.length ?? 0} item${data.items?.length === 1 ? "" : "s"} (Proportional, ${fmtUSD(defaultItemExpenseUsd)} est. selling expense each).`);
      router.refresh();
    } finally {
      setBulkBusy(false);
    }
  }

  async function handleRemoveItem(itemId: string) {
    if (!confirm("Remove this item from the batch?")) return;
    const res = await fetch(`/api/admin/inventory-batches/${batch.id}/items/${itemId}`, { method: "DELETE" });
    if (!res.ok) { showToast("err", "Remove failed."); return; }
    setItems((prev) => prev.filter((i) => i.id !== itemId));
    showToast("ok", "Item removed.");
  }

  const setItem = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setItemForm((f) => ({ ...f, [k]: e.target.value }));
  const setEdit = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setEditForm((f) => ({ ...f, [k]: e.target.value }));

  const inputCls = "w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 placeholder-gray-400 focus:border-emerald-500 focus:outline-none focus:ring-1 focus:ring-emerald-500";
  const labelCls = "block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1";

  const allocatedTotal = items.reduce((s, i) => s + Number(i.assigned_inventory_cost_usd), 0);
  const unallocated = Number(batch.total_batch_cost_usd) - allocatedTotal;

  // Only count item expenses for sold items (shipping absorbed only when item ships)
  const totalItemExpenses = items
    .filter((i) => i.isSold)
    .reduce((s, i) => s + Number(i.item_expense_usd ?? 0), 0);
  const pendingItemExpenses = items
    .filter((i) => !i.isSold && Number(i.item_expense_usd) > 0)
    .reduce((s, i) => s + Number(i.item_expense_usd ?? 0), 0);

  // Financial summary
  const partnerIn  = Number(batch.partner_payment_usd ?? 0);
  const partnerOut = Number(batch.payment_to_partner_usd ?? 0);
  const totalCost  = Number(batch.total_batch_cost_usd);
  const grossProfit = revenue - totalCost - totalItemExpenses;
  const netProfit   = grossProfit + partnerIn - partnerOut;
  const soldPct     = totalCount > 0 ? Math.round((soldCount / totalCount) * 100) : 0;


  // Physical inventory is counted whether or not it's linked to a product.
  const purchasedCount = Math.max(batch.item_count ?? 0, items.length);
  const linkedCount = items.filter((i) => i.product_id).length;
  const unlinkedCount = items.length - linkedCount;
  const publishedCount = items.filter((i) => i.isPublished).length;
  const soldItemCount = items.filter((i) => i.isSold).length;
  const pctOf = (n: number) => (purchasedCount > 0 ? Math.round((n / purchasedCount) * 100) : 0);
  // $0 assigned on a batch that has cost = allocation pending, not free.
  const batchTotal = Number(batch.total_batch_cost_usd) || 0;
  const isCostPending = (i: BatchItem) => batchTotal > 0 && Number(i.assigned_inventory_cost_usd) === 0;
  const pendingItems = items.filter(isCostPending);
  const missingUnits = Math.max(0, (batch.item_count ?? 0) - items.length);
  const unallocatedCents = Math.max(0, Math.round(batchTotal * 100) - Math.round(items.reduce((s, i) => s + Number(i.assigned_inventory_cost_usd), 0) * 100));
  const pendingShares = pendingItems.length + missingUnits > 0 ? allocateCents(unallocatedCents, Array.from({ length: pendingItems.length + missingUnits }, () => 1)) : [];
  const pendingShareById = new Map(pendingItems.map((i, k) => [i.id, pendingShares[k] / 100]));
  const pendingSellingTotal = items.filter((i) => !i.isSold).reduce((s, i) => s + Number(i.item_expense_usd ?? 0), 0);
  const allSelected = items.length > 0 && items.every((i) => selected.has(i.id));
  const missingItemCount = batch.item_count && items.length < batch.item_count ? batch.item_count - items.length : 0;

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950">
      {toast && (
        <div className={`fixed bottom-4 right-4 z-50 px-4 py-3 rounded-lg shadow-lg text-sm font-medium ${toast.type === "ok" ? "bg-emerald-700 text-white" : "bg-red-600 text-white"}`}>
          {toast.msg}
        </div>
      )}

      <div className="mx-auto max-w-4xl px-4 sm:px-6 py-8">

        <InvestmentsNav title="Supplier Batch" />

        {/* Back */}
        <Link href="/inventory-batches" className="flex items-center gap-1.5 text-sm text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 mb-5 transition-colors">
          <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
          All Supplier Batches
        </Link>

        {/* Header */}
        <div className="flex items-start justify-between gap-3 mb-6">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">{batch.name}</h1>
              {batch.batch_code && <span className="font-mono text-sm text-gray-400 dark:text-gray-500">{batch.batch_code}</span>}
              <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${STATUS_COLORS[batch.status] ?? STATUS_COLORS.draft}`}>
                {STATUS_LABELS[batch.status] ?? batch.status}
              </span>
            </div>
            <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
              {batch.vendor && <span>{batch.vendor} · </span>}
              {batch.purchase_date && <span>Purchased {fmtDate(batch.purchase_date)} · </span>}
              {batch.received_date && <span>Received {fmtDate(batch.received_date)}</span>}
            </p>
          </div>
          <div className="flex gap-2 shrink-0">
            {!editing ? (
              <>
                <button onClick={startEdit} className="px-3 py-1.5 text-xs text-gray-600 dark:text-gray-400 border border-gray-200 dark:border-gray-700 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">Edit</button>
                <button onClick={handleDelete} disabled={deleting} className="px-3 py-1.5 text-xs text-red-500 border border-red-200 dark:border-red-900 rounded-lg hover:bg-red-50 dark:hover:bg-red-950 transition-colors disabled:opacity-50">Delete</button>
              </>
            ) : (
              <>
                <button onClick={() => setEditing(false)} className="px-3 py-1.5 text-xs text-gray-600 dark:text-gray-400 border border-gray-200 dark:border-gray-700 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">Cancel</button>
                <button onClick={handleSave} disabled={saving} className="px-4 py-1.5 text-xs bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg disabled:opacity-50 transition-colors">{saving ? "Saving…" : "Save"}</button>
              </>
            )}
          </div>
        </div>

        {/* Edit form */}
        {editing && (
          <div className="rounded-xl border border-emerald-200 dark:border-emerald-800 bg-white dark:bg-gray-900 px-5 py-5 mb-5 space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="col-span-2">
                <label className={labelCls}>Batch Name</label>
                <input value={editForm.name ?? ""} onChange={setEdit("name")} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>Batch Code</label>
                <input value={editForm.batch_code ?? ""} onChange={setEdit("batch_code")} placeholder="e.g. VN-2026-05" className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>Vendor</label>
                <input value={editForm.vendor ?? ""} onChange={setEdit("vendor")} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>Status</label>
                <select value={editForm.status ?? "draft"} onChange={setEdit("status")} className={inputCls}>
                  <option value="draft">Draft</option>
                  <option value="in_transit">In Transit</option>
                  <option value="received">Received</option>
                  <option value="closed">Closed</option>
                </select>
              </div>
              <div />
              <div>
                <label className={labelCls}>Purchase Date</label>
                <input type="date" value={editForm.purchase_date ?? ""} onChange={setEdit("purchase_date")} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>Received Date</label>
                <input type="date" value={editForm.received_date ?? ""} onChange={setEdit("received_date")} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>Item Count <span className="text-gray-400 font-normal">(for avg cost only)</span></label>
                <input type="number" min="1" step="1" value={editForm.item_count ?? ""} onChange={setEdit("item_count")} placeholder="e.g. 24" className={inputCls} />
              </div>
            </div>

            {/* Cost breakdown */}
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-gray-400 dark:text-gray-500 mb-3">Cost Breakdown</p>
              <div className="grid grid-cols-2 gap-3">
                {COST_FIELDS.map(({ key, label }) => (
                  <div key={String(key)}>
                    <label className={labelCls}>{label}</label>
                    <div className="relative">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-400">$</span>
                      <input type="number" min="0" step="0.01" value={editForm[key as string] ?? "0"} onChange={setEdit(key as string)} className={`${inputCls} pl-7`} />
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Partner payments */}
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-gray-400 dark:text-gray-500 mb-3">Partner Payments</p>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={labelCls}>Partner Payment Received <span className="text-emerald-500">(+income)</span></label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-400">$</span>
                    <input type="number" min="0" step="0.01" value={editForm.partner_payment_usd ?? "0"} onChange={setEdit("partner_payment_usd")} className={`${inputCls} pl-7`} />
                  </div>
                </div>
                <div>
                  <label className={labelCls}>Payment Back to Partner <span className="text-red-400">(−expense)</span></label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-400">$</span>
                    <input type="number" min="0" step="0.01" value={editForm.payment_to_partner_usd ?? "0"} onChange={setEdit("payment_to_partner_usd")} className={`${inputCls} pl-7`} />
                  </div>
                </div>
              </div>
            </div>

            <div>
              <label className={labelCls}>Notes</label>
              <textarea value={editForm.notes ?? ""} onChange={setEdit("notes")} rows={2} className={`${inputCls} resize-none`} />
            </div>
          </div>
        )}

        {/* Cost summary cards */}
        <div className={`grid gap-3 mb-5 ${batch.item_count ? "grid-cols-2 sm:grid-cols-4" : "grid-cols-2 sm:grid-cols-3"}`}>
          <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-4 py-3">
            <p className="text-xs uppercase tracking-widest text-gray-400 mb-1">Total Batch Cost</p>
            <p className="text-lg font-bold text-gray-900 dark:text-gray-100">{fmtUSD(batch.total_batch_cost_usd)}</p>
          </div>
          <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-4 py-3">
            <p className="text-xs uppercase tracking-widest text-gray-400 mb-1">Allocated</p>
            <p className="text-lg font-bold text-emerald-600 dark:text-emerald-400">{fmtUSD(allocatedTotal)}</p>
          </div>
          <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-4 py-3">
            <p className="text-xs uppercase tracking-widest text-gray-400 mb-1">Unallocated</p>
            <p className={`text-lg font-bold ${unallocated > 0.01 ? "text-amber-500 dark:text-amber-400" : "text-gray-400"}`}>{fmtUSD(unallocated)}</p>
          </div>
          {batch.item_count ? (
            <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-4 py-3">
              <p className="text-xs uppercase tracking-widest text-gray-400 mb-1">Avg Cost / Item</p>
              <p className="text-lg font-bold text-gray-900 dark:text-gray-100">
                {fmtUSD(Number(batch.total_batch_cost_usd) / batch.item_count)}
              </p>
              <p className="text-[10px] text-gray-400 mt-0.5">{batch.item_count} items</p>
            </div>
          ) : null}
        </div>

        {/* Cost breakdown */}
        <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-5 py-4 mb-5">
          <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300 mb-3">Cost Breakdown</h2>
          <div className="space-y-1.5">
            {COST_FIELDS.map(({ key, label }) => {
              const val = Number(batch[key]);
              if (!val) return null;
              return (
                <div key={String(key)} className="flex justify-between text-sm">
                  <span className="text-gray-500 dark:text-gray-400">{label}</span>
                  <span className="font-medium text-gray-800 dark:text-gray-200">{fmtUSD(val)}</span>
                </div>
              );
            })}
          </div>
          {batch.notes && <p className="mt-3 text-xs text-gray-400 italic">{batch.notes}</p>}
        </div>

        {/* Financial Summary */}
        <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-5 py-4 mb-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300">Financial Summary</h2>
            {totalCount > 0 && (
              <div className="flex items-center gap-2">
                <div className="h-1.5 w-24 rounded-full bg-gray-100 dark:bg-gray-800 overflow-hidden">
                  <div className="h-full rounded-full bg-emerald-500" style={{ width: `${soldPct}%` }} />
                </div>
                <span className="text-xs text-gray-500 dark:text-gray-400 tabular-nums">
                  {soldPct}% sold ({soldCount}/{totalCount})
                </span>
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <div className="flex justify-between text-sm">
              <span className="text-gray-500 dark:text-gray-400" title="Merchandise actually collected: after coupons, welcome and campaign discounts, and refunds. Excludes tax and shipping.">Revenue from Sales <span className="text-xs text-gray-400">(after discounts)</span></span>
              <span className="font-medium text-emerald-700 dark:text-emerald-400">{fmtUSD(sales?.merchandiseUsd ?? revenue)}</span>
            </div>
            {sales && Math.abs(sales.feeAdjustmentUsd) >= 0.005 && (
              <div className="flex justify-between text-sm">
                <span className="text-gray-500 dark:text-gray-400" title="Actual Stripe / Affirm / Klarna processing fees, less any fees the customer paid.">Processing Fees</span>
                <span className="font-medium text-gray-800 dark:text-gray-200">{sales.feeAdjustmentUsd < 0 ? "−" : "+"} {fmtUSD(Math.abs(sales.feeAdjustmentUsd))}</span>
              </div>
            )}
            <div className="flex justify-between text-sm">
              <span className="text-gray-500 dark:text-gray-400">Total Batch Cost</span>
              <span className="font-medium text-gray-800 dark:text-gray-200">− {fmtUSD(totalCost)}</span>
            </div>
            {totalItemExpenses > 0 && (
              <div className="flex justify-between text-sm">
                <span className="text-gray-500 dark:text-gray-400">Item Expenses (sold items)</span>
                <span className="font-medium text-gray-800 dark:text-gray-200">− {fmtUSD(totalItemExpenses)}</span>
              </div>
            )}
            {pendingItemExpenses > 0 && (
              <div className="flex justify-between text-xs text-gray-400 dark:text-gray-500">
                <span>Pending est. selling expenses (unsold items)</span>
                <span>− {fmtUSD(pendingItemExpenses)}</span>
              </div>
            )}
            <div className="flex justify-between text-sm border-t border-gray-100 dark:border-gray-800 pt-1.5 mt-1.5">
              <span className="text-gray-600 dark:text-gray-300 font-medium" title="Net sales proceeds (after discounts and processing fees) minus the ENTIRE batch cost (sold and unsold items). This is a capital-recovery view, not profit on what has sold. See Capital Recovery & Realized Profitability below.">Revenue vs. Total Batch Cost</span>
              <span className={`font-semibold ${grossProfit >= 0 ? "text-emerald-600 dark:text-emerald-400" : "text-red-500"}`}>{fmtUSD(grossProfit)}</span>
            </div>

            {(partnerIn > 0 || partnerOut > 0) && (
              <>
                <div className="border-t border-dashed border-gray-100 dark:border-gray-800 pt-1.5 mt-1" />
                {partnerIn > 0 && (
                  <div className="flex justify-between text-sm">
                    <span className="text-gray-500 dark:text-gray-400">Partner Payment Received</span>
                    <span className="font-medium text-emerald-700 dark:text-emerald-400">+ {fmtUSD(partnerIn)}</span>
                  </div>
                )}
                {partnerOut > 0 && (
                  <div className="flex justify-between text-sm">
                    <span className="text-gray-500 dark:text-gray-400">Payment Back to Partner</span>
                    <span className="font-medium text-red-500 dark:text-red-400">− {fmtUSD(partnerOut)}</span>
                  </div>
                )}
                <div className="flex justify-between text-sm border-t border-gray-100 dark:border-gray-800 pt-1.5 mt-1.5">
                  <span className="text-gray-600 dark:text-gray-300 font-medium">Net after Partner Payments</span>
                  <span className={`font-semibold ${netProfit >= 0 ? "text-emerald-600 dark:text-emerald-400" : "text-red-500"}`}>{fmtUSD(netProfit)}</span>
                </div>
              </>
            )}
          </div>
        </div>

        {performance && (
          <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-5 py-4 mb-5 space-y-4">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300">Capital Recovery &amp; Realized Profitability</h2>
              <IncompleteNote show={performance.inv.incomplete} />
            </div>
            <LifecycleTimeline milestones={investmentMilestones(performance.inv)} />
            <RecoveryKpis r={performance.inv.recovery} />
            <RecoveryTimeline r={performance.inv.recovery} purchaseDate={batch.purchase_date} />
            <ListingKpis inv={performance.inv} />
            <KpiGrid cols={4}>
              <Kpi label="Realized Merchandise" value={fmtCents(performance.inv.realizedMerchandiseCents)} sub="actual · after discounts & refunds, ex. tax" />
              <Kpi label="Adjusted Merchandise" value={fmtCents(performance.inv.adjustedMerchandiseCents)} sub={`excl. ${fmtCents(performance.inv.realizedBufferCents)} embedded buffer · ${fmtPct(performance.inv.adjustedInvestmentRecoveryPct, 0)} adjusted recovery`} title="Management metric, not accounting revenue or a financial return: actual merchandise revenue attributable to preserved base selling prices, ÷ batch investment for adjusted recovery. Works before item costs are allocated." />
              <Kpi label="Realized COGS" value={fmtCents(performance.inv.realizedCogsCents)} sub={performance.inv.cogsUnderstated ? "understated: allocate the batch cost to items" : "assigned cost of sold items"} tone={performance.inv.cogsUnderstated ? "warn" : null} />
              <Kpi label="Realized Gross Profit" value={fmtCents(performance.inv.realizedGrossProfitCents)} sub={`${fmtPct(performance.inv.realizedGrossMarginPct)} margin`} tone={performance.inv.realizedGrossProfitCents >= 0 ? "good" : "bad"} />
              <Kpi label="Realized Contribution" value={fmtCents(performance.inv.realizedContributionCents)} sub="net proceeds − COGS − item expenses" tone={performance.inv.realizedContributionCents >= 0 ? "good" : "bad"} />
              <Kpi label="Capital Held" value={fmtCents(performance.inv.heldCapitalCents)} sub={performance.inv.heldCapitalCents !== performance.inv.remainingCostCents ? `${fmtCents(performance.inv.remainingCostCents)} allocated + ${fmtCents(performance.inv.heldCapitalCents - performance.inv.remainingCostCents)} unallocated` : "unsold items"} />
              <Kpi label="Unallocated Cost" value={fmtCents(performance.inv.unallocatedCents)} tone={Math.abs(performance.inv.unallocatedCents) > 100 ? "warn" : null} sub={`avg ${fmtCents(performance.inv.avgAcquisitionCostCents)} / item · ${performance.inv.itemsCostPending} pending`} />
              <Kpi label="Projected Retail" value={fmtCents(performance.inv.projectedRetailCents)} sub="projected" />
              <Kpi label="Projected Contribution" value={fmtCents(performance.inv.projectedContributionCents)} sub="projected" />
            </KpiGrid>
            <p className="text-xs text-gray-500 dark:text-gray-400 tabular-nums">
              Cost reconciliation: {fmtCents(performance.reconciliation.investmentCents)} = sold {fmtCents(performance.reconciliation.soldCents)} + held {fmtCents(performance.reconciliation.heldCents)} + written off {fmtCents(performance.reconciliation.disposedCents)} + unallocated {fmtCents(performance.reconciliation.unallocatedCents)}
              {performance.reconciliation.differenceCents === 0 ? " ✓" : ` · difference ${fmtCents(performance.reconciliation.differenceCents)}`}
              . Partner payments are shown above and never count as sales proceeds.
            </p>
          </div>
        )}

        {performance && (
          <div className="mb-5">
            <AiAnalystPanel kind="investment" scope={`batch:${batch.id}`} title="AI Batch Analysis" enabled={ai.enabled} disabledReason={ai.reason} />
          </div>
        )}

        {/* Missing items banner */}
        {missingItemCount > 0 && (
          <div className="rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 px-4 py-3 mb-5 flex items-start gap-3">
            <svg className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
            <p className="text-sm text-amber-700 dark:text-amber-400">
              <span className="font-semibold">{missingItemCount} item{missingItemCount === 1 ? "" : "s"} not yet recorded</span>
              {" "}— the batch was set to {batch.item_count} items but only {items.length} {items.length === 1 ? "has" : "have"} been entered.
            </p>
          </div>
        )}

        <AllocationPanel batchId={batch.id} onChanged={() => window.location.reload()} />

        {/* Batch items */}
        <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 overflow-hidden">
          <div className="px-5 py-3 border-b border-gray-100 dark:border-gray-800 flex items-center justify-between gap-3 flex-wrap">
            <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300">
              Inventory in Batch ({items.length})
            </h2>
            <div className="flex items-center gap-3 flex-wrap">
              <button onClick={() => { setShowBulkAdd((v) => !v); setShowAddItem(false); }} className="text-xs text-emerald-600 dark:text-emerald-400 hover:underline">+ Add several</button>
              <button onClick={() => { setShowAddItem(true); setShowBulkAdd(false); setSearchQuery(""); setItemForm(blankItemForm()); }} className="text-xs text-emerald-600 dark:text-emerald-400 hover:underline">+ Add item</button>
            </div>
          </div>

          {/* Physical inventory counts — independent of product links */}
          <div className="px-5 py-3 border-b border-gray-100 dark:border-gray-800 space-y-2">
            <div className="grid grid-cols-3 sm:grid-cols-6 gap-2 text-center">
              {[
                ["Purchased", purchasedCount, null],
                ["Linked", linkedCount, `${pctOf(linkedCount)}% linked`],
                ["Unlinked", unlinkedCount, null],
                ["Published", publishedCount, `${pctOf(publishedCount)}% listed`],
                ["Sold", soldItemCount, `${pctOf(soldItemCount)}% sell-through`],
                ["Pending sell. exp.", fmtUSD(pendingSellingTotal), "est., unsold items"],
              ].map(([label, value, sub]) => (
                <div key={label as string}>
                  <p className="text-[10px] uppercase tracking-wide text-gray-400">{label}</p>
                  <p className="text-sm font-semibold text-gray-900 dark:text-gray-100 tabular-nums">{value}</p>
                  {sub && <p className="text-[10px] text-gray-400">{sub}</p>}
                </div>
              ))}
            </div>
            {unlinkedCount > 0 && (
              <p className="rounded-lg border border-violet-200 dark:border-violet-900 bg-violet-50 dark:bg-violet-950/30 px-3 py-2 text-xs text-violet-700 dark:text-violet-300">
                ⚠ {unlinkedCount} inventory item{unlinkedCount === 1 ? "" : "s"} not yet linked to a product. They still count as owned inventory. Use <strong>Link product</strong> on each row when the listing exists.
              </p>
            )}
            {pendingItems.length > 0 && (
              <p className="rounded-lg border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/30 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
                Acquisition cost allocation pending for {pendingItems.length} item{pendingItems.length === 1 ? "" : "s"}: {fmtUSD(unallocatedCents / 100)} unallocated (about {fmtUSD(unallocatedCents / 100 / Math.max(1, pendingItems.length + missingUnits))} per item on average). Items need a linked product price or a planned retail price before Proportional allocation can run. $0 here means &ldquo;not allocated yet&rdquo;, not free.
              </p>
            )}
          </div>

          {/* Bulk add by certificate */}
          {showBulkAdd && (
            <div className="px-5 py-4 border-b border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-900/60 space-y-2">
              <label className={labelCls}>One item per line: certificate number, then an optional description</label>
              <textarea value={bulkCerts} onChange={(e) => setBulkCerts(e.target.value)} rows={6} className={`${inputCls} font-mono text-xs`} placeholder={"9435, Lavender bangle 56mm\n9436\n9437, Icy pendant"} />
              <p className="text-xs text-gray-400">Each item is created with <strong>Proportional</strong> allocation and a {fmtUSD(defaultItemExpenseUsd)} estimated selling expense (shipping + packaging). Edit any item afterwards. Saving is all-or-nothing.</p>
              <div className="flex gap-3">
                <button type="button" onClick={() => setShowBulkAdd(false)} className="text-xs text-gray-500 dark:text-gray-400 hover:text-gray-700">Cancel</button>
                <button type="button" disabled={bulkBusy} onClick={handleBulkAdd} className="text-xs text-emerald-700 dark:text-emerald-400 hover:underline disabled:opacity-50">{bulkBusy ? "Adding…" : `Add ${bulkCerts.split("\n").filter((l) => l.trim()).length || ""} items`}</button>
              </div>
            </div>
          )}

          {/* Bulk actions on selected rows */}
          {items.length > 0 && (
            <div className="px-5 py-2 border-b border-gray-100 dark:border-gray-800 flex flex-wrap items-center gap-2 text-xs">
              <label className="flex items-center gap-1.5 text-gray-500 dark:text-gray-400">
                <input type="checkbox" checked={allSelected} onChange={() => setSelected(allSelected ? new Set() : new Set(items.map((i) => i.id)))} />
                Select all
              </label>
              {selected.size > 0 && (
                <>
                  <span className="text-gray-400">{selected.size} selected ·</span>
                  <span className="text-gray-500">Selling exp. $</span>
                  <input type="number" min="0" step="0.01" value={bulkExpense} onChange={(e) => setBulkExpense(e.target.value)} placeholder={defaultExpense} className="w-20 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-1.5 py-0.5" />
                  <button disabled={bulkBusy} onClick={() => applyBulk("item_expense_usd")} className="text-emerald-600 dark:text-emerald-400 hover:underline disabled:opacity-50">Apply</button>
                  <span className="text-gray-300">|</span>
                  <select value={bulkMethod} onChange={(e) => setBulkMethod(e.target.value)} className="rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-1.5 py-0.5">
                    <option value="">Allocation method…</option>
                    {Object.entries(ALLOC_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select>
                  <button disabled={bulkBusy} onClick={() => applyBulk("allocation_method")} className="text-emerald-600 dark:text-emerald-400 hover:underline disabled:opacity-50">Apply</button>
                  <span className="text-gray-300">|</span>
                  <span className="text-gray-500">Planned retail $</span>
                  <input type="number" min="0" step="1" value={bulkRetail} onChange={(e) => setBulkRetail(e.target.value)} placeholder="e.g. 450" className="w-20 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-1.5 py-0.5" />
                  <button disabled={bulkBusy || !bulkRetail} onClick={() => bulkSet({ planned_retail_price_usd: Number(bulkRetail) }, `Set planned retail price to $${bulkRetail}`)} className="text-emerald-600 dark:text-emerald-400 hover:underline disabled:opacity-50">Apply</button>
                  <span className="text-gray-300">|</span>
                  <span className="text-gray-500">Ref. price $</span>
                  <input type="number" min="0" step="1" value={bulkRef} onChange={(e) => setBulkRef(e.target.value)} placeholder="e.g. 400" className="w-20 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-1.5 py-0.5" />
                  <button disabled={bulkBusy || !bulkRef} onClick={() => bulkSet({ allocation_reference_price_usd: Number(bulkRef) }, `Set allocation reference price to $${bulkRef}`)} className="text-emerald-600 dark:text-emerald-400 hover:underline disabled:opacity-50">Apply</button>
                  <span className="text-gray-300">|</span>
                  <button disabled={bulkBusy} onClick={() => bulkSet({ allocation_locked: true }, "Lock costs")} className="text-emerald-600 dark:text-emerald-400 hover:underline disabled:opacity-50">Lock</button>
                  <button disabled={bulkBusy} onClick={() => bulkSet({ allocation_locked: false }, "Unlock costs")} className="text-emerald-600 dark:text-emerald-400 hover:underline disabled:opacity-50">Unlock</button>
                  <button onClick={() => setSelected(new Set())} className="text-gray-400 hover:text-gray-600 ml-1">Clear</button>
                </>
              )}
            </div>
          )}

          {/* Add item form */}
          {showAddItem && (
            <form onSubmit={handleAddItem} className="px-5 py-4 border-b border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-900/60 space-y-3">
              <div className="grid grid-cols-2 gap-3">

                {/* Product search */}
                <div className="col-span-2">
                  <label className={labelCls}>Product <span className="font-normal text-gray-400">(optional; link later if the listing doesn&apos;t exist yet)</span></label>
                  <div className="relative" ref={searchWrapperRef}>
                    <input
                      value={searchQuery}
                      onChange={(e) => handleProductSearch(e.target.value)}
                      onFocus={() => searchQuery && setSearchOpen(true)}
                      placeholder="Type product name or SKU…"
                      autoComplete="off"
                      className={inputCls}
                    />
                    {/* Clear button */}
                    {itemForm.product_id && (
                      <button
                        type="button"
                        onClick={clearProductSelection}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-300 hover:text-gray-500 dark:hover:text-gray-300"
                        aria-label="Clear"
                      >
                        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                      </button>
                    )}
                    {/* Dropdown */}
                    {searchOpen && (searchResults.length > 0 || searching) && (
                      <div className="absolute z-20 mt-1 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 shadow-lg overflow-hidden">
                        {searching && (
                          <div className="px-3 py-2 text-xs text-gray-400">Searching…</div>
                        )}
                        {searchResults.map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => selectProduct(p)}
                            className="w-full text-left px-3 py-2.5 hover:bg-gray-50 dark:hover:bg-gray-800 flex items-center gap-2.5 transition-colors"
                          >
                            <span className="min-w-0 flex-1">
                              <span className="block text-sm text-gray-900 dark:text-gray-100 truncate">{p.name}</span>
                              <span className="block text-xs text-gray-400 font-mono">{p.sku ?? p.public_id}</span>
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                <div>
                  <label className={labelCls}>Certificate ID <span className="text-red-400">*</span></label>
                  <input required value={itemForm.certificate_id} onChange={setItem("certificate_id")} placeholder="e.g. NGTC 2026-0123456" className={inputCls} />
                </div>
                <div>
                  <label className={labelCls}>Description <span className="font-normal text-gray-400">(internal)</span></label>
                  <input value={itemForm.item_name} onChange={setItem("item_name")} placeholder="e.g. Lavender bangle 56mm" className={inputCls} />
                </div>

                <div>
                  <label className={labelCls}>Assigned Cost</label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-400">$</span>
                    <input required={itemForm.allocation_method === "manual"} disabled={itemForm.allocation_method === "proportional"} type="number" min="0" step="0.01" value={itemForm.assigned_inventory_cost_usd} onChange={setItem("assigned_inventory_cost_usd")} placeholder="0.00" className={`${inputCls} pl-7`} />
                  </div>
                </div>
                <div>
                  <label className={labelCls}>Allocation Method</label>
                  <select value={itemForm.allocation_method} onChange={setItem("allocation_method")} className={inputCls}>
                    <option value="proportional">Proportional</option>
                    <option value="manual">Manual</option>
                    <option value="equal">Equal</option>
                    <option value="legacy">Legacy</option>
                  </select>
                </div>
                <div>
                  <label className={labelCls}>Planned Retail <span className="text-gray-400 font-normal">(internal; used for allocation if unlisted)</span></label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-400">$</span>
                    <input type="number" min="0" step="0.01" value={itemForm.planned_retail_price_usd} onChange={setItem("planned_retail_price_usd")} placeholder="optional" className={`${inputCls} pl-7`} />
                  </div>
                </div>
                <div>
                  <label className={labelCls}>Selling Expense <span className="text-gray-400 font-normal">(est. shipping + packaging when sold)</span></label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-400">$</span>
                    <input type="number" min="0" step="0.01" value={itemForm.item_expense_usd} onChange={setItem("item_expense_usd")} placeholder={defaultExpense} className={`${inputCls} pl-7`} />
                  </div>
                </div>
                <div className="col-span-2">
                  <label className={labelCls}>Notes</label>
                  <input value={itemForm.notes} onChange={setItem("notes")} placeholder="Optional" className={inputCls} />
                </div>
              </div>
              <div className="flex gap-3">
                <button type="button" onClick={() => { setShowAddItem(false); setSearchQuery(""); }} className="text-xs text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200">Cancel</button>
                <button type="submit" disabled={savingItem} className="text-xs text-emerald-700 dark:text-emerald-400 hover:underline disabled:opacity-50">{savingItem ? "Adding…" : "Add"}</button>
              </div>
            </form>
          )}

          {items.length === 0 ? (
            <div className="px-5 py-8 text-center text-sm text-gray-400 dark:text-gray-500">
              No inventory items recorded in this batch yet.
            </div>
          ) : (
            <div className="divide-y divide-gray-50 dark:divide-gray-800">
              {sortByCertificate(items).map((item) => (
                <div key={item.id} className="flex flex-wrap sm:flex-nowrap items-start sm:items-center gap-x-2.5 sm:gap-x-3 gap-y-1.5 sm:gap-y-2 px-3 sm:px-5 py-2.5 sm:py-3">
                  <input type="checkbox" aria-label="Select item" checked={selected.has(item.id)} onChange={() => toggleSelected(item.id)} className="order-0 mt-1 sm:mt-0 shrink-0" />
                  {(() => {
                    const thumb = item.productImageUrl ? (
                      <Image src={item.productImageUrl} alt={item.productName ?? ""} width={40} height={40} className="w-8 h-8 sm:w-10 sm:h-10 rounded-lg object-cover" unoptimized />
                    ) : (
                      <div className="w-8 h-8 sm:w-10 sm:h-10 rounded-lg bg-gray-100 dark:bg-gray-800" />
                    );
                    return item.productSlug && item.productPublicId ? (
                      <a
                        href={`/products/${productSlug({ slug: item.productSlug, public_id: item.productPublicId })}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        title="Open product listing in new tab"
                        className="order-1 shrink-0 rounded-lg hover:ring-2 hover:ring-emerald-500 transition-shadow"
                      >
                        {thumb}
                      </a>
                    ) : (
                      <div className="order-1 shrink-0">{thumb}</div>
                    );
                  })()}
                  <div className="order-2 min-w-0 flex-1">
                    <p className="text-xs sm:text-sm font-medium leading-snug text-gray-900 dark:text-gray-100 line-clamp-2 sm:line-clamp-none sm:truncate">
                      {item.productName ?? item.item_name ?? <span className="text-gray-500 dark:text-gray-400">Unlinked inventory item</span>}
                      {!item.product_id && (
                        <>
                          <span className="ml-2 inline-block rounded-full border border-violet-200 dark:border-violet-900 bg-violet-50 dark:bg-violet-950/40 px-1.5 py-px text-[10px] font-medium text-violet-700 dark:text-violet-300 align-middle">Unlinked</span>
                          <button onClick={() => openEdit(item)} className="ml-2 text-[11px] text-emerald-600 dark:text-emerald-400 hover:underline align-middle">Link product</button>
                        </>
                      )}
                      {item.allocation_locked && <span className="ml-2 inline-block rounded-full border border-violet-200 dark:border-violet-900 px-1.5 py-px text-[10px] text-violet-600 dark:text-violet-300 align-middle" title="Cost locked: recalculations won't change it">Cost locked</span>}
                      {item.is_placeholder && <span className="ml-2 inline-block rounded-full border border-amber-200 dark:border-amber-900 px-1.5 py-px text-[10px] text-amber-600 dark:text-amber-400 align-middle" title="Created for a purchased piece not yet recorded. Add its certificate and description.">Placeholder</span>}
                      {item.product_id && !item.isPublished && (
                        <span className="ml-2 inline-block rounded-full border border-gray-200 dark:border-gray-700 px-1.5 py-px text-[10px] text-gray-500 align-middle" title="Linked to a product that has never been published">Draft, not published</span>
                      )}
                    </p>
                    {!item.product_id && item.certificate_id && (
                      <p className="text-xs font-mono font-semibold text-gray-700 dark:text-gray-300">Cert {item.certificate_id}</p>
                    )}
                    <p className="text-[11px] sm:text-xs text-gray-400 dark:text-gray-500">
                      {(item.productSku ?? item.productPublicId) && <span className="font-mono mr-1.5">{item.productSku ?? item.productPublicId}</span>}
                      {ALLOC_LABELS[item.allocation_method] ?? item.allocation_method}
                      {item.notes && ` · ${item.notes}`}
                    </p>
                    {editingCertId === item.id ? (
                      <div className="flex items-center gap-1 mt-0.5">
                        <span className="text-xs text-gray-400">Cert:</span>
                        <input
                          autoFocus
                          value={certDraft}
                          onChange={(e) => setCertDraft(e.target.value)}
                          onKeyDown={(e) => { if (e.key === "Enter") handleSaveCert(item); if (e.key === "Escape") setEditingCertId(null); }}
                          className="min-w-0 flex-1 sm:flex-none sm:w-40 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-1.5 py-0.5 text-xs font-mono text-gray-900 dark:text-gray-100 focus:outline-none focus:border-emerald-500"
                        />
                        <button onClick={() => handleSaveCert(item)} className="text-xs text-emerald-600 dark:text-emerald-400 hover:underline">Save</button>
                        <button onClick={() => setEditingCertId(null)} className="text-xs text-gray-400 hover:text-gray-600">✕</button>
                      </div>
                    ) : (
                      <button
                        onClick={() => { setEditingCertId(item.id); setCertDraft(item.certificate_id ?? ""); }}
                        className={`text-[11px] sm:text-xs text-left mt-0.5 ${item.certificate_id ? "text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200" : "text-amber-500 dark:text-amber-400 hover:underline"}`}
                        title="Edit certificate ID"
                      >
                        {item.certificate_id ? <>Cert: <span className="font-mono">{item.certificate_id}</span></> : <>⚠ <span className="sm:hidden">No cert ID</span><span className="hidden sm:inline">Missing certificate ID</span></>}
                      </button>
                    )}
                  </div>
                  <div className="order-4 sm:order-3 w-full sm:w-auto flex items-start justify-between sm:justify-end gap-3 pl-[42px] sm:pl-0 sm:shrink-0">
                    <div className="flex flex-col items-start sm:items-end sm:w-20">
                      {!item.product_id ? (
                        <>
                          <p className="text-xs sm:text-sm font-semibold text-gray-500 dark:text-gray-400">{fmtUSD(item.planned_retail_price_usd ?? null)}</p>
                          <p className="text-[10px] text-gray-400">{item.planned_retail_price_usd != null ? "planned" : "no price yet"}</p>
                        </>
                      ) : item.isSold && item.soldNetProceedsUsd != null ? (
                        <>
                          <p
                            className="text-xs sm:text-sm font-semibold text-emerald-600 dark:text-emerald-400"
                            title={`Collected ${fmtUSD(item.soldMerchandiseUsd ?? 0)} after discounts${Math.abs(item.soldFeeAdjustmentUsd ?? 0) >= 0.005 ? `, ${(item.soldFeeAdjustmentUsd ?? 0) < 0 ? "−" : "+"}${fmtUSD(Math.abs(item.soldFeeAdjustmentUsd ?? 0))} processing fees` : ""}. Listed at ${fmtUSD(item.salePriceUsd ?? item.listPriceUsd)}.`}
                          >
                            {fmtUSD(item.soldNetProceedsUsd)}
                          </p>
                          {(item.salePriceUsd ?? item.listPriceUsd) != null && Math.abs((item.salePriceUsd ?? item.listPriceUsd)! - item.soldNetProceedsUsd) >= 0.005 && (
                            <p className="text-[11px] text-gray-400 line-through">{fmtUSD(item.salePriceUsd ?? item.listPriceUsd)}</p>
                          )}
                        </>
                      ) : item.salePriceUsd != null ? (
                        <>
                          <p className="text-xs sm:text-sm font-semibold text-emerald-600 dark:text-emerald-400">{fmtUSD(item.salePriceUsd)}</p>
                          {item.listPriceUsd != null && (
                            <p className="text-[11px] text-gray-400 line-through">{fmtUSD(item.listPriceUsd)}</p>
                          )}
                        </>
                      ) : (
                        <p className="text-xs sm:text-sm font-semibold text-gray-700 dark:text-gray-300">{fmtUSD(item.listPriceUsd)}</p>
                      )}
                      {item.product_id && <p className="text-[10px] text-gray-400 dark:text-gray-500">{item.isSold && item.soldNetProceedsUsd != null ? "net sold" : item.salePriceUsd != null ? "sale price" : "list price"}</p>}
                    </div>
                    <div className="flex flex-col items-end gap-0.5 shrink-0">
                      {isCostPending(item) ? (
                        <p className="text-xs font-medium text-amber-600 dark:text-amber-400 text-right" title="No acquisition cost allocated yet. This is not a $0 item. The estimate is an equal share of the batch's unallocated cost, shown for reference only.">
                          Allocation pending
                          <span className="block text-[10px] font-normal text-gray-400">≈ {fmtUSD(pendingShareById.get(item.id) ?? 0)} est. share</span>
                        </p>
                      ) : (
                        <p className="font-semibold text-gray-800 dark:text-gray-200 text-xs sm:text-sm" title="Assigned inventory cost">{fmtUSD(item.assigned_inventory_cost_usd)}</p>
                      )}
                      {/* Inline expense editor */}
                      {editingExpenseId === item.id ? (
                        <div className="flex items-center gap-1">
                          <span className="text-xs text-gray-400">−$</span>
                          <input
                            autoFocus
                            type="number" min="0" step="0.01"
                            value={expenseDraft}
                            onChange={(e) => setExpenseDraft(e.target.value)}
                            onKeyDown={(e) => { if (e.key === "Enter") handleSaveExpense(item); if (e.key === "Escape") setEditingExpenseId(null); }}
                            className="w-20 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-1.5 py-0.5 text-xs text-gray-900 dark:text-gray-100 focus:outline-none focus:border-emerald-500"
                          />
                          <button onClick={() => handleSaveExpense(item)} className="text-xs text-emerald-600 dark:text-emerald-400 hover:underline">Save</button>
                          <button onClick={() => setEditingExpenseId(null)} className="text-xs text-gray-400 hover:text-gray-600">✕</button>
                        </div>
                      ) : (
                        <button
                          onClick={() => { setEditingExpenseId(item.id); setExpenseDraft(String(item.item_expense_usd ?? 0)); }}
                          className={`text-xs ${
                            Number(item.item_expense_usd) > 0
                              ? item.isSold
                                ? "text-amber-500 dark:text-amber-400"
                                : "text-gray-400 dark:text-gray-500"
                              : "text-gray-300 dark:text-gray-600 hover:text-gray-500 dark:hover:text-gray-400"
                          }`}
                          title={!item.isSold ? "Estimated selling expense: counted in projected profit now, deducted only when sold" : "Selling expense (estimate) deducted from this sale's contribution"}
                        >
                          {`−${fmtUSD(item.item_expense_usd)} est. sell. exp.${!item.isSold ? " (pending)" : ""}`}
                        </button>
                      )}
                    </div>
                  </div>
                  {item.product_id && (
                    <Link
                      href={`/edit/${item.product_id}`}
                      prefetch={false}
                      className="order-3 sm:order-4 text-xs text-gray-500 dark:text-gray-400 hover:text-emerald-600 shrink-0 ml-1 mt-0.5 sm:mt-0 whitespace-nowrap"
                      title="Edit the product listing (price, photos, description)"
                    >
                      Edit listing
                    </Link>
                  )}
                  <button onClick={() => openEdit(item)} className="order-3 sm:order-4 text-xs text-gray-500 dark:text-gray-400 hover:text-emerald-600 shrink-0 ml-1 mt-0.5 sm:mt-0" title="Edit this inventory item (cost, expense, certificate, linked product)">Edit</button>
                  <button onClick={() => handleRemoveItem(item.id)} className="order-3 sm:order-4 text-xs text-gray-300 dark:text-gray-600 hover:text-red-400 dark:hover:text-red-400 shrink-0 ml-1 mt-0.5 sm:mt-0" title="Remove from batch">✕</button>
                </div>
              ))}
            </div>
          )}
        </div>

      </div>

      {editItem && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50" onClick={() => setEditItem(null)}>
          <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="px-5 py-4 border-b border-gray-100 dark:border-gray-800 flex items-center justify-between">
              <div>
                <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">Edit inventory item</h2>
                <p className="text-xs text-gray-400 font-mono">{editItem.inventory_code ?? editItem.id.slice(0, 8)}{editItem.certificate_id ? ` · Cert ${editItem.certificate_id}` : ""}</p>
              </div>
              <button onClick={() => setEditItem(null)} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200">✕</button>
            </div>
            <div className="px-5 py-4 space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <div className="col-span-2"><label className={labelCls}>Description (internal)</label><input value={editItemForm.item_name ?? ""} onChange={(e) => setEditItemForm((f) => ({ ...f, item_name: e.target.value }))} placeholder="e.g. Lavender bangle 56mm" className={inputCls} /></div>
                <div><label className={labelCls}>Certificate ID *</label><input value={editItemForm.certificate_id ?? ""} onChange={(e) => setEditItemForm((f) => ({ ...f, certificate_id: e.target.value }))} className={`${inputCls} font-mono`} /></div>
                <div><label className={labelCls}>Allocation method</label>
                  <select value={editItemForm.allocation_method} onChange={(e) => setEditItemForm((f) => ({ ...f, allocation_method: e.target.value }))} className={inputCls}>
                    {Object.entries(ALLOC_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select>
                </div>
                <div><label className={labelCls}>Allocated cost ($){editItemForm.allocation_method === "proportional" && <span className="font-normal text-gray-400"> (set by Calculate)</span>}</label>
                  <input type="number" min="0" step="0.01" disabled={editItemForm.allocation_method === "proportional"} value={editItemForm.assigned_inventory_cost_usd ?? ""} onChange={(e) => setEditItemForm((f) => ({ ...f, assigned_inventory_cost_usd: e.target.value }))} className={inputCls} />
                </div>
                <div><label className={labelCls}>Selling expense ($, est.)</label>
                  <input type="number" min="0" step="0.01" value={editItemForm.item_expense_usd ?? ""} onChange={(e) => setEditItemForm((f) => ({ ...f, item_expense_usd: e.target.value }))} className={inputCls} />
                </div>
                <div><label className={labelCls}>Planned retail ($, internal)</label>
                  <input type="number" min="0" step="0.01" value={editItemForm.planned_retail_price_usd ?? ""} onChange={(e) => setEditItemForm((f) => ({ ...f, planned_retail_price_usd: e.target.value }))} placeholder="optional" className={inputCls} />
                </div>
                <div><label className={labelCls}>Allocation reference price ($)</label>
                  <input type="number" min="0" step="0.01" value={editItemForm.allocation_reference_price_usd ?? ""} onChange={(e) => setEditItemForm((f) => ({ ...f, allocation_reference_price_usd: e.target.value }))} placeholder={editItem.original_reference_price_usd != null ? `original ${editItem.original_reference_price_usd}` : "optional"} className={inputCls} />
                </div>
                <div><label className={labelCls}>Reference source (last allocation)</label>
                  <p className="py-2 text-sm text-gray-600 dark:text-gray-300">{editItem.allocation_reference_source ? REFERENCE_SOURCE_LABEL[editItem.allocation_reference_source as ReferenceSource] ?? editItem.allocation_reference_source : "Not allocated yet"}</p>
                </div>
                <label className="col-span-2 flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300"><input type="checkbox" checked={editItemForm.allocation_locked === "1"} onChange={(e) => setEditItemForm((f) => ({ ...f, allocation_locked: e.target.checked ? "1" : "" }))} /> Lock this item&apos;s cost (recalculations won&apos;t change it)</label>
                <div className="col-span-2"><label className={labelCls}>Notes</label><input value={editItemForm.notes ?? ""} onChange={(e) => setEditItemForm((f) => ({ ...f, notes: e.target.value }))} className={inputCls} /></div>
              </div>
              <p className="text-xs text-gray-400">The selling expense is an estimate (shipping + packaging). It counts in projected profit while unsold and is deducted only when the item sells. It is never part of acquisition cost. The planned retail price never changes the live product&apos;s price.</p>
              <div className="flex justify-end gap-3">
                <button onClick={() => setEditItem(null)} className="text-sm text-gray-500 hover:text-gray-700 dark:hover:text-gray-200">Cancel</button>
                <button onClick={saveEdit} disabled={savingEdit} className="px-4 py-1.5 text-sm bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg disabled:opacity-50">{savingEdit ? "Saving…" : "Save item"}</button>
              </div>

              <div className="pt-4 border-t border-gray-100 dark:border-gray-800">
                <p className="text-xs font-semibold uppercase tracking-wider text-gray-400 mb-2">Linked product</p>
                {editItem.product_id ? (
                  <p className="text-sm text-gray-800 dark:text-gray-200 mb-2">{editItem.productName ?? editItem.product_id}{!editItem.isPublished && <span className="text-xs text-gray-400"> · draft, not published</span>}</p>
                ) : (
                  <p className="text-sm text-gray-500 mb-2">Not linked yet. Search for the product listing to link it. The inventory record stays the same, with the same id, cost and history.</p>
                )}
                <ProductLinker
                  currentProductId={editItem.product_id}
                  busy={savingEdit}
                  onLink={(pid) => { void patchItem(editItem.id, { product_id: pid }, editItem.product_id ? "Product replaced." : "Product linked."); }}
                  onUnlink={(reason) => { void patchItem(editItem.id, { product_id: null, reason }, "Product unlinked."); }}
                />
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
