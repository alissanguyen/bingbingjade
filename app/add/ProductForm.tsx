"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "@/lib/supabase";
import { createProduct } from "./actions";
import { createVendor } from "@/app/addvendor/actions";
import { ImageCropModal, VideoTrimModal } from "./MediaCroppers";
import { generateSku } from "@/lib/slug";
import { ImageUploadQueue, newUuid, type SerializedItem } from "@/lib/product-images/queue";
import { browserQueueApi, fetchSessionRows } from "@/lib/product-images/api-client";
import { renderCroppedSource } from "@/lib/product-images/crop-client";
import type { CropSpec } from "@/lib/product-images/crop-render";
import { effectiveLogoPlacement, isLogoPlacement, type LogoPlacement } from "@/lib/product-images/placement";
import { productThumbUrl } from "@/lib/storage";
import { makeThumbUrl } from "@/lib/product-images/thumbs";
import { clearDraft, DRAFT_MAX_AGE_MS, loadDraft, saveDraftFile, saveDraftMeta, type DraftMeta } from "@/lib/product-images/draft-store";
import { closeRemoteDraft, downloadSessionOriginals, fetchRemoteDrafts, pushRemoteDraft } from "@/lib/listing-drafts/client";
import {
  LogoPlacementSelector,
  TileStatus,
  UploadProgress,
  WatermarkPreview,
  useQueueSnapshot,
  useUnloadGuard,
} from "./ImageUploadUI";
import type { Vendor, VendorPlatform } from "@/types/vendor";
import type { ProductCategory, OptionStatus } from "@/types/product";
import { ImportedCostPricing, appendCostFields, appendExplicitBaseFields, initialCostState, type CostFormState, type ExplicitBaseState } from "@/app/components/pricing/ImportedCostPricing";
import { convertImportedCost, DEFAULT_PRICING_SETTINGS, type PricingSettings } from "@/lib/pricing/engine";

interface OptionRow {
  label: string;
  size: string;
  price: string;
  salePrice: string;
  comboOf: number[];
  status: OptionStatus;
  imageIndex: number | null;
}

interface Props {
  vendors: Vendor[];
  /**
   * Rendering/behavior mode. Defaults to "admin" to preserve pre-existing behavior
   * when omitted. "partner" preserves 100% of the old isApprovedUser=true behavior.
   * "employee-create" hides pricing/vendor/variants and enables the restricted
   * employee submit flow (see onEmployeeSubmit).
   */
  mode?: "admin" | "partner" | "employee-create" | "employee-edit";
  sku: string;
  /**
   * Called with an employee-safe FormData (no price/vendor/options fields) instead
   * of the createProduct server action when mode is "employee-create" or "employee-edit".
   */
  onEmployeeSubmit?: (formData: FormData) => Promise<{ error: string } | void>;
  /**
   * Same employee-safe FormData shape as onEmployeeSubmit, but for the
   * separate "Save Draft" action — saves without the validation/locking that
   * submitting for approval implies, and doesn't navigate away.
   */
  onEmployeeSaveDraft?: (formData: FormData) => Promise<{ error: string } | void>;
  /** Server pricing settings (rates + buffers) for Suggest Price — lib/pricing/settings.ts. */
  pricingSettings?: PricingSettings;
  /**
   * Per-employee capability (employee_profiles.can_view_vendors), only
   * consulted in employee modes. When false (the default), vendor
   * search/selection is omitted entirely, same as before this flag existed.
   * The server actions independently re-check this — this prop only
   * controls rendering, never the source of write authorization.
   */
  canViewVendors?: boolean;
}

const CATEGORIES: ProductCategory[] = ["bracelet", "bangle", "ring", "pendant", "necklace", "set", "earring", "raw_material", "other"];

const TIERS = ["Bean", "Glutinous", "Fine Glutinous", "Very Fine Glutinous", "Icy Glutinous", "Icy", "High Icy", "Glassy", "Longshi"];

const COLORS: { value: string; label: string; swatch: string; border?: string }[] = [
  { value: "white", label: "White", swatch: "bg-white", border: "border-gray-300" },
  { value: "green", label: "Green", swatch: "bg-green-500" },
  { value: "blue", label: "Blue", swatch: "bg-blue-500" },
  { value: "red", label: "Red", swatch: "bg-red-500" },
  { value: "pink", label: "Pink", swatch: "bg-pink-400" },
  { value: "lavender", label: "Lavender", swatch: "bg-purple-300" },
  { value: "orange", label: "Orange", swatch: "bg-orange-500" },
  { value: "yellow", label: "Yellow", swatch: "bg-yellow-400" },
  { value: "black", label: "Black", swatch: "bg-gray-900" },
  { value: "gray", label: "Gray", swatch: "bg-gray-400" },
  { value: "clear", label: "Clear", swatch: "bg-gradient-to-br from-white via-gray-100 to-white", border: "border-gray-300" },
  { value: "marbling", label: "Marbling", swatch: "marbling-swatch", border: "border-emerald-200/80" },
];

function XIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}

function CropIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="6 3 6 18 21 18" /><polyline points="3 6 18 6 18 21" />
    </svg>
  );
}

function ScissorsIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="6" cy="6" r="3" /><circle cx="6" cy="18" r="3" />
      <line x1="20" y1="4" x2="8.12" y2="15.88" /><line x1="14.47" y1="14.48" x2="20" y2="20" /><line x1="8.12" y1="8.12" x2="12" y2="12" />
    </svg>
  );
}

function VideoIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <polygon points="23 7 16 12 23 17 23 7" /><rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
    </svg>
  );
}

function UploadIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="16 16 12 12 8 16" /><line x1="12" y1="12" x2="12" y2="21" />
      <path d="M20.39 18.39A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.3" />
    </svg>
  );
}

const PLATFORM_COLORS: Record<string, string> = {
  zalo: "bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-400",
  facebook: "bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-400",
  wechat: "bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-400",
  tiktok: "bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300",
  other: "bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400",
};

const ADD_PLATFORMS: { value: VendorPlatform; label: string }[] = [
  { value: "zalo", label: "Zalo" },
  { value: "facebook", label: "Facebook" },
  { value: "wechat", label: "WeChat" },
  { value: "tiktok", label: "TikTok" },
  { value: "other", label: "Other" },
];

function VendorSearch({ vendors: initialVendors, value, onChange }: { vendors: Vendor[]; value: string; onChange: (id: string) => void }) {
  const [vendors, setVendors] = useState<Vendor[]>(initialVendors);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<Vendor | null>(null);
  const [showAddModal, setShowAddModal] = useState(false);
  const [addForm, setAddForm] = useState({ name: "", platform: "zalo" as VendorPlatform, contact: "" });
  const [addLoading, setAddLoading] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  const filtered = vendors.filter((v) => {
    const q = query.toLowerCase();
    return v.name.toLowerCase().includes(q) || v.id.toLowerCase().includes(q);
  });

  const select = (v: Vendor) => {
    setSelected(v);
    onChange(v.id);
    setQuery("");
    setOpen(false);
  };

  const clear = () => {
    setSelected(null);
    onChange("");
    setQuery("");
  };

  const handleAddVendor = async () => {
    if (!addForm.name.trim()) return;
    setAddLoading(true);
    setAddError(null);
    const fd = new FormData();
    fd.append("name", addForm.name.trim());
    fd.append("platform", addForm.platform);
    fd.append("contact", addForm.contact);
    const res = await createVendor(fd);
    setAddLoading(false);
    if (res.error) { setAddError(res.error); return; }
    const newVendor: Vendor = {
      id: res.id!,
      name: addForm.name.trim(),
      platform: addForm.platform,
      contact: addForm.contact || null,
      notes: null,
    };
    setVendors((prev) => [...prev, newVendor]);
    select(newVendor);
    setShowAddModal(false);
    setAddForm({ name: "", platform: "zalo", contact: "" });
  };

  const inputClass = "w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3.5 py-2.5 text-sm text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-600 focus:border-emerald-500 focus:outline-none focus:ring-1 focus:ring-emerald-500 transition-colors text-[12px] sm:text-sm";

  return (
    <>
      <div ref={ref} className="relative">
        {selected ? (
          <div className="flex items-center justify-between rounded-lg border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/30 px-3.5 py-2.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${PLATFORM_COLORS[selected.platform]}`}>
                {selected.platform}
              </span>
              <span className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">{selected.name}</span>
              <span className="text-xs text-gray-400 font-mono truncate hidden sm:block">{selected.id.slice(0, 8)}…</span>
            </div>
            <button type="button" onClick={clear} className="ml-2 shrink-0 text-gray-400 hover:text-red-500 transition-colors">
              <XIcon />
            </button>
          </div>
        ) : (
          <input
            value={query}
            onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
            onFocus={() => setOpen(true)}
            placeholder="Search by name or ID…"
            className={inputClass}
          />
        )}

        {open && !selected && (
          <div className="absolute z-10 mt-1.5 w-full rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 shadow-lg overflow-hidden">
            {filtered.length > 0 && (
              <ul className="max-h-48 overflow-y-auto divide-y divide-gray-100 dark:divide-gray-800">
                {filtered.map((v) => (
                  <li key={v.id}>
                    <button
                      type="button"
                      onClick={() => select(v)}
                      className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
                    >
                      <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${PLATFORM_COLORS[v.platform]}`}>
                        {v.platform}
                      </span>
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">{v.name}</p>
                        <p className="text-xs text-gray-400 font-mono">{v.id}</p>
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {filtered.length === 0 && (
              <p className="px-4 py-3 text-sm text-gray-400">No vendors found.</p>
            )}
            <div className="border-t border-gray-100 dark:border-gray-800">
              <button
                type="button"
                onClick={() => { setOpen(false); setShowAddModal(true); }}
                className="w-full flex items-center gap-2 px-4 py-2.5 text-sm text-emerald-600 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 transition-colors font-medium"
              >
                <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
                Add new vendor
              </button>
            </div>
          </div>
        )}
        <input type="hidden" name="vendor_id" value={value} required />
      </div>

      {/* Add Vendor Modal */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-sm bg-white dark:bg-gray-900 rounded-2xl border border-gray-200 dark:border-gray-800 shadow-xl overflow-hidden">
            <div className="px-6 py-4 border-b border-gray-100 dark:border-gray-800 flex items-center justify-between">
              <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">Add Vendor</h3>
              <button
                type="button"
                onClick={() => { setShowAddModal(false); setAddError(null); }}
                className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
              >
                <XIcon />
              </button>
            </div>
            <div className="px-6 py-5 space-y-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                  Name <span className="text-red-400">*</span>
                </label>
                <input
                  value={addForm.name}
                  onChange={(e) => setAddForm((f) => ({ ...f, name: e.target.value }))}
                  placeholder="e.g. Minh Jade Supplier"
                  className={inputClass}
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">Platform</label>
                <div className="flex flex-wrap gap-2">
                  {ADD_PLATFORMS.map((p) => (
                    <button
                      key={p.value}
                      type="button"
                      onClick={() => setAddForm((f) => ({ ...f, platform: p.value }))}
                      className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-all ${addForm.platform === p.value
                          ? "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400"
                          : "border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-400 hover:border-gray-300 dark:hover:border-gray-600"
                        }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">Contact</label>
                <input
                  value={addForm.contact}
                  onChange={(e) => setAddForm((f) => ({ ...f, contact: e.target.value }))}
                  placeholder="Phone, username, or link"
                  className={inputClass}
                />
              </div>
              {addError && (
                <p className="text-xs text-red-500">{addError}</p>
              )}
            </div>
            <div className="px-6 py-4 border-t border-gray-100 dark:border-gray-800 flex justify-end gap-3">
              <button
                type="button"
                onClick={() => { setShowAddModal(false); setAddError(null); }}
                className="px-4 py-2 rounded-full text-sm text-gray-500 hover:text-gray-700 dark:hover:text-gray-300 transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleAddVendor}
                disabled={addLoading || !addForm.name.trim()}
                className="px-5 py-2 rounded-full bg-emerald-700 hover:bg-emerald-800 text-sm font-medium text-white disabled:opacity-50 transition-colors"
              >
                {addLoading ? "Saving…" : "Add Vendor"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

// Tiles show small thumbnails, never the full photo: 30 full-resolution
// decodes crash mobile Safari (see lib/product-images/thumbs.ts).
const browserPreviews = { create: (b: Blob) => makeThumbUrl(b), revoke: (u: string) => URL.revokeObjectURL(u) };

export function ProductForm({ vendors, mode = "admin", sku: initialSku, onEmployeeSubmit, onEmployeeSaveDraft, canViewVendors = false, pricingSettings = DEFAULT_PRICING_SETTINGS }: Props) {
  const isApprovedUser = mode === "partner"; // preserves 100% of existing partner behavior/rendering
  const isEmployeeMode = mode === "employee-create" || mode === "employee-edit";
  const imageInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);

  // A new SKU per listing (regenerated after each successful Add so a second
  // product added from the same page never collides on products.sku).
  const [sku, setSku] = useState(initialSku);

  // ── Two-queue image system ────────────────────────────────────────────────────
  // Pending Process: originals land here — every one is saved to originals/
  //   (uploaded once, in the background) and linked to the SKU on save.
  // Accepted: the listing's photos. Each is cropped by hand; on confirm it is
  //   processed + watermarked + uploaded in the background (ImageUploadQueue),
  //   so Add Product only waits for whatever is still in flight.
  type PendingItem = {
    id: string;
    file: File;
    preview: string | null;
    processing: "navy" | "beige" | null;
    error?: string | null;
  };
  const [pendingImages, setPendingImages] = useState<PendingItem[]>([]);
  /** Fill a pending tile's thumbnail once it is ready (dropped if the tile is gone by then). */
  const thumbPending = useCallback((id: string, file: File) => {
    if (file.name.toLowerCase().endsWith(".pdf")) return;
    void makeThumbUrl(file).then((url) => {
      if (!url) return;
      setPendingImages((prev) => {
        if (!prev.some((p) => p.id === id && !p.preview)) { URL.revokeObjectURL(url); return prev; }
        return prev.map((p) => (p.id === id ? { ...p, preview: url } : p));
      });
    });
  }, []);
  const draftKey = isEmployeeMode ? "employee-add" : "add";
  const makeQueue = useCallback((sessionId: string = newUuid(), placement: LogoPlacement = "bottom_left", category = "bracelet") =>
    new ImageUploadQueue({
      sessionId,
      context: "add",
      category,
      placement,
      api: browserQueueApi,
      render: renderCroppedSource,
      // Catalog contributors never get a separate originals copy (same as before).
      uploadOriginals: !isEmployeeMode,
      previews: browserPreviews,
    }), [isEmployeeMode]);
  const [queue, setQueue] = useState(() => makeQueue());
  const snap = useQueueSnapshot(queue);
  const acceptedImages = snap.items;
  const [placementOverride, setPlacementOverride] = useState<LogoPlacement | null>(null);
  const [finishingUploads, setFinishingUploads] = useState(false);
  const acceptedDragRef = useRef<number | null>(null);
  const [acceptedDragOver, setAcceptedDragOver] = useState<number | null>(null);

  const [videos, setVideos] = useState<File[]>([]);
  const [imageDragging, setImageDragging] = useState(false);
  const [videoDragging, setVideoDragging] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [result, setResult] = useState<{ success?: boolean; error?: string; pendingApproval?: boolean } | null>(null);
  const [isFeatured, setIsFeatured] = useState(false);
  const [isPublished, setIsPublished] = useState(false);
  const [isQuickShip, setIsQuickShip] = useState(false);
  const [showPrice, setShowPrice] = useState(true);
  const [status, setStatus] = useState<"available" | "sold" | "on_sale">("available");
  const [isIsClearance, setIsIsClearance] = useState(false);

  const [cropTarget, setCropTarget] = useState<{ id: string; src: string; fileName: string } | null>(null);
  const [trimTarget, setTrimTarget] = useState<{ index: number; file: File } | null>(null);

  const [brokenPreviews, setBrokenPreviews] = useState<Set<string>>(() => new Set());

  const addImages = (files: FileList | null) => {
    if (!files) return;
    Array.from(files).forEach((file) => {
      const isPdf = file.name.toLowerCase().endsWith(".pdf");
      const id = newUuid();
      setPendingImages((prev) => [...prev, { id, file, preview: null, processing: null }]);
      if (!isPdf) thumbPending(id, file);
      // Every original is kept (survives Skip/remove) — uploaded once in the
      // background and linked to the SKU when the listing is saved.
      queue.addOriginal(file, { id });
      void saveDraftFile(draftKey, id, file, file.name);
    });
  };

  const removeFromPending = (id: string) => {
    setPendingImages((prev) => {
      const item = prev.find((p) => p.id === id);
      if (item?.preview) URL.revokeObjectURL(item.preview);
      return prev.filter((p) => p.id !== id);
    });
  };

  const removeFromAccepted = (id: string) => {
    const removedIdx = queue.ids().indexOf(id);
    // Cancels any in-flight work; the server refuses a late completion and cleans up.
    queue.remove(id);
    if (removedIdx >= 0) {
      setOptionRows((rows) => rows.map((row) => {
        if (row.imageIndex === null) return row;
        if (row.imageIndex === removedIdx) return { ...row, imageIndex: null };
        if (row.imageIndex > removedIdx) return { ...row, imageIndex: row.imageIndex - 1 };
        return row;
      }));
    }
  };

  const openCrop = (id: string) => {
    const item = queue.get(id);
    if (!item?.file) return;
    setCropTarget({ id, src: URL.createObjectURL(item.file), fileName: item.name });
  };

  const closeCrop = () => {
    setCropTarget((t) => { if (t) URL.revokeObjectURL(t.src); return null; });
  };

  // Accept a pending original into the listing and go straight to cropping it
  // (every photo is cropped by hand). Cancel leaves it "Awaiting crop".
  const skipImage = (id: string) => {
    const item = pendingImages.find((p) => p.id === id);
    if (!item) return;
    const newItemId = queue.addLocal(item.file, item.file.name);
    void saveDraftFile(draftKey, newItemId, item.file, item.file.name);
    if (!item.file.name.toLowerCase().endsWith(".pdf")) openCrop(newItemId);
  };

  // AI Navy/Beige background replacement — disabled for now (not in use, but
  // may come back), so processImageBg is commented out rather than deleted.
  // The Navy/Beige buttons that called this were removed from the pending-
  // image action row below; "Skip" (which still works) is the only action
  // needed to accept a pending image as-is while this is off.
  /*
  async function processImageBg(id: string, mode: "navy" | "beige") {
    const item = pendingImages.find((p) => p.id === id);
    if (!item || !item.file) return;
    setPendingImages((prev) => prev.map((p) => p.id === id ? { ...p, processing: mode, error: null } : p));
    try {
      const imageBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = reject;
        reader.readAsDataURL(item.file);
      });
      const res = await fetch("/api/image/process-background", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ imageBase64, backgroundMode: mode }),
      });
      const json = await res.json() as { success: boolean; processedBase64?: string; error?: string };
      if (!json.success || !json.processedBase64) throw new Error(json.error ?? "Processing failed");
      const byteStr = atob(json.processedBase64);
      const bytes = new Uint8Array(byteStr.length);
      for (let i = 0; i < byteStr.length; i++) bytes[i] = byteStr.charCodeAt(i);
      const blob = new Blob([bytes], { type: "image/png" });
      const stem = item.file.name.replace(/\.[^.]+$/, "");
      const processedFile = new File([blob], `${stem}_ai_${mode}.png`, { type: "image/png" });
      const preview = URL.createObjectURL(processedFile);
      setAcceptedImages((prev) => [...prev, { id: newId(), file: processedFile, preview }]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Processing failed";
      setPendingImages((prev) => prev.map((p) => p.id === id ? { ...p, error: msg } : p));
    } finally {
      setPendingImages((prev) => prev.map((p) => p.id === id ? { ...p, processing: null } : p));
    }
  }
  */

  // AI copy generation — saved to DB as sourcing_notes so the original vendor notes are preserved
  const [sourceNotes, setSourceNotes] = useState("");
  const [isGenerating, setIsGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [isNoTokensError, setIsNoTokensError] = useState(false);
  const [tokenRequest, setTokenRequest] = useState<{ sending?: boolean; sent?: boolean; error?: string } | null>(null);

  const requestMoreTokens = async () => {
    setTokenRequest({ sending: true });
    try {
      const res = await fetch("/api/approved/token-request", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
      const data = await res.json();
      if (!res.ok) {
        setTokenRequest({ error: data.error ?? "Something went wrong." });
        return;
      }
      setTokenRequest({ sent: true });
    } catch {
      setTokenRequest({ error: "Network error." });
    }
  };

  const fillNotesFromForm = () => {
    const parts: string[] = [];
    if (form.category) parts.push(`Category: ${form.category}`);
    if (selectedColors.length > 0) parts.push(`Colors: ${selectedColors.join(", ")}`);
    if (selectedTiers.length > 0) parts.push(`Tier: ${selectedTiers.join(", ")}`);
    if (form.size) parts.push(`Size: ${form.size}mm`);
    if (sizeDetailed.some(Boolean)) {
      const labels = ["size", "width", "thickness"];
      parts.push(`Dimensions: ${sizeDetailed.map((v, i) => v ? `${labels[i]} ${v}mm` : "").filter(Boolean).join(", ")}`);
    }
    if (form.origin) parts.push(`Origin: ${form.origin}`);
    if (cost.amount) parts.push(`Imported price: ${cost.amount} ${cost.currency}`);
    setSourceNotes(parts.join("\n"));
  };

  // Resize an image File to max 1024px and return base64 JPEG string.
  // Used only for AI analysis — does not affect the actual upload quality.
  // Returns null if the browser cannot decode the file (e.g. HEIC on non-Safari).
  const resizeImageForAI = (file: File): Promise<string | null> =>
    new Promise((resolve) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        const MAX = 1024;
        const scale = Math.min(MAX / img.naturalWidth, MAX / img.naturalHeight, 1);
        const w = Math.round(img.naturalWidth * scale);
        const h = Math.round(img.naturalHeight * scale);
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        canvas.getContext("2d")!.drawImage(img, 0, 0, w, h);
        // Split off the "data:image/jpeg;base64," prefix
        resolve(canvas.toDataURL("image/jpeg", 0.85).split(",")[1]);
      };
      img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
      img.src = url;
    });

  const generateCopy = async () => {
    setIsGenerating(true);
    setGenerateError(null);
    setIsNoTokensError(false);
    setTokenRequest(null);
    try {
      // Encode up to 3 images for Claude vision (resize to 1024px — AI-only, upload is unaffected)
      const imagePayloads: { data: string; mediaType: "image/jpeg" }[] = [];
      for (const img of pendingImages.slice(0, 3)) {
        const b64 = await resizeImageForAI(img.file);
        if (b64) imagePayloads.push({ data: b64, mediaType: "image/jpeg" });
      }

      const res = await fetch("/api/generate-product-copy", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          category: form.category,
          colors: selectedColors,
          tiers: selectedTiers,
          size: form.size,
          origin: form.origin,
          sourceNotes,
          images: imagePayloads,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setGenerateError(data.error ?? "Generation failed");
        setIsNoTokensError(data.code === "no_tokens");
        return;
      }
      setForm((f) => ({
        ...f,
        name: data.title ?? f.name,
        description: data.description ?? f.description,
        blemishes: data.blemishes ?? f.blemishes,
        size: data.size != null ? String(data.size) : f.size,
        origin: data.origin ?? f.origin,
      }));
      // The AI reads VND amounts ("5 triệu"), so it fills a VND cost.
      if (!isApprovedUser && data.imported_price_vnd != null) {
        setCost((c) => ({ ...c, currency: "VND", amount: String(data.imported_price_vnd) }));
      }
      // Apply size_detailed if Claude returned width or thickness
      if (data.size != null || data.width != null || data.thickness != null) {
        setSizeDetailed((prev) => [
          data.size != null ? String(data.size) : prev[0],
          data.width != null ? String(data.width) : prev[1],
          data.thickness != null ? String(data.thickness) : prev[2],
        ]);
      }
    } catch {
      setGenerateError("Network error — could not reach generation endpoint");
    } finally {
      setIsGenerating(false);
    }
  };

  // Crop confirmed: close instantly; rendering + upload continue in the background.
  // A re-crop always starts again from the untouched original.
  const handleCropConfirm = (crop: CropSpec) => {
    if (!cropTarget) return;
    queue.setCrop(cropTarget.id, crop);
    closeCrop();
  };

  const handleTrimConfirm = (trimmedFile: File) => {
    if (!trimTarget) return;
    setVideos((prev) => {
      const updated = [...prev];
      updated[trimTarget.index] = trimmedFile;
      return updated;
    });
    setTrimTarget(null);
  };

  const [vendorId, setVendorId] = useState("");
  const [selectedColors, setSelectedColors] = useState<string[]>([]);
  const [inventoryType, setInventoryType] = useState<"available_now" | "sourced_for_you" | "">("");
  const [form, setForm] = useState({
    name: "",
    category: "bracelet" as ProductCategory,
    origin: "Myanmar",
    size: "",
    description: "",
    blemishes: "",
    price_display_usd: "",
    sale_price_usd: "",
    imported_price_vnd: "",
  });
  const [selectedTiers, setSelectedTiers] = useState<string[]>([]);
  const [sizeDetailed, setSizeDetailed] = useState<string[]>(["", "", ""]);
  const [isOval, setIsOval] = useState(false);
  const [wristSize, setWristSize] = useState("");
  // Imported cost + Suggest Price (admin) — lib/pricing/engine.ts.
  const [cost, setCost] = useState<CostFormState>(() => initialCostState(pricingSettings));
  const [explicitBase, setExplicitBase] = useState<ExplicitBaseState>({ regular: "", sale: "" });
  // Employee mode only — the single Cost of Goods field shown in place of the Pricing section.
  const [costCurrency, setCostCurrency] = useState<"VND" | "CNY">("VND");
  const [costAmount, setCostAmount] = useState("");
  const employeeConverted = costAmount ? convertImportedCost(costAmount.replace(/,/g, ""), costCurrency, pricingSettings.rates) : null;

  const blankRow = (): OptionRow => ({ label: "", size: "", price: "", salePrice: "", comboOf: [], status: "available", imageIndex: null });

  const [hasVariants, setHasVariants] = useState(false);
  const [optionRows, setOptionRows] = useState<OptionRow[]>([blankRow()]);

  const updateOptionRow = (i: number, field: keyof OptionRow, value: string) =>
    setOptionRows((prev) => {
      const next = [...prev];
      next[i] = { ...next[i], [field]: value };
      return next;
    });

  const setVariantImageIndex = (rowIdx: number, imgIdx: number | null) =>
    setOptionRows((prev) => {
      const next = [...prev];
      next[rowIdx] = { ...next[rowIdx], imageIndex: imgIdx };
      return next;
    });

  const addOptionRow = () =>
    setOptionRows((prev) => [...prev, blankRow()]);

  const removeOptionRow = (i: number) =>
    setOptionRows((prev) =>
      prev
        .filter((_, idx) => idx !== i)
        .map((row) => ({
          ...row,
          comboOf: row.comboOf
            .filter((idx) => idx !== i)
            .map((idx) => (idx > i ? idx - 1 : idx)),
        }))
    );

  const toggleColor = (color: string) =>
    setSelectedColors((prev) =>
      prev.includes(color) ? prev.filter((c) => c !== color) : [...prev, color]
    );

  const set = (field: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setForm((f) => ({ ...f, [field]: e.target.value }));

  const removeVideo = (i: number) => setVideos((prev) => prev.filter((_, idx) => idx !== i));

  // ── Logo placement (listing-level) ─────────────────────────────────────────
  // Category default unless the admin picked one by hand; a manual choice is
  // never overridden by a later category change. Changing it re-watermarks
  // finished photos from their clean source (never on top of a watermark).
  const logoPlacement = effectiveLogoPlacement(form.category, placementOverride);
  useEffect(() => {
    queue.setCategory(form.category);
    queue.setPlacement(logoPlacement);
  }, [queue, form.category, logoPlacement]);

  useUnloadGuard(!snap.counts.total ? false : (snap.counts.queued + snap.counts.processing + snap.counts.uploading) > 0);

  // ── Draft: survive a refresh / crash, and continue on another device ───────
  // Originals + crop settings + form fields live in IndexedDB on this device;
  // finished uploads are recovered from the server and never re-uploaded.
  // The same snapshot (no image bytes) is mirrored to the server
  // (/api/listing-drafts) so another device of this login can pick it up:
  // there, finished photos come back as uploaded and the untouched originals
  // are downloaded again for cropping.
  const formSnapshot = {
    sku, form, selectedColors, selectedTiers, sizeDetailed, isOval, wristSize, vendorId, inventoryType,
    status, isFeatured, isPublished, isQuickShip, showPrice, isIsClearance, hasVariants, optionRows,
    sourceNotes, costCurrency, costAmount, cost,
  };
  type FormSnapshot = typeof formSnapshot;
  const formSnapshotJson = JSON.stringify(formSnapshot);
  /** `from`: null = saved on this device, otherwise the other device's label. */
  type DraftOffer = { meta: DraftMeta; files: Map<string, File>; from: string | null };
  const [draftOffers, setDraftOffers] = useState<DraftOffer[]>([]);
  const [restoringDraft, setRestoringDraft] = useState(false);
  const [draftNote, setDraftNote] = useState<string | null>(null);
  // Don't overwrite a stored draft until the admin has decided what to do with it.
  const draftReady = useRef(false);
  // Last snapshot sent to the server, and whether this session has one there.
  const lastPushed = useRef<string | null>(null);
  const pushedSession = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [local, remote] = await Promise.all([loadDraft(draftKey), fetchRemoteDrafts(draftKey)]);
      if (cancelled) return;
      const hasContent = (m: DraftMeta) => m.images.length > 0 || m.pending.length > 0;
      const offers: DraftOffer[] = [];
      if (local && Date.now() - local.meta.savedAt <= DRAFT_MAX_AGE_MS && hasContent(local.meta)) {
        // The same listing continued on another device since: take its newer
        // form/images, keep this device's files.
        const newer = remote.find((r) => r.sessionId === local.meta.sessionId && r.savedAt > local.meta.savedAt);
        offers.push({ meta: newer ? newer.meta : local.meta, files: local.files, from: null });
      } else if (local) {
        void clearDraft(draftKey);
        // Server-side files of an expired draft (finalized ones are never touched).
        if (!remote.some((r) => r.sessionId === local.meta.sessionId)) {
          browserQueueApi.discard(local.meta.sessionId).catch(() => {});
        }
      }
      for (const r of remote) {
        if (r.sessionId === local?.meta.sessionId && offers.length) continue;
        if (!hasContent(r.meta)) continue;
        offers.push({ meta: { ...r.meta, savedAt: r.savedAt }, files: new Map(), from: r.device ?? "another device" });
      }
      if (!offers.length) {
        draftReady.current = true;
        return;
      }
      setDraftOffers(offers);
    })();
    return () => { cancelled = true; };
  }, [draftKey]);

  useEffect(() => {
    if (!draftReady.current) return;
    const t = setTimeout(() => {
      const images = queue.serialize();
      if (!images.length && !pendingImages.length) {
        void clearDraft(draftKey);
        if (pushedSession.current === queue.sessionId) {
          void closeRemoteDraft(queue.sessionId, "empty");
          pushedSession.current = null;
          lastPushed.current = null;
        }
        return;
      }
      const meta: DraftMeta = {
        key: draftKey,
        sessionId: queue.sessionId,
        savedAt: Date.now(),
        form: JSON.parse(formSnapshotJson),
        images,
        pending: pendingImages.map((p) => ({ id: p.id, name: p.file.name, originalId: p.id })),
        originals: queue.originalIds(),
        placementOverride,
      };
      void saveDraftMeta(meta);
      // Mirror to the server only when something other than the timestamp changed.
      const fingerprint = JSON.stringify({ ...meta, savedAt: 0 });
      if (fingerprint !== lastPushed.current) {
        lastPushed.current = fingerprint;
        pushedSession.current = queue.sessionId;
        void pushRemoteDraft(draftKey, meta);
      }
    }, 800);
    return () => clearTimeout(t);
  }, [queue, snap, pendingImages, formSnapshotJson, placementOverride, draftKey]);

  const dropOffer = (d: DraftOffer) => {
    setDraftOffers((list) => {
      const rest = list.filter((o) => o !== d);
      if (!rest.length) draftReady.current = true;
      return rest;
    });
  };

  const discardDraft = async (d: DraftOffer) => {
    dropOffer(d);
    if (d.from === null) await clearDraft(draftKey);
    void closeRemoteDraft(d.meta.sessionId, "discarded");
    browserQueueApi.discard(d.meta.sessionId).catch(() => {});
  };

  const restoreDraft = async (d: DraftOffer) => {
    setRestoringDraft(true);
    setDraftNote(null);
    try {
      const { meta } = d;
      let files = d.files;
      if (d.from !== null) {
        // Started on another device: its photos aren't here. Download the
        // untouched originals and keep them on this device from now on.
        const names = new Map(meta.pending.map((p) => [p.id, p.name]));
        files = await downloadSessionOriginals(meta.sessionId, names);
        // This device keeps one local draft: hand any other listing saved here
        // to the server first so it is still offered next time, then take over.
        for (const o of draftOffers) if (o.from === null) await pushRemoteDraft(draftKey, o.meta);
        await clearDraft(draftKey);
        for (const [id, f] of files) void saveDraftFile(draftKey, id, f, f.name);
      }
      const rows = await fetchSessionRows(meta.sessionId);
      if (rows?.some((r) => r.status === "finalized")) {
        // That listing was actually saved — nothing to restore.
        await clearDraft(draftKey);
        setResult({ error: "That unsaved listing had already been added as a product, so the draft was cleared." });
        return;
      }
      const f = (meta.form ?? {}) as Partial<FormSnapshot>;
      if (f.sku) setSku(f.sku);
      if (f.form) setForm(f.form);
      if (f.selectedColors) setSelectedColors(f.selectedColors);
      if (f.selectedTiers) setSelectedTiers(f.selectedTiers);
      if (f.sizeDetailed) setSizeDetailed(f.sizeDetailed);
      if (f.isOval !== undefined) setIsOval(f.isOval);
      if (f.wristSize !== undefined) setWristSize(f.wristSize);
      if (f.vendorId !== undefined) setVendorId(f.vendorId);
      if (f.inventoryType !== undefined) setInventoryType(f.inventoryType);
      if (f.status) setStatus(f.status);
      if (f.isFeatured !== undefined) setIsFeatured(f.isFeatured);
      if (f.isPublished !== undefined) setIsPublished(f.isPublished);
      if (f.isQuickShip !== undefined) setIsQuickShip(f.isQuickShip);
      if (f.showPrice !== undefined) setShowPrice(f.showPrice);
      if (f.isIsClearance !== undefined) setIsIsClearance(f.isIsClearance);
      if (f.hasVariants !== undefined) setHasVariants(f.hasVariants);
      if (f.optionRows) setOptionRows(f.optionRows);
      if (f.sourceNotes !== undefined) setSourceNotes(f.sourceNotes);
      if (f.costCurrency) setCostCurrency(f.costCurrency);
      if (f.costAmount !== undefined) setCostAmount(f.costAmount);
      if (f.cost) setCost(f.cost);

      const override = isLogoPlacement(meta.placementOverride) ? meta.placementOverride : null;
      setPlacementOverride(override);
      const category = f.form?.category ?? "bracelet";
      const q = makeQueue(meta.sessionId, effectiveLogoPlacement(category, override), category);
      const byId = new Map((rows ?? []).map((r) => [r.id, r]));
      const usable = (st?: string) => st !== "removed" && st !== "expired" && st !== "finalized";
      let skipped = 0;

      const restoredPending = meta.pending.flatMap((p) => {
        const file = files.get(p.id);
        return file ? [{ id: p.id, file, preview: null, processing: null }] : [];
      });
      setPendingImages(restoredPending);
      for (const p of restoredPending) thumbPending(p.id, p.file);
      for (const o of meta.originals) {
        const file = files.get(o.id);
        if (!file) continue;
        const row = byId.get(o.id);
        if (row?.raw_path) q.addOriginal(file, { id: o.id, done: true });
        else q.addOriginal(file, usable(row?.status) ? { id: o.id } : {});
      }
      for (const it of meta.images as SerializedItem[]) {
        const file = files.get(it.id) ?? null;
        const row = byId.get(it.id);
        const crop = it.crop === "awaiting" ? undefined : it.crop;
        const verified = !!it.wmPath && row?.status === "uploaded" && row.wm_path === it.wmPath;
        if (verified) {
          q.addRecovered({
            id: it.id, name: it.name, file, crop, revision: Math.max(it.revision, row!.revision),
            wmPath: it.wmPath, wmPlacement: it.wmPlacement, sourcePath: it.sourcePath, existingPath: null,
            // No local copy (restored on another device): show the uploaded image.
            previewUrl: file ? null : productThumbUrl(it.wmPath!),
          });
          continue;
        }
        if (!file) { skipped++; continue; } // nothing on this device to redo it from
        const reuse = !row || usable(row.status);
        const id = reuse ? it.id : newUuid();
        if (!reuse) void saveDraftFile(draftKey, id, file, it.name);
        q.addRecovered({
          id, name: it.name, file, crop, revision: reuse ? Math.max(it.revision, row?.revision ?? 0) : 0,
          wmPath: null, wmPlacement: null, sourcePath: reuse ? it.sourcePath : null, existingPath: null,
        });
      }
      queue.dispose();
      setQueue(q);
      if (skipped) {
        setDraftNote(
          `${skipped} photo${skipped === 1 ? " wasn't" : "s weren't"} finished uploading on ${d.from ?? "the other device"}, so ${skipped === 1 ? "it" : "they"} couldn't be restored here. ` +
          `Add ${skipped === 1 ? "it" : "them"} again from the originals below (or finish on that device).`,
        );
      }
    } finally {
      draftReady.current = true;
      setDraftOffers([]);
      setRestoringDraft(false);
    }
  };

  /**
   * Images are already uploading in the background — just wait for whatever
   * is still in flight. Blocks on anything not cropped yet or failed.
   */
  const finishImageUploads = async (): Promise<string[]> => {
    const blocked = queue.blocker();
    if (blocked) throw new Error(blocked);
    if (!queue.isIdle()) {
      setFinishingUploads(true);
      try { await queue.whenIdle(); } finally { setFinishingUploads(false); }
    }
    const stillBlocked = queue.blocker();
    if (stillBlocked) throw new Error(stillBlocked);
    return queue.finalPaths();
  };

  const uploadFiles = async () => {
    const imageUrls = await finishImageUploads();

    // Videos
    const videoUrls: string[] = [];
    for (const file of videos) {
      const urlRes = await fetch("/api/create-upload-url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename: file.name, contentType: file.type }),
      });
      if (!urlRes.ok) throw new Error("Failed to get video upload URL");
      const { signedUrl, path } = await urlRes.json();
      const uploadRes = await fetch(signedUrl, { method: "PUT", body: file, headers: { "Content-Type": file.type } });
      if (!uploadRes.ok) throw new Error("Video upload failed");
      videoUrls.push(path);
    }
    return { imageUrls, videoUrls };
  };

  // Shared by both employee actions (Save Draft / Submit for Approval) — the
  // FormData shape must be identical either way, only which callback and
  // which validation runs differs.
  const buildEmployeeFormData = async () => {
    const { imageUrls, videoUrls } = await uploadFiles();

    const fd = new FormData();
    fd.append("name", form.name);
    fd.append("category", form.category);
    fd.append("origin", form.origin);
    fd.append("size", form.size);
    fd.append("description", form.description);
    fd.append("blemishes", form.blemishes);
    selectedColors.forEach((c) => fd.append("color", c));
    selectedTiers.forEach((t) => fd.append("tier", t));
    fd.append("is_featured", String(isFeatured));
    fd.append("is_published", String(isPublished));
    fd.append("quick_ship", String(isQuickShip));
    fd.append("is_clearance", String(isIsClearance));
    fd.append("show_price", String(showPrice));
    fd.append("status", status);
    if (inventoryType) fd.append("inventory_type", inventoryType);
    fd.append("sku", sku);
    sizeDetailed.forEach((v, i) => fd.append(`size_detailed_${i}`, v));
    fd.append("is_oval", String(isOval));
    if (wristSize && ((isOval && form.category === "bangle") || form.category === "bracelet")) fd.append("wrist_size", wristSize);
    if (sourceNotes) fd.append("sourcing_notes", sourceNotes);
    imageUrls.forEach((url) => fd.append("imageUrls", url));
    videoUrls.forEach((url) => fd.append("videoUrls", url));
    fd.append("upload_session_id", queue.sessionId);
    if (costAmount) {
      fd.append("costCurrency", costCurrency);
      fd.append("costAmount", costAmount);
    }
    // Only present when this employee has vendor visibility — the server
    // action independently re-checks the permission before honoring it.
    if (canViewVendors && vendorId) fd.append("vendor_id", vendorId);
    return fd;
  };

  const [isSavingDraft, setIsSavingDraft] = useState(false);
  const [draftSavedMsg, setDraftSavedMsg] = useState<string | null>(null);

  const handleSaveDraft = async () => {
    if (!onEmployeeSaveDraft) return;
    setIsSavingDraft(true);
    setDraftSavedMsg(null);
    setResult(null);
    try {
      const fd = await buildEmployeeFormData();
      const res = await onEmployeeSaveDraft(fd);
      if (res?.error) {
        setResult({ error: res.error });
        return;
      }
      setDraftSavedMsg("Draft saved.");
    } catch (err) {
      setResult({ error: err instanceof Error ? err.message : "Failed to save draft." });
    } finally {
      setIsSavingDraft(false);
      setTimeout(() => setDraftSavedMsg(null), 3000);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    // Employee mode: build an employee-safe FormData (no pricing/vendor/options fields)
    // and hand off to the caller-supplied onEmployeeSubmit callback instead of the
    // admin/partner createProduct server action. The admin/partner path below is untouched.
    if (isEmployeeMode) {
      if (!form.name.trim()) {
        setResult({ error: "Name is required." });
        return;
      }
      if (acceptedImages.length === 0) {
        setResult({ error: "At least one photo is required to submit." });
        return;
      }
      const blocked = queue.blocker();
      if (blocked) {
        setResult({ error: blocked });
        return;
      }
      setIsSubmitting(true);
      setResult(null);
      try {
        const fd = await buildEmployeeFormData();
        const res = onEmployeeSubmit ? await onEmployeeSubmit(fd) : undefined;
        if (res?.error) {
          setResult({ error: res.error });
          return;
        }
        setResult({ success: true, pendingApproval: true });
        void clearDraft(draftKey);
      } catch (err) {
        setResult({ error: err instanceof Error ? err.message : "Something went wrong" });
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    if (!vendorId) {
      setResult({ error: "Please select a vendor before saving." });
      return;
    }
    if (hasVariants && status === "sold" && optionRows.some((r) => r.status !== "sold")) {
      setResult({ error: "All variants must be marked as Sold before the product can be marked Sold." });
      return;
    }
    {
      const blocked = queue.blocker();
      if (blocked) {
        setResult({ error: blocked });
        return;
      }
    }
    setIsSubmitting(true);
    setResult(null);

    try {
      const { imageUrls, videoUrls } = await uploadFiles();

      const fd = new FormData();
      Object.entries(form).forEach(([k, v]) => fd.append(k, v));
      // Cost goes in the structured fields; the server derives imported_price_vnd.
      fd.delete("imported_price_vnd");
      if (!isApprovedUser) {
        appendCostFields(fd, cost);
        appendExplicitBaseFields(fd, explicitBase);
      }
      fd.append("vendor_id", vendorId);
      selectedColors.forEach((c) => fd.append("color", c));
      selectedTiers.forEach((t) => fd.append("tier", t));
      fd.append("is_featured", String(isFeatured));
      fd.append("is_published", String(isPublished));
      fd.append("quick_ship", String(isQuickShip));
      fd.append("is_clearance", String(isIsClearance));
      fd.append("show_price", String(showPrice));
      fd.append("status", status);
      if (inventoryType) fd.append("inventory_type", inventoryType);
      fd.append("sku", sku);
      sizeDetailed.forEach((v, i) => fd.append(`size_detailed_${i}`, v));
      fd.append("is_oval", String(isOval));
      if (wristSize && ((isOval && form.category === "bangle") || form.category === "bracelet")) fd.append("wrist_size", wristSize);
      if (sourceNotes) fd.append("sourcing_notes", sourceNotes);
      imageUrls.forEach((url) => fd.append("imageUrls", url));
      videoUrls.forEach((url) => fd.append("videoUrls", url));
      fd.append("upload_session_id", queue.sessionId);

      const rowsToSubmit = hasVariants ? optionRows : [{ ...blankRow(), status: status === "sold" ? "sold" as OptionStatus : "available" as OptionStatus }];
      const optionsForJson = rowsToSubmit.map((row) => ({
        label: row.label,
        size: row.size,
        price: row.price,
        salePrice: row.salePrice,
        comboOf: row.comboOf,
        status: row.status,
        image_index: row.imageIndex ?? null,
      }));
      fd.append("options_json", JSON.stringify(optionsForJson));

      const res = await createProduct(fd);
      if (res.error) {
        setResult({ error: res.error });
      } else {
        setResult({ success: true, pendingApproval: res.pendingApproval });
        setSelectedTiers([]);
        setForm({ name: "", category: "bracelet", origin: "Myanmar", size: "", description: "", blemishes: "", price_display_usd: "", sale_price_usd: "", imported_price_vnd: "" });
        setInventoryType("");
        // Keep the currency and rates for the next addition; clear only the amount.
        setCost((c) => ({ ...c, amount: "" }));
        setExplicitBase({ regular: "", sale: "" });
        setVendorId("");
        setSelectedColors([]);
        setPendingImages([]);
        // Fresh upload session + SKU for the next listing; this one is finalized.
        queue.dispose();
        setQueue(makeQueue(newUuid(), effectiveLogoPlacement("bracelet", null), "bracelet"));
        setPlacementOverride(null);
        setSku(generateSku());
        void clearDraft(draftKey);
        setVideos([]);
        setIsFeatured(false);
        setSizeDetailed(["", "", ""]);
        setIsOval(false);
        setWristSize("");
        setHasVariants(false);
        setOptionRows([blankRow()]);
        setSourceNotes("");
      }
    } catch (err) {
      setResult({ error: err instanceof Error ? err.message : "Something went wrong" });
    } finally {
      setIsSubmitting(false);
    }
  };

  const inputClass = "w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3.5 py-2.5 text-[12px] sm:text-sm text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-600 focus:border-emerald-500 focus:outline-none focus:ring-1 focus:ring-emerald-500 transition-colors";
  const labelClass = "block text-[12px] sm:text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5";

  return (
    <form onSubmit={handleSubmit} className="space-y-6">

      {draftOffers.map((d) => {
        const photos = d.meta.images.length || d.meta.pending.length;
        const name = (d.meta.form as { form?: { name?: string } } | null)?.form?.name?.trim();
        return (
          <div key={d.meta.sessionId} className="rounded-2xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/20 px-4 py-3 flex flex-wrap items-center gap-3">
            <p className="flex-1 min-w-[12rem] text-sm text-amber-900 dark:text-amber-200">
              You have an unsaved listing{name ? <> &ldquo;{name}&rdquo;</> : null}
              {d.from ? <> started on your <span className="font-medium">{d.from}</span></> : null} from{" "}
              {new Date(d.meta.savedAt).toLocaleString()} with {photos} photo{photos === 1 ? "" : "s"}. Restore it?
              <span className="block text-[11px] text-amber-700 dark:text-amber-400">Changes here aren&apos;t saved as a draft until you choose.</span>
            </p>
            <button type="button" onClick={() => restoreDraft(d)} disabled={restoringDraft} className="rounded-full bg-emerald-700 px-4 py-1.5 text-sm font-medium text-white hover:bg-emerald-800 disabled:opacity-50">
              {restoringDraft ? "Restoring…" : "Restore"}
            </button>
            <button type="button" onClick={() => discardDraft(d)} disabled={restoringDraft} className="rounded-full border border-amber-400 px-4 py-1.5 text-sm text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/30">
              Discard
            </button>
          </div>
        );
      })}
      {draftNote && (
        <p className="rounded-2xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/20 px-4 py-3 text-sm text-amber-900 dark:text-amber-200">{draftNote}</p>
      )}

      {/* Basic Info */}
      <section className="rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-3 py-4 sm:px-6 sm:py-6">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-gray-400 dark:text-gray-500 mb-5">Basic Info</h2>
        <div className="space-y-4">
          <div>
            <label className={labelClass}>Product Name <span className="text-red-400">*</span></label>
            <input required value={form.name} onChange={set("name")} placeholder="e.g. Imperial Green Bangle" className={inputClass} />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Category <span className="text-red-400">*</span></label>
              <select required value={form.category} onChange={set("category")} className={inputClass}>
                {CATEGORIES.map((c) => (
                  <option key={c} value={c}>{c.charAt(0).toUpperCase() + c.slice(1)}</option>
                ))}
              </select>
            </div>
            {(!isEmployeeMode || canViewVendors) && (
              <div>
                <label className={labelClass}>Vendor {!isEmployeeMode && <span className="text-red-400">*</span>}</label>
                {vendors.length === 0 ? (
                  <p className="text-sm text-gray-400 dark:text-gray-500 py-2">
                    {isEmployeeMode ? "No vendors yet." : <>No vendors yet — <a href="/addvendor" className="text-emerald-600 dark:text-emerald-400 underline">add one first</a>.</>}
                  </p>
                ) : (
                  <VendorSearch vendors={vendors} value={vendorId} onChange={(id) => setVendorId(id)} />
                )}
              </div>
            )}
          </div>
          <div>
            <label className={labelClass}>Origin</label>
            <select required value={form.origin} onChange={set("origin")} className={inputClass}>
              <option value="Myanmar">Myanmar</option>
              <option value="Guatemala">Guatemala</option>
            </select>
          </div>
          <div>
            <label className={labelClass}>
              Color <span className="text-red-400">*</span>
              {selectedColors.length > 0 && (
                <span className="ml-2 font-normal text-gray-400 dark:text-gray-500">
                  {selectedColors.join(", ")}
                </span>
              )}
            </label>
            <div className="flex flex-wrap gap-2">
              {COLORS.map((c) => {
                const active = selectedColors.includes(c.value);
                return (
                  <button
                    key={c.value}
                    type="button"
                    onClick={() => toggleColor(c.value)}
                    className={`flex items-center gap-2 rounded-full px-3.5 py-1.5 text-sm border transition-all text-[12px] sm:text-sm ${active
                        ? "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400 font-medium"
                        : "border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-400 hover:border-gray-300 dark:hover:border-gray-600"
                      }`}
                  >
                    <span className={`w-3.5 h-3.5 rounded-full shrink-0 border ${c.swatch} ${c.border ?? "border-transparent"}`} />
                    {c.label}
                  </button>
                );
              })}
            </div>
            {selectedColors.length === 0 && (
              <p className="mt-1.5 text-xs text-red-400">Select at least one color.</p>
            )}
          </div>
          <div>
            <label className={labelClass}>
              Tier
              {selectedTiers.length > 0 && (
                <span className="ml-2 font-normal text-gray-400 dark:text-gray-500">{selectedTiers.join(", ")}</span>
              )}
            </label>
            <div className="flex flex-wrap gap-2">
              {TIERS.map((t) => {
                const active = selectedTiers.includes(t);
                return (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setSelectedTiers((prev) => prev.includes(t) ? prev.filter((x) => x !== t) : [...prev, t])}
                    className={`px-3.5 py-1.5 rounded-full text-sm border transition-all text-[12px] sm:text-sm ${active
                        ? "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400 font-medium"
                        : "border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-400 hover:border-gray-300 dark:hover:border-gray-600"
                      }`}
                  >
                    {t}
                  </button>
                );
              })}
            </div>
          </div>
          <div>
            <label className={labelClass}>Size</label>
            <input
              type="text"
              value={form.size}
              onChange={set("size")}
              placeholder="e.g. 54, 7.2–7.5, Varies"
              className={inputClass}
            />
          </div>

          {form.category === "bangle" && (
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => {
                  const next = !isOval;
                  setIsOval(next);
                  setSizeDetailed(next ? ["", "", "", ""] : ["", "", ""]);
                }}
                className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus:outline-none ${isOval ? "bg-emerald-500" : "bg-gray-300 dark:bg-gray-600"}`}
                aria-pressed={isOval}
              >
                <span className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${isOval ? "translate-x-4" : "translate-x-1"}`} />
              </button>
              <span className="text-sm text-gray-700 dark:text-gray-300">Oval bangle</span>
            </div>
          )}

          <div>
            <label className={labelClass}>
              Detailed Dimensions
              <span className="ml-2 font-normal text-gray-400 dark:text-gray-500">
                {isOval && form.category === "bangle"
                  ? "long dia × short dia × width × thickness (mm)"
                  : "size × width × thickness (mm)"}
              </span>
            </label>
            <div className={`grid gap-3 ${isOval && form.category === "bangle" ? "grid-cols-4" : "grid-cols-3"}`}>
              {(isOval && form.category === "bangle"
                ? ["Long Dia", "Short Dia", "Width", "Thickness"]
                : ["Size", "Width", "Thickness"]
              ).map((label, i) => (
                <div key={i}>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    placeholder={label}
                    value={sizeDetailed[i] ?? ""}
                    onChange={(e) => setSizeDetailed((prev) => { const next = [...prev]; next[i] = e.target.value; return next; })}
                    className={inputClass}
                  />
                </div>
              ))}
            </div>
          </div>

          {((isOval && form.category === "bangle") || form.category === "bracelet") && (
            <div>
              <label className={labelClass}>
                Suitable for wrist size
                <span className="ml-2 font-normal text-gray-400 dark:text-gray-500">optional{form.category === "bracelet" ? " — wrist circumference in cm, as measured" : ", e.g. up to 53mm"}</span>
              </label>
              <input
                type="text"
                value={wristSize}
                onChange={(e) => setWristSize(e.target.value)}
                placeholder={form.category === "bracelet" ? "e.g. fits wrist 15–16 cm" : "e.g. up to 53mm, fits wrist 14–16cm"}
                className={inputClass}
              />
            </div>
          )}
        </div>
      </section>

      {/* Media */}
      <section className="rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-3 sm:px-6 py-6">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-gray-400 dark:text-gray-500 mb-5">Media</h2>

        {/* Image Upload */}
        <div className="mb-6 space-y-4">
          <label className={labelClass}>Images</label>

          {/* ── Pending Process ────────────────────────────────────── */}
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-wider text-amber-600 dark:text-amber-400 mb-2">
              Pending Process — originals preserved
            </p>
            <div
              onDragOver={(e) => { e.preventDefault(); setImageDragging(true); }}
              onDragLeave={() => setImageDragging(false)}
              onDrop={(e) => { e.preventDefault(); setImageDragging(false); addImages(e.dataTransfer.files); }}
              onClick={() => imageInputRef.current?.click()}
              className={`relative flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed px-6 py-6 cursor-pointer transition-colors ${
                imageDragging
                  ? "border-amber-400 bg-amber-50 dark:bg-amber-950/20"
                  : "border-gray-200 dark:border-gray-700 hover:border-amber-400 dark:hover:border-amber-600 hover:bg-gray-50 dark:hover:bg-gray-800/50"
              }`}
            >
              <UploadIcon />
              <p className="text-sm text-gray-500 dark:text-gray-400 text-[12px]">Drop images here or <span className="text-amber-500 dark:text-amber-400 font-medium">browse</span></p>
              <p className="text-xs text-gray-400 text-[11px]">.heic · .jpg · .jpeg · .png · .pdf</p>
              <input ref={imageInputRef} type="file" multiple accept=".heic,.jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf" className="hidden" onChange={(e) => addImages(e.target.files)} />
            </div>

            {pendingImages.length > 0 && (
              <div className="mt-3 grid grid-cols-3 gap-3 sm:grid-cols-4">
                {pendingImages.map((item) => (
                  <div key={item.id} className="relative group rounded-xl border-2 border-dashed border-amber-300 dark:border-amber-700 bg-amber-50/30 dark:bg-amber-950/10 overflow-hidden">
                    <div className="aspect-square">
                      {item.preview ? (
                        <img src={item.preview} alt={item.file.name} decoding="async" className="w-full h-full object-cover" />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-2xl bg-gray-100 dark:bg-gray-800">
                          {item.file.name.toLowerCase().endsWith(".pdf") ? "📄" : "🪨"}
                        </div>
                      )}
                      {item.processing && (
                        <div className="absolute inset-0 bg-black/50 flex items-center justify-center">
                          <span className="text-white text-xs font-semibold animate-pulse">
                            {item.processing === "navy" ? "AI Navy…" : "AI Beige…"}
                          </span>
                        </div>
                      )}
                    </div>
                    {/* Remove button */}
                    <button
                      type="button"
                      onClick={() => removeFromPending(item.id)}
                      className="absolute top-1 right-1 w-5 h-5 rounded-full bg-red-500 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity shadow text-xs"
                    >
                      <XIcon />
                    </button>
                    {/* Action buttons */}
                    <div className="flex border-t border-amber-200 dark:border-amber-800">
                      {/* AI Navy/Beige background replacement — disabled for now, see processImageBg above.
                      {(["navy", "beige"] as const).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          disabled={item.processing != null}
                          onClick={() => processImageBg(item.id, mode)}
                          className="flex-1 py-1.5 text-[10px] font-bold uppercase tracking-wide text-white disabled:opacity-40 transition-colors leading-none"
                          style={{ background: mode === "navy" ? "#061B35" : "#D4B896" }}
                        >
                          {item.processing === mode ? "…" : mode === "navy" ? "Navy" : "Beige"}
                        </button>
                      ))}
                      */}
                      <button
                        type="button"
                        disabled={item.processing != null}
                        onClick={() => skipImage(item.id)}
                        className="flex-1 py-1.5 text-[10px] font-bold uppercase tracking-wide bg-gray-200 dark:bg-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-300 dark:hover:bg-gray-600 disabled:opacity-40 transition-colors leading-none"
                      >
                        Skip
                      </button>
                    </div>
                    {item.error && (
                      <p className="px-2 py-1 text-[10px] text-red-600 dark:text-red-400 leading-snug bg-red-50 dark:bg-red-950/30 border-t border-red-200 dark:border-red-800">
                        {item.error}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* ── Accepted ───────────────────────────────────────────── */}
          <LogoPlacementSelector
            category={form.category}
            override={placementOverride}
            onChange={setPlacementOverride}
          />
          <UploadProgress
            snap={snap}
            onRetryAll={() => queue.retryAllFailed()}
            onRetryOriginals={() => queue.retryOriginals()}
          />
          {acceptedImages.length > 0 && (
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-wider text-emerald-600 dark:text-emerald-400 mb-2">
                Accepted — will be saved to listing
              </p>
              <div className="grid grid-cols-4 gap-3 sm:grid-cols-6">
                {acceptedImages.map((item, i) => (
                  <div
                    key={item.id}
                    draggable
                    onDragStart={() => { acceptedDragRef.current = i; }}
                    onDragOver={(e) => { e.preventDefault(); setAcceptedDragOver(i); }}
                    onDrop={(e) => {
                      e.preventDefault();
                      const from = acceptedDragRef.current;
                      if (from === null || from === i) { setAcceptedDragOver(null); return; }
                      const to = i;
                      // Order only — nothing is re-uploaded.
                      queue.move(from, to);
                      setOptionRows((rows) => rows.map((row) => {
                        if (row.imageIndex === null) return row;
                        const idx = row.imageIndex;
                        if (idx === from) return { ...row, imageIndex: to };
                        if (from < to && idx > from && idx <= to) return { ...row, imageIndex: idx - 1 };
                        if (from > to && idx >= to && idx < from) return { ...row, imageIndex: idx + 1 };
                        return row;
                      }));
                      acceptedDragRef.current = null;
                      setAcceptedDragOver(null);
                    }}
                    onDragEnd={() => { acceptedDragRef.current = null; setAcceptedDragOver(null); }}
                    className={`relative group aspect-square cursor-grab active:cursor-grabbing rounded-lg transition-all ${
                      acceptedDragOver === i ? "ring-2 ring-emerald-500 scale-95" : ""
                    } ${i === 0 ? "ring-2 ring-emerald-400/60" : ""}`}
                  >
                    {i === 0 && (
                      <span className="absolute top-1 left-1 z-10 text-[9px] font-bold uppercase tracking-wider bg-emerald-500 text-white px-1.5 py-0.5 rounded-sm leading-none">Cover</span>
                    )}
                    <div className="absolute inset-0 rounded-lg overflow-hidden">
                      {item.previewUrl && !brokenPreviews.has(item.id) ? (
                        <img
                          src={item.previewUrl}
                          alt={item.name}
                          decoding="async"
                          className="w-full h-full object-cover pointer-events-none"
                          onError={() => setBrokenPreviews((prev) => new Set(prev).add(item.id))}
                        />
                      ) : (
                        <div className="w-full h-full bg-gray-100 dark:bg-gray-800 flex items-center justify-center text-lg">🪨</div>
                      )}
                      {/* No local file = the uploaded image, already watermarked. */}
                      {item.crop !== undefined && item.file && <WatermarkPreview placement={logoPlacement} />}
                      <TileStatus item={item} onRetry={() => queue.retry(item.id)} />
                    </div>
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); removeFromAccepted(item.id); }}
                      className="absolute -top-1.5 -right-1.5 z-20 w-5 h-5 rounded-full bg-red-500 text-white flex items-center justify-center opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity shadow"
                    >
                      <XIcon />
                    </button>
                    {item.status === "awaiting_crop" ? (
                      <div className="absolute inset-x-1 top-1/2 -translate-y-1/2 z-20 flex flex-col gap-1">
                        {item.file && !brokenPreviews.has(item.id) && (
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); openCrop(item.id); }}
                            className="rounded-md bg-emerald-600 text-white text-[10px] font-semibold py-1 hover:bg-emerald-500"
                          >
                            Crop
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); queue.setCrop(item.id, null); }}
                          className="rounded-md bg-black/60 text-white text-[10px] font-semibold py-1 hover:bg-black/80"
                          title="Upload this photo without cropping"
                        >
                          Use as-is
                        </button>
                      </div>
                    ) : item.previewUrl && item.file && !brokenPreviews.has(item.id) && (
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); openCrop(item.id); }}
                        className="absolute top-1 right-1 z-20 w-6 h-6 rounded-md bg-black/60 text-white flex items-center justify-center opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity hover:bg-emerald-600"
                        title="Re-crop (from the original)"
                      >
                        <CropIcon />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Video Upload */}
        <div>
          <label className={labelClass}>Videos (.mov, .mp4)</label>
          <div
            onDragOver={(e) => { e.preventDefault(); setVideoDragging(true); }}
            onDragLeave={() => setVideoDragging(false)}
            onDrop={(e) => {
              e.preventDefault(); setVideoDragging(false);
              const files = Array.from(e.dataTransfer.files).filter(f => /\.(mov|mp4)$/i.test(f.name));
              setVideos(prev => [...prev, ...files]);
            }}
            onClick={() => videoInputRef.current?.click()}
            className={`relative flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed px-6 py-8 cursor-pointer transition-colors ${videoDragging
                ? "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/30"
                : "border-gray-200 dark:border-gray-700 hover:border-emerald-400 dark:hover:border-emerald-600 hover:bg-gray-50 dark:hover:bg-gray-800/50"
              }`}
          >
            <VideoIcon />
            <p className="text-sm text-gray-500 dark:text-gray-400 text-[12px] sm:text-sm">Drop videos here or <span className="text-emerald-600 dark:text-emerald-400 font-medium">browse</span></p>
            <p className="text-xs text-gray-400 dark:text-gray-600 text-[12px] sm:text-sm">.mov · .mp4</p>
            <input ref={videoInputRef} type="file" multiple accept=".mov,.mp4,video/quicktime,video/mp4" className="hidden" onChange={(e) => setVideos(prev => [...prev, ...Array.from(e.target.files ?? [])])} />
          </div>

          {videos.length > 0 && (
            <ul className="mt-3 space-y-2">
              {videos.map((file, i) => (
                <li key={i} className="flex items-center justify-between rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 px-3.5 py-2.5">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="text-emerald-600 dark:text-emerald-400 shrink-0"><VideoIcon /></span>
                    <span className="text-sm text-gray-700 dark:text-gray-300 truncate">{file.name}</span>
                    <span className="text-xs text-gray-400 shrink-0">{(file.size / 1024 / 1024).toFixed(1)} MB</span>
                  </div>
                  <div className="flex items-center gap-2 ml-3 shrink-0">
                    <button
                      type="button"
                      onClick={() => setTrimTarget({ index: i, file })}
                      className="text-gray-400 hover:text-emerald-500 dark:hover:text-emerald-400 transition-colors"
                      title="Trim video"
                    >
                      <ScissorsIcon />
                    </button>
                    <button type="button" onClick={() => removeVideo(i)} className="text-gray-400 hover:text-red-500 transition-colors">
                      <XIcon />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {/* Details */}
      <section className="rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-3 sm:px-6 py-6">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-gray-400 dark:text-gray-500 mb-5">Details</h2>
        <div className="space-y-4">

          {/* AI Copy Generation */}
          <div className="rounded-xl border border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/40 p-4 space-y-3">
            <div className="flex flex-col items-start gap-2 sm:flex-row sm:gap-0 sm:items-center justify-between">
              <p className="text-xs font-semibold uppercase tracking-wider text-gray-400 dark:text-gray-500">
                AI Copy Generation
              </p>
              <button
                type="button"
                onClick={generateCopy}
                disabled={isGenerating}
                className="flex items-center gap-1.5 rounded-full bg-violet-600 hover:bg-violet-700 disabled:opacity-50 disabled:cursor-not-allowed px-4 py-1.5 text-[12px] sm:text-xs font-medium text-white transition-colors"
              >
                {isGenerating ? (
                  <>
                    <svg className="animate-spin" xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                    </svg>
                    Generating…
                  </>
                ) : (
                  <>
                    <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
                    </svg>
                    Generate Copy
                  </>
                )}
              </button>
            </div>
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs text-gray-500 dark:text-gray-400">
                  Source / vendor notes <span className="font-normal text-gray-400">(Vietnamese or English)</span>
                </label>
                <button
                  type="button"
                  onClick={fillNotesFromForm}
                  className="text-xs text-emerald-600 dark:text-emerald-400 hover:underline"
                >
                  Fill from form ↓
                </button>
              </div>
              <textarea
                rows={3}
                value={sourceNotes}
                onChange={(e) => setSourceNotes(e.target.value)}
                placeholder="e.g. hoàn hảo cao, không sớ rạn, màu xanh ngọc đậm, size 54mm, giá nhập 5 triệu…"
                className={`${inputClass} text-xs`}
              />
            </div>
            <p className="text-xs text-gray-400 dark:text-gray-500">
              Analyzes photos + notes to fill Name, Description, Blemishes, Size, Origin, and Imported Price. Review before saving.
            </p>
            {generateError && (
              <p className="text-xs text-red-500 dark:text-red-400">
                {generateError}
                {isNoTokensError && (
                  tokenRequest?.sent ? (
                    <span className="ml-1 text-emerald-600 dark:text-emerald-400">Request sent!</span>
                  ) : (
                    <>
                      {" "}
                      <button
                        type="button"
                        onClick={requestMoreTokens}
                        disabled={tokenRequest?.sending}
                        className="underline hover:no-underline disabled:opacity-50 font-medium"
                      >
                        {tokenRequest?.sending ? "Requesting…" : "Request more"}
                      </button>
                      {tokenRequest?.error && <span className="ml-1">({tokenRequest.error})</span>}
                    </>
                  )
                )}
              </p>
            )}
          </div>

          <div>
            <label className={labelClass}>Description</label>
            <textarea rows={3} value={form.description} onChange={set("description")} placeholder="Describe the piece — quality, appearance, origin..." className={inputClass} />
          </div>
          <div>
            <label className={labelClass}>Blemishes</label>
            <textarea rows={2} value={form.blemishes} onChange={set("blemishes")} placeholder="Note any imperfections, inclusions, or marks..." className={inputClass} />
          </div>
        </div>
      </section>

      {/* Pricing — admin/partner only. Employees get the restricted Cost section instead. */}
      {isEmployeeMode ? (
        <section className="rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-3 sm:px-6 py-6">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-gray-400 dark:text-gray-500 mb-5">Cost</h2>
          <div className="max-w-xs space-y-3">
            <div>
              <label className={labelClass}>Cost Currency</label>
              <div className="mt-1 flex gap-2">
                {(["VND", "CNY"] as const).map((c) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setCostCurrency(c)}
                    className={`px-4 py-2 rounded-lg text-sm font-medium border transition-colors ${costCurrency === c
                      ? "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300"
                      : "border-gray-300 dark:border-gray-700 text-gray-600 dark:text-gray-400"
                      }`}
                  >
                    {c === "VND" ? "VND (₫)" : "Yuan (¥)"}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label className={labelClass}>Cost of Goods ({costCurrency})</label>
              <div className="relative">
                <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-sm text-gray-400">{costCurrency === "VND" ? "₫" : "¥"}</span>
                <input
                  type="number" step={costCurrency === "VND" ? "1" : "0.01"} min="0"
                  value={costAmount}
                  onChange={(e) => setCostAmount(e.target.value)}
                  placeholder="0"
                  className={`${inputClass} pl-7`}
                />
              </div>
              {costCurrency === "CNY" && employeeConverted && (
                <p className="mt-1 text-xs text-gray-400">≈ ₫{employeeConverted.equivalentVnd.toLocaleString()} equivalent (approximate; converted on save at the store&apos;s rates)</p>
              )}
            </div>
          </div>
        </section>
      ) : (
        <section className="rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-3 sm:px-6 py-6">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-gray-400 dark:text-gray-500 mb-5">Pricing</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Display Price (USD)</label>
              <div className="flex gap-2">
                <div className="relative flex-1">
                  <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-sm text-gray-400">$</span>
                  <input
                    type="number" step="0.01" min="0"
                    value={form.price_display_usd}
                    onChange={set("price_display_usd")}
                    placeholder="0.00"
                    className={`${inputClass} pl-7`}
                  />
                </div>

              </div>
              <p className="mt-1 text-[12px] sm:text-xs text-gray-400">Leave blank to show &quot;Contact for price&quot;</p>
            </div>
            {status === "on_sale" && (
              <div>
                <label className={labelClass}>Sale Price (USD)</label>
                <div className="relative">
                  <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-sm text-amber-400">$</span>
                  <input type="number" step="0.01" min="0" value={form.sale_price_usd} onChange={set("sale_price_usd")} placeholder="0.00" className={`${inputClass} pl-7 border-amber-300 dark:border-amber-700 focus:border-amber-500 focus:ring-amber-500`} />
                </div>
                <p className="mt-1 text-xs text-gray-400">Shown as the discounted price</p>
              </div>
            )}
            {!isApprovedUser && (
              <ImportedCostPricing
                settings={pricingSettings}
                value={cost}
                onChange={setCost}
                displayPrice={form.price_display_usd}
                onApplyPrice={(p) => setForm((f) => ({ ...f, price_display_usd: String(p) }))}
                persistPreferences
                inputClass={inputClass}
                labelClass={labelClass}
                salePrice={form.sale_price_usd}
                explicitBase={explicitBase}
                onExplicitBaseChange={setExplicitBase}
                notice={<p className="text-xs text-gray-400">Leave blank if cost is tracked via an inventory batch.</p>}
              />
            )}
            {!isApprovedUser && (
              <div>
                <label className={labelClass}>Inventory Type</label>
                <select value={inventoryType} onChange={(e) => { const v = e.target.value as typeof inventoryType; setInventoryType(v); if (v) setIsQuickShip(v === "available_now"); }} className={inputClass}>
                  <option value="">— Not specified —</option>
                  <option value="available_now">Available Now</option>
                  <option value="sourced_for_you">Sourced for You</option>
                </select>
              </div>
            )}
            {!isApprovedUser && (
              <div className="col-span-full pt-1">
                <button
                  type="button"
                  onClick={() => setShowPrice((v) => !v)}
                  className="flex items-center gap-3 group"
                >
                  <div className={`relative w-10 h-6 rounded-full transition-colors ${showPrice ? "bg-emerald-600" : "bg-gray-200 dark:bg-gray-700"}`}>
                    <span className={`absolute top-1 left-1 w-4 h-4 rounded-full bg-white shadow transition-transform ${showPrice ? "translate-x-4" : ""}`} />
                  </div>
                  <span className="text-sm text-gray-700 dark:text-gray-300 group-hover:text-gray-900 dark:group-hover:text-gray-100 transition-colors">
                    {showPrice
                      ? "Price visible to customers"
                      : "Price hidden — customers see \"Inquire to purchase\""}
                  </span>
                </button>
                <p className="mt-1.5 ml-[52px] text-xs text-gray-400">
                  When hidden, the actual price is never sent to the browser.
                </p>
              </div>
            )}
          </div>
        </section>
      )}

      {/* Variants — employees don't see per-variant pricing/options (v1: single-SKU only) */}
      {!isEmployeeMode && (
      <>
      {/* Variants */}
      {/* Variants */}
      <section className="rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-3 py-4 sm:px-6 sm:py-6">
        <div className="flex items-start justify-between gap-3 mb-5">
          <div>
            <h2 className="text-sm font-semibold uppercase tracking-wider text-gray-400 dark:text-gray-500">
              Variants
            </h2>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              Add separate sizes, prices, photos, or bundled combinations for each option.
            </p>
          </div>

          <label className="flex items-center gap-2 cursor-pointer select-none shrink-0">
            <span className="text-[12px] text-gray-400 dark:text-gray-500">
              Has variants
            </span>
            <button
              type="button"
              onClick={() => setHasVariants((v) => !v)}
              className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${hasVariants ? "bg-emerald-600" : "bg-gray-300 dark:bg-gray-700"
                }`}
            >
              <span
                className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${hasVariants ? "translate-x-4" : "translate-x-0.5"
                  }`}
              />
            </button>
          </label>
        </div>

        {!hasVariants && (
          <div className="rounded-xl border border-dashed border-gray-200 dark:border-gray-800 px-4 py-4 text-sm text-gray-500 dark:text-gray-400">
            Single one-of-a-kind piece. Enable variants if this product comes in multiple sizes or styles.
          </div>
        )}

        {hasVariants && (
          <>
            <div className="space-y-4">
              {optionRows.map((row, i) => (
                <div
                  key={i}
                  className="rounded-xl border border-gray-200 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/40 p-3 sm:p-4 space-y-3"
                >
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
                        Variant {i + 1}
                      </p>
                      <p className="text-xs text-gray-400 dark:text-gray-500">
                        Add its own image, size, price, and status.
                      </p>
                    </div>

                    {optionRows.length > 1 && (
                      <button
                        type="button"
                        onClick={() => removeOptionRow(i)}
                        className="shrink-0 rounded-full p-2 text-gray-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors"
                        aria-label={`Remove variant ${i + 1}`}
                      >
                        <XIcon />
                      </button>
                    )}
                  </div>

                  {/* Link to a product image (optional) */}
                  {acceptedImages.length > 0 && (
                    <div className="mb-2">
                      <p className="text-[11px] sm:text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">
                        Link to image <span className="font-normal text-gray-400">(optional — jumps gallery to this image when variant is selected)</span>
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {acceptedImages.map((img, imgIdx) => (
                          <button
                            key={imgIdx}
                            type="button"
                            onClick={() => setVariantImageIndex(i, row.imageIndex === imgIdx ? null : imgIdx)}
                            className={`relative w-14 h-14 rounded-lg overflow-hidden border-2 transition-all ${row.imageIndex === imgIdx ? "border-emerald-500" : "border-transparent opacity-60 hover:opacity-100"}`}
                          >
                            {img.previewUrl ? (
                              <img src={img.previewUrl} alt="" className="w-full h-full object-cover" />
                            ) : (
                              <div className="w-full h-full bg-gray-200 dark:bg-gray-700 flex items-center justify-center text-xs text-gray-400">{imgIdx + 1}</div>
                            )}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                    {/* Main fields */}
                    <div className="flex-1 space-y-3">
                      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
                        <div>
                          <label className="block text-[11px] sm:text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">
                            Label
                          </label>
                          <input
                            type="text"
                            value={row.label}
                            onChange={(e) => updateOptionRow(i, "label", e.target.value)}
                            placeholder="e.g. Ring A, 51–52mm"
                            className={inputClass}
                          />
                        </div>

                        <div>
                          <label className="block text-[11px] sm:text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">
                            Size (mm)
                          </label>
                          <input
                            type="number"
                            step="0.1"
                            value={row.size}
                            onChange={(e) => updateOptionRow(i, "size", e.target.value)}
                            placeholder="inherit"
                            className={inputClass}
                          />
                        </div>

                        <div>
                          <label className="block text-[11px] sm:text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">
                            Price ($)
                          </label>
                          <input
                            type="number"
                            step="0.01"
                            value={row.price}
                            onChange={(e) => updateOptionRow(i, "price", e.target.value)}
                            placeholder="inherit"
                            className={inputClass}
                          />
                        </div>

                        <div>
                          <label className="block text-[11px] sm:text-xs font-medium text-amber-500 mb-1.5">
                            Sale ($)
                          </label>
                          <input
                            type="number"
                            step="0.01"
                            value={row.salePrice}
                            onChange={(e) => updateOptionRow(i, "salePrice", e.target.value)}
                            placeholder="none"
                            className={`${inputClass} border-amber-200 dark:border-amber-800 focus:border-amber-500 focus:ring-amber-500`}
                          />
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <span className="text-[11px] sm:text-xs font-medium text-gray-500 dark:text-gray-400 mr-1">
                          Status
                        </span>

                        <button
                          type="button"
                          onClick={() => updateOptionRow(i, "status", "available")}
                          className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-all ${row.status === "available"
                              ? "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400"
                              : "border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:border-gray-300"
                            }`}
                        >
                          Available
                        </button>

                        <button
                          type="button"
                          onClick={() => updateOptionRow(i, "status", "sold")}
                          className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-all ${row.status === "sold"
                              ? "border-red-400 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400"
                              : "border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:border-gray-300"
                            }`}
                        >
                          Sold
                        </button>

                        <button
                          type="button"
                          onClick={() => updateOptionRow(i, "status", "on_sale")}
                          className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-all ${row.status === "on_sale"
                              ? "border-amber-400 bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-400"
                              : "border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:border-gray-300"
                            }`}
                        >
                          On Sale
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Combo section */}
                  {optionRows.length > 1 && (
                    <div className="pt-1">
                      <label className="block text-[11px] sm:text-xs text-gray-400 mb-2">
                        Combo of — blocked when any selected variant is sold
                      </label>

                      <div className="flex flex-wrap gap-1.5">
                        {optionRows.map((other, j) => {
                          if (j === i) return null;
                          const checked = row.comboOf.includes(j);

                          return (
                            <button
                              key={j}
                              type="button"
                              onClick={() =>
                                setOptionRows((prev) => {
                                  const next = [...prev];
                                  const cur = next[i].comboOf;
                                  next[i] = {
                                    ...next[i],
                                    comboOf: checked
                                      ? cur.filter((x) => x !== j)
                                      : [...cur, j],
                                  };
                                  return next;
                                })
                              }
                              className={`px-2.5 py-1 rounded-full text-xs border transition-all ${checked
                                  ? "border-violet-400 bg-violet-50 dark:bg-violet-950/40 text-violet-700 dark:text-violet-400"
                                  : "border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:border-gray-300"
                                }`}
                            >
                              {other.label || `Variant ${j + 1}`}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>

            <button
              type="button"
              onClick={addOptionRow}
              className="mt-4 w-full sm:w-auto inline-flex items-center justify-center rounded-xl border border-dashed border-emerald-300 dark:border-emerald-700 px-4 py-2.5 text-sm font-medium text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 transition-colors"
            >
              + Add Variant
            </button>
          </>
        )}
      </section>
      </>
      )}

      {/* Options */}
      <section className="rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-3 sm:px-6 py-6">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-gray-400 dark:text-gray-500 mb-5">Options</h2>
        <div className="space-y-4">
          {/* Status */}
          <div>
            <p className="text-[14px] sm:text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Status</p>
            <div className="flex gap-2">
              {(["available", "on_sale", "sold"] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setStatus(s)}
                  className={`text-[12px] sm:text-sm px-4 py-2 rounded-full font-medium border transition-all ${status === s
                      ? s === "available"
                        ? "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400"
                        : s === "on_sale"
                          ? "border-amber-400 bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-400"
                          : "border-red-400 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400"
                      : "border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:border-gray-300 dark:hover:border-gray-600"
                    }`}
                >
                  {s === "on_sale" ? "On Sale" : s.charAt(0).toUpperCase() + s.slice(1)}
                </button>
              ))}
            </div>
            {hasVariants && status === "sold" && optionRows.some((r) => r.status !== "sold") && (
              <p className="mt-2 text-xs text-red-500 dark:text-red-400">
                {optionRows.filter((r) => r.status !== "sold").length} variant(s) still marked as available — mark all variants Sold first.
              </p>
            )}
          </div>

          {/* Published — admin only; approved-user listings always go to pending approval */}
          {!isApprovedUser && (
            <button
              type="button"
              onClick={() => setIsPublished((v) => !v)}
              className="flex items-center gap-3 group"
            >
              <div className={`relative w-10 h-6 rounded-full transition-colors ${isPublished ? "bg-emerald-600" : "bg-gray-200 dark:bg-gray-700"}`}>
                <span className={`absolute top-1 left-1 w-4 h-4 rounded-full bg-white shadow transition-transform ${isPublished ? "translate-x-4" : ""}`} />
              </div>
              <span className="text-[12px] sm:text-sm text-gray-700 dark:text-gray-300 group-hover:text-gray-900 dark:group-hover:text-gray-100 transition-colors">
                {isPublished ? "Published — visible on storefront" : "Draft — hidden from storefront"}
              </span>
            </button>
          )}

          {/* Featured */}
          <button
            type="button"
            onClick={() => setIsFeatured((v) => !v)}
            className="flex items-center gap-3 group"
          >
            <div className={`relative w-10 h-6 rounded-full transition-colors ${isFeatured ? "bg-emerald-600" : "bg-gray-200 dark:bg-gray-700"}`}>
              <span className={`absolute top-1 left-1 w-4 h-4 rounded-full bg-white shadow transition-transform ${isFeatured ? "translate-x-4" : ""}`} />
            </div>
            <span className="text-[12px] sm:text-sm text-gray-700 dark:text-gray-300 group-hover:text-gray-900 dark:group-hover:text-gray-100 transition-colors">
              Feature this product on the homepage
            </span>
          </button>

          {/* Quick Ship */}
          <button
            type="button"
            onClick={() => { const next = !isQuickShip; setIsQuickShip(next); setInventoryType(next ? "available_now" : "sourced_for_you"); }}
            className="flex items-center gap-3 group"
          >
            <div className={`relative w-10 h-6 rounded-full transition-colors ${isQuickShip ? "bg-sky-500" : "bg-gray-200 dark:bg-gray-700"}`}>
              <span className={`absolute top-1 left-1 w-4 h-4 rounded-full bg-white shadow transition-transform ${isQuickShip ? "translate-x-4" : ""}`} />
            </div>
            <span className="text-[12px] sm:text-sm text-gray-700 dark:text-gray-300 group-hover:text-gray-900 dark:group-hover:text-gray-100 transition-colors">
              {isQuickShip ? "Quick Ship — eligible for expedited shipping" : "Standard shipping timeline"}
            </span>
          </button>

          {/* Clearance */}
          <button
            type="button"
            onClick={() => setIsIsClearance((v) => !v)}
            className="flex items-center gap-3 group"
          >
            <div className={`relative w-10 h-6 rounded-full transition-colors ${isIsClearance ? "bg-orange-500" : "bg-gray-200 dark:bg-gray-700"}`}>
              <span className={`absolute top-1 left-1 w-4 h-4 rounded-full bg-white shadow transition-transform ${isIsClearance ? "translate-x-4" : ""}`} />
            </div>
            <span className="text-[12px] sm:text-sm text-gray-700 dark:text-gray-300 group-hover:text-gray-900 dark:group-hover:text-gray-100 transition-colors">
              {isIsClearance ? "Clearance — shown with clearance badge" : "Not clearance"}
            </span>
          </button>
        </div>
      </section>

      {/* Result */}
      {result?.success && (
        <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 px-4 py-3 text-sm text-emerald-700 dark:text-emerald-400">
          {result.pendingApproval
            ? "Listing submitted for admin approval. It will go live once reviewed."
            : "Product added successfully."}
        </div>
      )}
      {result?.error && (
        <div className="rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 px-4 py-3 text-sm text-red-700 dark:text-red-400">
          {result.error}
        </div>
      )}

      {/* Submit */}
      {isEmployeeMode ? (
        <div className="flex items-center gap-3">
          {onEmployeeSaveDraft && (
            <button
              type="button"
              onClick={handleSaveDraft}
              disabled={isSavingDraft || isSubmitting}
              className="rounded-full border border-gray-300 dark:border-gray-700 text-gray-700 dark:text-gray-300 py-3 px-6 text-sm font-medium hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
            >
              {isSavingDraft ? "Saving…" : draftSavedMsg ?? "Save Draft"}
            </button>
          )}
          <button
            type="submit"
            disabled={isSubmitting || isSavingDraft}
            className="flex-1 rounded-full bg-emerald-700 py-3 text-sm font-medium text-white hover:bg-emerald-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {finishingUploads ? `Finishing uploads (${snap.counts.uploaded}/${snap.counts.total})…` : isSubmitting ? "Saving…" : "Submit for Approval"}
          </button>
        </div>
      ) : (
        <button
          type="submit"
          disabled={isSubmitting}
          className="w-full rounded-full bg-emerald-700 py-3 text-sm font-medium text-white hover:bg-emerald-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {finishingUploads ? `Finishing uploads (${snap.counts.uploaded}/${snap.counts.total})…` : isSubmitting ? "Saving…" : "Add Product"}
        </button>
      )}

      {cropTarget && (
        <ImageCropModal
          src={cropTarget.src}
          fileName={cropTarget.fileName}
          onConfirmCrop={handleCropConfirm}
          onClose={closeCrop}
        />
      )}

      {trimTarget && (
        <VideoTrimModal
          file={trimTarget.file}
          onConfirm={handleTrimConfirm}
          onClose={() => setTrimTarget(null)}
        />
      )}
    </form>
  );
}
