-- ============================================================
-- migration_143: Stop exposing supplier costs through the public API key
--
-- products and product_options have always been readable in full with the
-- public anon key (schema.sql: "Public can view products"), which the browser
-- uses for the storefront and cart. "In full" includes what each piece cost,
-- its exchange rates, vendor id and private sourcing notes.
--
-- This changes no data and no policy. It only limits WHICH COLUMNS the public
-- roles may read to the ones the storefront, search, cart and checkout use.
-- Admin pages and API routes use the service role and are unaffected.
--
-- Independent of migration_142; run after the matching app version is live.
-- If a future storefront query needs another products column with the public
-- client, add it to the GRANT below.
-- ============================================================

BEGIN;

REVOKE SELECT ON public.products FROM anon, authenticated;
GRANT SELECT (
  id, public_id, slug, sku, name, category, origin, color, tier,
  size, size_mm, size_detailed, is_oval, wrist_size,
  images, videos, description, blemishes,
  status, price_display_usd, sale_price_usd, show_price,
  is_featured, is_clearance, is_published, quick_ship,
  reserved_until, reserved_for_handle,
  created_at, renewed_at, effective_date
) ON public.products TO anon, authenticated;

REVOKE SELECT ON public.product_options FROM anon, authenticated;
GRANT SELECT (
  id, product_id, label, size, price_usd, sale_price_usd, image_index, status, sort_order
) ON public.product_options TO anon, authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- Rollback:
-- GRANT SELECT ON public.products, public.product_options TO anon, authenticated;
