"use client";

import { createContext, useContext, useEffect, useState, useCallback } from "react";
import type { CartItem } from "@/types/cart";
import {
  getCart,
  saveCart,
  addToCart as addItem,
  removeFromCart as removeItem,
  clearCart as clearAll,
} from "@/lib/cart";
import { trackEngagement } from "@/lib/engagement/client";

interface CartContextValue {
  items: CartItem[];
  count: number;
  drawerOpen: boolean;
  openDrawer: () => void;
  closeDrawer: () => void;
  addToCart: (item: CartItem) => void;
  removeFromCart: (productId: string, optionId: string | null) => void;
  replaceItems: (newItems: CartItem[]) => void;
  clearCart: () => void;
}

const CartContext = createContext<CartContextValue | null>(null);

export function CartProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<CartItem[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(false);

  useEffect(() => {
    setItems(getCart());
  }, []);

  const addToCart = useCallback((item: CartItem) => {
    const updated = addItem(item);
    setItems(updated);
    setDrawerOpen(true);
    // Fire-and-forget; never delays the cart (no-op unless tracking is enabled).
    trackEngagement({
      type: "cart_add",
      product_id: item.productId,
      metadata: { option_id: item.optionId ?? undefined, fulfillment: item.fulfillmentType },
    });
  }, []);

  const removeFromCart = useCallback((productId: string, optionId: string | null) => {
    const updated = removeItem(productId, optionId);
    setItems(updated);
    trackEngagement({ type: "cart_remove", product_id: productId, metadata: { option_id: optionId ?? undefined } });
  }, []);

  const replaceItems = useCallback((newItems: CartItem[]) => {
    saveCart(newItems);
    setItems(newItems);
  }, []);

  const clearCart = useCallback(() => {
    clearAll();
    setItems([]);
    // Ends this shopper's active-cart presence (e.g. after a completed order).
    trackEngagement({ type: "cart_clear" });
  }, []);

  return (
    <CartContext.Provider
      value={{
        items,
        count: items.length,
        drawerOpen,
        openDrawer: () => setDrawerOpen(true),
        closeDrawer: () => setDrawerOpen(false),
        addToCart,
        removeFromCart,
        replaceItems,
        clearCart,
      }}
    >
      {children}
    </CartContext.Provider>
  );
}

export function useCart() {
  const ctx = useContext(CartContext);
  if (!ctx) throw new Error("useCart must be used within CartProvider");
  return ctx;
}
