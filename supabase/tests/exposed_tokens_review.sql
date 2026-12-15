-- ════════════════════════════════════════════════════════════════════════════
-- Exposed tokens & codes — admin review list (READ-ONLY, values redacted)
-- Supabase → SQL Editor → paste → Run. One result table.
-- Lists every still-usable credential that was readable through the public
-- API before migration 148 (see docs/security-remediation.md §8).
-- Emails are masked (first character + domain); codes/tokens show 3 chars.
-- Nothing is modified.
-- ════════════════════════════════════════════════════════════════════════════
SELECT 'staff password' AS kind,
       id::text        AS record_id,
       role || CASE WHEN is_active THEN '' ELSE ' (inactive)' END AS detail,
       left(email, 1) || '…@' || split_part(email, '@', 2) AS owner,
       'n/a'           AS redacted_value,
       to_char(updated_at, 'YYYY-MM-DD') AS last_changed,
       'ROTATE after hotfix deploy' AS action
  FROM public.approved_users
UNION ALL
SELECT 'sourcing link', id::text,
       payment_status || ' / ' || sourcing_status,
       left(customer_email, 1) || '…@' || split_part(customer_email, '@', 2),
       left(public_token, 3) || '…',
       to_char(updated_at, 'YYYY-MM-DD'),
       CASE WHEN sourcing_status IN ('fulfilled', 'cancelled') THEN 'review (closed)' ELSE 'ROTATE (§8 SQL) and resend link' END
  FROM public.sourcing_requests
UNION ALL
SELECT 'personal coupon', c.id::text,
       coalesce(c.coupon_purpose, 'personal') || ' · ' || c.discount_type || ' ' || coalesce(c.discount_value::text, ''),
       left(c.customer_email, 1) || '…@' || split_part(c.customer_email, '@', 2),
       left(c.code, 3) || '…',
       coalesce(to_char(c.ends_at, 'YYYY-MM-DD'), 'no expiry'),
       'review: now bound to owner email; rotate if high value'
  FROM public.coupon_campaigns c
 WHERE c.customer_email IS NOT NULL
   AND c.active
   AND (c.ends_at IS NULL OR c.ends_at > now())
   AND NOT EXISTS (SELECT 1 FROM public.coupon_redemptions r WHERE r.campaign_id = c.id AND r.status <> 'cancelled')
UNION ALL
SELECT 'welcome code', s.id::text,
       'unredeemed',
       left(s.email, 1) || '…@' || split_part(s.email, '@', 2),
       left(s.welcome_coupon_code, 3) || '…',
       coalesce(to_char(s.welcome_coupon_expires_at, 'YYYY-MM-DD'), 'no expiry'),
       'no action (bound to subscriber email + first order)'
  FROM public.email_subscribers s
 WHERE s.welcome_coupon_code IS NOT NULL
   AND s.welcome_discount_redeemed_at IS NULL
   AND (s.welcome_coupon_expires_at IS NULL OR s.welcome_coupon_expires_at > now())
ORDER BY 1, 6;
