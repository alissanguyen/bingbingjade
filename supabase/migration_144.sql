-- ============================================================
-- migration_144: "Mark sold" in Listing Health
--
-- Adds one action to migration_142: mark a sourced listing and every size on
-- it as sold. Unlike Delist, the listing stays on the storefront as sold.
--
-- No existing row is changed by running this. Marking sold never creates an
-- order or records revenue. It is refused for owned stock and for anything
-- reserved, in checkout, on an authorized payment or on an active order.
--
-- Both functions are migration_142's, unchanged except for 'mark_sold'.
-- Requires migration_142. Safe to run before or after the app deploy.
-- ============================================================

BEGIN;

ALTER TABLE public.product_lifecycle_events DROP CONSTRAINT IF EXISTS product_lifecycle_events_action_check;
ALTER TABLE public.product_lifecycle_events ADD CONSTRAINT product_lifecycle_events_action_check
  CHECK (action IN ('confirm', 'delist', 'relist', 'snooze', 'exempt', 'unexempt', 'refresh', 'snooze_refresh', 'mark_sold'));

CREATE OR REPLACE FUNCTION public.listing_action_blocker(p_action text, h public.listing_health, p_params jsonb)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN h.lifecycle = 'sold'     THEN 'sold'
    WHEN h.lifecycle = 'archived' THEN 'archived'
    WHEN p_action = 'relist' THEN CASE
      WHEN h.lifecycle <> 'delisted' THEN 'not_delisted'
      WHEN h.protection IS NOT NULL  THEN h.protection
      WHEN h.fulfillment = 'sourced' AND NOT COALESCE((p_params ->> 'confirmed_available')::boolean, false) THEN 'needs_confirmation' END
    WHEN h.lifecycle = 'delisted' THEN 'already_delisted'
    WHEN h.lifecycle = 'draft'    THEN 'draft'
    WHEN p_action = 'delist'      THEN h.protection
    -- Stock we own needs an order, or its cost would show against $0 revenue.
    WHEN p_action = 'mark_sold'   THEN CASE
      WHEN h.fulfillment = 'ship_now' OR h.batch_id IS NOT NULL THEN 'owned_stock'
      ELSE h.protection END
    WHEN p_action IN ('confirm', 'snooze', 'exempt', 'unexempt') THEN CASE
      WHEN h.fulfillment = 'ship_now' THEN 'ship_now'
      WHEN p_action = 'unexempt' AND NOT h.review_exempt THEN 'not_exempt'
      WHEN p_action = 'exempt' AND h.review_exempt THEN 'already_exempt' END
    WHEN p_action IN ('refresh', 'snooze_refresh') THEN CASE
      WHEN h.fulfillment <> 'ship_now' THEN 'sourced'
      WHEN p_action = 'refresh' AND h.protection IS NOT NULL THEN h.protection
      WHEN p_action = 'refresh' AND NOT h.is_available THEN 'unavailable'
      WHEN p_action = 'refresh' AND h.renewed_at > now() - interval '24 hours' THEN 'recently_refreshed' END
    ELSE 'unknown_action' END;
$$;

CREATE OR REPLACE FUNCTION public.listing_lifecycle_apply(p_action text, p_ids uuid[], p_operation_id uuid, p_actor text, p_params jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_id     uuid;
  v_order  uuid[];
  v_extra  jsonb;
  v_before public.listing_health%ROWTYPE;
  v_after  public.listing_health%ROWTYPE;
  v_why    text;
  v_until  timestamptz := (p_params ->> 'until')::timestamptz;
  v_note   text := left(NULLIF(btrim(p_params ->> 'note'), ''), 1000);
  v_reason text := NULLIF(p_params ->> 'reason', '');
  v_start  timestamptz := clock_timestamp();
  v_out    jsonb := '[]'::jsonb;
BEGIN
  IF p_operation_id IS NULL OR COALESCE(p_actor, '') = '' THEN RAISE EXCEPTION 'MISSING_OPERATION'; END IF;
  IF COALESCE(array_length(p_ids, 1), 0) > 500 THEN RAISE EXCEPTION 'TOO_MANY_IDS'; END IF;
  IF p_action IN ('snooze', 'snooze_refresh') AND (v_until IS NULL OR v_until <= now() OR v_until > now() + interval '366 days') THEN
    RAISE EXCEPTION 'INVALID_SNOOZE_DATE';
  END IF;

  -- Refreshed pieces keep their order relative to each other.
  IF p_action = 'refresh' THEN
    v_order := ARRAY(SELECT id FROM products WHERE id = ANY (p_ids) ORDER BY effective_date, id);
  END IF;

  -- Locked in id order everywhere (checkout holds too) so nothing deadlocks.
  FOR v_id IN SELECT DISTINCT x FROM unnest(p_ids) x ORDER BY x LOOP
    BEGIN
      PERFORM 1 FROM products WHERE id = v_id FOR UPDATE;
      IF NOT FOUND THEN v_out := v_out || jsonb_build_object('id', v_id, 'result', 'skipped', 'reason', 'not_found'); CONTINUE; END IF;
      IF EXISTS (SELECT 1 FROM product_lifecycle_events e WHERE e.bulk_operation_id = p_operation_id AND e.product_id = v_id) THEN
        v_out := v_out || jsonb_build_object('id', v_id, 'result', 'already_done'); CONTINUE;
      END IF;
      SELECT * INTO v_before FROM listing_health WHERE id = v_id;
      v_why := listing_action_blocker(p_action, v_before, p_params);
      IF v_why IS NOT NULL THEN v_out := v_out || jsonb_build_object('id', v_id, 'name', v_before.name, 'result', 'skipped', 'reason', v_why); CONTINUE; END IF;

      v_extra := '{}'::jsonb;
      INSERT INTO product_listing_state (product_id) VALUES (v_id) ON CONFLICT (product_id) DO NOTHING;
      CASE p_action
        WHEN 'confirm' THEN
          UPDATE product_listing_state SET last_availability_confirmed_at = now(), review_snoozed_until = NULL, updated_at = now() WHERE product_id = v_id;
        WHEN 'delist' THEN
          UPDATE product_listing_state SET delisted_at = now(), delisted_reason = COALESCE(v_reason, 'unconfirmed'), delisted_note = v_note, updated_at = now() WHERE product_id = v_id;
          UPDATE products SET is_published = false WHERE id = v_id;
        WHEN 'relist' THEN
          UPDATE product_listing_state SET delisted_at = NULL, delisted_reason = NULL, delisted_note = NULL, review_snoozed_until = NULL,
            last_availability_confirmed_at = CASE WHEN v_before.fulfillment = 'sourced' THEN now() ELSE last_availability_confirmed_at END,
            updated_at = now() WHERE product_id = v_id;
          UPDATE products SET is_published = true WHERE id = v_id;
        WHEN 'mark_sold' THEN
          -- The listing stays public. The sizes this click changed are kept in
          -- the history, so they can be told apart from ones already sold.
          WITH changed AS (
            UPDATE product_options SET status = 'sold' WHERE product_id = v_id AND status IS DISTINCT FROM 'sold' RETURNING id, label)
          SELECT jsonb_build_object('options_marked_sold', COALESCE(jsonb_agg(jsonb_build_object('id', id, 'label', label)), '[]'::jsonb)) INTO v_extra FROM changed;
          UPDATE products SET status = 'sold' WHERE id = v_id;
        WHEN 'snooze' THEN
          UPDATE product_listing_state SET review_snoozed_until = v_until, updated_at = now() WHERE product_id = v_id;
        WHEN 'exempt' THEN
          UPDATE product_listing_state SET review_exempt = true, review_exempt_note = v_note, updated_at = now() WHERE product_id = v_id;
        WHEN 'unexempt' THEN
          UPDATE product_listing_state SET review_exempt = false, review_exempt_note = NULL, updated_at = now() WHERE product_id = v_id;
        WHEN 'snooze_refresh' THEN
          UPDATE product_listing_state SET refresh_snoozed_until = v_until, updated_at = now() WHERE product_id = v_id;
        WHEN 'refresh' THEN
          -- Only catalog placement (renewed_at → effective_date) moves, a
          -- millisecond apart so page order is stable.
          UPDATE products SET renewed_at = v_start + make_interval(secs => array_position(v_order, v_id) * 0.001) WHERE id = v_id;
          UPDATE product_listing_state SET refresh_snoozed_until = NULL, updated_at = now() WHERE product_id = v_id;
      END CASE;

      SELECT * INTO v_after FROM listing_health WHERE id = v_id;
      INSERT INTO product_lifecycle_events (product_id, product_name, action, previous_state, new_state, reason, note, actor, bulk_operation_id)
      VALUES (v_id, v_before.name, p_action, listing_state_snapshot(v_before), listing_state_snapshot(v_after) || v_extra,
              CASE WHEN p_action = 'delist' THEN COALESCE(v_reason, 'unconfirmed') ELSE v_reason END, v_note, p_actor, p_operation_id);
      v_out := v_out || jsonb_build_object('id', v_id, 'result', 'done');
    EXCEPTION WHEN OTHERS THEN
      v_out := v_out || jsonb_build_object('id', v_id, 'result', 'failed', 'reason', SQLERRM);
    END;
  END LOOP;
  RETURN v_out;
END;
$$;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- Rollback: re-run sections 8 and 9 of migration_142. Keep the wider CHECK,
-- since history rows may already use 'mark_sold'.
