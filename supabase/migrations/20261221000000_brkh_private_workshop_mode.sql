-- BRKH Denim Private Workshop Mode (Remove SaaS Trial/Gumroad Dependency & Lock Public Tenant Creation)
-- Strictly additive/idempotent migration (zero DROP / DELETE DDL).

-- 1. Lift artificial SaaS fair-use caps on the 'pro' plan for private workshop usage.
UPDATE public.plans
SET
  name_id = 'BRKH Denim Private',
  name_en = 'BRKH Denim Private',
  description_id = 'Akses penuh internal workshop BRKH Denim tanpa batasan langganan.',
  description_en = 'Full internal workshop access for BRKH Denim with no subscription limits.',
  price_usd_monthly = 0,
  price_usd_yearly = 0,
  price_idr_monthly = 0,
  price_idr_yearly = 0,
  max_orders_per_month = NULL,
  max_team_members = 50,
  max_storage_bytes = 53687091200,
  allow_visual_quotes = true,
  allow_transactional_emails = true,
  allow_vouchers = true,
  allow_custom_workflow = true,
  is_active = true
WHERE code = 'pro';

-- 2. Permanently activate BRKH DENIM tenant (status = 'active', current_period_end = NULL -> lifetime active).
INSERT INTO public.tenant_subscriptions (
  tenant_id,
  plan_code,
  status,
  billing_cycle,
  provider,
  trial_ends_at,
  current_period_start,
  current_period_end,
  grace_ends_at,
  manual_override_note
)
SELECT
  t.id,
  'pro',
  'active',
  'none',
  'manual',
  NULL,
  now(),
  NULL,
  NULL,
  'Permanently active for BRKH Denim private workshop mode'
FROM public.tenants t
WHERE t.slug = 'brkh-denim'
ON CONFLICT (tenant_id) DO UPDATE
SET
  plan_code = 'pro',
  status = 'active',
  billing_cycle = 'none',
  provider = 'manual',
  trial_ends_at = NULL,
  current_period_end = NULL,
  grace_ends_at = NULL,
  gumroad_license_key = NULL,
  gumroad_subscription_id = NULL,
  gumroad_sale_id = NULL,
  manual_override_note = 'Permanently active for BRKH Denim private workshop mode';

-- 3. Lock down public self-serve workshop creation so outside accounts cannot create new tenants.
--    Existing invited staff still join BRKH Denim via public.accept_tenant_invitation().
REVOKE ALL ON FUNCTION public.create_tenant_workspace(
  text, text, text, text, text, text, integer, text, text, text, text
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.create_tenant_workspace(
  text, text, text, text, text, text, integer, text, text, text, text
) TO service_role;
