-- ============================================================
-- migration_158: Birthday reward protection (Phase 2.1)
--
-- Adds, without touching any existing reward, coupon or order:
--
--   1. customer_settings columns
--        birthday_lock_reason            why birthday_locked_at was set
--        birthday_notice_grandfathered   the birthday predates the 10-day
--                                        notice rule and its registration date
--                                        is unknown, so the rule is waived
--        birthday_rewards_suspended_at / _reason   admin suspension
--        birthday_notice_override_year   admin waived the 10-day notice for
--                                        that one reward year
--      birthday_first_provided_at (original registration), birthday_updated_at
--      (most recent change) and birthday_locked_at already exist (migration_151).
--
--   2. customer_birthday_rewards: one row per customer per reward year, kept
--      independently of the coupon's status. UNIQUE (customer_id, reward_year)
--      and UNIQUE (email_hash, reward_year) make a second reward for the same
--      year impossible, even after an email change or a recreated account.
--      email_hash is sha256 of the normalised email at issuance: no raw email
--      is stored here.
--
--   3. coupon_campaigns.coupon_purpose may now be 'birthday'.
--
--   4. Functions (service role only; anon/authenticated cannot execute):
--        customer_save_birthday   a customer's own save, with the 24-hour
--                                 correction window and the lock enforced
--                                 under a row lock
--        admin_birthday_action    correct / lock / suspend / restore /
--                                 override, each audited with reason and actor
--        issue_birthday_reward    creates the coupon and the ledger row in one
--                                 transaction; a retry or a concurrent run
--                                 finds the existing row instead
--
--   5. Backfill (idempotent):
--        - a birthday registered more than 24 hours ago is locked at
--          first_provided_at + 24 hours ('correction_window');
--        - a birthday with no registration date is grandfathered for the
--          10-day rule and locked ('grandfathered');
--        - any coupon already marked 'birthday' gets a ledger row (none exist
--          today: the purpose did not exist before this migration).
--
-- Safe to run twice. One transaction. Changes no birthday value, no coupon,
-- no order and no reward balance.
-- ============================================================

BEGIN;

-- ── 1. customer_settings ────────────────────────────────────────────────────
ALTER TABLE public.customer_settings
  ADD COLUMN IF NOT EXISTS birthday_lock_reason              text,
  ADD COLUMN IF NOT EXISTS birthday_notice_grandfathered     boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS birthday_rewards_suspended_at     timestamptz,
  ADD COLUMN IF NOT EXISTS birthday_rewards_suspended_reason text,
  ADD COLUMN IF NOT EXISTS birthday_notice_override_year     smallint;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'customer_settings_birthday_lock_reason') THEN
    ALTER TABLE public.customer_settings ADD CONSTRAINT customer_settings_birthday_lock_reason
      CHECK (birthday_lock_reason IS NULL OR birthday_lock_reason IN ('correction_window', 'reward_issued', 'admin', 'grandfathered'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'customer_settings_birthday_override_year') THEN
    ALTER TABLE public.customer_settings ADD CONSTRAINT customer_settings_birthday_override_year
      CHECK (birthday_notice_override_year IS NULL OR birthday_notice_override_year BETWEEN 2024 AND 2200);
  END IF;
END
$$;

-- ── 2. Issuance ledger ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.customer_birthday_rewards (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid        REFERENCES public.customers (id) ON DELETE SET NULL,
  email_hash      text        NOT NULL CHECK (email_hash ~ '^[0-9a-f]{64}$'),
  reward_year     smallint    NOT NULL CHECK (reward_year BETWEEN 2024 AND 2200),
  birth_month     smallint    NOT NULL CHECK (birth_month BETWEEN 1 AND 12),
  birth_day       smallint    NOT NULL CHECK (birth_day BETWEEN 1 AND 31),
  occurrence_date date        NOT NULL,
  coupon_id       uuid        REFERENCES public.coupon_campaigns (id) ON DELETE SET NULL,
  source          text        NOT NULL CHECK (source IN ('automatic', 'admin', 'backfill')),
  basis           text        NOT NULL CHECK (basis IN ('notice_met', 'grandfathered', 'admin_override', 'backfill')),
  issued_by       text        NOT NULL,
  issued_at       timestamptz NOT NULL DEFAULT now(),
  notified_at     timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS customer_birthday_rewards_customer_year ON public.customer_birthday_rewards (customer_id, reward_year);
CREATE UNIQUE INDEX IF NOT EXISTS customer_birthday_rewards_email_year    ON public.customer_birthday_rewards (email_hash, reward_year);
CREATE UNIQUE INDEX IF NOT EXISTS customer_birthday_rewards_coupon        ON public.customer_birthday_rewards (coupon_id) WHERE coupon_id IS NOT NULL;
ALTER TABLE public.customer_birthday_rewards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.customer_birthday_rewards FROM PUBLIC, anon, authenticated;
COMMENT ON TABLE public.customer_birthday_rewards IS
  'One birthday reward per customer (and per email fingerprint) per year. Kept regardless of the coupon''s later status. Service role only.';

-- ── 3. Coupon purpose ───────────────────────────────────────────────────────
DO $$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
           WHERE conrelid = 'public.coupon_campaigns'::regclass AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%coupon_purpose%'
  LOOP
    EXECUTE format('ALTER TABLE public.coupon_campaigns DROP CONSTRAINT %I', c);
  END LOOP;
  ALTER TABLE public.coupon_campaigns ADD CONSTRAINT coupon_campaigns_coupon_purpose_check
    CHECK (coupon_purpose IN ('thank_you', 'retention', 'giveaway', 'birthday'));
END
$$;

-- ── 4a. Customer self-service save ─────────────────────────────────────────
-- Outcomes: added | changed | noop | locked.
-- The correction window runs 24 hours from birthday_first_provided_at and is
-- never extended. A birthday cannot be removed here. Re-entering after an
-- old (pre-2.1) removal is allowed but gets no new window.
CREATE OR REPLACE FUNCTION public.customer_save_birthday(p_customer uuid, p_month smallint, p_day smallint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  s          public.customer_settings%ROWTYPE;
  v_now      timestamptz := now();
  v_issued   boolean;
  v_expired  boolean;
  v_outcome  text;
BEGIN
  IF p_customer IS NULL OR p_month IS NULL OR p_day IS NULL THEN
    RAISE EXCEPTION 'birthday_required' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.customer_settings (customer_id) VALUES (p_customer) ON CONFLICT (customer_id) DO NOTHING;
  SELECT * INTO s FROM public.customer_settings WHERE customer_id = p_customer FOR UPDATE;

  v_issued  := EXISTS (SELECT 1 FROM public.customer_birthday_rewards r WHERE r.customer_id = p_customer);
  v_expired := s.birthday_first_provided_at IS NOT NULL AND v_now >= s.birthday_first_provided_at + interval '24 hours';

  IF s.birth_month IS NULL AND s.birthday_first_provided_at IS NULL THEN
    UPDATE public.customer_settings
       SET birth_month = p_month, birth_day = p_day,
           birthday_first_provided_at = v_now, birthday_updated_at = v_now,
           birthday_notice_grandfathered = false,
           birthday_locked_at  = CASE WHEN v_issued THEN v_now ELSE NULL END,
           birthday_lock_reason = CASE WHEN v_issued THEN 'reward_issued' ELSE NULL END,
           updated_at = v_now
     WHERE customer_id = p_customer;
    v_outcome := 'added';
  ELSIF s.birth_month IS NULL THEN
    -- Removed before Phase 2.1: may be entered again, but the original
    -- window still applies, so an expired one locks it straight away.
    UPDATE public.customer_settings
       SET birth_month = p_month, birth_day = p_day, birthday_updated_at = v_now,
           birthday_change_count = birthday_change_count + 1,
           birthday_notice_grandfathered = false,
           birthday_locked_at   = CASE WHEN s.birthday_locked_at IS NOT NULL THEN s.birthday_locked_at WHEN v_issued OR v_expired THEN v_now ELSE NULL END,
           birthday_lock_reason = CASE WHEN s.birthday_locked_at IS NOT NULL THEN s.birthday_lock_reason WHEN v_issued THEN 'reward_issued' WHEN v_expired THEN 'correction_window' ELSE NULL END,
           updated_at = v_now
     WHERE customer_id = p_customer;
    v_outcome := 'added';
  ELSIF s.birth_month = p_month AND s.birth_day = p_day THEN
    v_outcome := 'noop';
  ELSIF s.birthday_locked_at IS NOT NULL OR v_issued OR v_expired THEN
    IF s.birthday_locked_at IS NULL THEN
      UPDATE public.customer_settings
         SET birthday_locked_at = CASE WHEN v_issued THEN v_now ELSE s.birthday_first_provided_at + interval '24 hours' END,
             birthday_lock_reason = CASE WHEN v_issued THEN 'reward_issued' ELSE 'correction_window' END,
             updated_at = v_now
       WHERE customer_id = p_customer;
    END IF;
    v_outcome := 'locked';
  ELSE
    UPDATE public.customer_settings
       SET birth_month = p_month, birth_day = p_day, birthday_updated_at = v_now,
           birthday_change_count = birthday_change_count + 1,
           birthday_notice_grandfathered = false,
           updated_at = v_now
     WHERE customer_id = p_customer;
    v_outcome := 'changed';
  END IF;

  IF v_outcome IN ('added', 'changed') THEN
    INSERT INTO public.audit_logs (actor_user_id, action, entity_type, entity_id, previous_value, new_value)
    VALUES ('customer:' || p_customer, CASE WHEN v_outcome = 'added' THEN 'customer.birthday_added' ELSE 'customer.birthday_changed' END,
            'customer', p_customer::text,
            CASE WHEN s.birth_month IS NULL THEN NULL ELSE jsonb_build_object('month', s.birth_month, 'day', s.birth_day) END,
            jsonb_build_object('month', p_month, 'day', p_day));
  ELSIF v_outcome = 'locked' THEN
    INSERT INTO public.audit_logs (actor_user_id, action, entity_type, entity_id, previous_value, new_value)
    VALUES ('customer:' || p_customer, 'customer.birthday_change_refused', 'customer', p_customer::text,
            jsonb_build_object('month', s.birth_month, 'day', s.birth_day), jsonb_build_object('month', p_month, 'day', p_day));
  END IF;

  RETURN jsonb_build_object('outcome', v_outcome);
END;
$$;

-- ── 4b. Admin actions ───────────────────────────────────────────────────────
-- p_action: correct (p_month/p_day) | lock | suspend | restore | override
-- (p_year, NULL clears) — every one needs a reason and is audited atomically.
-- Never touches customer_birthday_rewards: a correction cannot reopen a year
-- that already has a reward.
CREATE OR REPLACE FUNCTION public.admin_birthday_action(
  p_customer uuid, p_action text, p_reason text, p_actor text,
  p_month smallint DEFAULT NULL, p_day smallint DEFAULT NULL, p_year smallint DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  s     public.customer_settings%ROWTYPE;
  n     public.customer_settings%ROWTYPE;
  v_now timestamptz := now();
BEGIN
  IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF p_actor IS NULL OR btrim(p_actor) = '' THEN RAISE EXCEPTION 'actor_required' USING ERRCODE = '22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.customers WHERE id = p_customer) THEN RAISE EXCEPTION 'customer_not_found' USING ERRCODE = 'P0002'; END IF;

  INSERT INTO public.customer_settings (customer_id) VALUES (p_customer) ON CONFLICT (customer_id) DO NOTHING;
  SELECT * INTO s FROM public.customer_settings WHERE customer_id = p_customer FOR UPDATE;

  IF p_action = 'correct' THEN
    IF p_month IS NULL OR p_day IS NULL THEN RAISE EXCEPTION 'birthday_required' USING ERRCODE = '22023'; END IF;
    UPDATE public.customer_settings
       SET birth_month = p_month, birth_day = p_day,
           birthday_first_provided_at = COALESCE(birthday_first_provided_at, v_now),
           birthday_updated_at = v_now,
           birthday_change_count = CASE WHEN s.birth_month IS NULL THEN birthday_change_count ELSE birthday_change_count + 1 END,
           birthday_notice_grandfathered = false,
           birthday_locked_at = COALESCE(birthday_locked_at, v_now),
           birthday_lock_reason = COALESCE(birthday_lock_reason, 'admin'),
           updated_at = v_now
     WHERE customer_id = p_customer;
  ELSIF p_action = 'lock' THEN
    UPDATE public.customer_settings
       SET birthday_locked_at = COALESCE(birthday_locked_at, v_now),
           birthday_lock_reason = COALESCE(birthday_lock_reason, 'admin'), updated_at = v_now
     WHERE customer_id = p_customer;
  ELSIF p_action = 'suspend' THEN
    UPDATE public.customer_settings
       SET birthday_rewards_suspended_at = v_now, birthday_rewards_suspended_reason = btrim(p_reason), updated_at = v_now
     WHERE customer_id = p_customer;
  ELSIF p_action = 'restore' THEN
    UPDATE public.customer_settings
       SET birthday_rewards_suspended_at = NULL, birthday_rewards_suspended_reason = NULL, updated_at = v_now
     WHERE customer_id = p_customer;
  ELSIF p_action = 'override' THEN
    UPDATE public.customer_settings SET birthday_notice_override_year = p_year, updated_at = v_now WHERE customer_id = p_customer;
  ELSE
    RAISE EXCEPTION 'unknown_action' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO n FROM public.customer_settings WHERE customer_id = p_customer;
  INSERT INTO public.audit_logs (actor_user_id, action, entity_type, entity_id, previous_value, new_value, metadata)
  VALUES (p_actor, 'admin.birthday_' || p_action, 'customer', p_customer::text,
          jsonb_build_object('month', s.birth_month, 'day', s.birth_day, 'locked_at', s.birthday_locked_at,
                             'suspended_at', s.birthday_rewards_suspended_at, 'override_year', s.birthday_notice_override_year),
          jsonb_build_object('month', n.birth_month, 'day', n.birth_day, 'locked_at', n.birthday_locked_at,
                             'suspended_at', n.birthday_rewards_suspended_at, 'override_year', n.birthday_notice_override_year),
          jsonb_build_object('reason', btrim(p_reason)));
  RETURN jsonb_build_object('outcome', 'ok');
END;
$$;

-- ── 4c. Issuance ────────────────────────────────────────────────────────────
-- The caller (lib/customer-platform/birthday-rewards.ts) decides eligibility
-- from a snapshot and passes the birthday + birthday_updated_at it judged.
-- Under the row lock this function re-checks everything that could have
-- changed since: a different snapshot returns 'stale' and issues nothing.
-- Outcomes: issued | exists | stale | suspended | no_birthday | inactive |
--           email_used | code_taken.
CREATE OR REPLACE FUNCTION public.issue_birthday_reward(
  p_customer uuid, p_year smallint, p_month smallint, p_day smallint, p_expected_updated_at timestamptz,
  p_occurrence date, p_code text, p_discount numeric, p_ends_at timestamptz,
  p_source text, p_basis text, p_actor text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  s          public.customer_settings%ROWTYPE;
  c          record;
  v_now      timestamptz := now();
  v_hash     text;
  v_existing record;
  v_coupon   uuid;
  v_reward   uuid;
  v_con      text;
BEGIN
  SELECT * INTO s FROM public.customer_settings WHERE customer_id = p_customer FOR UPDATE;
  IF NOT FOUND OR s.birth_month IS NULL THEN RETURN jsonb_build_object('outcome', 'no_birthday'); END IF;

  SELECT id, coupon_id INTO v_existing FROM public.customer_birthday_rewards WHERE customer_id = p_customer AND reward_year = p_year;
  IF FOUND THEN RETURN jsonb_build_object('outcome', 'exists', 'reward_id', v_existing.id, 'coupon_id', v_existing.coupon_id); END IF;

  IF s.birth_month <> p_month OR s.birth_day <> p_day OR s.birthday_updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RETURN jsonb_build_object('outcome', 'stale');
  END IF;
  IF s.birthday_rewards_suspended_at IS NOT NULL THEN RETURN jsonb_build_object('outcome', 'suspended'); END IF;

  SELECT id, customer_email, account_status INTO c FROM public.customers WHERE id = p_customer;
  IF NOT FOUND OR c.account_status <> 'active' OR c.customer_email IS NULL OR btrim(c.customer_email) = '' THEN
    RETURN jsonb_build_object('outcome', 'inactive');
  END IF;
  v_hash := encode(sha256(convert_to(lower(btrim(c.customer_email)), 'UTF8')), 'hex');
  IF EXISTS (SELECT 1 FROM public.customer_birthday_rewards WHERE email_hash = v_hash AND reward_year = p_year) THEN
    RETURN jsonb_build_object('outcome', 'email_used');
  END IF;

  BEGIN
    INSERT INTO public.coupon_campaigns (
      code, name, discount_type, discount_value, active, starts_at, ends_at,
      new_customers_only, minimum_order_amount, max_redemptions_per_customer, max_total_redemptions,
      created_by, notes, customer_email, customer_id, coupon_purpose)
    VALUES (
      upper(p_code), 'Birthday gift ' || p_year, 'fixed', p_discount, true, v_now, p_ends_at,
      false, NULL, 1, 1,
      'birthday_reward', 'Birthday reward ' || p_year || ' (' || p_source || ')',
      lower(btrim(c.customer_email)), p_customer, 'birthday')
    RETURNING id INTO v_coupon;

    INSERT INTO public.customer_birthday_rewards (
      customer_id, email_hash, reward_year, birth_month, birth_day, occurrence_date, coupon_id, source, basis, issued_by, issued_at)
    VALUES (p_customer, v_hash, p_year, p_month, p_day, p_occurrence, v_coupon, p_source, p_basis, p_actor, v_now)
    RETURNING id INTO v_reward;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_con = CONSTRAINT_NAME;
    IF v_con LIKE 'coupon_campaigns%code%' THEN RETURN jsonb_build_object('outcome', 'code_taken'); END IF;
    IF v_con = 'customer_birthday_rewards_email_year' THEN RETURN jsonb_build_object('outcome', 'email_used'); END IF;
    RETURN jsonb_build_object('outcome', 'exists');
  END;

  UPDATE public.customer_settings
     SET birthday_locked_at = COALESCE(birthday_locked_at, v_now),
         birthday_lock_reason = COALESCE(birthday_lock_reason, 'reward_issued'),
         updated_at = v_now
   WHERE customer_id = p_customer;

  INSERT INTO public.audit_logs (actor_user_id, action, entity_type, entity_id, new_value, metadata)
  VALUES (p_actor, 'birthday_reward.issued', 'customer', p_customer::text,
          jsonb_build_object('reward_year', p_year, 'coupon_id', v_coupon, 'occurrence', p_occurrence),
          jsonb_build_object('source', p_source, 'basis', p_basis));

  RETURN jsonb_build_object('outcome', 'issued', 'reward_id', v_reward, 'coupon_id', v_coupon);
END;
$$;

REVOKE ALL ON FUNCTION public.customer_save_birthday(uuid, smallint, smallint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_birthday_action(uuid, text, text, text, smallint, smallint, smallint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.issue_birthday_reward(uuid, smallint, smallint, smallint, timestamptz, date, text, numeric, timestamptz, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.customer_save_birthday(uuid, smallint, smallint) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_birthday_action(uuid, text, text, text, smallint, smallint, smallint) TO service_role;
GRANT EXECUTE ON FUNCTION public.issue_birthday_reward(uuid, smallint, smallint, smallint, timestamptz, date, text, numeric, timestamptz, text, text, text) TO service_role;

-- ── 5. Backfill (idempotent) ───────────────────────────────────────────────
-- Unknown registration date: waive the 10-day rule, lock self-service edits.
UPDATE public.customer_settings
   SET birthday_notice_grandfathered = true,
       birthday_locked_at = COALESCE(birthday_locked_at, now()),
       birthday_lock_reason = COALESCE(birthday_lock_reason, 'grandfathered')
 WHERE birth_month IS NOT NULL AND birthday_first_provided_at IS NULL AND NOT birthday_notice_grandfathered;

-- Registered more than 24 hours ago: the correction window has closed.
UPDATE public.customer_settings
   SET birthday_locked_at = birthday_first_provided_at + interval '24 hours',
       birthday_lock_reason = COALESCE(birthday_lock_reason, 'correction_window')
 WHERE birth_month IS NOT NULL AND birthday_locked_at IS NULL
   AND birthday_first_provided_at <= now() - interval '24 hours';

-- A birthday lock set before 2.1 (none in practice) gets a reason.
UPDATE public.customer_settings SET birthday_lock_reason = 'reward_issued'
 WHERE birthday_locked_at IS NOT NULL AND birthday_lock_reason IS NULL;

-- Existing birthday coupons (none can exist before this migration) → ledger.
INSERT INTO public.customer_birthday_rewards (customer_id, email_hash, reward_year, birth_month, birth_day, occurrence_date, coupon_id, source, basis, issued_by, issued_at)
SELECT cc.customer_id,
       encode(sha256(convert_to(lower(btrim(cc.customer_email)), 'UTF8')), 'hex'),
       EXTRACT(YEAR FROM cc.created_at AT TIME ZONE 'America/Los_Angeles')::smallint,
       s.birth_month, s.birth_day,
       (cc.created_at AT TIME ZONE 'America/Los_Angeles')::date,
       cc.id, 'backfill', 'backfill', 'migration_158', cc.created_at
  FROM public.coupon_campaigns cc
  JOIN public.customer_settings s ON s.customer_id = cc.customer_id AND s.birth_month IS NOT NULL
 WHERE cc.coupon_purpose = 'birthday' AND cc.customer_email IS NOT NULL
ON CONFLICT DO NOTHING;

COMMIT;

-- ── Verification (read-only) ────────────────────────────────────────────────
SELECT
  (SELECT count(*) FROM public.customer_settings WHERE birth_month IS NOT NULL)                         AS birthdays,
  (SELECT count(*) FROM public.customer_settings WHERE birth_month IS NOT NULL AND birthday_locked_at IS NULL) AS unlocked_in_window,
  (SELECT count(*) FROM public.customer_settings WHERE birthday_notice_grandfathered)                  AS grandfathered,
  (SELECT count(*) FROM public.customer_birthday_rewards)                                               AS ledger_rows,
  NOT has_function_privilege('anon', 'public.issue_birthday_reward(uuid, smallint, smallint, smallint, timestamptz, date, text, numeric, timestamptz, text, text, text)', 'EXECUTE') AS issue_locked_down;
