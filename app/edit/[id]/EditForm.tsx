"use client";

import { ImportedCostPricing, appendCostFields, appendExplicitBaseFields, initialCostState, type CostFormState, type ExplicitBaseState } from "@/app/components/pricing/ImportedCostPricing";
import { savedBasePricesFrom } from "@/lib/pricing/base-price";
import { convertImportedCost, DEFAULT_PRICING_SETTINGS, type PricingSettings } from "@/lib/pricing/engine";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { updateProduct, deleteProduct } from "./actions";
import { ImageCropModal, VideoTrimModal } from "@/app/add/MediaCroppers";
import { ImageUploadQueue, newUuid } from "@/lib/product-images/queue";
import { browserQueueApi } from "@/lib/product-images/api-client";
import { makeThumbUrl } from "@/lib/product-images/thumbs";
import { renderCroppedSource } from "@/lib/product-images/crop-client";
import type { CropSpec } from "@/lib/product-images/crop-render";
import { effectiveLogoPlacement, type LogoPlacement } from "@/lib/product-images/placement";
import {
  LogoPlacementSelector,
  TileStatus,
  UploadProgress,
  WatermarkPreview,
  useQueueSnapshot,
  useUnloadGuard,
} from "@/app/add/ImageUploadUI";
import type { Vendor } from "@/types/vendor";
import type { ProductCategory, OptionStatus } from "@/types/product";

interface OptionRow {
  label: string;
  size: string;
  price: string;
  salePrice: string;
  comboOf: number[];
  status: OptionStatus;
  imageIndex: number | null;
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
  { value: "marbling", label: "Marbling", swatch: "marbling-swatch", border: "border-emerald-200/80" },
];

const PLATFORM_COLORS: Record<string, string> = {
  zalo: "bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-400",
  facebook: "bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-400",
  wechat: "bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-400",
  tiktok: "bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300",
  other: "bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400",
};

/**
 * Public URL of a published image's clean (pre-watermark) source:
 * …/jade-images/wm/<id>.webp → …/jade-images/originals/<id>. Null when the
 * image isn't a jade-images wm/ file (e.g. private employee drafts, which
 * never had a separate original).
 */
function cleanSourceUrl(publishedUrl: string): string | null {
  const m = /^(.*\/storage\/v1\/object\/public\/jade-images\/)wm\/([^?#]+)\.[a-z0-9]+(?:[?#].*)?$/i.exec(publishedUrl);
  return m ? `${m[1]}originals/${m[2]}` : null;
}

const PUBLISHED_WM_RE = /^(.*\/storage\/v1\/object\/public\/jade-images\/)(wm\/[^?#]+)/i;

/**
 * Clean-source URLs for published images, recorded source first.
 *
 * Photos listed through background uploads can't be paired by name: after a
 * logo-placement change, wm/<id>-r2.webp is watermarked from
 * originals/<id>-r1. The upload record knows the real source; older images
 * without one keep the name pairing (cleanSourceUrl).
 */
async function resolveCleanSources(publishedUrls: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>(publishedUrls.map((u) => [u, cleanSourceUrl(u)]));
  const parsed = publishedUrls.flatMap((u) => {
    const m = PUBLISHED_WM_RE.exec(u);
    return m ? [{ url: u, base: m[1], wm: m[2] }] : [];
  });
  if (!parsed.length) return out;
  try {
    const res = await fetch("/api/product-images", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "clean-sources", wmPaths: parsed.map((p) => p.wm) }),
    });
    if (res.ok) {
      const { sources = {} } = (await res.json()) as { sources?: Record<string, string> };
      for (const p of parsed) if (sources[p.wm]) out.set(p.url, `${p.base}${sources[p.wm]}`);
    }
  } catch { /* fall back to name pairing */ }
  return out;
}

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

function VendorSearch({ vendors, initialId, onChange }: { vendors: Vendor[]; initialId: string; onChange: (id: string) => void }) {
  const initial = vendors.find((v) => v.id === initialId) ?? null;
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<Vendor | null>(initial);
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

  const select = (v: Vendor) => { setSelected(v); onChange(v.id); setQuery(""); setOpen(false); };
  const clear = () => { setSelected(null); onChange(""); setQuery(""); };

  const inputClass = "w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3.5 py-2.5 text-[12px] sm:text-sm text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-600 focus:border-emerald-500 focus:outline-none focus:ring-1 focus:ring-emerald-500 transition-colors";

  return (
    <div ref={ref} className="relative">
      {selected ? (
        <div className="flex items-center justify-between rounded-lg border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/30 px-3.5 py-2.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${PLATFORM_COLORS[selected.platform]}`}>{selected.platform}</span>
            <span className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">{selected.name}</span>
            <span className="text-xs text-gray-400 font-mono truncate hidden sm:block">{selected.id.slice(0, 8)}…</span>
          </div>
          <button type="button" onClick={clear} className="ml-2 shrink-0 text-gray-400 hover:text-red-500 transition-colors"><XIcon /></button>
        </div>
      ) : (
        <input value={query} onChange={(e) => { setQuery(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)} placeholder="Search by name or ID…" className={inputClass} />
      )}
      {open && !selected && (
        <div className="absolute z-10 mt-1.5 w-full rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 shadow-lg overflow-hidden">
          {filtered.length === 0 ? (
            <p className="px-4 py-3 text-sm text-gray-400">No vendors found.</p>
          ) : (
            <ul className="max-h-52 overflow-y-auto divide-y divide-gray-100 dark:divide-gray-800">
              {filtered.map((v) => (
                <li key={v.id}>
                  <button type="button" onClick={() => select(v)} className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
                    <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${PLATFORM_COLORS[v.platform]}`}>{v.platform}</span>
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">{v.name}</p>
                      <p className="text-xs text-gray-400 font-mono">{v.id}</p>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

interface ProductData {
  id: string;
  name: string;
  category: ProductCategory;
  origin: string;
  images: string[];
  videos: string[];
  color: string[];
  tier: string[];
  size: string | null;
  size_detailed: (number | null)[] | null;
  is_oval: boolean;
  wrist_size: string | null;
  description: string | null;
  blemishes: string | null;
  sourcing_notes: string | null;
  price_display_usd: number | null;
  sale_price_usd: number | null;
  imported_price_vnd: number;
  // migration_139 — absent on legacy products / before the migration
  imported_amount?: number | null;
  imported_currency?: string | null;
  exchange_rate_vnd_per_usd?: number | null;
  exchange_rate_cny_per_usd?: number | null;
  pricing_model_version?: string | null;
  // migration_140 — base selling prices behind the regular / sale price
  base_price_usd?: number | null;
  base_price_source?: string | null;
  sale_base_price_usd?: number | null;
  sale_base_price_source?: string | null;
  show_price: boolean;
  vendor_id: string;
  is_featured: boolean;
  is_clearance: boolean;
  is_published: boolean;
  quick_ship: boolean;
  status: "available" | "sold" | "on_sale" | "archived" | "reserved";
  renewed_at: string | null;
  reserved_until: string | null;
  reserved_for_handle: string | null;
  /** Only populated (and only needed) in employee-edit mode. */
  created_by_employee_id?: string | null;
}

interface InitialOption {
  id: string;
  label: string | null;
  size: number | null;
  price_usd: number | null;
  sale_price_usd: number | null;
  comboOf?: number[] | null;
  status: OptionStatus;
  image_index: number | null;
}

interface Props {
  product: ProductData;
  vendors: Vendor[];
  initialOptions?: InitialOption[];
  /**
   * Rendering/behavior mode. Defaults to "admin" to preserve pre-existing behavior
   * when omitted. "partner" preserves 100% of the old isApprovedUser=true behavior.
   * "employee-edit" hides pricing/vendor/variants and enables the restricted
   * employee submit flow (see onEmployeeSubmit).
   */
  mode?: "admin" | "partner" | "employee-create" | "employee-edit";
  hasPendingApproval?: boolean;
  sku?: string | null;
  /** Existing contributor-reported cost (employee-edit mode only) — product_costs lives in a separate table. */
  initialCostCurrency?: "VND" | "CNY" | null;
  initialCostAmount?: number | null;
  /**
   * Called with an employee-safe FormData (no price/vendor/options fields) instead
   * of the updateProduct server action when mode is "employee-create" or "employee-edit".
   */
  onEmployeeSubmit?: (formData: FormData) => Promise<{ error: string } | void>;
  /**
   * Same employee-safe FormData shape as onEmployeeSubmit, but for the
   * separate "Save Draft" action — saves without submission validation/locking
   * and doesn't navigate away.
   */
  onEmployeeSaveDraft?: (formData: FormData) => Promise<{ error: string } | void>;
  /**
   * Per-employee capability (employee_profiles.can_view_vendors), only
   * consulted in employee modes. The server actions independently re-check
   * this — this prop only controls rendering, never write authorization.
   */
  canViewVendors?: boolean;
  /** Server pricing settings (rates + buffers) for Suggest Price — lib/pricing/settings.ts. */
  pricingSettings?: PricingSettings;
  /** True when the piece has been sold at least once (cost edits don't rewrite past COGS). */
  hasSales?: boolean;
}

export function EditForm({ product, vendors, initialOptions = [], mode = "admin", hasPendingApproval = false, sku, onEmployeeSubmit, onEmployeeSaveDraft, initialCostCurrency, initialCostAmount, canViewVendors = false, pricingSettings = DEFAULT_PRICING_SETTINGS, hasSales = false }: Props) {
  const isApprovedUser = mode === "partner"; // preserves 100% of existing partner behavior/rendering
  const isEmployeeMode = mode === "employee-create" || mode === "employee-edit";
  const router = useRouter();
  const imageInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);

  // ── Two-queue image system ────────────────────────────────────────────────────
  // Accepted = the listing's photos, held in an ImageUploadQueue: published
  // images stay exactly as they are (never re-watermarked); new or re-cropped
  // photos are processed and uploaded in the background as soon as they're
  // confirmed. The published product is untouched until Save.
  type PendingItem =
    | { id: string; kind: "local"; file: File; preview: string | null; processing: "navy" | "beige" | null; error?: string | null; crop?: CropSpec }
    | { id: string; kind: "existing"; url: string; processing: "navy" | "beige" | null; error?: string | null };

  const eNewId = () => newUuid();

  const [pendingImages, setPendingImages] = useState<PendingItem[]>([]);
  const [queue] = useState(() => {
    const q = new ImageUploadQueue({
      sessionId: newUuid(),
      context: "edit",
      productId: product.id,
      category: product.category ?? "",
      placement: effectiveLogoPlacement(product.category, null),
      api: browserQueueApi,
      render: renderCroppedSource,
      uploadOriginals: !(mode === "employee-create" || mode === "employee-edit"),
      // Small thumbnails, not full-resolution decodes (lib/product-images/thumbs.ts).
      previews: { create: (b) => makeThumbUrl(b), revoke: (u) => URL.revokeObjectURL(u) },
    });
    // Existing product images start in Accepted
    for (const url of product.images ?? []) q.addExisting(url, url);
    return q;
  });
  const snap = useQueueSnapshot(queue);
  const acceptedImages = snap.items;
  const [placementOverride, setPlacementOverride] = useState<LogoPlacement | null>(null);
  const [finishingUploads, setFinishingUploads] = useState(false);
  const [brokenPreviews, setBrokenPreviews] = useState<Set<string>>(() => new Set());
  const [cropLoadingId, setCropLoadingId] = useState<string | null>(null);
  const acceptedDragRef = useRef<number | null>(null);
  const [acceptedDragOver, setAcceptedDragOver] = useState<number | null>(null);

  const [existingVideos, setExistingVideos] = useState<string[]>(product.videos ?? []);
  const [newVideos, setNewVideos] = useState<File[]>([]);

  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const [previewVideoUrl, setPreviewVideoUrl] = useState<string | null>(null);
  const [cropTarget, setCropTarget] = useState<{ id: string; src: string; fileName: string; cleanSource?: Blob } | null>(null);
  const [pendingCropTarget, setPendingCropTarget] = useState<{ id: string; src: string; fileName: string } | null>(null);
  const [trimTarget, setTrimTarget] = useState<{ index: number; file: File } | null>(null);

  const addImages = (files: FileList | null) => {
    if (!files) return;
    Array.from(files).forEach((file) => {
      const preview = URL.createObjectURL(file);
      const id = eNewId();
      setPendingImages((prev) => [...prev, { id, kind: "local", file, preview, processing: null }]);
      // Original kept for provenance: uploaded once in the background, linked on Save.
      queue.addOriginal(file, { id });
    });
  };

  const removeQueued = (id: string) => {
    const removedIdx = queue.ids().indexOf(id);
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

  const moveToPending = (id: string) => {
    const item = queue.get(id);
    if (!item) return;
    removeQueued(id);
    if (item.existingPath && !item.file) {
      setPendingImages((prev) => [...prev, { id: eNewId(), kind: "existing", url: item.existingPath!, processing: null }]);
    } else if (item.file) {
      const file = item.file instanceof File ? item.file : new File([item.file], item.name, { type: item.file.type });
      setPendingImages((prev) => [...prev, { id: eNewId(), kind: "local", file, preview: URL.createObjectURL(file), processing: null }]);
    }
  };

  const removeFromPending = (id: string) => {
    setPendingImages((prev) => {
      const item = prev.find((p) => p.id === id);
      if (item?.kind === "local" && item.preview) URL.revokeObjectURL(item.preview);
      return prev.filter((p) => p.id !== id);
    });
  };

  const removeFromAccepted = (id: string) => removeQueued(id);

  const openCrop = (id: string) => {
    const item = queue.get(id);
    if (!item?.file) return;
    setCropTarget({ id, src: URL.createObjectURL(item.file), fileName: item.name });
  };

  const closeCrop = () => setCropTarget((t) => { if (t) URL.revokeObjectURL(t.src); return null; });

  /**
   * Re-crop a published photo. It must start from its clean, un-watermarked
   * source (originals/<id> next to wm/<id>.webp) — cropping the published
   * file would put a second logo on top of the first.
   */
  const openCropExisting = async (id: string) => {
    const item = queue.get(id);
    if (!item?.existingPath) return;
    const src = (await resolveCleanSources([item.existingPath])).get(item.existingPath) ?? null;
    if (!src) {
      setResult({ error: "This photo's original isn't available, so it can't be re-cropped without doubling the logo. Upload the photo again instead." });
      return;
    }
    setCropLoadingId(id);
    try {
      const res = await fetch(src);
      if (!res.ok) throw new Error();
      const blob = await res.blob();
      setCropTarget({ id, src: URL.createObjectURL(blob), fileName: item.name, cleanSource: blob });
    } catch {
      setResult({ error: "This photo's original isn't available, so it can't be re-cropped without doubling the logo. Upload the photo again instead." });
    } finally {
      setCropLoadingId(null);
    }
  };

  // Accept a pending image into the listing; go straight to cropping new photos.
  const skipImage = (id: string) => {
    const item = pendingImages.find((p) => p.id === id);
    if (!item) return;
    if (item.kind === "existing") {
      queue.addExisting(item.url, item.url);
    } else {
      const newItemId = queue.addLocal(item.file, item.file.name, item.crop ? { crop: item.crop } : {});
      if (!item.crop && item.preview) openCrop(newItemId);
    }
  };

  // AI Navy/Beige background replacement — disabled for now (not in use, but
  // may come back), so processImageBg is commented out rather than deleted.
  // The Navy/Beige buttons that called this were removed from the pending-
  // image action row below; "Skip" (which still works) is the only action
  // needed to accept a pending image as-is while this is off.
  /*
  async function processImageBg(id: string, mode: "navy" | "beige") {
    const item = pendingImages.find((p) => p.id === id);
    if (!item) return;
    setPendingImages((prev) => prev.map((p) => p.id === id ? { ...p, processing: mode, error: null } : p));
    try {
      let body: { imageBase64?: string; imageUrl?: string; backgroundMode: "navy" | "beige" };
      if (item.kind === "existing") {
        // Route fetches originals/ for existing wm/ images — no logo sent to OpenAI
        body = { imageUrl: item.url, backgroundMode: mode };
      } else {
        const imageBase64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.onerror = reject;
          reader.readAsDataURL(item.file);
        });
        body = { imageBase64, backgroundMode: mode };
      }
      const res = await fetch("/api/image/process-background", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await res.json() as { success: boolean; processedBase64?: string; error?: string };
      if (!json.success || !json.processedBase64) throw new Error(json.error ?? "Processing failed");
      const byteStr = atob(json.processedBase64);
      const bytes = new Uint8Array(byteStr.length);
      for (let i = 0; i < byteStr.length; i++) bytes[i] = byteStr.charCodeAt(i);
      const blob = new Blob([bytes], { type: "image/png" });
      const stem = (item.kind === "existing"
        ? (item.url.split("/").pop()?.split("?")[0] ?? "image")
        : item.file.name
      ).replace(/\.[^.]+$/, "");
      const processedFile = new File([blob], `${stem}_ai_${mode}.png`, { type: "image/png" });
      const preview = URL.createObjectURL(processedFile);
      setAcceptedImages((prev) => [...prev, { id: eNewId(), kind: "new", file: processedFile, preview }]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Processing failed";
      setPendingImages((prev) => prev.map((p) => p.id === id ? { ...p, error: msg } : p));
    } finally {
      setPendingImages((prev) => prev.map((p) => p.id === id ? { ...p, processing: null } : p));
    }
  }
  */

  // Crop confirmed: the modal closes at once; render + upload run in the background.
  const handleCropConfirm = (crop: CropSpec) => {
    if (!cropTarget) return;
    queue.setCrop(cropTarget.id, crop, cropTarget.cleanSource ? { file: cropTarget.cleanSource } : {});
    closeCrop();
  };

  // A crop chosen while still in Pending is remembered and applied on accept
  // (always from the untouched original).
  const handlePendingCropConfirm = (crop: CropSpec) => {
    if (!pendingCropTarget) return;
    setPendingImages((prev) => prev.map((p) => (p.id === pendingCropTarget.id && p.kind === "local" ? { ...p, crop } : p)));
    setPendingCropTarget(null);
  };

  const handleTrimConfirm = (trimmedFile: File) => {
    if (!trimTarget) return;
    setNewVideos((prev) => {
      const updated = [...prev];
      updated[trimTarget.index] = trimmedFile;
      return updated;
    });
    setTrimTarget(null);
  };

  const [imageDragging, setImageDragging] = useState(false);
  const [videoDragging, setVideoDragging] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [result, setResult] = useState<{ success?: boolean; error?: string; pendingApproval?: boolean } | null>(null);
  const [renewedAt, setRenewedAt] = useState<string | null>(product.renewed_at ?? null);
  const [isRenewing, setIsRenewing] = useState(false);
  const [renewMsg, setRenewMsg] = useState<string | null>(null);

  const [vendorId, setVendorId] = useState(product.vendor_id);
  const [selectedColors, setSelectedColors] = useState<string[]>(product.color ?? []);
  const [selectedTiers, setSelectedTiers] = useState<string[]>(product.tier ?? []);
  const [isFeatured, setIsFeatured] = useState(product.is_featured);
  const [isPublished, setIsPublished] = useState(product.is_published);
  const [isQuickShip, setIsQuickShip] = useState(product.quick_ship ?? false);
  const [isIsClearance, setIsIsClearance] = useState(product.is_clearance ?? false);
  const [showPrice, setShowPrice] = useState(product.show_price ?? true);
  const [status, setStatus] = useState<"available" | "sold" | "on_sale" | "archived" | "reserved">(product.status ?? "available");

  // Reservation state
  const [reservationCode, setReservationCode] = useState("");
  const [reservationCustomerName, setReservationCustomerName] = useState(product.reserved_for_handle ?? "");
  const [reservationCustomerEmail, setReservationCustomerEmail] = useState("");
  const [reservationCustomerNote, setReservationCustomerNote] = useState("");
  // Amount for the NEXT deposit link only — a reservation can have any number
  // of installments, each generated separately, so there's no single stored
  // "the deposit amount" for the reservation anymore.
  const [nextDepositAmount, setNextDepositAmount] = useState("");
  const [deposits, setDeposits] = useState<{ id: string; amountUsd: number; paidAt: string }[]>([]);
  const [reservationExpiresAt, setReservationExpiresAt] = useState(
    product.reserved_until
      ? new Date(product.reserved_until).toISOString().slice(0, 16)
      : (() => {
          const d = new Date();
          d.setDate(d.getDate() + 7);
          return d.toISOString().slice(0, 16);
        })()
  );
  const [reservationId, setReservationId] = useState<string | null>(null);
  const [reservationSaving, setReservationSaving] = useState(false);
  const [reservationMsg, setReservationMsg] = useState<string | null>(null);
  const [reservationError, setReservationError] = useState<string | null>(null);
  const [depositLinkLoading, setDepositLinkLoading] = useState(false);

  const [isOval, setIsOval] = useState(product.is_oval ?? false);
  const [wristSize, setWristSize] = useState(product.wrist_size ?? "");
  // Employee mode only — the single Cost of Goods field shown in place of the Pricing section.
  const [costCurrency, setCostCurrency] = useState<"VND" | "CNY">(initialCostCurrency ?? "VND");
  const [costAmount, setCostAmount] = useState(initialCostAmount != null ? String(initialCostAmount) : "");
  const employeeConverted = costAmount ? convertImportedCost(costAmount.replace(/,/g, ""), costCurrency, pricingSettings.rates) : null;

  const [form, setForm] = useState({
    name: product.name,
    category: product.category,
    origin: product.origin,
    size: product.size ?? "",
    description: product.description ?? "",
    blemishes: product.blemishes ?? "",
    sourcing_notes: product.sourcing_notes ?? "",
    price_display_usd: product.price_display_usd != null ? String(product.price_display_usd) : "",
    sale_price_usd: product.sale_price_usd != null ? String(product.sale_price_usd) : "",
    imported_price_vnd: String(product.imported_price_vnd),
  });
  const initSizeDetailed = (): string[] => {
    const sd = product.size_detailed;
    if ((product.is_oval ?? false) && sd && sd.length >= 4) {
      return [0, 1, 2, 3].map((i) => (sd[i] != null ? String(sd[i]) : ""));
    }
    return [0, 1, 2].map((i) => (sd?.[i] != null ? String(sd[i]) : ""));
  };
  const [sizeDetailed, setSizeDetailed] = useState<string[]>(initSizeDetailed);
  // Imported cost: the product's own saved currency/amount/rates. A legacy
  // product (no recorded rate) shows its VND cost with today's default rates
  // for preview only — nothing cost-related is saved unless it's changed.
  const isLegacyCost = !product.imported_currency && (product.imported_price_vnd ?? 0) > 0;
  const [initialCost] = useState<CostFormState>(() => initialCostState(pricingSettings, product.imported_currency
    ? { currency: product.imported_currency, amount: product.imported_amount ?? null, vndPerUsd: product.exchange_rate_vnd_per_usd ?? null, cnyPerUsd: product.exchange_rate_cny_per_usd ?? null }
    : { currency: "VND", amount: product.imported_price_vnd || null }));
  const [cost, setCost] = useState<CostFormState>(initialCost);
  const [explicitBase, setExplicitBase] = useState<ExplicitBaseState>({ regular: "", sale: "" });
  const costDirty = JSON.stringify(cost) !== JSON.stringify(initialCost);

  const blankRow = (): OptionRow => ({
    label: "",
    size: "",
    price: "",
    salePrice: "",
    comboOf: [],
    status: "available",
    imageIndex: null,
  });
  // Has variants = more than one option, or single option with a label
  const [hasVariants, setHasVariants] = useState(
    initialOptions.some(
      (o) =>
        o.label ||
        o.size != null ||
        o.price_usd != null ||
        o.sale_price_usd != null
    )
  );
  const [optionRows, setOptionRows] = useState<OptionRow[]>(
    initialOptions.length > 0
      ? initialOptions.map((o) => ({
        label: o.label ?? "",
        size: o.size != null ? String(o.size) : "",
        price: o.price_usd != null ? String(o.price_usd) : "",
        salePrice: o.sale_price_usd != null ? String(o.sale_price_usd) : "",
        comboOf: o.comboOf ?? [],
        status: o.status,
        imageIndex: o.image_index ?? null,
      }))
      : [blankRow()]
  );

  // Load existing reservation on mount (admin only)
  useEffect(() => {
    if (isApprovedUser || product.status !== "reserved") return;
    fetch(`/api/admin/reservations?productId=${product.id}`)
      .then((r) => r.json())
      .then(({ reservation, deposits: depositRows }) => {
        if (reservation) {
          setReservationId(reservation.id);
          if (reservation.customer_name) setReservationCustomerName(reservation.customer_name);
          if (reservation.customer_email) setReservationCustomerEmail(reservation.customer_email);
          if (reservation.customer_note) setReservationCustomerNote(reservation.customer_note);
          if (reservation.expires_at) setReservationExpiresAt(new Date(reservation.expires_at).toISOString().slice(0, 16));
        }
        if (Array.isArray(depositRows)) {
          setDeposits(depositRows.map((d: { id: string; amountUsd: number; paidAt: string }) => ({ id: d.id, amountUsd: d.amountUsd, paidAt: d.paidAt })));
        }
      })
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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

  const set = (field: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setForm((f) => ({ ...f, [field]: e.target.value }));

  const toggleColor = (color: string) =>
    setSelectedColors((prev) => prev.includes(color) ? prev.filter((c) => c !== color) : [...prev, color]);

  const removeExistingVideo = (i: number) => setExistingVideos((prev) => prev.filter((_, idx) => idx !== i));

  // Listing-level logo placement: category default unless chosen by hand.
  // Applies to new and re-cropped photos; published photos keep their logo
  // unless "Re-apply to published photos" is used (from their clean source).
  const logoPlacement = effectiveLogoPlacement(form.category, placementOverride);
  useEffect(() => {
    queue.setCategory(form.category);
    queue.setPlacement(logoPlacement);
  }, [queue, form.category, logoPlacement]);
  useUnloadGuard((snap.counts.queued + snap.counts.processing + snap.counts.uploading) > 0);
  const [reapplying, setReapplying] = useState(false);
  const publishedCount = acceptedImages.filter((it) => it.existingPath && !it.file).length;

  const reapplyToPublished = async () => {
    setReapplying(true);
    let missing = 0;
    try {
      const published = queue.getSnapshot().items.filter((it) => it.existingPath && !it.file);
      const cleanSources = await resolveCleanSources(published.map((it) => it.existingPath!));
      for (const it of published) {
        const src = cleanSources.get(it.existingPath!) ?? null;
        const res = src ? await fetch(src).catch(() => null) : null;
        if (!res?.ok) { missing++; continue; }
        queue.setCrop(it.id, null, { file: await res.blob() });
      }
    } finally {
      setReapplying(false);
    }
    if (missing) {
      setResult({ error: `${missing} published photo${missing === 1 ? " has" : "s have"} no clean original, so ${missing === 1 ? "it keeps" : "they keep"} the current logo (re-watermarking would double it).` });
    }
  };

  /** Leaving without saving: drop this session's background uploads (published images untouched). */
  const leave = (href: string) => {
    void queue.discard();
    router.push(href);
  };
  const removeNewVideo = (i: number) => setNewVideos((prev) => prev.filter((_, idx) => idx !== i));

  /**
   * Images are already uploading in the background; Save only waits for what
   * is still in flight. As before, photos left in Pending are saved to the
   * listing too: local ones are added as-is (or with their pending crop).
   */
  const uploadNewFiles = async () => {
    const leftover = pendingImages.filter((p): p is Extract<PendingItem, { kind: "local" }> => p.kind === "local");
    for (const item of leftover) queue.addLocal(item.file, item.file.name, { crop: item.crop ?? null });
    if (leftover.length) {
      setPendingImages((prev) => prev.filter((p) => p.kind !== "local"));
    }
    const blocked = queue.blocker();
    if (blocked) throw new Error(blocked);
    if (!queue.isIdle()) {
      setFinishingUploads(true);
      try { await queue.whenIdle(); } finally { setFinishingUploads(false); }
    }
    const stillBlocked = queue.blocker();
    if (stillBlocked) throw new Error(stillBlocked);
    const orderedImageUrls = queue.finalPaths();
    // kind: "existing" pending items — pulled back for reprocessing but not yet done; keep as-is
    for (const item of pendingImages) if (item.kind === "existing") orderedImageUrls.push(item.url);

    // Provenance for existing images pulled into Pending (no upload — just links wm → originals)
    for (const item of pendingImages) {
      if (!sku) continue;
      if (item.kind === "existing") {
        await fetch("/api/image/record-original", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ wmUrl: item.url, sku, vendor_id: vendorId || null }),
        }).catch((e) => console.warn("[record-original] existing:", e));
      }
    }

    // Videos
    const videoUrls: string[] = [];
    for (const file of newVideos) {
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
    return { orderedImageUrls, videoUrls };
  };

  const handleSetReservation = async () => {
    if (!reservationCode.trim() || !reservationExpiresAt) {
      setReservationError("Reservation code and expiry date are required.");
      return;
    }
    setReservationSaving(true);
    setReservationMsg(null);
    setReservationError(null);
    try {
      const res = await fetch("/api/admin/reservations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          productId: product.id,
          code: reservationCode,
          customerName: reservationCustomerName || undefined,
          customerEmail: reservationCustomerEmail || undefined,
          customerNote: reservationCustomerNote || undefined,
          expiresAt: new Date(reservationExpiresAt).toISOString(),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setReservationError(data.error ?? "Failed to save reservation.");
      } else {
        setReservationId(data.reservationId);
        setStatus("reserved");
        setDeposits([]);
        setReservationMsg("Reservation saved. Product is now reserved.");
      }
    } catch {
      setReservationError("Unexpected error. Please try again.");
    } finally {
      setReservationSaving(false);
    }
  };

  const handleCancelReservation = async () => {
    const rid = reservationId;
    if (!rid) return;
    if (deposits.length > 0) {
      const total = deposits.reduce((s, d) => s + d.amountUsd, 0);
      if (!confirm(`This reservation has $${total.toLocaleString()} in deposits already collected. Cancelling does NOT refund them automatically — you'll need to issue a refund separately. Continue?`)) {
        return;
      }
    }
    setReservationSaving(true);
    setReservationMsg(null);
    setReservationError(null);
    try {
      const res = await fetch(`/api/admin/reservations/${rid}`, { method: "DELETE" });
      const data = await res.json();
      if (!res.ok) {
        setReservationError(data.error ?? "Failed to cancel reservation.");
      } else {
        setReservationId(null);
        setStatus("available");
        setReservationCode("");
        setDeposits([]);
        setReservationMsg("Reservation cancelled. Product is now available.");
      }
    } catch {
      setReservationError("Unexpected error. Please try again.");
    } finally {
      setReservationSaving(false);
    }
  };

  const handleGenerateDepositLink = async () => {
    const rid = reservationId;
    if (!rid) {
      setReservationError("Save the reservation first before generating a deposit link.");
      return;
    }
    const amountUsd = parseFloat(nextDepositAmount);
    if (!Number.isFinite(amountUsd) || amountUsd <= 0) {
      setReservationError("Enter a positive amount for this installment.");
      return;
    }
    setDepositLinkLoading(true);
    setReservationMsg(null);
    setReservationError(null);
    try {
      const res = await fetch(`/api/admin/reservations/${rid}/deposit-checkout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amountUsd, customerEmail: reservationCustomerEmail || undefined }),
      });
      const data = await res.json();
      if (!res.ok) {
        setReservationError(data.error ?? "Failed to generate deposit link.");
      } else if (data.url) {
        await navigator.clipboard.writeText(data.url).catch(() => {});
        setReservationMsg(`Deposit link for $${amountUsd.toLocaleString()} copied to clipboard: ${data.url}`);
        setNextDepositAmount("");
      }
    } catch {
      setReservationError("Unexpected error. Please try again.");
    } finally {
      setDepositLinkLoading(false);
    }
  };

  const handleRenew = async () => {
    setIsRenewing(true);
    setRenewMsg(null);
    try {
      const res = await fetch(`/api/admin/products/${product.id}/renew`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) { setRenewMsg(data.error ?? "Renew failed."); return; }
      setRenewedAt(data.renewed_at);
      setRenewMsg("Listing renewed — it will now appear first.");
    } finally {
      setIsRenewing(false);
    }
  };

  // Shared by both employee actions (Save Draft / Submit for Approval).
  const buildEmployeeFormData = async () => {
    const { orderedImageUrls, videoUrls } = await uploadNewFiles();
    const fd = new FormData();
    fd.append("productId", product.id);
    fd.append("name", form.name);
    fd.append("category", form.category);
    fd.append("origin", form.origin);
    fd.append("size", form.size);
    fd.append("description", form.description);
    fd.append("blemishes", form.blemishes);
    if (form.sourcing_notes) fd.append("sourcing_notes", form.sourcing_notes);
    fd.append("is_featured", String(isFeatured));
    fd.append("is_published", String(isPublished));
    fd.append("quick_ship", String(isQuickShip));
    fd.append("is_clearance", String(isIsClearance));
    fd.append("show_price", String(showPrice));
    fd.append("status", status);
    fd.append("is_oval", String(isOval));
    fd.append("wrist_size", wristSize);
    sizeDetailed.forEach((v, i) => fd.append(`size_detailed_${i}`, v));
    selectedColors.forEach((c) => fd.append("color", c));
    selectedTiers.forEach((t) => fd.append("tier", t));
    orderedImageUrls.forEach((url) => fd.append("imageUrls", url));
    [...existingVideos, ...videoUrls].forEach((url) => fd.append("videoUrls", url));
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
      setNewVideos([]);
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
    // admin/partner updateProduct server action. The admin/partner path below is untouched.
    if (isEmployeeMode) {
      if (!form.name.trim()) {
        setResult({ error: "Name is required." });
        return;
      }
      if (acceptedImages.length === 0) {
        setResult({ error: "At least one photo is required to submit." });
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
        setNewVideos([]);
      } catch (err) {
        setResult({ error: err instanceof Error ? err.message : "Something went wrong" });
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    if (hasVariants && status === "sold" && optionRows.some((r) => r.status !== "sold")) {
      setResult({ error: "All variants must be marked as Sold before the product can be marked Sold." });
      return;
    }
    setIsSubmitting(true);
    setResult(null);
    try {
      const { orderedImageUrls, videoUrls } = await uploadNewFiles();
      const fd = new FormData();
      Object.entries(form).forEach(([k, v]) => fd.append(k, v));
      // Cost is sent in structured fields, and only when it was changed —
      // an untouched legacy cost is never re-derived at today's rates.
      fd.delete("imported_price_vnd");
      if (!isApprovedUser && costDirty) {
        appendCostFields(fd, cost);
        fd.set("cost_dirty", "true");
      }
      if (!isApprovedUser) appendExplicitBaseFields(fd, explicitBase);
      fd.append("vendor_id", vendorId);
      fd.append("is_featured", String(isFeatured));
      fd.append("is_published", String(isPublished));
      fd.append("quick_ship", String(isQuickShip));
      fd.append("is_clearance", String(isIsClearance));
      fd.append("show_price", String(showPrice));
      fd.append("status", status);
      fd.append("is_oval", String(isOval));
      fd.append("wrist_size", wristSize);
      sizeDetailed.forEach((v, i) => fd.append(`size_detailed_${i}`, v));
      selectedColors.forEach((c) => fd.append("color", c));
      selectedTiers.forEach((t) => fd.append("tier", t));
      orderedImageUrls.forEach((url) => fd.append("imageUrls", url));
      [...existingVideos, ...videoUrls].forEach((url) => fd.append("videoUrls", url));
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

      const res = await updateProduct(product.id, fd);
      if (res.error) {
        setResult({ error: res.error });
      } else {
        setResult({ success: true, pendingApproval: res.pendingApproval });
        setNewVideos([]);
      }
    } catch (err) {
      setResult({ error: err instanceof Error ? err.message : "Something went wrong" });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDelete = async () => {
    setIsDeleting(true);
    const res = await deleteProduct(product.id);
    if (res.error) {
      setResult({ error: res.error });
      setIsDeleting(false);
      setShowDeleteConfirm(false);
    } else {
      router.push("/edit");
    }
  };

  const inputClass = "w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3.5 py-2.5 text-sm sm:text-[15px] text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-600 focus:border-emerald-500 focus:outline-none focus:ring-1 focus:ring-emerald-500 transition-colors";
  const labelClass = "block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5";

  return (
    <form onSubmit={handleSubmit} className="space-y-6">

      {/* Pending approval notice */}
      {hasPendingApproval && !result?.success && (
        <div className="rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 px-4 py-3 text-sm text-amber-700 dark:text-amber-400">
          {isApprovedUser
            ? "This listing is awaiting admin approval. You can update your submission below."
            : "This listing has a pending edit from a partner awaiting your approval."}
        </div>
      )}

      {/* Basic Info */}
      <section className="rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-3 py-4 sm:px-6 sm:py-6">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-gray-400 dark:text-gray-500 mb-5">Basic Info</h2>
        <div className="space-y-4">
          <div>
            <label className={labelClass}>Product Name <span className="text-red-400">*</span></label>
            <input required value={form.name} onChange={set("name")} className={inputClass} />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Category <span className="text-red-400">*</span></label>
              <select required value={form.category} onChange={set("category")} className={inputClass}>
                {CATEGORIES.map((c) => <option key={c} value={c}>{c.charAt(0).toUpperCase() + c.slice(1)}</option>)}
              </select>
            </div>
            {(!isEmployeeMode || canViewVendors) && (
              <div>
                <label className={labelClass}>Vendor {!isEmployeeMode && <span className="text-red-400">*</span>}</label>
                {isEmployeeMode && vendors.length === 0 ? (
                  <p className="text-sm text-gray-400 dark:text-gray-500 py-2">No vendors yet.</p>
                ) : (
                  <VendorSearch vendors={vendors} initialId={vendorId} onChange={setVendorId} />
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
              {selectedColors.length > 0 && <span className="ml-2 font-normal text-gray-400 dark:text-gray-500">{selectedColors.join(", ")}</span>}
            </label>
            <div className="flex flex-wrap gap-2">
              {COLORS.map((c) => {
                const active = selectedColors.includes(c.value);
                return (
                  <button key={c.value} type="button" onClick={() => toggleColor(c.value)}
                    className={`flex items-center gap-2 rounded-full px-3.5 py-1.5 text-sm border transition-all ${active ? "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400 font-medium" : "border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-400 hover:border-gray-300 dark:hover:border-gray-600"}`}>
                    <span className={`w-3.5 h-3.5 rounded-full shrink-0 border ${c.swatch} ${c.border ?? "border-transparent"}`} />
                    {c.label}
                  </button>
                );
              })}
            </div>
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
                    className={`px-3.5 py-1.5 rounded-full text-sm border transition-all ${active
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
            <input type="text" value={form.size} onChange={set("size")} placeholder="e.g. 54, 7.2–7.5, Varies" className={inputClass} />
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
                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${isOval ? "bg-emerald-500" : "bg-gray-300 dark:bg-gray-600"}`}
              >
                <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform ${isOval ? "translate-x-4" : "translate-x-1"}`} />
              </button>
              <span className="text-sm text-gray-700 dark:text-gray-300">Oval bangle</span>
            </div>
          )}

          <div>
            <label className={labelClass}>
              Detailed Dimensions
              <span className="ml-2 font-normal text-gray-400 dark:text-gray-500">
                {isOval && form.category === "bangle" ? "long dia × short dia × width × thickness" : "size × width × thickness"} (mm)
              </span>
            </label>
            <div className={`grid gap-3 ${isOval && form.category === "bangle" ? "grid-cols-4" : "grid-cols-3"}`}>
              {(isOval && form.category === "bangle"
                ? ["Long Dia", "Short Dia", "Width", "Thickness"]
                : ["Size", "Width", "Thickness"]
              ).map((label, i) => (
                <input
                  key={i}
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder={label}
                  value={sizeDetailed[i] ?? ""}
                  onChange={(e) => setSizeDetailed((prev) => { const next = [...prev]; next[i] = e.target.value; return next; })}
                  className={inputClass}
                />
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
      <section className="rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-3 py-4 sm:px-6 sm:py-6">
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
              <p className="text-sm text-gray-500 dark:text-gray-400 text-[12px]">Drop new images or <span className="text-amber-500 dark:text-amber-400 font-medium">browse</span></p>
              <input ref={imageInputRef} type="file" multiple accept=".heic,.jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf" className="hidden" onChange={(e) => addImages(e.target.files)} />
            </div>

            {pendingImages.length > 0 && (
              <div className="mt-3 grid grid-cols-3 gap-3 sm:grid-cols-4">
                {pendingImages.map((item) => {
                  const preview = item.kind === "local" ? item.preview : item.url;
                  return (
                    <div key={item.id} className="relative group rounded-xl border-2 border-dashed border-amber-300 dark:border-amber-700 bg-amber-50/30 dark:bg-amber-950/10 overflow-hidden">
                      <div className="relative aspect-square">
                        {preview ? (
                          <img src={preview} alt="pending" className="w-full h-full object-cover" />
                        ) : (
                          <div className="w-full h-full flex items-center justify-center text-2xl bg-gray-100 dark:bg-gray-800">📄</div>
                        )}
                        {item.processing && (
                          <div className="absolute inset-0 bg-black/50 flex items-center justify-center">
                            <span className="text-white text-xs font-semibold animate-pulse">
                              {item.processing === "navy" ? "AI Navy…" : "AI Beige…"}
                            </span>
                          </div>
                        )}
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); removeFromPending(item.id); }}
                          className="absolute top-1 right-1 w-5 h-5 rounded-full bg-red-500 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity shadow text-xs"
                        >
                          <XIcon />
                        </button>
                        {item.kind === "local" && item.crop && (
                          <span className="absolute bottom-1 left-1 text-[9px] font-semibold bg-emerald-600/90 text-white px-1 py-0.5 rounded-sm leading-none">Crop set</span>
                        )}
                        {item.kind === "local" && item.preview && !item.processing && (
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); setPendingCropTarget({ id: item.id, src: item.preview!, fileName: item.file.name }); }}
                            className="absolute bottom-1 right-1 w-6 h-6 rounded-md bg-black/60 text-white flex items-center justify-center opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity hover:bg-emerald-600"
                            title="Crop"
                          >
                            <CropIcon />
                          </button>
                        )}
                      </div>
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
                  );
                })}
              </div>
            )}
          </div>

          {/* ── Accepted ───────────────────────────────────────────── */}
          <LogoPlacementSelector
            category={form.category}
            override={placementOverride}
            onChange={setPlacementOverride}
            note={publishedCount ? "Published photos keep their current logo unless you re-apply it." : undefined}
          />
          {publishedCount > 0 && (
            <button
              type="button"
              onClick={reapplyToPublished}
              disabled={reapplying}
              className="text-xs text-emerald-700 dark:text-emerald-400 hover:underline disabled:opacity-50"
            >
              {reapplying ? "Preparing…" : `Re-apply logo placement to ${publishedCount} published photo${publishedCount === 1 ? "" : "s"} (from clean originals)`}
            </button>
          )}
          <UploadProgress
            snap={snap}
            onRetryAll={() => queue.retryAllFailed()}
            onRetryOriginals={() => queue.retryOriginals()}
          />
          {acceptedImages.length > 0 && (
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-wider text-emerald-600 dark:text-emerald-400 mb-2">
                Accepted — saved to listing
              </p>
              <div className="grid grid-cols-4 gap-3 sm:grid-cols-6">
                {acceptedImages.map((item, i) => {
                  const preview = item.previewUrl;
                  const broken = brokenPreviews.has(item.id);
                  const isPublished = !!item.existingPath && !item.file;
                  return (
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
                        {preview && !broken ? (
                          <img
                            src={preview}
                            alt="accepted"
                            className="w-full h-full object-cover pointer-events-none"
                            onError={() => setBrokenPreviews((prev) => new Set(prev).add(item.id))}
                          />
                        ) : (
                          <div className="w-full h-full bg-gray-100 dark:bg-gray-800 flex items-center justify-center text-lg">🪨</div>
                        )}
                        {/* Published photos already carry their logo in the pixels. */}
                        {!isPublished && item.crop !== undefined && <WatermarkPreview placement={logoPlacement} />}
                        <TileStatus item={item} onRetry={() => queue.retry(item.id)} />
                      </div>
                      {/* Remove */}
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); removeFromAccepted(item.id); }}
                        className="absolute -top-1.5 -right-1.5 z-20 w-5 h-5 rounded-full bg-red-500 text-white flex items-center justify-center opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity shadow"
                      >
                        <XIcon />
                      </button>
                      {item.status === "awaiting_crop" ? (
                        <div className="absolute inset-x-1 top-1/2 -translate-y-1/2 z-20 flex flex-col gap-1">
                          {item.file && !broken && (
                            <button type="button" onClick={(e) => { e.stopPropagation(); openCrop(item.id); }}
                              className="rounded-md bg-emerald-600 text-white text-[10px] font-semibold py-1 hover:bg-emerald-500">
                              Crop
                            </button>
                          )}
                          <button type="button" onClick={(e) => { e.stopPropagation(); queue.setCrop(item.id, null); }}
                            className="rounded-md bg-black/60 text-white text-[10px] font-semibold py-1 hover:bg-black/80"
                            title="Upload this photo without cropping">
                            Use as-is
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={cropLoadingId === item.id}
                          onClick={(e) => { e.stopPropagation(); if (isPublished) void openCropExisting(item.id); else openCrop(item.id); }}
                          className="absolute top-1 right-1 z-20 w-6 h-6 rounded-md bg-black/60 text-white flex items-center justify-center opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity hover:bg-emerald-600 disabled:opacity-60"
                          title={isPublished ? "Re-crop from the clean original" : "Re-crop (from the original)"}
                        >
                          {cropLoadingId === item.id ? "…" : <CropIcon />}
                        </button>
                      )}
                      {/* Re-process: move to pending */}
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); moveToPending(item.id); }}
                        className="absolute bottom-5 left-1 z-20 px-1.5 py-0.5 rounded text-[8px] font-bold uppercase tracking-wide bg-amber-500/80 text-white opacity-0 group-hover:opacity-100 transition-opacity leading-none"
                        title="Move to Pending to re-process"
                      >
                        Re-process
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Existing videos */}
        {existingVideos.length > 0 && (
          <div className="mb-4">
            <p className={labelClass}>Current Videos</p>
            <ul className="space-y-2">
              {existingVideos.map((url, i) => (
                <li key={url} className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 overflow-hidden">
                  <div className="flex items-center justify-between px-3.5 py-2.5">
                    <button type="button" onClick={() => setPreviewVideoUrl(previewVideoUrl === url ? null : url)}
                      className="flex items-center gap-2.5 min-w-0 text-left hover:text-emerald-600 dark:hover:text-emerald-400 transition-colors">
                      <span className="text-emerald-600 dark:text-emerald-400 shrink-0"><VideoIcon /></span>
                      <span className="text-xs text-gray-500 dark:text-gray-400 truncate font-mono">{url.split("/").pop()?.split("?")[0]}</span>
                      <span className="text-xs text-emerald-600 dark:text-emerald-400 shrink-0 font-medium">{previewVideoUrl === url ? "Hide" : "Play"}</span>
                    </button>
                    <button type="button" onClick={() => { removeExistingVideo(i); if (previewVideoUrl === url) setPreviewVideoUrl(null); }}
                      className="ml-3 text-gray-400 hover:text-red-500 transition-colors shrink-0"><XIcon /></button>
                  </div>
                  {previewVideoUrl === url && (
                    <video src={url} controls playsInline muted className="w-full max-h-72 bg-black" />
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Add new videos */}
        <div>
          <label className={labelClass}>Add Videos (.mov, .mp4)</label>
          <div onDragOver={(e) => { e.preventDefault(); setVideoDragging(true); }} onDragLeave={() => setVideoDragging(false)}
            onDrop={(e) => { e.preventDefault(); setVideoDragging(false); const files = Array.from(e.dataTransfer.files).filter(f => /\.(mov|mp4)$/i.test(f.name)); setNewVideos(prev => [...prev, ...files]); }}
            onClick={() => videoInputRef.current?.click()}
            className={`flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed px-6 py-6 cursor-pointer transition-colors ${videoDragging ? "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/30" : "border-gray-200 dark:border-gray-700 hover:border-emerald-400 dark:hover:border-emerald-600 hover:bg-gray-50 dark:hover:bg-gray-800/50"}`}>
            <VideoIcon />
            <p className="text-sm text-gray-500 dark:text-gray-400">Drop or <span className="text-emerald-600 dark:text-emerald-400 font-medium">browse</span></p>
            <input ref={videoInputRef} type="file" multiple accept=".mov,.mp4,video/quicktime,video/mp4" className="hidden" onChange={(e) => setNewVideos(prev => [...prev, ...Array.from(e.target.files ?? [])])} />
          </div>
          {newVideos.length > 0 && (
            <ul className="mt-3 space-y-2">
              {newVideos.map((file, i) => (
                <li key={i} className="flex items-center justify-between rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 px-3.5 py-2.5">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="text-emerald-600 dark:text-emerald-400 shrink-0"><VideoIcon /></span>
                    <span className="text-sm text-gray-700 dark:text-gray-300 truncate">{file.name}</span>
                    <span className="text-xs text-gray-400 shrink-0">{(file.size / 1024 / 1024).toFixed(1)} MB</span>
                  </div>
                  <div className="flex items-center gap-2 ml-3 shrink-0">
                    <button type="button" onClick={() => setTrimTarget({ index: i, file })} className="text-gray-400 hover:text-emerald-500 dark:hover:text-emerald-400 transition-colors" title="Trim video">
                      <ScissorsIcon />
                    </button>
                    <button type="button" onClick={() => removeNewVideo(i)} className="text-gray-400 hover:text-red-500 transition-colors"><XIcon /></button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {/* Details */}
      <section className="rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-3 py-4 sm:px-6 sm:py-6">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-gray-400 dark:text-gray-500 mb-5">Details</h2>
        <div className="space-y-4">
          <div>
            <label className={labelClass}>Description</label>
            <textarea rows={3} value={form.description} onChange={set("description")} className={inputClass} />
          </div>
          <div>
            <label className={labelClass}>Blemishes</label>
            <textarea rows={2} value={form.blemishes} onChange={set("blemishes")} className={inputClass} />
          </div>
          <div>
            <label className={labelClass}>Source / vendor notes</label>
            <textarea rows={2} value={form.sourcing_notes} onChange={set("sourcing_notes")} className={inputClass} placeholder="Original AI prompt / vendor notes used to generate this listing's copy" />
          </div>
        </div>
      </section>

      {/* Pricing — admin/partner only. Employees get the restricted Cost section instead. */}
      {isEmployeeMode ? (
        <section className="rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-3 py-4 sm:px-6 sm:py-6">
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
        <section className="rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-3 py-4 sm:px-6 sm:py-6">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-gray-400 dark:text-gray-500 mb-5">Pricing</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Listing Price (USD)</label>
              <div className="flex flex-wrap gap-2">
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
              <p className="mt-1 text-xs text-gray-400">
                Control visibility with the toggle below.
                {!isApprovedUser && product.pricing_model_version && <> · Pricing: {product.pricing_model_version === "manual" ? "manual" : product.pricing_model_version === "legacy" ? "legacy" : "formula"}</>}
              </p>
            </div>
            {!isApprovedUser && (
              <div className="sm:col-span-2 pt-1">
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
                      : "Price hidden — customers see \"Contact for Price\""}
                  </span>
                </button>
                <p className="mt-1.5 ml-[52px] text-xs text-gray-400">
                  When hidden, the actual price is never sent to the browser.
                </p>
              </div>
            )}
            <div>
              <label className={labelClass}>Sale Price (USD)</label>
              <div className="relative">
                <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-sm text-amber-400">$</span>
                <input type="number" step="0.01" min="0" value={form.sale_price_usd} onChange={set("sale_price_usd")} placeholder="0.00" className={`${inputClass} pl-7 border-amber-300 dark:border-amber-700 focus:border-amber-500 focus:ring-amber-500`} />
              </div>
              <p className="mt-1 text-xs text-gray-400">Shown as the discounted price when status is On Sale</p>
            </div>
            {!isApprovedUser && (
              <ImportedCostPricing
                settings={pricingSettings}
                value={cost}
                onChange={setCost}
                displayPrice={form.price_display_usd}
                onApplyPrice={(p) => setForm((f) => ({ ...f, price_display_usd: String(p) }))}
                persistPreferences={false}
                inputClass={inputClass}
                labelClass={labelClass}
                salePrice={form.sale_price_usd}
                savedBase={savedBasePricesFrom(product as unknown as Record<string, unknown>)}
                explicitBase={explicitBase}
                onExplicitBaseChange={setExplicitBase}
                notice={
                  <>
                    {isLegacyCost && !costDirty && (
                      <p className="text-xs text-gray-400">Legacy cost: no exchange rate was recorded for this product. The preview uses today&apos;s default rates; the cost is only re-saved if you change it.</p>
                    )}
                    {hasSales && costDirty && (
                      <p className="text-xs text-amber-600 dark:text-amber-400">This piece has already sold. Changing its cost won&apos;t change the cost of goods already recorded on past orders.</p>
                    )}
                  </>
                }
              />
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
              Add separate sizes, prices, statuses, or photos for each option.
            </p>
          </div>

          <button
            type="button"
            onClick={() => setHasVariants((v) => !v)}
            className={`shrink-0 rounded-full px-3 py-1.5 text-xs font-medium border transition-all ${hasVariants
              ? "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400"
              : "border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:border-gray-300 dark:hover:border-gray-600"
              }`}
          >
            {hasVariants ? "Variants On" : "Variants Off"}
          </button>
        </div>

        {hasVariants ? (
          <div className="space-y-4">
            {optionRows.map((row, i) => (
              <div
                key={i}
                className="rounded-xl border border-gray-200 dark:border-gray-800 p-3 sm:p-4 space-y-3"
              >
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
                      Variant {i + 1}
                    </p>
                    <p className="text-xs text-gray-400 dark:text-gray-500">
                      Each variant can have its own label, size, price, status, and image.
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
                      {acceptedImages.map((img, imgIdx) => {
                        const src = img.previewUrl ?? undefined;
                        return (
                          <button
                            key={imgIdx}
                            type="button"
                            onClick={() => setVariantImageIndex(i, row.imageIndex === imgIdx ? null : imgIdx)}
                            className={`relative w-14 h-14 rounded-lg overflow-hidden border-2 transition-all ${row.imageIndex === imgIdx ? "border-emerald-500" : "border-transparent opacity-60 hover:opacity-100"}`}
                          >
                            {src ? (
                              <img src={src} alt="" className="w-full h-full object-cover" />
                            ) : (
                              <div className="w-full h-full bg-gray-200 dark:bg-gray-700 flex items-center justify-center text-xs text-gray-400">{imgIdx + 1}</div>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                  {/* Variant fields */}
                  <div className="flex-1 space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
                      <div>
                        <label className="block text-[11px] sm:text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">
                          Label
                        </label>
                        <input
                          value={row.label}
                          onChange={(e) => updateOptionRow(i, "label", e.target.value)}
                          className={inputClass}
                          placeholder="e.g. 54mm / Style A"
                        />
                      </div>

                      <div>
                        <label className="block text-[11px] sm:text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">
                          Size
                        </label>
                        <input
                          value={row.size}
                          onChange={(e) => updateOptionRow(i, "size", e.target.value)}
                          className={inputClass}
                          placeholder="e.g. 54.5"
                          type="number"
                          step="0.1"
                        />
                      </div>

                      <div>
                        <label className="block text-[11px] sm:text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">
                          Price
                        </label>
                        <input
                          value={row.price}
                          onChange={(e) => updateOptionRow(i, "price", e.target.value)}
                          className={inputClass}
                          placeholder="USD"
                          type="number"
                          step="0.01"
                        />
                      </div>

                      <div>
                        <label className="block text-[11px] sm:text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">
                          Sale Price
                        </label>
                        <input
                          value={row.salePrice}
                          onChange={(e) => updateOptionRow(i, "salePrice", e.target.value)}
                          className={inputClass}
                          placeholder="Optional"
                          type="number"
                          step="0.01"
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
                          : "border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:border-gray-300 dark:hover:border-gray-600"
                          }`}
                      >
                        Available
                      </button>

                      <button
                        type="button"
                        onClick={() => updateOptionRow(i, "status", "sold")}
                        className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-all ${row.status === "sold"
                          ? "border-red-400 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400"
                          : "border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:border-gray-300 dark:hover:border-gray-600"
                          }`}
                      >
                        Sold
                      </button>

                      <button
                        type="button"
                        onClick={() => updateOptionRow(i, "status", "on_sale")}
                        className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-all ${row.status === "on_sale"
                          ? "border-amber-400 bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-400"
                          : "border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:border-gray-300 dark:hover:border-gray-600"
                          }`}
                      >
                        On Sale
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            ))}

            <button
              type="button"
              onClick={addOptionRow}
              className="w-full sm:w-auto inline-flex items-center justify-center rounded-xl border border-dashed border-emerald-300 dark:border-emerald-700 px-4 py-2.5 text-sm font-medium text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 transition-colors"
            >
              + Add Variant
            </button>
          </div>
        ) : (
          <div className="rounded-xl border border-dashed border-gray-200 dark:border-gray-800 px-4 py-4 text-sm text-gray-500 dark:text-gray-400">
            Variants are off. This product will use the main product size and pricing only.
          </div>
        )}
      </section>
      </>
      )}

      {/* Options */}
      <section className="rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-3 py-4 sm:px-6 sm:py-6">        <h2 className="text-sm font-semibold uppercase tracking-wider text-gray-400 dark:text-gray-500 mb-5">Options</h2>
        <div className="space-y-4">
          {/* Status */}
          <div>
            <p className="text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Status</p>
            <div className="flex gap-2">
              {(["available", "on_sale", "sold", "archived"] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => {
                    if (s === "sold" && status !== "sold" && !confirm(
                      'Marking this Sold here does NOT create an order or record revenue — it will show as sold in inventory batch/accounting reports with $0 attributed to it. If this was purchased through checkout, that already happened automatically. If sold off-platform (cash, wholesale, etc.), use "Add Order" on Orders Admin instead so revenue is tracked. Continue anyway?'
                    )) return;
                    setStatus(s);
                  }}
                  className={`px-4 py-2 rounded-full text-sm font-medium border transition-all ${status === s
                    ? s === "available"
                      ? "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400"
                      : s === "on_sale"
                        ? "border-amber-400 bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-400"
                        : s === "sold"
                          ? "border-red-400 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400"
                          : "border-gray-400 bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300"
                    : "border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:border-gray-300 dark:hover:border-gray-600"
                    }`}
                >
                  {s === "on_sale" ? "On Sale" : s.charAt(0).toUpperCase() + s.slice(1)}
                </button>
              ))}
            </div>
            {status === "reserved" && (
              <p className="mt-2 text-xs text-purple-600 dark:text-purple-400">
                Status is Reserved — managed via the Reservation panel below.
              </p>
            )}
            {hasVariants && status === "sold" && optionRows.some((r) => r.status !== "sold") && (
              <p className="mt-2 text-xs text-red-500 dark:text-red-400">
                {optionRows.filter((r) => r.status !== "sold").length} variant(s) still marked as available — mark all variants Sold first.
              </p>
            )}
          </div>

          {/* Published — admin only; approved-user edits go to pending_data, publish state unchanged */}
          {!isApprovedUser && (
            <button type="button" onClick={() => setIsPublished((v) => !v)} className="flex items-center gap-3 group">
              <div className={`relative w-10 h-6 rounded-full transition-colors ${isPublished ? "bg-emerald-600" : "bg-gray-200 dark:bg-gray-700"}`}>
                <span className={`absolute top-1 left-1 w-4 h-4 rounded-full bg-white shadow transition-transform ${isPublished ? "translate-x-4" : ""}`} />
              </div>
              <span className="text-sm text-gray-700 dark:text-gray-300 group-hover:text-gray-900 dark:group-hover:text-gray-100 transition-colors">
                {isPublished ? "Published — visible on storefront" : "Draft — hidden from storefront"}
              </span>
            </button>
          )}

          {/* Featured */}
          <button type="button" onClick={() => setIsFeatured((v) => !v)} className="flex items-center gap-3 group">
            <div className={`relative w-10 h-6 rounded-full transition-colors ${isFeatured ? "bg-emerald-600" : "bg-gray-200 dark:bg-gray-700"}`}>
              <span className={`absolute top-1 left-1 w-4 h-4 rounded-full bg-white shadow transition-transform ${isFeatured ? "translate-x-4" : ""}`} />
            </div>
            <span className="text-sm text-gray-700 dark:text-gray-300 group-hover:text-gray-900 dark:group-hover:text-gray-100 transition-colors">Feature this product on the homepage</span>
          </button>

          {/* Quick Ship */}
          <button type="button" onClick={() => setIsQuickShip((v) => !v)} className="flex items-center gap-3 group">
            <div className={`relative w-10 h-6 rounded-full transition-colors ${isQuickShip ? "bg-sky-500" : "bg-gray-200 dark:bg-gray-700"}`}>
              <span className={`absolute top-1 left-1 w-4 h-4 rounded-full bg-white shadow transition-transform ${isQuickShip ? "translate-x-4" : ""}`} />
            </div>
            <span className="text-sm text-gray-700 dark:text-gray-300 group-hover:text-gray-900 dark:group-hover:text-gray-100 transition-colors">
              {isQuickShip ? "Quick Ship — eligible for expedited shipping" : "Standard shipping timeline"}
            </span>
          </button>

          {/* Clearance */}
          <button type="button" onClick={() => setIsIsClearance((v) => !v)} className="flex items-center gap-3 group">
            <div className={`relative w-10 h-6 rounded-full transition-colors ${isIsClearance ? "bg-orange-500" : "bg-gray-200 dark:bg-gray-700"}`}>
              <span className={`absolute top-1 left-1 w-4 h-4 rounded-full bg-white shadow transition-transform ${isIsClearance ? "translate-x-4" : ""}`} />
            </div>
            <span className="text-sm text-gray-700 dark:text-gray-300 group-hover:text-gray-900 dark:group-hover:text-gray-100 transition-colors">
              {isIsClearance ? "Clearance — shown with clearance badge" : "Not clearance"}
            </span>
          </button>
        </div>
      </section>

      {result?.success && (
        <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 px-4 py-3 text-sm text-emerald-700 dark:text-emerald-400">
          {result.pendingApproval
            ? "Changes submitted for admin approval. The live listing will update once reviewed."
            : "Product updated successfully."}
        </div>
      )}
      {result?.error && (
        <div className="rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 px-4 py-3 text-sm text-red-700 dark:text-red-400">
          {result.error}
        </div>
      )}

      <div className="flex gap-3">
        <button type="button" onClick={() => leave(isEmployeeMode ? `/employee/${product.created_by_employee_id}/listings` : "/products-admin")}
          className="flex-1 rounded-full border border-gray-300 dark:border-gray-700 py-3 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
          Back
        </button>
        {isEmployeeMode && onEmployeeSaveDraft && (
          <button type="button" onClick={handleSaveDraft} disabled={isSavingDraft || isSubmitting}
            className="flex-1 rounded-full border border-gray-300 dark:border-gray-700 py-3 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap">
            {isSavingDraft ? "Saving…" : draftSavedMsg ?? "Save Draft"}
          </button>
        )}
        <button type="submit" disabled={isSubmitting || isSavingDraft}
          className="flex-1 rounded-full bg-emerald-700 py-3 text-sm font-medium text-white hover:bg-emerald-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors">
          {finishingUploads ? `Finishing uploads (${snap.counts.uploaded}/${snap.counts.total})…` : isSubmitting ? "Saving…" : isEmployeeMode ? "Submit for Approval" : "Save Changes"}
        </button>
      </div>

      {/* Renew listing */}
      <div className="rounded-xl border border-gray-200 dark:border-gray-800 px-4 py-4 space-y-2">
        <div className="flex items-center justify-between gap-4">
          <div>
            <p className="text-sm font-medium text-gray-800 dark:text-gray-200">Renew Listing</p>
            <p className="text-xs text-gray-400 dark:text-gray-500 mt-0.5">
              Move this listing to the top of &quot;Newest&quot; sort. Original listed date is preserved.
            </p>
            {renewedAt && (
              <p className="text-xs text-amber-500 mt-1">
                Last renewed {new Date(renewedAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={handleRenew}
            disabled={isRenewing}
            className="shrink-0 px-4 py-2 rounded-lg border border-amber-300 dark:border-amber-700 text-sm font-medium text-amber-700 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950/30 disabled:opacity-50 transition-colors"
          >
            {isRenewing ? "Renewing…" : "Renew"}
          </button>
        </div>
        {renewMsg && (
          <p className="text-xs text-emerald-600 dark:text-emerald-400">{renewMsg}</p>
        )}
      </div>

      {/* Reservation — admin only */}
      {!isApprovedUser && (
        <div className="rounded-xl border border-purple-200 dark:border-purple-800 px-4 py-4 space-y-4">
          <div>
            <p className="text-sm font-medium text-gray-800 dark:text-gray-200">Reservation</p>
            <p className="text-xs text-gray-400 dark:text-gray-500 mt-0.5">
              Reserve this piece for a specific buyer with a private code.
              {status === "reserved" && product.reserved_until && (
                <span className="ml-1 text-amber-500">
                  Currently reserved until {new Date(product.reserved_until).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })}.
                </span>
              )}
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-medium text-gray-500 dark:text-gray-400 mb-1 block">Reservation Code *</label>
              <input
                type="text"
                value={reservationCode}
                onChange={(e) => setReservationCode(e.target.value)}
                placeholder="e.g. JADE2024"
                className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-purple-400"
              />
            </div>
            <div>
              <label className="text-xs font-medium text-gray-500 dark:text-gray-400 mb-1 block">Expires At *</label>
              <input
                type="datetime-local"
                value={reservationExpiresAt}
                onChange={(e) => setReservationExpiresAt(e.target.value)}
                className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-purple-400"
              />
            </div>
            <div>
              <label className="text-xs font-medium text-gray-500 dark:text-gray-400 mb-1 block">Customer Name</label>
              <input
                type="text"
                value={reservationCustomerName}
                onChange={(e) => setReservationCustomerName(e.target.value)}
                placeholder="Optional"
                className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-purple-400"
              />
            </div>
            <div>
              <label className="text-xs font-medium text-gray-500 dark:text-gray-400 mb-1 block">Customer Email</label>
              <input
                type="email"
                value={reservationCustomerEmail}
                onChange={(e) => setReservationCustomerEmail(e.target.value)}
                placeholder="Optional — for deposit link"
                className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-purple-400"
              />
            </div>
            <div>
              <label className="text-xs font-medium text-gray-500 dark:text-gray-400 mb-1 block">Next Deposit Amount (USD)</label>
              <input
                type="number"
                min="0"
                step="1"
                value={nextDepositAmount}
                onChange={(e) => setNextDepositAmount(e.target.value)}
                placeholder="e.g. 400 — for this installment's link"
                className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-purple-400"
              />
            </div>
            <div>
              <label className="text-xs font-medium text-gray-500 dark:text-gray-400 mb-1 block">Internal Note</label>
              <input
                type="text"
                value={reservationCustomerNote}
                onChange={(e) => setReservationCustomerNote(e.target.value)}
                placeholder="Optional"
                className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-purple-400"
              />
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={handleSetReservation}
              disabled={reservationSaving || !reservationCode.trim()}
              className="px-4 py-2 rounded-lg bg-purple-600 hover:bg-purple-700 disabled:opacity-50 text-sm font-medium text-white transition-colors"
            >
              {reservationSaving ? "Saving…" : "Set Reservation"}
            </button>

            {reservationId && (
              <>
                <button
                  type="button"
                  onClick={handleGenerateDepositLink}
                  disabled={depositLinkLoading || !nextDepositAmount || parseFloat(nextDepositAmount) <= 0}
                  className="px-4 py-2 rounded-lg border border-purple-300 dark:border-purple-700 text-sm font-medium text-purple-700 dark:text-purple-400 hover:bg-purple-50 dark:hover:bg-purple-950/30 disabled:opacity-50 transition-colors"
                >
                  {depositLinkLoading ? "Generating…" : "Generate Deposit Link"}
                </button>
                <button
                  type="button"
                  onClick={handleCancelReservation}
                  disabled={reservationSaving}
                  className="px-4 py-2 rounded-lg border border-red-200 dark:border-red-800 text-sm font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 disabled:opacity-50 transition-colors"
                >
                  Cancel Reservation
                </button>
              </>
            )}
          </div>

          {reservationId && deposits.length > 0 && (
            <div className="rounded-lg border border-purple-100 dark:border-purple-900 bg-purple-50/50 dark:bg-purple-950/20 px-3 py-2.5 space-y-1.5">
              <p className="text-xs font-medium text-gray-600 dark:text-gray-300">
                Deposits collected: ${deposits.reduce((s, d) => s + d.amountUsd, 0).toLocaleString()}
              </p>
              <ul className="space-y-1">
                {deposits.map((d) => (
                  <li key={d.id} className="text-xs text-gray-500 dark:text-gray-400 flex justify-between">
                    <span>${d.amountUsd.toLocaleString()}</span>
                    <span>{new Date(d.paidAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {reservationMsg && (
            <p className="text-xs text-emerald-600 dark:text-emerald-400 break-all">{reservationMsg}</p>
          )}
          {reservationError && (
            <p className="text-xs text-red-600 dark:text-red-400">{reservationError}</p>
          )}
        </div>
      )}

      {lightboxSrc && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-4" onClick={() => setLightboxSrc(null)}>
          <button className="absolute top-4 right-4 text-white/60 hover:text-white transition-colors" onClick={() => setLightboxSrc(null)}>
            <XIcon />
          </button>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={lightboxSrc} alt="" className="max-w-[90vw] max-h-[90vh] object-contain rounded-lg" onClick={(e) => e.stopPropagation()} />
        </div>
      )}

      {cropTarget && (
        <ImageCropModal
          src={cropTarget.src}
          fileName={cropTarget.fileName}
          onConfirmCrop={handleCropConfirm}
          onClose={closeCrop}
        />
      )}

      {pendingCropTarget && (
        <ImageCropModal
          src={pendingCropTarget.src}
          fileName={pendingCropTarget.fileName}
          onConfirmCrop={handlePendingCropConfirm}
          onClose={() => setPendingCropTarget(null)}
        />
      )}

      {trimTarget && (
        <VideoTrimModal
          file={trimTarget.file}
          onConfirm={handleTrimConfirm}
          onClose={() => setTrimTarget(null)}
        />
      )}

      {/* Delete */}
      <div className="border-t border-gray-100 dark:border-gray-800 pt-6">
        {!showDeleteConfirm ? (
          <button type="button" onClick={() => setShowDeleteConfirm(true)}
            className="w-full rounded-full border border-red-200 dark:border-red-900 py-3 text-sm font-medium text-red-500 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 hover:border-red-400 dark:hover:border-red-700 transition-colors">
            Delete Product
          </button>
        ) : (
          <div className="rounded-2xl border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/30 p-5">
            <p className="text-sm font-semibold text-red-700 dark:text-red-400 mb-1">Delete this product?</p>
            <p className="text-sm text-red-600/80 dark:text-red-400/70 mb-4">This cannot be undone. The product will be permanently removed from the database.</p>
            <div className="flex gap-3">
              <button type="button" onClick={() => setShowDeleteConfirm(false)}
                className="flex-1 rounded-full border border-gray-300 dark:border-gray-700 py-2.5 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-white dark:hover:bg-gray-800 transition-colors">
                Cancel
              </button>
              <button type="button" onClick={handleDelete} disabled={isDeleting}
                className="flex-1 rounded-full bg-red-600 py-2.5 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors">
                {isDeleting ? "Deleting…" : "Yes, Delete"}
              </button>
            </div>
          </div>
        )}
      </div>
    </form>
  );
}
