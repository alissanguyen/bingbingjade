-- migration_158 tests (with migration_159 applied: issuance reads its terms
-- from birthday_reward_settings) — run against a LOCAL / isolated database
-- only, never the shared production database. Everything happens inside one transaction
-- that is rolled back. now() is fixed within a transaction, so "time passing"
-- is simulated by moving the stored timestamps back.
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/migration_158_test.sql
\set ON_ERROR_STOP 1
BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.eq(got text, want text, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF got IS DISTINCT FROM want THEN RAISE EXCEPTION 'FAIL %: got %, want %', label, got, want; END IF;
  RAISE NOTICE 'ok %', label;
END $$;
CREATE OR REPLACE FUNCTION pg_temp.save(c uuid, m int, d int) RETURNS text LANGUAGE sql AS $$
  SELECT public.customer_save_birthday(c, m::smallint, d::smallint)->>'outcome'
$$;
CREATE OR REPLACE FUNCTION pg_temp.issue(c uuid, y int, code text, src text DEFAULT 'automatic') RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.issue_birthday_reward(c, y::smallint, s.birth_month, s.birth_day, s.birthday_updated_at,
           CASE WHEN s.birth_month = 2 AND s.birth_day = 29 AND NOT (y % 4 = 0 AND (y % 100 <> 0 OR y % 400 = 0)) THEN make_date(y, 2, 28) ELSE make_date(y, s.birth_month, s.birth_day) END, code, src, 'notice_met', 'test')
  FROM public.customer_settings s WHERE s.customer_id = c
$$;

-- Fixtures (fictional) -------------------------------------------------------
INSERT INTO public.customers (id, customer_name, customer_email, account_status) VALUES
  ('00000000-0000-0000-0000-0000000000b1', 'Ann', 'ann@example.test', 'active'),
  ('00000000-0000-0000-0000-0000000000b2', 'Bo',  'bo@example.test',  'active'),
  ('00000000-0000-0000-0000-0000000000b3', 'Cy',  'cy@example.test',  'active'),
  ('00000000-0000-0000-0000-0000000000b4', 'Di',  'Di@Example.test ', 'active'),
  ('00000000-0000-0000-0000-0000000000b5', 'Ed',  'ed@example.test',  'closed'),
  ('00000000-0000-0000-0000-0000000000b6', 'Fi',  'fi@example.test',  'active');

-- 1. Permissions -------------------------------------------------------------
DO $$ BEGIN
  IF has_table_privilege('anon', 'public.customer_birthday_rewards', 'SELECT') OR has_table_privilege('authenticated', 'public.customer_birthday_rewards', 'INSERT') THEN
    RAISE EXCEPTION 'ledger exposed'; END IF;
  IF has_function_privilege('anon', 'public.customer_save_birthday(uuid,smallint,smallint)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.admin_birthday_action(uuid,text,text,text,smallint,smallint,smallint)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.issue_birthday_reward(uuid,smallint,smallint,smallint,timestamptz,date,text,text,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'function exposed'; END IF;
  IF NOT has_function_privilege('service_role', 'public.issue_birthday_reward(uuid,smallint,smallint,smallint,timestamptz,date,text,text,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'service role cannot issue'; END IF;
  RAISE NOTICE 'ok permissions';
END $$;

-- 2. Customer save: first save, edits inside the window, no removal ----------
SELECT pg_temp.eq(pg_temp.save('00000000-0000-0000-0000-0000000000b1', 5, 20), 'added', 'first save');
SELECT pg_temp.eq(pg_temp.save('00000000-0000-0000-0000-0000000000b1', 5, 20), 'noop', 'same date is a no-op');
SELECT pg_temp.eq(pg_temp.save('00000000-0000-0000-0000-0000000000b1', 5, 21), 'changed', 'correction inside 24h');
SELECT pg_temp.eq((SELECT birth_day::text FROM public.customer_settings WHERE customer_id = '00000000-0000-0000-0000-0000000000b1'), '21', 'correction stored');
SELECT pg_temp.eq((SELECT (birthday_first_provided_at = now())::text FROM public.customer_settings WHERE customer_id = '00000000-0000-0000-0000-0000000000b1'), 'true', 'edit does not move the original registration');
DO $$ BEGIN
  PERFORM public.customer_save_birthday('00000000-0000-0000-0000-0000000000b1', NULL, NULL);
  RAISE EXCEPTION 'FAIL: null birthday accepted';
EXCEPTION WHEN invalid_parameter_value THEN RAISE NOTICE 'ok removal refused';
END $$;
DO $$ BEGIN
  PERFORM public.customer_save_birthday('00000000-0000-0000-0000-0000000000b1', 2::smallint, 30::smallint);
  RAISE EXCEPTION 'FAIL: Feb 30 accepted';
EXCEPTION WHEN check_violation THEN RAISE NOTICE 'ok invalid date refused by CHECK';
END $$;
SELECT pg_temp.eq(pg_temp.save('00000000-0000-0000-0000-0000000000b6', 2, 29), 'added', 'Feb 29 accepted');

-- 3. Window closes 24h after the FIRST save, even after edits ----------------
UPDATE public.customer_settings SET birthday_first_provided_at = now() - interval '24 hours', birthday_updated_at = now() - interval '1 hour'
 WHERE customer_id = '00000000-0000-0000-0000-0000000000b1';
SELECT pg_temp.eq(pg_temp.save('00000000-0000-0000-0000-0000000000b1', 6, 1), 'locked', 'locked at exactly 24h');
SELECT pg_temp.eq((SELECT birthday_lock_reason || '/' || (birthday_locked_at = birthday_first_provided_at + interval '24 hours')::text FROM public.customer_settings WHERE customer_id = '00000000-0000-0000-0000-0000000000b1'),
                  'correction_window/true', 'lock persisted at window end');
SELECT pg_temp.eq((SELECT birth_month || '-' || birth_day FROM public.customer_settings WHERE customer_id = '00000000-0000-0000-0000-0000000000b1'), '5-21', 'locked birthday unchanged');
SELECT pg_temp.eq((SELECT count(*)::text FROM public.audit_logs WHERE entity_id = '00000000-0000-0000-0000-0000000000b1' AND action = 'customer.birthday_change_refused'), '1', 'refused change audited');

-- 4. Re-entry after an old (pre-2.1) removal gets no fresh window -------------
INSERT INTO public.customer_settings (customer_id, birth_month, birth_day, birthday_first_provided_at, birthday_updated_at)
VALUES ('00000000-0000-0000-0000-0000000000b2', NULL, NULL, now() - interval '40 days', now() - interval '39 days');
SELECT pg_temp.eq(pg_temp.save('00000000-0000-0000-0000-0000000000b2', 7, 4), 'added', 're-entry allowed');
SELECT pg_temp.eq((SELECT (birthday_locked_at IS NOT NULL)::text || '/' || (birthday_first_provided_at < now())::text FROM public.customer_settings WHERE customer_id = '00000000-0000-0000-0000-0000000000b2'),
                  'true/true', 're-entry locked at once, original registration kept');
SELECT pg_temp.eq(pg_temp.save('00000000-0000-0000-0000-0000000000b2', 7, 5), 'locked', 're-entered birthday cannot be edited');

-- 5. Issuance: once per customer per year, atomic, lock on issue -------------
SELECT pg_temp.save('00000000-0000-0000-0000-0000000000b3', 3, 10);
SELECT pg_temp.eq(pg_temp.issue('00000000-0000-0000-0000-0000000000b3', 2027, 'BDAY-T3A')->>'outcome', 'issued', 'first issue');
SELECT pg_temp.eq(pg_temp.issue('00000000-0000-0000-0000-0000000000b3', 2027, 'BDAY-T3B')->>'outcome', 'exists', 'retry finds the existing reward');
SELECT pg_temp.eq((SELECT count(*)::text FROM public.coupon_campaigns WHERE customer_id = '00000000-0000-0000-0000-0000000000b3'), '1', 'one coupon only');
SELECT pg_temp.eq((SELECT discount_type || ' ' || discount_value::int || ' ' || coalesce(minimum_order_amount::int::text, 'none') || ' ' || max_total_redemptions || ' ' || coupon_purpose || ' ' || (ends_at = now() + interval '30 days')::text
                   FROM public.coupon_campaigns WHERE code = 'BDAY-T3A'), 'fixed 20 100 1 birthday true', 'coupon terms (default settings): $20, $100 minimum, single use, 30 days');
SELECT pg_temp.eq((SELECT birthday_lock_reason FROM public.customer_settings WHERE customer_id = '00000000-0000-0000-0000-0000000000b3'), 'reward_issued', 'issuance locks the birthday inside the window');
SELECT pg_temp.eq(pg_temp.save('00000000-0000-0000-0000-0000000000b3', 3, 11), 'locked', 'no edit after issuance');
SELECT pg_temp.eq(pg_temp.issue('00000000-0000-0000-0000-0000000000b3', 2028, 'BDAY-T3C')->>'outcome', 'issued', 'next year is separate');

-- 6. Coupon status never restores eligibility --------------------------------
UPDATE public.coupon_campaigns SET active = false, ends_at = now() - interval '1 day' WHERE code = 'BDAY-T3A';
DELETE FROM public.coupon_campaigns WHERE code = 'BDAY-T3A';
SELECT pg_temp.eq((SELECT (coupon_id IS NULL)::text FROM public.customer_birthday_rewards WHERE customer_id = '00000000-0000-0000-0000-0000000000b3' AND reward_year = 2027), 'true', 'ledger kept after coupon deletion');
SELECT pg_temp.eq(pg_temp.issue('00000000-0000-0000-0000-0000000000b3', 2027, 'BDAY-T3D')->>'outcome', 'exists', 'cancelled/deleted coupon does not reopen the year');

-- 7. Identity: email change / recreated account with the same email ----------
UPDATE public.customers SET customer_email = 'cy.new@example.test' WHERE id = '00000000-0000-0000-0000-0000000000b3';
SELECT pg_temp.eq(pg_temp.issue('00000000-0000-0000-0000-0000000000b3', 2027, 'BDAY-T3E')->>'outcome', 'exists', 'email change does not reopen the year');
-- Account removed, then recreated with the original email.
DELETE FROM public.customer_settings WHERE customer_id = '00000000-0000-0000-0000-0000000000b3';
UPDATE public.customers SET customer_email = 'gone-b3@example.test', account_status = 'closed' WHERE id = '00000000-0000-0000-0000-0000000000b3';
INSERT INTO public.customers (id, customer_name, customer_email, account_status) VALUES ('00000000-0000-0000-0000-0000000000b7', 'Cy again', 'CY@example.test', 'active');
SELECT pg_temp.save('00000000-0000-0000-0000-0000000000b7', 3, 10);
SELECT pg_temp.eq(pg_temp.issue('00000000-0000-0000-0000-0000000000b7', 2027, 'BDAY-T7A')->>'outcome', 'email_used', 'recreated account with the same email gets nothing that year');
SELECT pg_temp.eq(pg_temp.issue('00000000-0000-0000-0000-0000000000b7', 2029, 'BDAY-T7B')->>'outcome', 'issued', '...but a later year is fine');
-- Email normalisation (case, spaces).
SELECT pg_temp.save('00000000-0000-0000-0000-0000000000b4', 8, 8);
SELECT pg_temp.eq(pg_temp.issue('00000000-0000-0000-0000-0000000000b4', 2027, 'BDAY-T4A')->>'outcome', 'issued', 'mixed-case email issues');
SELECT pg_temp.eq((SELECT email_hash FROM public.customer_birthday_rewards WHERE customer_id = '00000000-0000-0000-0000-0000000000b4'),
                  birthday_private.email_fingerprint('di@example.test'), 'email fingerprint is normalised');
SELECT pg_temp.eq((SELECT (email_hash <> encode(sha256(convert_to('di@example.test', 'UTF8')), 'hex'))::text FROM public.customer_birthday_rewards WHERE customer_id = '00000000-0000-0000-0000-0000000000b4'),
                  'true', 'fingerprint is keyed, not a plain sha256');
SELECT pg_temp.eq((SELECT count(*)::text FROM public.customer_birthday_rewards WHERE email_hash LIKE '%@%'), '0', 'no raw email in the ledger');

-- 8. Stale snapshot, suspension, inactive account ---------------------------
SELECT pg_temp.save('00000000-0000-0000-0000-0000000000b6', 2, 29);
SELECT pg_temp.eq((public.issue_birthday_reward('00000000-0000-0000-0000-0000000000b6', 2027::smallint, 2::smallint, 28::smallint, now(), '2027-02-28', 'BDAY-T6A', 'automatic', 'notice_met', 'test'))->>'outcome',
                  'stale', 'a changed birthday since the eligibility check issues nothing');
SELECT public.admin_birthday_action('00000000-0000-0000-0000-0000000000b6', 'suspend', 'testing suspension', 'admin:test');
SELECT pg_temp.eq(pg_temp.issue('00000000-0000-0000-0000-0000000000b6', 2027, 'BDAY-T6B')->>'outcome', 'suspended', 'suspended → nothing');
SELECT public.admin_birthday_action('00000000-0000-0000-0000-0000000000b6', 'restore', 'testing restore', 'admin:test');
SELECT pg_temp.eq(pg_temp.issue('00000000-0000-0000-0000-0000000000b6', 2027, 'BDAY-T6C')->>'outcome', 'issued', 'restored → issues');
INSERT INTO public.customer_settings (customer_id, birth_month, birth_day, birthday_first_provided_at, birthday_updated_at) VALUES ('00000000-0000-0000-0000-0000000000b5', 1, 1, now(), now());
SELECT pg_temp.eq(pg_temp.issue('00000000-0000-0000-0000-0000000000b5', 2027, 'BDAY-T5A')->>'outcome', 'inactive', 'closed account → nothing');
SELECT pg_temp.eq((public.issue_birthday_reward('00000000-0000-0000-0000-0000000000b6', 2030::smallint, 2::smallint, 29::smallint,
                     (SELECT birthday_updated_at FROM public.customer_settings WHERE customer_id = '00000000-0000-0000-0000-0000000000b6'),
                     '2030-02-28', 'bday-t6c', 'admin', 'admin_override', 'test'))->>'outcome', 'code_taken', 'duplicate code reported, not a crash');

-- 9. Admin actions: reason required, audited with actor/previous/new ---------
DO $$ BEGIN
  PERFORM public.admin_birthday_action('00000000-0000-0000-0000-0000000000b1', 'lock', ' ', 'admin:test');
  RAISE EXCEPTION 'FAIL: empty reason accepted';
EXCEPTION WHEN invalid_parameter_value THEN RAISE NOTICE 'ok reason required';
END $$;
SELECT public.admin_birthday_action('00000000-0000-0000-0000-0000000000b1', 'correct', 'customer sent proof', 'admin:abc12345', 9::smallint, 9::smallint);
SELECT pg_temp.eq((SELECT birth_month || '-' || birth_day || ' ' || (birthday_updated_at = now())::text || ' ' || birthday_notice_grandfathered::text FROM public.customer_settings WHERE customer_id = '00000000-0000-0000-0000-0000000000b1'),
                  '9-9 true false', 'admin correction stored, 10-day count restarts');
SELECT pg_temp.eq((SELECT actor_user_id || ' ' || (previous_value->>'day') || '→' || (new_value->>'day') || ' ' || (metadata->>'reason')
                   FROM public.audit_logs WHERE entity_id = '00000000-0000-0000-0000-0000000000b1' AND action = 'admin.birthday_correct'),
                  'admin:abc12345 21→9 customer sent proof', 'admin change audited');
SELECT public.admin_birthday_action('00000000-0000-0000-0000-0000000000b1', 'override', 'late registration, goodwill', 'admin:abc12345', NULL, NULL, 2027::smallint);
SELECT pg_temp.eq((SELECT birthday_notice_override_year::text FROM public.customer_settings WHERE customer_id = '00000000-0000-0000-0000-0000000000b1'), '2027', 'override stored');
SELECT public.admin_birthday_action('00000000-0000-0000-0000-0000000000b1', 'override', 'remove waiver', 'admin:abc12345', NULL, NULL, NULL);
SELECT pg_temp.eq((SELECT coalesce(birthday_notice_override_year::text, 'none') FROM public.customer_settings WHERE customer_id = '00000000-0000-0000-0000-0000000000b1'), 'none', 'override removed');
-- An admin correction cannot reopen a rewarded year.
SELECT public.admin_birthday_action('00000000-0000-0000-0000-0000000000b4', 'correct', 'typo', 'admin:abc12345', 8::smallint, 9::smallint);
SELECT pg_temp.eq(pg_temp.issue('00000000-0000-0000-0000-0000000000b4', 2027, 'BDAY-T4B')->>'outcome', 'exists', 'correction keeps issuance history');

-- 10. Backfill is idempotent and grandfathers unknown registrations ----------
INSERT INTO public.customers (id, customer_name, customer_email, account_status) VALUES
  ('00000000-0000-0000-0000-0000000000b8', 'Gu', 'gu@example.test', 'active'),
  ('00000000-0000-0000-0000-0000000000b9', 'Ha', 'ha@example.test', 'active');
INSERT INTO public.customer_settings (customer_id, birth_month, birth_day, birthday_first_provided_at, birthday_updated_at) VALUES
  ('00000000-0000-0000-0000-0000000000b8', 4, 4, NULL, NULL),
  ('00000000-0000-0000-0000-0000000000b9', 4, 5, now() - interval '3 days', now() - interval '3 days');
UPDATE public.customer_settings
   SET birthday_notice_grandfathered = true, birthday_locked_at = COALESCE(birthday_locked_at, now()), birthday_lock_reason = COALESCE(birthday_lock_reason, 'grandfathered')
 WHERE birth_month IS NOT NULL AND birthday_first_provided_at IS NULL AND NOT birthday_notice_grandfathered;
UPDATE public.customer_settings
   SET birthday_locked_at = birthday_first_provided_at + interval '24 hours', birthday_lock_reason = COALESCE(birthday_lock_reason, 'correction_window')
 WHERE birth_month IS NOT NULL AND birthday_locked_at IS NULL AND birthday_first_provided_at <= now() - interval '24 hours';
SELECT pg_temp.eq((SELECT birthday_lock_reason || ' ' || birthday_notice_grandfathered::text FROM public.customer_settings WHERE customer_id = '00000000-0000-0000-0000-0000000000b8'), 'grandfathered true', 'unknown registration grandfathered + locked');
SELECT pg_temp.eq((SELECT birthday_lock_reason || ' ' || (birthday_locked_at = birthday_first_provided_at + interval '24 hours')::text FROM public.customer_settings WHERE customer_id = '00000000-0000-0000-0000-0000000000b9'), 'correction_window true', 'old registration locked at its window end');
SELECT pg_temp.eq((SELECT birth_month || '-' || birth_day FROM public.customer_settings WHERE customer_id = '00000000-0000-0000-0000-0000000000b9'), '4-5', 'backfill keeps the birthday');

ROLLBACK;
\echo 'migration_158 tests passed (with 159)'
