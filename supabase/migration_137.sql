-- ============================================================
-- migration_137: Coupon email lifecycle + race-safe redemption
--
-- Additive only. No coupon's ends_at, active flag, or redemption history is
-- changed by this migration.
--
-- coupon_campaigns
--   email_sent_at            (existing) now means "initial email first sent".
--                            Resends no longer overwrite it, so the reminder
--                            schedule (keyed off it) stops resetting.
--   last_email_sent_at       most recent email of ANY type
--   last_email_type          initial | reminder | expiring_soon
--   reminder_email_count     how many "still valid" reminders went out
--   expiring_soon_email_count how many "expires soon" emails went out
--   email_send_lock_until    short-lived claim that stops double-clicks and
--                            concurrent requests from sending twice
--
-- Per-event history (each email, each expiration change with previous/new
-- value and actor) is written to the existing audit_logs table
-- (entity_type = 'coupon_campaign'); no new table.
--
-- redeem_coupon_campaign(): inserts a coupon_redemptions row while holding a
-- row lock on the campaign, so two concurrent redemptions cannot both pass
-- the usage-limit check.
-- ============================================================

ALTER TABLE public.coupon_campaigns
  ADD COLUMN IF NOT EXISTS last_email_sent_at        timestamptz,
  ADD COLUMN IF NOT EXISTS last_email_type           text,
  ADD COLUMN IF NOT EXISTS reminder_email_count      integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS expiring_soon_email_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS email_send_lock_until     timestamptz;

-- Seed "most recent email" from what we already know. email_sent_at was
-- overwritten by past resends, so for those rows it is the LAST send, not the
-- first; it is the best available value for both.
UPDATE public.coupon_campaigns
   SET last_email_sent_at = email_sent_at,
       last_email_type    = 'initial'
 WHERE last_email_sent_at IS NULL
   AND email_sent_at IS NOT NULL
   AND email_sent_at <= now();

UPDATE public.coupon_campaigns
   SET reminder_email_count = 1
 WHERE reminder1_sent_at IS NOT NULL AND reminder_email_count = 0;

UPDATE public.coupon_campaigns
   SET expiring_soon_email_count = 1
 WHERE reminder2_sent_at IS NOT NULL AND expiring_soon_email_count = 0;

-- ── Race-safe redemption ────────────────────────────────────────────────────
-- p_enforce_limits = true  → raise COUPON_LIMIT_REACHED instead of exceeding
--                            max_total_redemptions / max_redemptions_per_customer
-- p_enforce_limits = false → for orders that are ALREADY PAID: record the
--                            redemption even if over the limit (never lose a
--                            paid order's record), still serialized.
CREATE OR REPLACE FUNCTION public.redeem_coupon_campaign(
  p_campaign_id           uuid,
  p_customer_email        text,
  p_customer_id           uuid,
  p_order_id              uuid,
  p_discount_amount_cents integer,
  p_enforce_limits        boolean DEFAULT true
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_campaign     public.coupon_campaigns%ROWTYPE;
  v_total        integer;
  v_per_customer integer;
  v_id           uuid;
BEGIN
  -- Serialize every redemption of this campaign.
  SELECT * INTO v_campaign
    FROM public.coupon_campaigns
   WHERE id = p_campaign_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'COUPON_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF p_enforce_limits THEN
    SELECT count(*) INTO v_total
      FROM public.coupon_redemptions
     WHERE campaign_id = p_campaign_id AND status <> 'cancelled';

    IF v_campaign.max_total_redemptions IS NOT NULL
       AND v_total >= v_campaign.max_total_redemptions THEN
      RAISE EXCEPTION 'COUPON_LIMIT_REACHED' USING ERRCODE = 'P0001';
    END IF;

    SELECT count(*) INTO v_per_customer
      FROM public.coupon_redemptions
     WHERE campaign_id = p_campaign_id
       AND customer_email = p_customer_email
       AND status <> 'cancelled';

    IF v_per_customer >= v_campaign.max_redemptions_per_customer THEN
      RAISE EXCEPTION 'COUPON_CUSTOMER_LIMIT_REACHED' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  INSERT INTO public.coupon_redemptions
    (campaign_id, customer_email, customer_id, order_id, discount_amount_cents, status)
  VALUES
    (p_campaign_id, p_customer_email, p_customer_id, p_order_id, p_discount_amount_cents, 'confirmed')
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.redeem_coupon_campaign(uuid, text, uuid, uuid, integer, boolean) FROM PUBLIC, anon, authenticated;
