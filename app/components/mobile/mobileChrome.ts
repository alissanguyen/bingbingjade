"use client";

import { useSyncExternalStore } from "react";

/**
 * Tiny shared state for the mobile chrome (compact header + bottom dock).
 * The dock lives in the root layout, while the menu belongs to <Navbar> and
 * the filters belong to whatever page mounts <FilterSidebar>. This store
 * links them without lifting state into the server layout.
 */
interface MobileChromeState {
  /** Header is in its compact (scrolled) form. Only ever true below `sm`. */
  compact: boolean;
  /** Mobile nav menu open. */
  menuOpen: boolean;
  /** Set by a page that offers filters; the dock shows a Filters button while set. */
  openFilters: (() => void) | null;
  /** Number of active filters, for the dock's badge. */
  activeFilters: number;
  /** A full-screen sheet (filters) is open: the dock steps aside. */
  sheetOpen: boolean;
}

let state: MobileChromeState = { compact: false, menuOpen: false, openFilters: null, activeFilters: 0, sheetOpen: false };
const listeners = new Set<() => void>();

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function setMobileChrome(patch: Partial<MobileChromeState> | ((s: MobileChromeState) => Partial<MobileChromeState>)) {
  const next = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
  if ((Object.keys(next) as (keyof MobileChromeState)[]).every((k) => next[k] === state[k])) return;
  state = next;
  listeners.forEach((l) => l());
}

export function getMobileChrome(): Readonly<MobileChromeState> {
  return state;
}

const SERVER_STATE = state;

export function useMobileChrome<T>(select: (s: MobileChromeState) => T): T {
  return useSyncExternalStore(subscribe, () => select(state), () => select(SERVER_STATE));
}
