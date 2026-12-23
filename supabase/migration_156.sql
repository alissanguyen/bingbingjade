-- ============================================================
-- migration_156: Customer portrait avatar choice
--
-- customers.avatar_image: key of an illustrated portrait the customer chose
-- (public/avatars/<key>.webp, listed in lib/customer-platform/avatar.ts).
-- NULL = no portrait: the silhouette in avatar_color (migration_155), or the
-- id-derived colour.
--
-- The check allows any short lowercase key so that adding a portrait needs no
-- migration; the app accepts only the keys it ships, and an unknown stored
-- key falls back to the colour avatar.
--
-- Starts NULL for every customer: reads and changes no existing row. Written
-- only by the service role through /api/account/identity. The app hides the
-- portrait choices until this is applied.
--
-- Safe to run twice. One transaction.
-- ============================================================

BEGIN;

ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS avatar_image text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'customers_avatar_image_key') THEN
    ALTER TABLE public.customers
      ADD CONSTRAINT customers_avatar_image_key CHECK (avatar_image IS NULL OR avatar_image ~ '^[a-z0-9-]{1,40}$');
  END IF;
END
$$;

COMMENT ON COLUMN public.customers.avatar_image IS 'Chosen portrait avatar key (public/avatars/<key>.webp); NULL = colour avatar.';

COMMIT;
