-- READ-ONLY one-shot summary of the migration 143/148 security checks.
-- Paste into the Supabase SQL editor and Run. Every row should say PASS.
WITH
cost_cols AS (
  SELECT c.relname || '.' || a.attname AS col
    FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
   WHERE c.oid IN ('public.products'::regclass, 'public.product_options'::regclass)
     AND a.attname ~ '(cost|vendor|imported|exchange_rate|base_price|markup|buffer|pricing|sourcing_notes|inventory_batch|pending_data|created_by|rejection|combo_of)'
     AND (has_column_privilege('anon', c.oid, a.attname, 'SELECT') OR has_column_privilege('authenticated', c.oid, a.attname, 'SELECT'))
),
open_tables AS (
  SELECT c.relname AS t FROM pg_class c
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relrowsecurity
     AND (has_table_privilege('anon', c.oid, 'SELECT') OR has_table_privilege('authenticated', c.oid, 'SELECT'))
),
open_views AS (
  SELECT c.relname AS v FROM pg_class c
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('v', 'm')
     AND (has_table_privilege('anon', c.oid, 'SELECT') OR has_table_privilege('authenticated', c.oid, 'SELECT'))
),
open_funcs AS (
  SELECT p.oid::regprocedure::text AS f FROM pg_proc p
   WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef
     AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE'))
),
server_funcs AS (
  SELECT p.oid::regprocedure::text AS f FROM pg_proc p
   WHERE p.oid IN (to_regprocedure('public.customer_account_link(uuid,text,boolean)'),
                   to_regprocedure('public.customer_auth_rate_check(text,text,integer,integer)'),
                   to_regprocedure('public.purge_engagement_events(integer)'),
                   to_regprocedure('public.adjust_store_credit_balance(uuid,integer,text,text)'))
     AND NOT has_function_privilege('service_role', p.oid, 'EXECUTE')
),
sensitive_cols AS (
  SELECT c.relname || '.' || a.attname AS col
    FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm')
     AND has_column_privilege('anon', c.oid, a.attname, 'SELECT')
     AND (NOT c.relrowsecurity OR c.relkind IN ('v', 'm')
          OR EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname
                      AND p.cmd IN ('SELECT', 'ALL') AND (p.roles && ARRAY['public', 'anon']::name[])
                      AND coalesce(p.qual, 'true') <> 'false'))   -- USING (false) lets nobody in
     AND a.attname ~ '(password|token|secret|email|phone|address|cost|vendor|supplier|margin|profit|cogs|acquisition|imported|exchange_rate|notes|stripe|payout|allocation|tax_id|customer_id)'
),
storage_writes AS (
  SELECT policyname AS p FROM pg_policies
   WHERE schemaname = 'storage' AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
     AND (roles && ARRAY['public', 'anon']::name[])
)
SELECT '1. Migration 148 applied' AS check,
       CASE WHEN EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='coupon_campaigns' AND column_name='customer_id') THEN 'PASS' ELSE 'FAIL — run migration_148.sql first' END AS result,
       '' AS details
UNION ALL SELECT '2. Product costs hidden from public (143)', CASE WHEN (SELECT count(*) FROM cost_cols) = 0 THEN 'PASS' ELSE 'FAIL' END, coalesce((SELECT string_agg(col, ', ') FROM cost_cols), '')
UNION ALL SELECT '3. No public table without RLS', CASE WHEN (SELECT count(*) FROM open_tables) = 0 THEN 'PASS' ELSE 'FAIL' END, coalesce((SELECT string_agg(t, ', ') FROM open_tables), '')
UNION ALL SELECT '4. No view readable by public', CASE WHEN (SELECT count(*) FROM open_views) = 0 THEN 'PASS' ELSE 'FAIL' END, coalesce((SELECT string_agg(v, ', ') FROM open_views), '')
UNION ALL SELECT '5. No privileged function callable by public', CASE WHEN (SELECT count(*) FROM open_funcs) = 0 THEN 'PASS' ELSE 'FAIL' END, coalesce((SELECT string_agg(f, ', ') FROM open_funcs), '')
UNION ALL SELECT '6. Server can still call its functions', CASE WHEN (SELECT count(*) FROM server_funcs) = 0 THEN 'PASS' ELSE 'FAIL' END, coalesce((SELECT string_agg(f, ', ') FROM server_funcs), '')
UNION ALL SELECT '7. No sensitive column readable by public', CASE WHEN (SELECT count(*) FROM sensitive_cols) = 0 THEN 'PASS' ELSE 'REVIEW' END, coalesce((SELECT string_agg(col, ', ') FROM sensitive_cols), '')
UNION ALL SELECT '8. Storage: public cannot upload/delete', CASE WHEN (SELECT count(*) FROM storage_writes) = 0 THEN 'PASS' ELSE 'OPEN — apply migration_150.sql' END, coalesce((SELECT string_agg(p, ', ') FROM storage_writes), '')
UNION ALL SELECT '9. Staff sessions table (migration 150) is server-only',
       CASE WHEN to_regclass('public.staff_sessions') IS NULL THEN 'PENDING — apply migration_150.sql'
            WHEN (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.staff_sessions'::regclass)
             AND NOT has_table_privilege('anon', 'public.staff_sessions', 'SELECT')
             AND NOT has_table_privilege('authenticated', 'public.staff_sessions', 'SELECT')
             AND has_table_privilege('service_role', 'public.staff_sessions', 'SELECT,INSERT,UPDATE')
            THEN 'PASS' ELSE 'FAIL' END,
       ''
UNION ALL SELECT '10. New tables/functions private by default (migration 150)',
       CASE WHEN EXISTS (SELECT 1 FROM pg_default_acl d JOIN pg_roles r ON r.oid = d.defaclrole
                          WHERE r.rolname = 'postgres' AND d.defaclobjtype = 'r'
                            AND d.defaclnamespace = 'public'::regnamespace
                            AND array_to_string(d.defaclacl, ',') ~ '(^|,)(anon|authenticated)=')
            THEN 'PENDING — apply migration_150.sql' ELSE 'PASS' END,
       ''
UNION ALL SELECT '11. Phase 2 tables are server-only (migration 151)',
       CASE WHEN to_regclass('public.customer_saved_products') IS NULL THEN 'PENDING — apply migration_151.sql'
            WHEN (SELECT count(*) FROM unnest(ARRAY['customer_saved_products','customer_jade_preferences','customer_settings',
                    'customer_recent_views','cart_interest','product_engagement_stats','product_affinity','engagement_aggregation_runs']) t
                  WHERE NOT (SELECT relrowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass)
                     OR has_table_privilege('anon', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE')
                     OR has_table_privilege('authenticated', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE')
                     OR NOT has_table_privilege('service_role', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE')
                     OR EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = t)) = 0
            THEN 'PASS' ELSE 'FAIL' END,
       ''
UNION ALL SELECT '12. engagement_events accepts every event the live site sends (151)',
       CASE WHEN to_regclass('public.customer_saved_products') IS NULL THEN 'PENDING — apply migration_151.sql'
            WHEN pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'engagement_events_event_type_check'))
                 ~ 'product_view' AND pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'engagement_events_event_type_check')) ~ 'cart_remove'
                 AND pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'engagement_events_event_type_check')) ~ 'checkout_start'
                 AND pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'engagement_events_event_type_check')) ~ 'account_activated'
                 AND pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'engagement_events_event_type_check')) ~ 'save_add'
            THEN 'PASS' ELSE 'FAIL' END,
       '';
