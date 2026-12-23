-- ============================================================
-- migration_156: Customer username and avatar colour
--
-- Two optional, customer-editable profile fields on public.customers:
--
--   username      private @handle, shown only to the customer (account menu,
--                 dashboard, settings). Stored lowercase; 3–20 characters of
--                 a–z, 0–9, "." and "_", starting and ending with a letter or
--                 digit, no ".." or "__". Unique (NULLs don't collide).
--   avatar_color  key of the chosen default-avatar colour
--                 (lib/customer-platform/avatar.ts). NULL = the colour derived
--                 from the customer id, as before.
--
-- Both start NULL for every customer: reads and changes no existing row.
-- Written only by the service role through /api/account/identity, like the
-- other profile fields (customers keeps its RLS from migration_152; no new
-- policy). The app falls back cleanly until this is applied.
--
-- Safe to run twice. One transaction.
-- ============================================================

BEGIN;

ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS username text,
  ADD COLUMN IF NOT EXISTS avatar_color text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'customers_username_format') THEN
    ALTER TABLE public.customers
      ADD CONSTRAINT customers_username_format CHECK (
        username IS NULL OR (
          username ~ '^[a-z0-9][a-z0-9._]{1,18}[a-z0-9]$'
          AND username !~ '[._]{2}'
        )
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'customers_avatar_color_key') THEN
    ALTER TABLE public.customers
      ADD CONSTRAINT customers_avatar_color_key CHECK (
        avatar_color IS NULL OR avatar_color IN ('jade', 'sage', 'rose', 'champagne', 'lavender', 'teal', 'honey', 'celadon')
      );
  END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS customers_username_unique
  ON public.customers (username)
  WHERE username IS NOT NULL;

COMMENT ON COLUMN public.customers.username IS 'Private @handle chosen by the customer (lowercase, unique). Shown only to them.';
COMMENT ON COLUMN public.customers.avatar_color IS 'Chosen default-avatar colour key; NULL = derived from the customer id.';

COMMIT;
