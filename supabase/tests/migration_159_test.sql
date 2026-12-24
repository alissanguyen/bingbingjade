-- migration_159 tests — LOCAL / isolated database only, never production.
-- One transaction, rolled back. Fictional customers only.
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/migration_159_test.sql
\set ON_ERROR_STOP 1
BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.eq(got text, want text, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF got IS DISTINCT FROM want THEN RAISE EXCEPTION 'FAIL %: got %, want %', label, got, want; END IF;
  RAISE NOTICE 'ok %', label;
END $$;
CREATE OR REPLACE FUNCTION pg_temp.issue(c uuid, y int, code text) RETURNS text LANGUAGE sql AS $$
  SELECT public.issue_birthday_reward(c, y::smallint, s.birth_month, s.birth_day, s.birthday_updated_at,
           make_date(y, s.birth_month, s.birth_day), code, 'automatic', 'notice_met', 'test') ->> 'outcome'
  FROM public.customer_settings s WHERE s.customer_id = c
$$;

-- 1. The key is private ---------------------------------------------------
DO $$ BEGIN
  IF has_schema_privilege('service_role', 'birthday_private', 'USAGE') OR has_schema_privilege('anon', 'birthday_private', 'USAGE')
     OR has_schema_privilege('authenticated', 'birthday_private', 'USAGE') THEN RAISE EXCEPTION 'FAIL key schema reachable'; END IF;
  IF has_table_privilege('service_role', 'public.birthday_reward_settings', 'UPDATE') OR has_table_privilege('anon', 'public.birthday_reward_settings', 'SELECT')
     OR has_table_privilege('service_role', 'public.customer_birthday_reward_identities', 'INSERT') THEN RAISE EXCEPTION 'FAIL direct writes allowed'; END IF;
  IF has_function_privilege('anon', 'public.admin_update_birthday_reward_settings(text,numeric,numeric,smallint,smallint,text,text)', 'EXECUTE') THEN RAISE EXCEPTION 'FAIL settings fn exposed'; END IF;
  RAISE NOTICE 'ok key and settings locked down';
END $$;
SET LOCAL ROLE service_role;
DO $$ BEGIN
  PERFORM 1 FROM birthday_private.identity_key;
  RAISE EXCEPTION 'FAIL service_role read the key';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok service_role cannot read the key';
END $$;
RESET ROLE;
SELECT pg_temp.eq(encode(birthday_private.hmac_sha256(convert_to('key', 'UTF8'), convert_to('The quick brown fox jumps over the lazy dog', 'UTF8')), 'hex'),
                  'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8', 'HMAC-SHA256 matches the RFC test vector');
SELECT pg_temp.eq((birthday_private.email_fingerprint(' A@Example.TEST ') = birthday_private.email_fingerprint('a@example.test'))::text, 'true', 'fingerprint normalises case and spaces');

-- 2. Settings: defaults, validation, audit, no retroactive change ----------
SELECT pg_temp.eq((SELECT discount_type || ' ' || discount_value || ' ' || minimum_order_amount || ' ' || issue_lead_days || ' ' || valid_days FROM public.birthday_reward_settings),
                  'fixed 20 100 7 30', 'defaults: $20 fixed, $100 minimum, 7 days before, 30 days');
DO $$ BEGIN
  PERFORM public.admin_update_birthday_reward_settings('fixed', 20, 100, 9::smallint, 30::smallint, 'too early', 'admin:t');
  RAISE EXCEPTION 'FAIL lead 9 accepted';
EXCEPTION WHEN check_violation THEN RAISE NOTICE 'ok lead days must stay under the 10-day rule';
END $$;
DO $$ BEGIN
  PERFORM public.admin_update_birthday_reward_settings('percent', 150, NULL, 7::smallint, 30::smallint, 'too big', 'admin:t');
  RAISE EXCEPTION 'FAIL 150%% accepted';
EXCEPTION WHEN check_violation THEN RAISE NOTICE 'ok percent capped at 100';
END $$;
DO $$ BEGIN
  PERFORM public.admin_update_birthday_reward_settings('fixed', 25, 100, 7::smallint, 30::smallint, '', 'admin:t');
  RAISE EXCEPTION 'FAIL empty reason';
EXCEPTION WHEN invalid_parameter_value THEN RAISE NOTICE 'ok reason required';
END $$;

INSERT INTO public.customers (id, customer_name, customer_email, account_status) VALUES
  ('00000000-0000-0000-0000-0000000000d1', 'Ivy', 'ivy@example.test', 'active'),
  ('00000000-0000-0000-0000-0000000000d2', 'Jo',  'jo@example.test',  'active');
INSERT INTO public.customer_settings (customer_id, birth_month, birth_day, birthday_first_provided_at, birthday_updated_at) VALUES
  ('00000000-0000-0000-0000-0000000000d1', 6, 1, now() - interval '60 days', now() - interval '60 days'),
  ('00000000-0000-0000-0000-0000000000d2', 6, 2, now() - interval '60 days', now() - interval '60 days');
SELECT pg_temp.eq(pg_temp.issue('00000000-0000-0000-0000-0000000000d1', 2027, 'BDAY-S1'), 'issued', 'issue under the defaults');
SELECT public.admin_update_birthday_reward_settings('percent', 15, NULL, 5::smallint, 45::smallint, 'spring promotion', 'admin:abc12345');
SELECT pg_temp.eq((SELECT actor_user_id || ' ' || (previous_value->>'discount_type') || '→' || (new_value->>'discount_type') || ' ' || (metadata->>'reason')
                   FROM public.audit_logs WHERE action = 'admin.birthday_reward_settings' ORDER BY created_at DESC LIMIT 1),
                  'admin:abc12345 fixed→percent spring promotion', 'settings change audited');
SELECT pg_temp.eq(pg_temp.issue('00000000-0000-0000-0000-0000000000d2', 2027, 'BDAY-S2'), 'issued', 'issue under the new settings');
SELECT pg_temp.eq((SELECT discount_type || ' ' || discount_value::int || ' ' || coalesce(minimum_order_amount::text, 'none') || ' ' || (ends_at - starts_at = interval '45 days')::text FROM public.coupon_campaigns WHERE code = 'BDAY-S2'),
                  'percent 15 none true', 'new coupon uses the new terms');
SELECT pg_temp.eq((SELECT discount_type || ' ' || discount_value::int || ' ' || minimum_order_amount::int || ' ' || (ends_at - starts_at = interval '30 days')::text FROM public.coupon_campaigns WHERE code = 'BDAY-S1'),
                  'fixed 20 100 true', 'earlier coupon keeps its terms');
SELECT pg_temp.eq((SELECT terms->>'discount_type' || ' ' || (terms->>'minimum_order_amount') FROM public.customer_birthday_rewards WHERE coupon_id = (SELECT id FROM public.coupon_campaigns WHERE code = 'BDAY-S1')),
                  'fixed 100', 'ledger keeps a snapshot of the terms');

-- 3. Identity: A → reward → B → closed → new account with B / with A -------
INSERT INTO public.customers (id, customer_name, customer_email, account_status) VALUES
  ('00000000-0000-0000-0000-0000000000f1', 'Kim', 'email-a@example.test', 'active');
INSERT INTO public.customer_settings (customer_id, birth_month, birth_day, birthday_first_provided_at, birthday_updated_at)
VALUES ('00000000-0000-0000-0000-0000000000f1', 7, 7, now() - interval '60 days', now() - interval '60 days');
SELECT pg_temp.eq(pg_temp.issue('00000000-0000-0000-0000-0000000000f1', 2027, 'BDAY-K1'), 'issued', 'Email A receives the reward');

-- Verified email change A → B, as lib/customer-platform/admin.ts does it (as the API role).
SET LOCAL ROLE service_role;
UPDATE public.customers SET customer_email = 'email-b@example.test' WHERE id = '00000000-0000-0000-0000-0000000000f1';
INSERT INTO public.customer_emails (customer_id, email, label) VALUES ('00000000-0000-0000-0000-0000000000f1', 'email-a@example.test', 'Previous sign-in email');
RESET ROLE;
SELECT pg_temp.eq((SELECT customer_email FROM public.customers WHERE id = '00000000-0000-0000-0000-0000000000f1'), 'email-b@example.test', 'email change still succeeds (trigger never blocks it)');
SELECT pg_temp.eq((SELECT count(*)::text FROM public.customer_birthday_reward_identities i JOIN public.customer_birthday_rewards r ON r.id = i.reward_id
                   WHERE r.customer_id = '00000000-0000-0000-0000-0000000000f1' AND r.reward_year = 2027), '2', 'reward now tied to both A and B');

-- Account deleted: closed, then the row removed by an admin (the strictest case: customer_id goes NULL).
UPDATE public.customers SET account_status = 'closed' WHERE id = '00000000-0000-0000-0000-0000000000f1';
DELETE FROM public.customer_emails WHERE customer_id = '00000000-0000-0000-0000-0000000000f1';
DELETE FROM public.customer_settings WHERE customer_id = '00000000-0000-0000-0000-0000000000f1';
DELETE FROM public.coupon_campaigns WHERE code = 'BDAY-K1';
DELETE FROM public.customers WHERE id = '00000000-0000-0000-0000-0000000000f1';
SELECT pg_temp.eq((SELECT count(*)::text FROM public.customer_birthday_rewards WHERE reward_year = 2027 AND customer_id IS NULL AND birth_month = 7), '1', 'reward history survives account deletion');

-- New account with Email B, same year.
INSERT INTO public.customers (id, customer_name, customer_email, account_status) VALUES ('00000000-0000-0000-0000-0000000000f2', 'Kim again', 'Email-B@example.test', 'active');
INSERT INTO public.customer_settings (customer_id, birth_month, birth_day, birthday_first_provided_at, birthday_updated_at)
VALUES ('00000000-0000-0000-0000-0000000000f2', 7, 7, now() - interval '30 days', now() - interval '30 days');
SELECT pg_temp.eq(pg_temp.issue('00000000-0000-0000-0000-0000000000f2', 2027, 'BDAY-K2'), 'email_used', 'new account with Email B: no second reward that year');
-- New account with Email A, same year.
INSERT INTO public.customers (id, customer_name, customer_email, account_status) VALUES ('00000000-0000-0000-0000-0000000000f3', 'Kim thrice', 'email-a@example.test', 'active');
INSERT INTO public.customer_settings (customer_id, birth_month, birth_day, birthday_first_provided_at, birthday_updated_at)
VALUES ('00000000-0000-0000-0000-0000000000f3', 7, 8, now() - interval '30 days', now() - interval '30 days');
SELECT pg_temp.eq(pg_temp.issue('00000000-0000-0000-0000-0000000000f3', 2027, 'BDAY-K3'), 'email_used', 'new account with Email A: no second reward that year');
-- A new account that also lists the old address (customer_emails) is caught too.
INSERT INTO public.customers (id, customer_name, customer_email, account_status) VALUES ('00000000-0000-0000-0000-0000000000f4', 'Kim four', 'email-c@example.test', 'active');
INSERT INTO public.customer_emails (customer_id, email) VALUES ('00000000-0000-0000-0000-0000000000f4', 'email-b@example.test');
INSERT INTO public.customer_settings (customer_id, birth_month, birth_day, birthday_first_provided_at, birthday_updated_at)
VALUES ('00000000-0000-0000-0000-0000000000f4', 7, 9, now() - interval '30 days', now() - interval '30 days');
SELECT pg_temp.eq(pg_temp.issue('00000000-0000-0000-0000-0000000000f4', 2027, 'BDAY-K4'), 'email_used', 'any known address of the account is checked');
-- The following year is unaffected.
SELECT pg_temp.eq(pg_temp.issue('00000000-0000-0000-0000-0000000000f2', 2028, 'BDAY-K5'), 'issued', 'next year issues normally');
SELECT pg_temp.eq((SELECT count(*)::text FROM public.customer_birthday_reward_identities WHERE fingerprint LIKE '%@%'), '0', 'no raw email stored');

-- 4. Retention: deleting a ledger row removes its identities ---------------
DELETE FROM public.customer_birthday_rewards WHERE reward_year = 2027 AND customer_id IS NULL AND birth_month = 7;
SELECT pg_temp.eq((SELECT count(*)::text FROM public.customer_birthday_reward_identities WHERE reward_year = 2027 AND fingerprint = birthday_private.email_fingerprint('email-a@example.test')),
                  '0', 'identities purged with their reward');

-- 5. A failed identity link is recorded, never blocks, and is reconciled --
-- Force the trigger's insert to fail for email changes.
ALTER TABLE public.customer_birthday_reward_identities ADD CONSTRAINT t_block_email_change CHECK (source <> 'email_change') NOT VALID;
UPDATE public.customers SET customer_email = 'email-d@example.test' WHERE id = '00000000-0000-0000-0000-0000000000f2';
SELECT pg_temp.eq((SELECT customer_email FROM public.customers WHERE id = '00000000-0000-0000-0000-0000000000f2'), 'email-d@example.test',
                  'email change succeeds even when the identity link fails');
SELECT pg_temp.eq((SELECT count(*)::text FROM public.audit_logs WHERE action = 'birthday_identity.link_failed'
                    AND entity_id = '00000000-0000-0000-0000-0000000000f2' AND metadata->>'source' = 'email_change' AND metadata->>'sqlstate' = '23514'),
                  '1', 'the failure is recorded in audit_logs');
SELECT pg_temp.eq((SELECT count(*)::text FROM public.audit_logs WHERE action = 'birthday_identity.link_failed' AND metadata::text LIKE '%@%'),
                  '0', 'the failure record holds no email address');
SELECT pg_temp.eq((SELECT count(*)::text FROM public.customer_birthday_reward_identities WHERE fingerprint = birthday_private.email_fingerprint('email-d@example.test')),
                  '0', 'the new address is not linked yet');
ALTER TABLE public.customer_birthday_reward_identities DROP CONSTRAINT t_block_email_change;
SELECT pg_temp.eq((public.reconcile_birthday_reward_identities(2027::smallint) >= 1)::text, 'true', 'reconcile adds the missing link');
SELECT pg_temp.eq((SELECT source || ' ' || reward_year FROM public.customer_birthday_reward_identities WHERE fingerprint = birthday_private.email_fingerprint('email-d@example.test')),
                  'reconcile 2028', 'the new address now holds that reward');
SELECT pg_temp.eq(public.reconcile_birthday_reward_identities(2027::smallint)::text, '0', 'reconcile is idempotent');
SELECT pg_temp.eq(has_function_privilege('anon', 'public.reconcile_birthday_reward_identities(smallint)', 'EXECUTE')::text, 'false', 'anon cannot run reconcile');
SELECT pg_temp.eq(has_function_privilege('service_role', 'public.reconcile_birthday_reward_identities(smallint)', 'EXECUTE')::text, 'true', 'service role runs reconcile');

ROLLBACK;
\echo 'migration_159 tests passed'
