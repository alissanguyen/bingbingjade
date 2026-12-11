-- ============================================================
-- migration_138: Background product-image uploads
--
-- Additive only. Creates one tracking table; touches no existing product,
-- image path, or storage object.
--
-- While an admin crops photos on /add or /edit, each confirmed image is
-- processed and uploaded in the background. This table tracks those uploads
-- so that:
--   - Add Product only has to verify paths and write the product row
--   - a refresh can recover already-uploaded images
--   - stale results (an older crop or logo placement finishing late) can
--     never overwrite a newer one (revision guard)
--   - abandoned uploads can be cleaned up safely later
--
-- Files live in Storage at their permanent paths from the start
-- (wm/<image>-r<rev>.webp, originals/<image>-r<rev>), so finalizing never
-- moves or copies anything. No image bytes are stored in the database.
--
-- Only the service role (server routes) touches this table.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.product_image_uploads (
  id               uuid        PRIMARY KEY,               -- stable client-generated image id
  session_id       uuid        NOT NULL,                  -- one listing editing session
  context          text        NOT NULL CHECK (context IN ('add', 'edit')),
  product_id       uuid        REFERENCES public.products(id) ON DELETE SET NULL,  -- edit target, or the created product
  bucket           text        NOT NULL,                  -- jade-images, or jade-employee-drafts for employees
  created_by       text        NOT NULL,                  -- 'admin' | 'approved:<id>' | 'employee:<id>'
  raw_path         text,                                  -- untouched camera original (provenance)
  source_path      text,                                  -- cropped, un-watermarked source for the current revision
  wm_path          text,                                  -- watermarked image for the current revision
  revision         integer     NOT NULL DEFAULT 0,
  display_order    integer     NOT NULL DEFAULT 0,
  crop             jsonb,                                 -- { x, y, width, height, aspect, saturation, vibrance } | null = as-is
  logo_placement   text        CHECK (logo_placement IN ('center', 'bottom_left')),
  status           text        NOT NULL DEFAULT 'queued'
                     CHECK (status IN ('queued', 'processing', 'uploaded', 'failed', 'removed', 'finalized', 'expired')),
  error            text,
  superseded_paths text[]      NOT NULL DEFAULT '{}',     -- obsolete files still to delete (only if unreferenced)
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  finalized_at     timestamptz
);

CREATE INDEX IF NOT EXISTS idx_product_image_uploads_session ON public.product_image_uploads (session_id);
CREATE INDEX IF NOT EXISTS idx_product_image_uploads_cleanup
  ON public.product_image_uploads (status, updated_at)
  WHERE status NOT IN ('finalized', 'expired');

CREATE OR REPLACE FUNCTION public.touch_product_image_uploads() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_touch_product_image_uploads ON public.product_image_uploads;
CREATE TRIGGER trg_touch_product_image_uploads
  BEFORE UPDATE ON public.product_image_uploads
  FOR EACH ROW EXECUTE FUNCTION public.touch_product_image_uploads();

ALTER TABLE public.product_image_uploads ENABLE ROW LEVEL SECURITY;
-- No policies: anon/authenticated clients get nothing. Service role bypasses RLS.

-- Used before any delete: is this storage path referenced anywhere a listing
-- can point at it? (live images, option images, a partner's proposed edit,
-- an employee submission snapshot). Paths carry unique ids, so a match is exact.
CREATE OR REPLACE FUNCTION public.image_path_is_referenced(p_path text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM public.products            WHERE images @> ARRAY[p_path])
      OR EXISTS (SELECT 1 FROM public.product_options     WHERE images @> ARRAY[p_path])
      OR EXISTS (SELECT 1 FROM public.products            WHERE pending_data IS NOT NULL
                                                            AND pending_data->'images' ? p_path)
      OR EXISTS (SELECT 1 FROM public.listing_submissions WHERE content_snapshot->'images' ? p_path);
$$;

REVOKE ALL ON FUNCTION public.image_path_is_referenced(text) FROM PUBLIC, anon, authenticated;
