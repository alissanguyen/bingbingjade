-- ============================================================
-- migration_141: Unsaved listings available on every device
--
-- Additive only. Creates one table; touches no existing row, product or
-- storage object.
--
-- Until now an unsaved Add Product listing (form fields, crop settings and
-- which photos it uses) was kept only in the browser that started it
-- (IndexedDB), so a listing begun on a phone could not be finished on a
-- laptop. This table keeps the same snapshot on the server, keyed by the
-- listing's image-upload session (product_image_uploads.session_id).
--
-- No image bytes are stored here: photos already live in Storage via
-- product_image_uploads; this only records the form and which images belong.
--
-- status: open      → offered for restore on any device of the same login
--         discarded → the admin chose Discard (other devices stop offering it)
--         finalized → the listing was saved as a product
--
-- Only the service role (server routes) touches this table.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.listing_drafts (
  session_id  uuid        PRIMARY KEY,                        -- = product_image_uploads.session_id
  draft_key   text        NOT NULL CHECK (draft_key IN ('add', 'employee-add')),
  created_by  text        NOT NULL,                           -- 'admin' | 'approved:<id>' | 'employee:<id>'
  device      text,                                           -- e.g. 'iPhone', 'Mac' (display only)
  meta        jsonb       NOT NULL,                           -- form snapshot + image list (no bytes)
  status      text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'discarded', 'finalized')),
  saved_at    timestamptz NOT NULL DEFAULT now(),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_listing_drafts_owner_open
  ON public.listing_drafts (created_by, draft_key, saved_at DESC)
  WHERE status = 'open';

CREATE OR REPLACE FUNCTION public.touch_listing_drafts() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_touch_listing_drafts ON public.listing_drafts;
CREATE TRIGGER trg_touch_listing_drafts
  BEFORE UPDATE ON public.listing_drafts
  FOR EACH ROW EXECUTE FUNCTION public.touch_listing_drafts();

ALTER TABLE public.listing_drafts ENABLE ROW LEVEL SECURITY;
-- No policies: anon/authenticated clients get nothing. Service role bypasses RLS.
