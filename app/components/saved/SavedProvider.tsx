"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  SAVED_STORAGE_KEY, addLocalSaved, clearLocalSaved, dismissMergePrompt, getLocalSaved,
  mergeCandidates, removeLocalSaved, signedInHint, type LocalItem,
} from "@/lib/customer-platform/local-lists";
import { trackEngagement } from "@/lib/engagement/client";

export type Phase2ClientFeatures = {
  saved: boolean;
  /** Saved Pieces sync to the account (accounts + saved_pieces enabled). */
  accountSaved: boolean;
  recent: boolean;
  /** Recently Viewed stored on the account for signed-in customers. */
  accountRecent: boolean;
  socialProof: boolean;
  discovery: boolean;
  accountsEnabled: boolean;
};

type Mode = "loading" | "guest" | "account";

type SavedContextValue = {
  features: Phase2ClientFeatures;
  mode: Mode;
  isSaved: (productId: string) => boolean;
  toggle: (productId: string, productName?: string) => Promise<void>;
  /** Explicit set (used by the Saved Pieces pages — never flips the wrong way). */
  setSaved: (productId: string, wantSaved: boolean, productName?: string) => Promise<boolean>;
  /** Guest pieces on this device not yet on the signed-in account. */
  mergeable: LocalItem[];
  merge: () => Promise<{ added: number } | null>;
  dismissMerge: () => void;
  savedCount: number;
};

const OFF: Phase2ClientFeatures = { saved: false, accountSaved: false, recent: false, accountRecent: false, socialProof: false, discovery: false, accountsEnabled: false };

const SavedContext = createContext<SavedContextValue>({
  features: OFF,
  mode: "guest",
  isSaved: () => false,
  toggle: async () => undefined,
  setSaved: async () => false,
  mergeable: [],
  merge: async () => null,
  dismissMerge: () => undefined,
  savedCount: 0,
});

export function usePhase2() {
  return useContext(SavedContext);
}

export function SavedProvider({ features, children }: { features: Phase2ClientFeatures; children: React.ReactNode }) {
  const [mode, setMode] = useState<Mode>("loading");
  const [ids, setIds] = useState<Set<string>>(new Set());
  const [mergeable, setMergeable] = useState<LocalItem[]>([]);
  const [toast, setToast] = useState<string | null>(null);
  const nudged = useRef(false);
  const modeRef = useRef<Mode>("loading");
  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 4500);
  }, []);

  const loadAccount = useCallback(async (): Promise<boolean> => {
    try {
      const res = await fetch("/api/account/saved", { cache: "no-store" });
      if (!res.ok) return false;
      const data = (await res.json()) as { ids?: string[] };
      const set = new Set((data.ids ?? []).map((s) => s.toLowerCase()));
      setIds(set);
      setMergeable(mergeCandidates(set));
      setMode("account");
      return true;
    } catch {
      return false;
    }
  }, []);

  useEffect(() => {
    if (!features.saved) return;
    let cancelled = false;
    (async () => {
      if (features.accountSaved && signedInHint() && (await loadAccount())) return;
      if (cancelled) return;
      setIds(new Set(getLocalSaved().map((i) => i.id)));
      setMode("guest");
    })();
    // Keep guest hearts in sync across tabs.
    const onStorage = (e: StorageEvent) => {
      if (e.key !== SAVED_STORAGE_KEY || modeRef.current !== "guest") return;
      setIds(new Set(getLocalSaved().map((i) => i.id)));
    };
    window.addEventListener("storage", onStorage);
    return () => {
      cancelled = true;
      window.removeEventListener("storage", onStorage);
    };
  }, [features.saved, features.accountSaved, loadAccount]);

  const isSaved = useCallback((productId: string) => ids.has(productId.toLowerCase()), [ids]);

  const setSaved = useCallback(async (productId: string, wantSaved: boolean, productName?: string): Promise<boolean> => {
    if (!features.saved || modeRef.current === "loading") return false;
    const id = productId.toLowerCase();
    const wasSaved = ids.has(id);
    setIds((cur) => {
      const next = new Set(cur);
      if (wantSaved) next.add(id);
      else next.delete(id);
      return next;
    }); // immediate feedback
    if (wasSaved !== wantSaved) trackEngagement({ type: wantSaved ? "save_add" : "save_remove", product_id: id });

    if (modeRef.current === "account") {
      try {
        const res = await fetch("/api/account/saved", {
          method: wantSaved ? "POST" : "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ product_id: id }),
        });
        if (!res.ok) {
          setIds((cur) => {
            const revert = new Set(cur);
            if (wasSaved) revert.add(id);
            else revert.delete(id);
            return revert;
          });
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          showToast(res.status === 401 ? "Please sign in again to update your Saved Pieces." : data.error ?? "We couldn't update your Saved Pieces.");
          return false;
        }
        if (wantSaved && !wasSaved) showToast(`${productName ? `“${productName}”` : "This piece"} was added to your Saved Pieces.`);
        return true;
      } catch {
        setIds((cur) => {
          const revert = new Set(cur);
          if (wasSaved) revert.add(id);
          else revert.delete(id);
          return revert;
        });
        showToast("We couldn't update your Saved Pieces. Please check your connection.");
        return false;
      }
    }

    // Guest: this browser only.
    if (wantSaved) addLocalSaved(id);
    else removeLocalSaved(id);
    if (wantSaved && !wasSaved && !nudged.current) {
      nudged.current = true;
      showToast(
        features.accountsEnabled
          ? "Saved to this device. Sign in to keep your collection across devices."
          : "Saved to this device. Find it anytime in Saved Pieces.",
      );
    }
    return true;
  }, [features.saved, features.accountsEnabled, ids, showToast]);

  const toggle = useCallback(async (productId: string, productName?: string) => {
    await setSaved(productId, !ids.has(productId.toLowerCase()), productName);
  }, [ids, setSaved]);

  const merge = useCallback(async () => {
    const items = mergeCandidates(ids);
    if (items.length === 0) return { added: 0 };
    try {
      const res = await fetch("/api/account/saved/merge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items }),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { added: number };
      clearLocalSaved();
      await loadAccount();
      setMergeable([]);
      return { added: data.added };
    } catch {
      return null;
    }
  }, [ids, loadAccount]);

  const dismissMerge = useCallback(() => {
    dismissMergePrompt();
    setMergeable([]);
  }, []);

  const value = useMemo<SavedContextValue>(
    () => ({ features, mode, isSaved, toggle, setSaved, mergeable, merge, dismissMerge, savedCount: ids.size }),
    [features, mode, isSaved, toggle, setSaved, mergeable, merge, dismissMerge, ids.size],
  );

  return (
    <SavedContext.Provider value={value}>
      {children}
      {features.saved && (
        <div aria-live="polite" role="status" className="pointer-events-none fixed inset-x-0 bottom-24 sm:bottom-5 z-[60] flex justify-center px-4">
          {toast && (
            <div className="pointer-events-auto max-w-sm rounded-full bg-gray-900/90 dark:bg-gray-100/95 px-4 py-2.5 text-center text-xs sm:text-sm text-white dark:text-gray-900 shadow-lg">
              {toast}{" "}
              <a href={mode === "account" ? "/account/saved" : "/saved"} className="underline underline-offset-2 font-medium">View</a>
            </div>
          )}
        </div>
      )}
    </SavedContext.Provider>
  );
}
