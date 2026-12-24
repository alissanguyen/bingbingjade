-- ============================================================
-- migration_159: Birthday reward settings and identity (Phase 2.1 review)
--
-- Builds on migration_158 (applied in production 2026-12-23). Adds:
--
--   1. birthday_reward_settings — one row the admin edits: discount type and
--      amount, optional minimum merchandise purchase, issue lead days and
--      validity. Read when a coupon is issued and copied into that coupon,
--      so a later change never alters a coupon already issued. Defaults:
--      $20 fixed, $100 minimum, issued 7 days before, valid 30 days.
--      issue_lead_days is limited to 1–8: with the 10-day registration rule
--      this leaves more than 24 hours between the latest qualifying save and
--      the first day of issuance, so eligibility is settled and the 24-hour
--      correction window has closed before issuance for that birthday begins.
--
--   2. A keyed email fingerprint (HMAC-SHA256). The key is generated inside
--      the database by this migration, stored in schema birthday_private
--      (not exposed through the API, no grants to any API role) and never
--      leaves the database. Replaces the plain sha256 from migration_158 for
--      new records, so a leaked table cannot be matched against a list of
--      email addresses.
--
--   3. customer_birthday_reward_identities — every email fingerprint tied
--      to a reward year: the email at issuance, the customer's other known
--      addresses (customer_emails), and any address the customer changes to
--      later (triggers on customers.customer_email and customer_emails).
--      UNIQUE (fingerprint, reward_year): a second account using any of
--      those addresses gets nothing that year. Rows go with their reward
--      (ON DELETE CASCADE), so retention of the ledger covers them.
--
--      A link that fails never blocks the email change: it is recorded in
--      audit_logs (action birthday_identity.link_failed, customer id and
--      SQLSTATE only, never the address) and repaired by
--      reconcile_birthday_reward_identities(), which the daily job runs
--      first and which re-links every rewarded customer's current addresses.
--
--   4. issue_birthday_reward reads the settings itself (the app no longer
--      passes amount or expiry) and checks every fingerprint. The
--      migration_158 signature is dropped; the deployed production app
--      never calls it.
--
-- Backward compatible with the deployed application: it touches no table
-- that application writes, except two AFTER triggers that only add rows to
-- the new identity table and can never block or fail the original write.
-- No existing row is changed except the ledger's (empty in production).
-- Safe to run twice. One transaction.
-- ============================================================

BEGIN;

-- ── 1. Private key and fingerprint ─────────────────────────────────────────
CREATE SCHEMA IF NOT EXISTS birthday_private;
REVOKE ALL ON SCHEMA birthday_private FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE IF NOT EXISTS birthday_private.identity_key (
  id         smallint    PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  key        bytea       NOT NULL CHECK (length(key) = 32),
  created_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON birthday_private.identity_key FROM PUBLIC, anon, authenticated, service_role;
-- Defence in depth: no policies, so no API role could read it even if granted.
-- The table owner (the SECURITY DEFINER functions) is not subject to RLS.
ALTER TABLE birthday_private.identity_key ENABLE ROW LEVEL SECURITY;
INSERT INTO birthday_private.identity_key (id, key)
VALUES (1, decode(replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''), 'hex'))
ON CONFLICT (id) DO NOTHING;

-- HMAC-SHA256 (RFC 2104) from the built-in sha256(); no extension needed.
CREATE OR REPLACE FUNCTION birthday_private.hmac_sha256(p_key bytea, p_msg bytea)
RETURNS bytea
LANGUAGE plpgsql
IMMUTABLE STRICT
SET search_path = pg_catalog
AS $$
DECLARE
  k    bytea := p_key;
  ipad bytea;
  opad bytea;
  i    int;
BEGIN
  IF length(k) > 64 THEN k := sha256(k); END IF;
  k := k || decode(repeat('00', 64 - length(k)), 'hex');
  ipad := k; opad := k;
  FOR i IN 0..63 LOOP
    ipad := set_byte(ipad, i, get_byte(k, i) # 54);   -- 0x36
    opad := set_byte(opad, i, get_byte(k, i) # 92);   -- 0x5c
  END LOOP;
  RETURN sha256(opad || sha256(ipad || p_msg));
END;
$$;

CREATE OR REPLACE FUNCTION birthday_private.email_fingerprint(p_email text)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN p_email IS NULL OR btrim(p_email) = '' THEN NULL ELSE
    encode(birthday_private.hmac_sha256((SELECT key FROM birthday_private.identity_key WHERE id = 1),
                                        convert_to(lower(btrim(p_email)), 'UTF8')), 'hex') END
$$;
REVOKE ALL ON FUNCTION birthday_private.hmac_sha256(bytea, bytea) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION birthday_private.email_fingerprint(text) FROM PUBLIC, anon, authenticated, service_role;

-- ── 2. Settings ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.birthday_reward_settings (
  id                   smallint    PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  discount_type        text        NOT NULL DEFAULT 'fixed' CHECK (discount_type IN ('fixed', 'percent')),
  discount_value       numeric     NOT NULL DEFAULT 20,
  minimum_order_amount numeric     DEFAULT 100 CHECK (minimum_order_amount IS NULL OR minimum_order_amount BETWEEN 0 AND 100000),
  issue_lead_days      smallint    NOT NULL DEFAULT 7 CHECK (issue_lead_days BETWEEN 1 AND 8),
  valid_days           smallint    NOT NULL DEFAULT 30 CHECK (valid_days BETWEEN 1 AND 365),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  updated_by           text        NOT NULL DEFAULT 'migration_159',
  CONSTRAINT birthday_reward_settings_value CHECK (
    (discount_type = 'fixed'   AND discount_value > 0 AND discount_value <= 1000) OR
    (discount_type = 'percent' AND discount_value > 0 AND discount_value <= 100))
);
INSERT INTO public.birthday_reward_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
ALTER TABLE public.birthday_reward_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.birthday_reward_settings FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.birthday_reward_settings TO service_role;  -- changes only via admin_update_birthday_reward_settings
COMMENT ON TABLE public.birthday_reward_settings IS
  'Birthday coupon terms for NEW coupons. Copied into each coupon at issuance; never applied to issued coupons.';

CREATE OR REPLACE FUNCTION public.admin_update_birthday_reward_settings(
  p_discount_type text, p_discount_value numeric, p_minimum numeric, p_lead_days smallint, p_valid_days smallint,
  p_reason text, p_actor text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  o public.birthday_reward_settings%ROWTYPE;
  n public.birthday_reward_settings%ROWTYPE;
BEGIN
  IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF p_actor IS NULL OR btrim(p_actor) = '' THEN RAISE EXCEPTION 'actor_required' USING ERRCODE = '22023'; END IF;
  SELECT * INTO o FROM public.birthday_reward_settings WHERE id = 1 FOR UPDATE;
  UPDATE public.birthday_reward_settings
     SET discount_type = p_discount_type, discount_value = p_discount_value, minimum_order_amount = p_minimum,
         issue_lead_days = p_lead_days, valid_days = p_valid_days, updated_at = now(), updated_by = p_actor
   WHERE id = 1
  RETURNING * INTO n;
  INSERT INTO public.audit_logs (actor_user_id, action, entity_type, entity_id, previous_value, new_value, metadata)
  VALUES (p_actor, 'admin.birthday_reward_settings', 'settings', 'birthday_reward',
          to_jsonb(o) - 'id', to_jsonb(n) - 'id', jsonb_build_object('reason', btrim(p_reason)));
  RETURN to_jsonb(n) - 'id';
END;
$$;

-- ── 3. Identity table ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.customer_birthday_reward_identities (
  reward_id   uuid        NOT NULL REFERENCES public.customer_birthday_rewards (id) ON DELETE CASCADE,
  reward_year smallint    NOT NULL,
  fingerprint text        NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  source      text        NOT NULL CHECK (source IN ('issued', 'known_email', 'email_change', 'backfill', 'reconcile')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (reward_id, fingerprint)
);
CREATE UNIQUE INDEX IF NOT EXISTS customer_birthday_reward_identities_year ON public.customer_birthday_reward_identities (fingerprint, reward_year);
ALTER TABLE public.customer_birthday_reward_identities ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.customer_birthday_reward_identities FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.customer_birthday_reward_identities TO service_role;

ALTER TABLE public.customer_birthday_rewards ADD COLUMN IF NOT EXISTS terms jsonb;
COMMENT ON COLUMN public.customer_birthday_rewards.email_hash IS
  'Fingerprint of the email at issuance: keyed HMAC from migration_159 on; plain sha256 for rows issued before it.';

-- Durable record of a link that could not be made (repaired by the reconcile
-- below). Holds the customer id and SQLSTATE only, never an address. Never raises.
CREATE OR REPLACE FUNCTION birthday_private.log_link_failure(p_customer uuid, p_source text, p_sqlstate text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
  VALUES ('system:birthday-identity', 'birthday_identity.link_failed', 'customer', coalesce(p_customer::text, 'unknown'),
          jsonb_build_object('source', p_source, 'sqlstate', p_sqlstate));
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'birthday identity failure not recorded: %', SQLSTATE;
END;
$$;
REVOKE ALL ON FUNCTION birthday_private.log_link_failure(uuid, text, text) FROM PUBLIC, anon, authenticated, service_role;

-- Record a fingerprint against every reward the customer holds. Never fails
-- the triggering write: an error is recorded in audit_logs and becomes a warning.
CREATE OR REPLACE FUNCTION birthday_private.link_email_to_rewards(p_customer uuid, p_email text, p_source text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_fp text := birthday_private.email_fingerprint(p_email);
BEGIN
  IF v_fp IS NULL OR p_customer IS NULL THEN RETURN; END IF;
  INSERT INTO public.customer_birthday_reward_identities (reward_id, reward_year, fingerprint, source)
  SELECT r.id, r.reward_year, v_fp, p_source FROM public.customer_birthday_rewards r WHERE r.customer_id = p_customer
  ON CONFLICT DO NOTHING;
EXCEPTION WHEN OTHERS THEN
  PERFORM birthday_private.log_link_failure(p_customer, p_source, SQLSTATE);
  RAISE WARNING 'birthday identity link skipped: %', SQLSTATE;
END;
$$;
REVOKE ALL ON FUNCTION birthday_private.link_email_to_rewards(uuid, text, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION birthday_private.on_customer_email_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM birthday_private.link_email_to_rewards(NEW.id, NEW.customer_email, 'email_change');
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  PERFORM birthday_private.log_link_failure(NEW.id, 'email_change', SQLSTATE);
  RAISE WARNING 'birthday identity trigger skipped: %', SQLSTATE;
  RETURN NULL;
END;
$$;
CREATE OR REPLACE FUNCTION birthday_private.on_customer_email_added() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM birthday_private.link_email_to_rewards(NEW.customer_id, NEW.email, 'known_email');
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  PERFORM birthday_private.log_link_failure(NEW.customer_id, 'known_email', SQLSTATE);
  RAISE WARNING 'birthday identity trigger skipped: %', SQLSTATE;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION birthday_private.on_customer_email_change() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION birthday_private.on_customer_email_added() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS birthday_identity_on_email_change ON public.customers;
CREATE TRIGGER birthday_identity_on_email_change
  AFTER UPDATE OF customer_email ON public.customers
  FOR EACH ROW WHEN (OLD.customer_email IS DISTINCT FROM NEW.customer_email)
  EXECUTE FUNCTION birthday_private.on_customer_email_change();
DROP TRIGGER IF EXISTS birthday_identity_on_email_added ON public.customer_emails;
CREATE TRIGGER birthday_identity_on_email_added
  AFTER INSERT ON public.customer_emails
  FOR EACH ROW EXECUTE FUNCTION birthday_private.on_customer_email_added();

-- Repair: tie every rewarded customer's current addresses (sign-in email and
-- customer_emails) to their rewards from p_since_year on. Idempotent; a
-- conflict with another customer's reward for the same year is left alone.
-- Returns the number of links added. Run by the daily job before issuance.
CREATE OR REPLACE FUNCTION public.reconcile_birthday_reward_identities(p_since_year smallint DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_added integer;
BEGIN
  WITH ins AS (
    INSERT INTO public.customer_birthday_reward_identities (reward_id, reward_year, fingerprint, source)
    SELECT r.id, r.reward_year, f.fp, 'reconcile'
      FROM public.customer_birthday_rewards r
      JOIN LATERAL (
        SELECT birthday_private.email_fingerprint(cu.customer_email) AS fp FROM public.customers cu WHERE cu.id = r.customer_id
        UNION SELECT birthday_private.email_fingerprint(e.email) FROM public.customer_emails e WHERE e.customer_id = r.customer_id
      ) f ON f.fp IS NOT NULL
     WHERE r.customer_id IS NOT NULL AND r.reward_year >= coalesce(p_since_year, 0)
    ON CONFLICT DO NOTHING
    RETURNING 1)
  SELECT count(*) INTO v_added FROM ins;
  RETURN v_added;
END;
$$;
REVOKE ALL ON FUNCTION public.reconcile_birthday_reward_identities(smallint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_birthday_reward_identities(smallint) TO service_role;

-- ── 4. Issuance (replaces the migration_158 signature) ─────────────────────
DROP FUNCTION IF EXISTS public.issue_birthday_reward(uuid, smallint, smallint, smallint, timestamptz, date, text, numeric, timestamptz, text, text, text);

-- Outcomes: issued | exists | stale | suspended | no_birthday | inactive |
--           email_used | code_taken.
CREATE OR REPLACE FUNCTION public.issue_birthday_reward(
  p_customer uuid, p_year smallint, p_month smallint, p_day smallint, p_expected_updated_at timestamptz,
  p_occurrence date, p_code text, p_source text, p_basis text, p_actor text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  s          public.customer_settings%ROWTYPE;
  cfg        public.birthday_reward_settings%ROWTYPE;
  c          record;
  v_now      timestamptz := now();
  v_fps      text[];
  v_primary  text;
  v_existing record;
  v_coupon   uuid;
  v_reward   uuid;
  v_con      text;
  v_terms    jsonb;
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

  -- Every address this customer is known by.
  v_primary := birthday_private.email_fingerprint(c.customer_email);
  SELECT array_agg(DISTINCT fp) INTO v_fps FROM (
    SELECT v_primary AS fp
    UNION SELECT birthday_private.email_fingerprint(e.email) FROM public.customer_emails e WHERE e.customer_id = p_customer
  ) x WHERE fp IS NOT NULL;
  IF EXISTS (SELECT 1 FROM public.customer_birthday_reward_identities WHERE reward_year = p_year AND fingerprint = ANY (v_fps))
     OR EXISTS (SELECT 1 FROM public.customer_birthday_rewards WHERE reward_year = p_year AND email_hash = ANY (v_fps)) THEN
    RETURN jsonb_build_object('outcome', 'email_used');
  END IF;

  SELECT * INTO cfg FROM public.birthday_reward_settings WHERE id = 1 FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'birthday_settings_missing'; END IF;
  v_terms := jsonb_build_object('discount_type', cfg.discount_type, 'discount_value', cfg.discount_value,
                                'minimum_order_amount', cfg.minimum_order_amount, 'valid_days', cfg.valid_days,
                                'issue_lead_days', cfg.issue_lead_days, 'settings_updated_at', cfg.updated_at);

  BEGIN
    INSERT INTO public.coupon_campaigns (
      code, name, discount_type, discount_value, active, starts_at, ends_at,
      new_customers_only, minimum_order_amount, max_redemptions_per_customer, max_total_redemptions,
      created_by, notes, customer_email, customer_id, coupon_purpose)
    VALUES (
      upper(p_code), 'Birthday gift ' || p_year, cfg.discount_type, cfg.discount_value, true, v_now, v_now + make_interval(days => cfg.valid_days),
      false, cfg.minimum_order_amount, 1, 1,
      'birthday_reward', 'Birthday reward ' || p_year || ' (' || p_source || ')',
      lower(btrim(c.customer_email)), p_customer, 'birthday')
    RETURNING id INTO v_coupon;

    INSERT INTO public.customer_birthday_rewards (
      customer_id, email_hash, reward_year, birth_month, birth_day, occurrence_date, coupon_id, source, basis, issued_by, issued_at, terms)
    VALUES (p_customer, v_primary, p_year, p_month, p_day, p_occurrence, v_coupon, p_source, p_basis, p_actor, v_now, v_terms)
    RETURNING id INTO v_reward;

    INSERT INTO public.customer_birthday_reward_identities (reward_id, reward_year, fingerprint, source)
    SELECT v_reward, p_year, fp, CASE WHEN fp = v_primary THEN 'issued' ELSE 'known_email' END FROM unnest(v_fps) fp;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_con = CONSTRAINT_NAME;
    IF v_con LIKE 'coupon_campaigns%code%' THEN RETURN jsonb_build_object('outcome', 'code_taken'); END IF;
    IF v_con IN ('customer_birthday_rewards_email_year', 'customer_birthday_reward_identities_year') THEN RETURN jsonb_build_object('outcome', 'email_used'); END IF;
    RETURN jsonb_build_object('outcome', 'exists');
  END;

  UPDATE public.customer_settings
     SET birthday_locked_at = COALESCE(birthday_locked_at, v_now),
         birthday_lock_reason = COALESCE(birthday_lock_reason, 'reward_issued'),
         updated_at = v_now
   WHERE customer_id = p_customer;

  INSERT INTO public.audit_logs (actor_user_id, action, entity_type, entity_id, new_value, metadata)
  VALUES (p_actor, 'birthday_reward.issued', 'customer', p_customer::text,
          jsonb_build_object('reward_year', p_year, 'coupon_id', v_coupon, 'occurrence', p_occurrence, 'terms', v_terms),
          jsonb_build_object('source', p_source, 'basis', p_basis));

  RETURN jsonb_build_object('outcome', 'issued', 'reward_id', v_reward, 'coupon_id', v_coupon);
END;
$$;

REVOKE ALL ON FUNCTION public.issue_birthday_reward(uuid, smallint, smallint, smallint, timestamptz, date, text, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_update_birthday_reward_settings(text, numeric, numeric, smallint, smallint, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.issue_birthday_reward(uuid, smallint, smallint, smallint, timestamptz, date, text, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_update_birthday_reward_settings(text, numeric, numeric, smallint, smallint, text, text) TO service_role;

-- ── 5. Backfill identities for any existing rewards (none in production) ──
INSERT INTO public.customer_birthday_reward_identities (reward_id, reward_year, fingerprint, source)
SELECT r.id, r.reward_year, fp, 'backfill'
  FROM public.customer_birthday_rewards r
  JOIN LATERAL (
    SELECT birthday_private.email_fingerprint(cu.customer_email) AS fp FROM public.customers cu WHERE cu.id = r.customer_id
    UNION SELECT birthday_private.email_fingerprint(e.email) FROM public.customer_emails e WHERE e.customer_id = r.customer_id
    UNION SELECT birthday_private.email_fingerprint(cc.customer_email) FROM public.coupon_campaigns cc WHERE cc.id = r.coupon_id
  ) f ON f.fp IS NOT NULL
ON CONFLICT DO NOTHING;

COMMIT;

-- ── Verification (read-only) ────────────────────────────────────────────────
SELECT
  (SELECT discount_type || ' ' || discount_value || ' min ' || coalesce(minimum_order_amount::text, 'none') || ' lead ' || issue_lead_days || ' valid ' || valid_days
     FROM public.birthday_reward_settings)                                                       AS settings,
  (SELECT count(*) FROM birthday_private.identity_key)                                            AS key_rows,
  (SELECT count(*) FROM public.customer_birthday_reward_identities)                               AS identity_rows,
  (SELECT count(*) FROM pg_trigger WHERE tgname LIKE 'birthday_identity_%')                       AS triggers,
  NOT has_schema_privilege('service_role', 'birthday_private', 'USAGE')
    AND NOT has_schema_privilege('anon', 'birthday_private', 'USAGE')
    AND (SELECT relrowsecurity FROM pg_class WHERE oid = 'birthday_private.identity_key'::regclass) AS key_private;
