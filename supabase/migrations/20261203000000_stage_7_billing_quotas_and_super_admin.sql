-- MendTrack Stage 7: Flat Subscriptions (Gumroad), Fair-Use Quotas, & Super Admin Platform Insights
-- Target project : mendtrack_dev (ncobbhceczfpxosgszwz)
-- DO NOT RUN on legacy production project mendtrack (zurtrvuyigwtmyfvrelb).
--
-- Strictly additive migration (zero DROP / DELETE DDL).
-- Execute once in Supabase SQL Editor on mendtrack_dev, then verify read-only via MCP.
-- Includes:
--   1. public.plans (seeded with flat MendTrack Pro: $9/mo, $90/yr, unlimited orders, 10 team seats, 5 GB storage)
--   2. public.tenant_subscriptions (14-day full trial backfill for existing dev tenants, 1-trial-per-Owner index, unique gumroad_license_key)
--   3. public.billing_invoices & public.billing_webhook_events (provider-agnostic, idempotent)
--   4. public.platform_admins, public.platform_audit_logs, & public.tenant_daily_metrics (zero visitor PII)
--   5. Non-exposed private helpers: tenant_has_active_subscription, get_tenant_storage_bytes,
--      get_all_tenant_storage_usage, updated get_tenant_role & is_verified_tenant_member
--   6. Updated create_tenant_workspace (14-day trial 1x/Owner + reserve 'hq'/'superadmin'),
--      save_order_with_items, approve_quote_to_order, create_tenant_invitation,
--      accept_tenant_invitation, update_tenant_member
--   7. Updated RLS policies (ALTER POLICY) on vouchers, workstations, and storage.objects (garment-photos)
--   8. Client read RPCs: get_tenant_billing_summary, check_tenant_storage_quota, get_my_memberships_with_plan_status

BEGIN;

-- 1. Subscription Plans Catalog (`public.plans`)
CREATE TABLE IF NOT EXISTS public.plans (
  code text PRIMARY KEY,
  name_id text NOT NULL,
  name_en text NOT NULL,
  description_id text NOT NULL DEFAULT '',
  description_en text NOT NULL DEFAULT '',
  price_usd_monthly numeric(14, 2) NOT NULL DEFAULT 0,
  price_usd_yearly numeric(14, 2) NOT NULL DEFAULT 0,
  price_idr_monthly numeric(14, 2) NOT NULL DEFAULT 0,
  price_idr_yearly numeric(14, 2) NOT NULL DEFAULT 0,
  max_orders_per_month integer,
  max_team_members integer NOT NULL DEFAULT 10,
  max_storage_bytes bigint NOT NULL DEFAULT 5368709120,
  allow_visual_quotes boolean NOT NULL DEFAULT true,
  allow_transactional_emails boolean NOT NULL DEFAULT true,
  allow_vouchers boolean NOT NULL DEFAULT true,
  allow_custom_workflow boolean NOT NULL DEFAULT true,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plans_code_format_check CHECK (code ~ '^[a-z0-9_-]{2,32}$'),
  CONSTRAINT plans_prices_non_negative_check CHECK (
    price_usd_monthly >= 0
    AND price_usd_yearly >= 0
    AND price_idr_monthly >= 0
    AND price_idr_yearly >= 0
  ),
  CONSTRAINT plans_limits_valid_check CHECK (
    (max_orders_per_month IS NULL OR max_orders_per_month >= 0)
    AND max_team_members >= 1
    AND max_storage_bytes >= 0
  )
);

COMMENT ON TABLE public.plans IS
  'Katalog paket langganan MendTrack beserta harga dan batas fair-use (editable dari /hq tanpa deploy ulang).';

INSERT INTO public.plans (
  code,
  name_id,
  name_en,
  description_id,
  description_en,
  price_usd_monthly,
  price_usd_yearly,
  price_idr_monthly,
  price_idr_yearly,
  max_orders_per_month,
  max_team_members,
  max_storage_bytes,
  allow_visual_quotes,
  allow_transactional_emails,
  allow_vouchers,
  allow_custom_workflow,
  is_active
)
VALUES (
  'pro',
  'MendTrack Pro',
  'MendTrack Pro',
  'Satu paket lengkap untuk seluruh fitur operasional workshop, Visual Quote Intake, Email Transaksional, Voucher Loyalitas, dan tim hingga 10 orang.',
  'One all-inclusive plan covering full workshop operations, Visual Quote Intake, Automated Transactional Emails, Loyal Vouchers, and up to 10 team seats.',
  9.00,
  90.00,
  145000.00,
  1450000.00,
  NULL,
  10,
  5368709120,
  true,
  true,
  true,
  true,
  true
)
ON CONFLICT (code) DO NOTHING;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_plans_updated_at'
      AND tgrelid = 'public.plans'::regclass
  ) THEN
    CREATE TRIGGER trg_plans_updated_at
      BEFORE UPDATE ON public.plans
      FOR EACH ROW EXECUTE FUNCTION public.set_measurement_updated_at();
  END IF;
END;
$$;

ALTER TABLE public.plans ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.plans FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.plans TO authenticated;
GRANT ALL ON TABLE public.plans TO service_role;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'plans'
      AND policyname = 'plans_select_authenticated'
  ) THEN
    CREATE POLICY plans_select_authenticated
      ON public.plans
      FOR SELECT
      TO authenticated
      USING (is_active = true);
  END IF;
END;
$$;

-- 2. Tenant Subscriptions (`public.tenant_subscriptions`)
CREATE TABLE IF NOT EXISTS public.tenant_subscriptions (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
  plan_code text NOT NULL DEFAULT 'pro' REFERENCES public.plans(code),
  status text NOT NULL DEFAULT 'trialing',
  billing_cycle text NOT NULL DEFAULT 'none',
  provider text NOT NULL DEFAULT 'none',
  gumroad_license_key text,
  gumroad_subscription_id text,
  gumroad_sale_id text,
  provider_customer_email text,
  trial_started_at timestamptz,
  trial_ends_at timestamptz,
  trial_owner_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  current_period_start timestamptz,
  current_period_end timestamptz,
  grace_ends_at timestamptz,
  manual_override_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tenant_subscriptions_status_check CHECK (
    status IN ('trialing', 'active', 'past_due', 'expired', 'canceled')
  ),
  CONSTRAINT tenant_subscriptions_billing_cycle_check CHECK (
    billing_cycle IN ('none', 'monthly', 'yearly')
  ),
  CONSTRAINT tenant_subscriptions_provider_check CHECK (
    provider IN ('none', 'gumroad', 'manual')
  )
);

COMMENT ON TABLE public.tenant_subscriptions IS
  'Status langganan per workshop (trial 14 hari, aktif Gumroad/manual, grace 3 hari, atau Read-Only expired).';

CREATE UNIQUE INDEX IF NOT EXISTS idx_tenant_subscriptions_gumroad_license_key
  ON public.tenant_subscriptions (upper(btrim(gumroad_license_key)))
  WHERE gumroad_license_key IS NOT NULL AND btrim(gumroad_license_key) <> '';

CREATE INDEX IF NOT EXISTS idx_tenant_subscriptions_gumroad_sub_id
  ON public.tenant_subscriptions (gumroad_subscription_id)
  WHERE gumroad_subscription_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tenant_subscriptions_trial_owner
  ON public.tenant_subscriptions (trial_owner_user_id)
  WHERE trial_owner_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tenant_subscriptions_status
  ON public.tenant_subscriptions (status, current_period_end);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_tenant_subscriptions_updated_at'
      AND tgrelid = 'public.tenant_subscriptions'::regclass
  ) THEN
    CREATE TRIGGER trg_tenant_subscriptions_updated_at
      BEFORE UPDATE ON public.tenant_subscriptions
      FOR EACH ROW EXECUTE FUNCTION public.set_measurement_updated_at();
  END IF;
END;
$$;

-- Backfill existing dev tenants with a fresh 14-day Pro trial so existing workflows keep working.
INSERT INTO public.tenant_subscriptions (
  tenant_id,
  plan_code,
  status,
  billing_cycle,
  provider,
  trial_started_at,
  trial_ends_at,
  trial_owner_user_id
)
SELECT
  t.id,
  'pro',
  'trialing',
  'none',
  'none',
  now(),
  now() + interval '14 days',
  (
    SELECT tm.user_id
    FROM public.tenant_members tm
    WHERE tm.tenant_id = t.id
      AND tm.role = 'owner'
      AND tm.is_active = true
    ORDER BY tm.created_at ASC
    LIMIT 1
  )
FROM public.tenants t
WHERE NOT EXISTS (
  SELECT 1
  FROM public.tenant_subscriptions ts
  WHERE ts.tenant_id = t.id
);

ALTER TABLE public.tenant_subscriptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.tenant_subscriptions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.tenant_subscriptions TO authenticated;
GRANT ALL ON TABLE public.tenant_subscriptions TO service_role;

-- 3. Billing Invoices (`public.billing_invoices`) & Webhook Events (`public.billing_webhook_events`)
CREATE TABLE IF NOT EXISTS public.billing_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  plan_code text NOT NULL DEFAULT 'pro' REFERENCES public.plans(code),
  billing_cycle text NOT NULL,
  provider text NOT NULL,
  provider_invoice_id text,
  checkout_url text,
  currency text NOT NULL DEFAULT 'USD',
  amount numeric(14, 2) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'pending',
  period_start timestamptz,
  period_end timestamptz,
  paid_at timestamptz,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT billing_invoices_cycle_check CHECK (billing_cycle IN ('monthly', 'yearly')),
  CONSTRAINT billing_invoices_provider_check CHECK (provider IN ('gumroad', 'manual')),
  CONSTRAINT billing_invoices_amount_check CHECK (amount >= 0),
  CONSTRAINT billing_invoices_status_check CHECK (status IN ('pending', 'paid', 'expired', 'failed', 'refunded'))
);

COMMENT ON TABLE public.billing_invoices IS
  'Riwayat tagihan dan pembayaran langganan workshop (Gumroad maupun aktivasi manual dari /hq).';

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_invoices_provider_ref
  ON public.billing_invoices (provider, provider_invoice_id)
  WHERE provider_invoice_id IS NOT NULL AND btrim(provider_invoice_id) <> '';

CREATE INDEX IF NOT EXISTS idx_billing_invoices_tenant_created
  ON public.billing_invoices (tenant_id, created_at DESC);

ALTER TABLE public.billing_invoices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.billing_invoices FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.billing_invoices TO authenticated;
GRANT ALL ON TABLE public.billing_invoices TO service_role;

CREATE TABLE IF NOT EXISTS public.billing_webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  provider_event_id text NOT NULL,
  event_type text NOT NULL,
  tenant_id uuid REFERENCES public.tenants(id) ON DELETE SET NULL,
  invoice_id uuid REFERENCES public.billing_invoices(id) ON DELETE SET NULL,
  processing_status text NOT NULL DEFAULT 'received',
  error_message text,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  CONSTRAINT billing_webhook_events_unique_provider_event UNIQUE (provider, provider_event_id),
  CONSTRAINT billing_webhook_events_status_check CHECK (
    processing_status IN ('received', 'processed', 'ignored', 'failed')
  )
);

CREATE INDEX IF NOT EXISTS idx_billing_webhook_events_received
  ON public.billing_webhook_events (received_at DESC);

CREATE INDEX IF NOT EXISTS idx_billing_webhook_events_tenant
  ON public.billing_webhook_events (tenant_id)
  WHERE tenant_id IS NOT NULL;

ALTER TABLE public.billing_webhook_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.billing_webhook_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.billing_webhook_events TO service_role;

-- 4. Platform Super Admin Tables (`platform_admins`, `platform_audit_logs`, `tenant_daily_metrics`)
CREATE TABLE IF NOT EXISTS public.platform_admins (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email text NOT NULL,
  display_name text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.platform_admins IS
  'Daftar founder/Super Admin MendTrack untuk akses halaman terisolasi /hq (hanya diisi via SQL/service_role).';

ALTER TABLE public.platform_admins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.platform_admins FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.platform_admins TO authenticated;
GRANT ALL ON TABLE public.platform_admins TO service_role;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'platform_admins'
      AND policyname = 'platform_admins_select_self'
  ) THEN
    CREATE POLICY platform_admins_select_self
      ON public.platform_admins
      FOR SELECT
      TO authenticated
      USING (
        user_id = (SELECT auth.uid())
        AND is_active = true
      );
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS public.platform_audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  action text NOT NULL,
  target_tenant_id uuid REFERENCES public.tenants(id) ON DELETE SET NULL,
  target_plan_code text,
  reason text,
  before_snapshot jsonb,
  after_snapshot jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT platform_audit_logs_action_check CHECK (
    action IN ('suspend_tenant', 'reactivate_tenant', 'override_subscription', 'update_plan')
  )
);

CREATE INDEX IF NOT EXISTS idx_platform_audit_logs_created
  ON public.platform_audit_logs (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_platform_audit_logs_target_tenant
  ON public.platform_audit_logs (target_tenant_id)
  WHERE target_tenant_id IS NOT NULL;

ALTER TABLE public.platform_audit_logs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.platform_audit_logs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.platform_audit_logs TO service_role;

CREATE TABLE IF NOT EXISTS public.tenant_daily_metrics (
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  metric_date date NOT NULL,
  tracker_visits integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, metric_date),
  CONSTRAINT tenant_daily_metrics_visits_check CHECK (tracker_visits >= 0)
);

CREATE INDEX IF NOT EXISTS idx_tenant_daily_metrics_date
  ON public.tenant_daily_metrics (metric_date DESC);

ALTER TABLE public.tenant_daily_metrics ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.tenant_daily_metrics FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.tenant_daily_metrics TO service_role;

-- 5. Non-Exposed Private Entitlement & Storage Helpers
CREATE OR REPLACE FUNCTION private.tenant_has_active_subscription(p_tenant_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.tenant_subscriptions ts
    WHERE ts.tenant_id = p_tenant_id
      AND (
        (ts.status = 'trialing' AND ts.trial_ends_at IS NOT NULL AND ts.trial_ends_at > now())
        OR (
          ts.status = 'active'
          AND (ts.current_period_end IS NULL OR ts.current_period_end + interval '3 days' > now())
        )
        OR (
          ts.status = 'past_due'
          AND ts.grace_ends_at IS NOT NULL
          AND ts.grace_ends_at > now()
        )
        OR (
          ts.status = 'canceled'
          AND ts.current_period_end IS NOT NULL
          AND ts.current_period_end > now()
        )
      )
  );
$$;

REVOKE ALL ON FUNCTION private.tenant_has_active_subscription(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.tenant_has_active_subscription(uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION private.get_tenant_storage_bytes(p_tenant_id uuid)
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE(
    SUM(
      CASE
        WHEN (o.metadata->>'size') ~ '^[0-9]+$' THEN (o.metadata->>'size')::bigint
        ELSE 0::bigint
      END
    ),
    0::bigint
  )
  FROM storage.objects o
  WHERE p_tenant_id IS NOT NULL
    AND o.bucket_id = 'garment-photos'
    AND o.name LIKE (p_tenant_id::text || '/%');
$$;

REVOKE ALL ON FUNCTION private.get_tenant_storage_bytes(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.get_tenant_storage_bytes(uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_all_tenant_storage_usage()
RETURNS TABLE (
  tenant_id uuid,
  storage_bytes bigint,
  object_count bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    (split_part(o.name, '/', 1))::uuid AS tenant_id,
    COALESCE(
      SUM(
        CASE
          WHEN (o.metadata->>'size') ~ '^[0-9]+$' THEN (o.metadata->>'size')::bigint
          ELSE 0::bigint
        END
      ),
      0::bigint
    ) AS storage_bytes,
    COUNT(*)::bigint AS object_count
  FROM storage.objects o
  WHERE o.bucket_id = 'garment-photos'
    AND split_part(o.name, '/', 1) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  GROUP BY (split_part(o.name, '/', 1))::uuid;
$$;

REVOKE ALL ON FUNCTION public.get_all_tenant_storage_usage() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_all_tenant_storage_usage() TO service_role;

CREATE OR REPLACE FUNCTION public.increment_tracker_visit(p_tenant_id uuid, p_date date DEFAULT CURRENT_DATE)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  INSERT INTO public.tenant_daily_metrics (tenant_id, metric_date, tracker_visits, updated_at)
  VALUES (p_tenant_id, COALESCE(p_date, CURRENT_DATE), 1, now())
  ON CONFLICT (tenant_id, metric_date) DO UPDATE
  SET tracker_visits = public.tenant_daily_metrics.tracker_visits + 1,
      updated_at = now();
$$;

REVOKE ALL ON FUNCTION public.increment_tracker_visit(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_tracker_visit(uuid, date) TO service_role;

CREATE OR REPLACE FUNCTION public.get_tenant_entitlement_status(p_tenant_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'is_active_subscription', private.tenant_has_active_subscription(p_tenant_id),
    'storage_bytes', private.get_tenant_storage_bytes(p_tenant_id),
    'max_storage_bytes', COALESCE(p.max_storage_bytes, 5368709120::bigint),
    'allow_visual_quotes', COALESCE(p.allow_visual_quotes, true),
    'allow_transactional_emails', COALESCE(p.allow_transactional_emails, true)
  )
  FROM (SELECT p_tenant_id AS tid) src
  LEFT JOIN public.tenant_subscriptions ts ON ts.tenant_id = src.tid
  LEFT JOIN public.plans p ON p.code = COALESCE(ts.plan_code, 'pro');
$$;

REVOKE ALL ON FUNCTION public.get_tenant_entitlement_status(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_tenant_entitlement_status(uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.can_upload_garment_photo(p_tenant_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    p_tenant_id IS NOT NULL
    AND private.has_tenant_role(p_tenant_id, ARRAY['owner', 'admin'])
    AND private.tenant_has_active_subscription(p_tenant_id)
    AND private.get_tenant_storage_bytes(p_tenant_id) < COALESCE(
      (
        SELECT p.max_storage_bytes
        FROM public.tenant_subscriptions ts
        JOIN public.plans p ON p.code = ts.plan_code
        WHERE ts.tenant_id = p_tenant_id
      ),
      5368709120::bigint
    );
$$;

REVOKE ALL ON FUNCTION private.can_upload_garment_photo(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.can_upload_garment_photo(uuid) TO authenticated, service_role;

-- Update private.get_tenant_role & private.is_verified_tenant_member to pause non-Owner access when expired.
CREATE OR REPLACE FUNCTION private.get_tenant_role(p_tenant_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN tm.role = 'owner' THEN tm.role
    WHEN private.tenant_has_active_subscription(p_tenant_id) THEN tm.role
    ELSE NULL
  END
  FROM auth.users u
  JOIN public.tenant_members tm
    ON tm.user_id = u.id
  JOIN public.tenants t
    ON t.id = tm.tenant_id
  WHERE p_tenant_id IS NOT NULL
    AND (SELECT auth.uid()) IS NOT NULL
    AND u.id = (SELECT auth.uid())
    AND u.email_confirmed_at IS NOT NULL
    AND tm.tenant_id = p_tenant_id
    AND tm.is_active = true
    AND t.is_active = true
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION private.is_verified_tenant_member(p_tenant_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT private.get_tenant_role(p_tenant_id) IS NOT NULL;
$$;

-- Owner-only SELECT policies for tenant_subscriptions & billing_invoices
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'tenant_subscriptions'
      AND policyname = 'tenant_subscriptions_select_owner'
  ) THEN
    CREATE POLICY tenant_subscriptions_select_owner
      ON public.tenant_subscriptions
      FOR SELECT
      TO authenticated
      USING ((SELECT private.has_tenant_role(tenant_id, ARRAY['owner'])));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'billing_invoices'
      AND policyname = 'billing_invoices_select_owner'
  ) THEN
    CREATE POLICY billing_invoices_select_owner
      ON public.billing_invoices
      FOR SELECT
      TO authenticated
      USING ((SELECT private.has_tenant_role(tenant_id, ARRAY['owner'])));
  END IF;
END;
$$;

-- 6. Tighten Existing Write Policies via ALTER POLICY (Zero DROP DDL)
ALTER POLICY vouchers_insert_owner_admin
  ON public.vouchers
  WITH CHECK (
    (SELECT private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']))
    AND (SELECT private.tenant_has_active_subscription(tenant_id))
  );

ALTER POLICY workstations_tenant_insert
  ON public.workstations
  WITH CHECK (
    (SELECT private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']))
    AND (SELECT private.tenant_has_active_subscription(tenant_id))
  );

ALTER POLICY workstations_tenant_update
  ON public.workstations
  USING (
    (SELECT private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']))
    AND (SELECT private.tenant_has_active_subscription(tenant_id))
  )
  WITH CHECK (
    (SELECT private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']))
    AND (SELECT private.tenant_has_active_subscription(tenant_id))
  );

ALTER POLICY workstations_tenant_delete
  ON public.workstations
  USING (
    (SELECT private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']))
    AND (SELECT private.tenant_has_active_subscription(tenant_id))
  );

ALTER POLICY "garment_photos_tenant_insert"
  ON storage.objects
  WITH CHECK (
    bucket_id = 'garment-photos'
    AND CASE
      WHEN (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN (SELECT private.can_upload_garment_photo(((storage.foldername(name))[1])::uuid))
      ELSE false
    END
  );

-- 7. Update `create_tenant_workspace` (11-arg signature preserved)
--    Reserves 'hq' & 'superadmin' slugs and provisions initial 14-day Pro trial (max 1x per Owner).
CREATE OR REPLACE FUNCTION public.create_tenant_workspace(
  p_name text,
  p_slug text,
  p_admin_phone text DEFAULT '',
  p_address text DEFAULT '',
  p_opening_hours text DEFAULT '',
  p_tagline text DEFAULT '',
  p_daily_capacity_minutes integer DEFAULT 480,
  p_locale text DEFAULT 'id',
  p_currency text DEFAULT 'IDR',
  p_timezone text DEFAULT 'Asia/Jakarta',
  p_ticket_prefix text DEFAULT 'MND'
)
RETURNS public.tenants
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid;
  v_confirmed_at timestamptz;
  v_user_display text;
  v_name text;
  v_slug text;
  v_phone text;
  v_capacity integer;
  v_locale text;
  v_currency text;
  v_timezone text;
  v_ticket_prefix text;
  v_has_used_trial boolean := false;
  v_tenant public.tenants%ROWTYPE;
  v_reserved CONSTANT text[] := ARRAY[
    'admin', 'api', 'app', 'auth', 'login', 'signup', 'register', 'onboarding',
    't', 'track', 'assets', 'css', 'js', 'icons', 'public', 'static',
    'support', 'help', 'docs', 'pricing', 'about', 'privacy', 'terms',
    'www', 'mail', 'status', 'hq', 'superadmin'
  ];
  v_supported_currencies CONSTANT text[] := ARRAY[
    'IDR', 'USD', 'SGD', 'MYR', 'EUR', 'GBP', 'AUD', 'JPY'
  ];
BEGIN
  v_user_id := (SELECT auth.uid());
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Autentikasi diperlukan untuk membuat workshop.';
  END IF;

  SELECT
    u.email_confirmed_at,
    COALESCE(
      NULLIF(btrim(u.raw_user_meta_data->>'full_name'), ''),
      NULLIF(btrim(u.raw_user_meta_data->>'name'), ''),
      NULLIF(split_part(COALESCE(u.email, ''), '@', 1), ''),
      'Owner'
    )
  INTO v_confirmed_at, v_user_display
  FROM auth.users u
  WHERE u.id = v_user_id;

  IF v_confirmed_at IS NULL THEN
    RAISE EXCEPTION 'Email Anda belum diverifikasi. Silakan verifikasi email terlebih dahulu.';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_user_id::text, 0));

  IF EXISTS (
    SELECT 1
    FROM public.tenant_members tm
    WHERE tm.user_id = v_user_id
  ) THEN
    RAISE EXCEPTION 'Akun ini sudah memiliki workshop terdaftar (batas Tahap 1: 1 workshop per akun).';
  END IF;

  v_name := btrim(COALESCE(p_name, ''));
  IF v_name = '' THEN
    RAISE EXCEPTION 'Nama workshop wajib diisi.';
  END IF;

  v_slug := lower(btrim(COALESCE(p_slug, '')));
  IF v_slug !~ '^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$' THEN
    RAISE EXCEPTION 'Slug tidak valid. Gunakan 3-48 karakter huruf kecil, angka, atau tanda hubung (-).';
  END IF;

  IF v_slug = ANY(v_reserved) THEN
    RAISE EXCEPTION 'Slug "%" dicadangkan oleh sistem. Gunakan slug lain.', v_slug;
  END IF;

  IF EXISTS (SELECT 1 FROM public.tenants WHERE slug = v_slug) THEN
    RAISE EXCEPTION 'Slug "%" sudah digunakan workshop lain.', v_slug;
  END IF;

  v_capacity := COALESCE(p_daily_capacity_minutes, 480);
  IF v_capacity <= 0 THEN
    RAISE EXCEPTION 'Kapasitas harian harus lebih dari 0 menit.';
  END IF;

  v_locale := lower(btrim(COALESCE(p_locale, 'id')));
  IF v_locale NOT IN ('id', 'en') THEN
    RAISE EXCEPTION 'Bahasa tidak didukung (%). Pilih id atau en.', v_locale;
  END IF;

  v_currency := upper(btrim(COALESCE(p_currency, 'IDR')));
  IF NOT (v_currency = ANY(v_supported_currencies)) THEN
    RAISE EXCEPTION 'Mata uang tidak didukung (%).', v_currency;
  END IF;

  v_timezone := btrim(COALESCE(NULLIF(btrim(COALESCE(p_timezone, '')), ''), 'Asia/Jakarta'));
  IF length(v_timezone) = 0 OR length(v_timezone) > 64 THEN
    RAISE EXCEPTION 'Zona waktu tidak valid.';
  END IF;

  v_ticket_prefix := upper(btrim(COALESCE(NULLIF(btrim(COALESCE(p_ticket_prefix, '')), ''), 'MND')));
  IF v_ticket_prefix !~ '^[A-Z0-9]{2,8}$' THEN
    RAISE EXCEPTION 'Prefix kode tiket harus 2-8 karakter huruf kapital atau angka.';
  END IF;

  v_phone := CASE
    WHEN btrim(COALESCE(p_admin_phone, '')) = '' THEN ''
    ELSE public.normalize_customer_phone(p_admin_phone)
  END;

  INSERT INTO public.tenants (
    name, slug, admin_phone, address, opening_hours, tagline,
    daily_capacity_minutes, locale, currency, timezone, ticket_prefix
  )
  VALUES (
    v_name, v_slug, v_phone, btrim(COALESCE(p_address, '')),
    btrim(COALESCE(p_opening_hours, '')), btrim(COALESCE(p_tagline, '')),
    v_capacity, v_locale, v_currency, v_timezone, v_ticket_prefix
  )
  RETURNING * INTO v_tenant;

  INSERT INTO public.tenant_members (tenant_id, user_id, role, is_active, display_name)
  VALUES (v_tenant.id, v_user_id, 'owner', true, v_user_display);

  SELECT EXISTS (
    SELECT 1
    FROM public.tenant_subscriptions ts
    WHERE ts.trial_owner_user_id = v_user_id
  ) INTO v_has_used_trial;

  IF v_has_used_trial THEN
    INSERT INTO public.tenant_subscriptions (
      tenant_id, plan_code, status, billing_cycle, provider
    )
    VALUES (
      v_tenant.id, 'pro', 'expired', 'none', 'none'
    );
  ELSE
    INSERT INTO public.tenant_subscriptions (
      tenant_id, plan_code, status, billing_cycle, provider,
      trial_started_at, trial_ends_at, trial_owner_user_id
    )
    VALUES (
      v_tenant.id, 'pro', 'trialing', 'none', 'none',
      now(), now() + interval '14 days', v_user_id
    );
  END IF;

  IF v_locale = 'en' THEN
    INSERT INTO public.measurement_templates (tenant_id, garment_type, description)
    VALUES
      (v_tenant.id, 'Trousers', 'Trouser and denim measurement template'),
      (v_tenant.id, 'Jacket', 'Jacket measurement template'),
      (v_tenant.id, 'Skirt', 'Skirt measurement template'),
      (v_tenant.id, 'Other', 'Flexible template; add custom measurement fields as needed')
    ON CONFLICT (tenant_id, garment_type) DO NOTHING;

    WITH seed_fields(field_key, field_label, sort_order) AS (
      VALUES
        ('waist_circumference', 'Waist', 1),
        ('hip_circumference', 'Hip', 2),
        ('thigh_circumference', 'Thigh', 3),
        ('trouser_length', 'Trouser length', 4),
        ('leg_opening', 'Leg opening', 5)
    )
    INSERT INTO public.measurement_template_fields (
      tenant_id, template_id, field_key, field_label, unit, is_required, sort_order
    )
    SELECT v_tenant.id, t.id, sf.field_key, sf.field_label, 'cm', true, sf.sort_order
    FROM public.measurement_templates t
    CROSS JOIN seed_fields sf
    WHERE t.tenant_id = v_tenant.id AND t.garment_type = 'Trousers'
    ON CONFLICT (template_id, field_key) DO NOTHING;

    WITH seed_fields(field_key, field_label, sort_order) AS (
      VALUES
        ('shoulder_width', 'Shoulder width', 1),
        ('chest_circumference', 'Chest', 2),
        ('body_length', 'Body length', 3),
        ('sleeve_length', 'Sleeve length', 4),
        ('upper_arm_circumference', 'Upper arm', 5),
        ('bottom_circumference', 'Hem width', 6)
    )
    INSERT INTO public.measurement_template_fields (
      tenant_id, template_id, field_key, field_label, unit, is_required, sort_order
    )
    SELECT v_tenant.id, t.id, sf.field_key, sf.field_label, 'cm', true, sf.sort_order
    FROM public.measurement_templates t
    CROSS JOIN seed_fields sf
    WHERE t.tenant_id = v_tenant.id AND t.garment_type = 'Jacket'
    ON CONFLICT (template_id, field_key) DO NOTHING;

    WITH seed_fields(field_key, field_label, sort_order) AS (
      VALUES
        ('waist_circumference', 'Waist', 1),
        ('hip_circumference', 'Hip', 2),
        ('skirt_length', 'Skirt length', 3),
        ('bottom_width', 'Bottom width', 4)
    )
    INSERT INTO public.measurement_template_fields (
      tenant_id, template_id, field_key, field_label, unit, is_required, sort_order
    )
    SELECT v_tenant.id, t.id, sf.field_key, sf.field_label, 'cm', true, sf.sort_order
    FROM public.measurement_templates t
    CROSS JOIN seed_fields sf
    WHERE t.tenant_id = v_tenant.id AND t.garment_type = 'Skirt'
    ON CONFLICT (template_id, field_key) DO NOTHING;
  ELSE
    INSERT INTO public.measurement_templates (tenant_id, garment_type, description)
    VALUES
      (v_tenant.id, 'Celana', 'Template ukuran celana'),
      (v_tenant.id, 'Jaket', 'Template ukuran jaket'),
      (v_tenant.id, 'Rok', 'Template ukuran rok'),
      (v_tenant.id, 'Lainnya', 'Template fleksibel; komponen dapat ditambahkan sendiri')
    ON CONFLICT (tenant_id, garment_type) DO NOTHING;

    WITH seed_fields(field_key, field_label, sort_order) AS (
      VALUES
        ('waist_circumference', 'Lingkar pinggang', 1),
        ('hip_circumference', 'Lingkar pinggul', 2),
        ('thigh_circumference', 'Lingkar paha', 3),
        ('trouser_length', 'Panjang celana', 4),
        ('leg_opening', 'Bukaan kaki', 5)
    )
    INSERT INTO public.measurement_template_fields (
      tenant_id, template_id, field_key, field_label, unit, is_required, sort_order
    )
    SELECT v_tenant.id, t.id, sf.field_key, sf.field_label, 'cm', true, sf.sort_order
    FROM public.measurement_templates t
    CROSS JOIN seed_fields sf
    WHERE t.tenant_id = v_tenant.id AND t.garment_type = 'Celana'
    ON CONFLICT (template_id, field_key) DO NOTHING;

    WITH seed_fields(field_key, field_label, sort_order) AS (
      VALUES
        ('shoulder_width', 'Lebar bahu', 1),
        ('chest_circumference', 'Lingkar dada', 2),
        ('body_length', 'Panjang badan', 3),
        ('sleeve_length', 'Panjang lengan', 4),
        ('upper_arm_circumference', 'Lingkar lengan', 5),
        ('bottom_circumference', 'Lingkar bawah', 6)
    )
    INSERT INTO public.measurement_template_fields (
      tenant_id, template_id, field_key, field_label, unit, is_required, sort_order
    )
    SELECT v_tenant.id, t.id, sf.field_key, sf.field_label, 'cm', true, sf.sort_order
    FROM public.measurement_templates t
    CROSS JOIN seed_fields sf
    WHERE t.tenant_id = v_tenant.id AND t.garment_type = 'Jaket'
    ON CONFLICT (template_id, field_key) DO NOTHING;

    WITH seed_fields(field_key, field_label, sort_order) AS (
      VALUES
        ('waist_circumference', 'Lingkar pinggang', 1),
        ('hip_circumference', 'Lingkar pinggul', 2),
        ('skirt_length', 'Panjang rok', 3),
        ('bottom_width', 'Lebar bawah', 4)
    )
    INSERT INTO public.measurement_template_fields (
      tenant_id, template_id, field_key, field_label, unit, is_required, sort_order
    )
    SELECT v_tenant.id, t.id, sf.field_key, sf.field_label, 'cm', true, sf.sort_order
    FROM public.measurement_templates t
    CROSS JOIN seed_fields sf
    WHERE t.tenant_id = v_tenant.id AND t.garment_type = 'Rok'
    ON CONFLICT (template_id, field_key) DO NOTHING;
  END IF;

  PERFORM private.seed_default_workstations(v_tenant.id, v_locale);

  RETURN v_tenant;
END;
$$;

-- 8. Update `save_order_with_items` (exact 15-arg signature preserved)
--    Blocks NEW order creation when subscription is expired or optional monthly cap reached;
--    editing existing orders always remains permitted (zero-lockout).
CREATE OR REPLACE FUNCTION public.save_order_with_items(
  p_tenant_id uuid,
  p_order_id uuid,
  p_ticket_code text,
  p_customer_name text,
  p_customer_phone text,
  p_estimated_done_date date,
  p_notes text,
  p_paid_amount numeric,
  p_items jsonb,
  p_order_type text DEFAULT 'walk_in',
  p_inbound_courier text DEFAULT NULL,
  p_inbound_tracking text DEFAULT NULL,
  p_outbound_courier text DEFAULT NULL,
  p_outbound_tracking text DEFAULT NULL,
  p_initial_status text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_order_id uuid := COALESCE(p_order_id, gen_random_uuid());
  v_customer_id uuid;
  v_customer_email text;
  v_normalized_phone text;
  v_order_type text;
  v_inbound_courier text;
  v_inbound_tracking text;
  v_outbound_courier text;
  v_outbound_tracking text;
  v_initial_status text := 'received';
  v_item jsonb;
  v_item_id uuid;
  v_keep_ids uuid[] := ARRAY[]::uuid[];
  v_is_new boolean := false;
  v_before_path text;
  v_after_path text;
  v_max_monthly integer;
  v_tenant_tz text;
  v_month_start timestamptz;
  v_month_count integer;
BEGIN
  IF p_tenant_id IS NULL OR NOT private.has_tenant_role(p_tenant_id, ARRAY['owner', 'admin']) THEN
    RAISE EXCEPTION 'Akses ditolak. Hanya Owner atau Admin yang dapat membuat atau mengubah order.';
  END IF;
  IF p_ticket_code IS NULL OR btrim(p_ticket_code) = '' THEN
    RAISE EXCEPTION 'Kode tiket wajib diisi.';
  END IF;
  IF p_customer_name IS NULL OR btrim(p_customer_name) = '' THEN
    RAISE EXCEPTION 'Nama pelanggan wajib diisi.';
  END IF;
  IF p_customer_phone IS NULL OR btrim(p_customer_phone) = '' THEN
    RAISE EXCEPTION 'Nomor pelanggan wajib diisi.';
  END IF;
  IF p_paid_amount IS NULL OR p_paid_amount < 0 THEN
    RAISE EXCEPTION 'Nominal DP tidak valid.';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'Order harus memiliki minimal satu item.';
  END IF;

  v_order_type := lower(btrim(COALESCE(NULLIF(btrim(COALESCE(p_order_type, '')), ''), 'walk_in')));
  IF v_order_type NOT IN ('walk_in', 'mail_in') THEN
    RAISE EXCEPTION 'Tipe order tidak valid (%). Pilih walk_in atau mail_in.', v_order_type;
  END IF;

  IF v_order_type = 'mail_in' THEN
    v_inbound_courier := NULLIF(btrim(COALESCE(p_inbound_courier, '')), '');
    v_inbound_tracking := NULLIF(btrim(COALESCE(p_inbound_tracking, '')), '');
    v_outbound_courier := NULLIF(btrim(COALESCE(p_outbound_courier, '')), '');
    v_outbound_tracking := NULLIF(btrim(COALESCE(p_outbound_tracking, '')), '');
  ELSE
    v_inbound_courier := NULL;
    v_inbound_tracking := NULL;
    v_outbound_courier := NULL;
    v_outbound_tracking := NULL;
  END IF;

  v_initial_status := 'received';

  v_normalized_phone := public.normalize_customer_phone(p_customer_phone);
  IF v_normalized_phone = '' THEN
    RAISE EXCEPTION 'Nomor pelanggan tidak valid.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.orders
    WHERE id = v_order_id
      AND tenant_id = p_tenant_id
  ) THEN
    INSERT INTO public.customers (tenant_id, name, phone)
    VALUES (p_tenant_id, btrim(p_customer_name), v_normalized_phone)
    ON CONFLICT (tenant_id, phone) DO NOTHING
    RETURNING id, email INTO v_customer_id, v_customer_email;

    IF v_customer_id IS NULL THEN
      SELECT id, email
      INTO v_customer_id, v_customer_email
      FROM public.customers
      WHERE tenant_id = p_tenant_id
        AND phone = v_normalized_phone;
    END IF;

    IF v_customer_id IS NULL THEN
      RAISE EXCEPTION 'Data pelanggan gagal ditemukan atau dibuat.';
    END IF;

    PERFORM 1
    FROM public.orders
    WHERE id = v_order_id
      AND tenant_id = p_tenant_id
    FOR UPDATE;

    UPDATE public.orders
    SET ticket_code = upper(btrim(p_ticket_code)),
        customer_id = v_customer_id,
        customer_name = btrim(p_customer_name),
        customer_phone = v_normalized_phone,
        customer_email = COALESCE(public.orders.customer_email, v_customer_email),
        estimated_done_date = p_estimated_done_date,
        notes = NULLIF(btrim(COALESCE(p_notes, '')), ''),
        order_type = v_order_type,
        inbound_courier = v_inbound_courier,
        inbound_tracking = v_inbound_tracking,
        outbound_courier = v_outbound_courier,
        outbound_tracking = v_outbound_tracking
    WHERE id = v_order_id
      AND tenant_id = p_tenant_id;
  ELSE
    IF NOT private.tenant_has_active_subscription(p_tenant_id) THEN
      RAISE EXCEPTION 'SUBSCRIPTION_EXPIRED: Masa trial atau langganan workshop telah berakhir. Aktifkan MendTrack Pro di menu Langganan untuk membuat order baru.';
    END IF;

    SELECT p.max_orders_per_month, COALESCE(NULLIF(btrim(t.timezone), ''), 'UTC')
    INTO v_max_monthly, v_tenant_tz
    FROM public.tenants t
    LEFT JOIN public.tenant_subscriptions ts ON ts.tenant_id = t.id
    LEFT JOIN public.plans p ON p.code = COALESCE(ts.plan_code, 'pro')
    WHERE t.id = p_tenant_id;

    IF v_max_monthly IS NOT NULL THEN
      v_month_start := date_trunc('month', now() AT TIME ZONE v_tenant_tz) AT TIME ZONE v_tenant_tz;
      SELECT count(*)::integer
      INTO v_month_count
      FROM public.orders o
      WHERE o.tenant_id = p_tenant_id
        AND o.created_at >= v_month_start;

      IF v_month_count >= v_max_monthly THEN
        RAISE EXCEPTION 'PLAN_LIMIT_ORDERS_MONTHLY: Kuota order bulanan (%) telah tercapai.', v_max_monthly;
      END IF;
    END IF;

    INSERT INTO public.customers (tenant_id, name, phone)
    VALUES (p_tenant_id, btrim(p_customer_name), v_normalized_phone)
    ON CONFLICT (tenant_id, phone) DO NOTHING
    RETURNING id, email INTO v_customer_id, v_customer_email;

    IF v_customer_id IS NULL THEN
      SELECT id, email
      INTO v_customer_id, v_customer_email
      FROM public.customers
      WHERE tenant_id = p_tenant_id
        AND phone = v_normalized_phone;
    END IF;

    IF v_customer_id IS NULL THEN
      RAISE EXCEPTION 'Data pelanggan gagal ditemukan atau dibuat.';
    END IF;

    v_is_new := true;
    INSERT INTO public.orders (
      id, tenant_id, ticket_code, customer_id, customer_name, customer_phone, customer_email,
      status, estimated_done_date, notes, paid_amount, payment_status,
      order_type, inbound_courier, inbound_tracking, outbound_courier, outbound_tracking
    )
    VALUES (
      v_order_id, p_tenant_id, upper(btrim(p_ticket_code)), v_customer_id,
      btrim(p_customer_name), v_normalized_phone, v_customer_email, v_initial_status,
      p_estimated_done_date, NULLIF(btrim(COALESCE(p_notes, '')), ''), 0, 'unpaid',
      v_order_type, v_inbound_courier, v_inbound_tracking, v_outbound_courier, v_outbound_tracking
    );
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    v_before_path := NULLIF(btrim(COALESCE(v_item->>'before_photo_path', '')), '');
    v_after_path := NULLIF(btrim(COALESCE(v_item->>'after_photo_path', '')), '');

    IF NULLIF(v_item->>'item_id', '') IS NOT NULL THEN
      v_item_id := (v_item->>'item_id')::uuid;
      IF v_item_id = ANY(v_keep_ids) THEN
        RAISE EXCEPTION 'ID item duplikat pada data yang dikirim.';
      END IF;
      IF NOT EXISTS (
        SELECT 1
        FROM public.order_items
        WHERE id = v_item_id
          AND order_id = v_order_id
          AND tenant_id = p_tenant_id
      ) THEN
        RAISE EXCEPTION 'Item % tidak ditemukan pada order ini.', v_item_id;
      END IF;

      v_keep_ids := array_append(v_keep_ids, v_item_id);

      UPDATE public.order_items
      SET garment_name = v_item->>'garment_name',
          service_type = v_item->>'service_type',
          measurement_specs = COALESCE(v_item->'measurement_specs', '{}'::jsonb),
          price = COALESCE(NULLIF(v_item->>'price', '')::numeric, 0),
          before_photo_path = v_before_path,
          after_photo_path = v_after_path
      WHERE id = v_item_id
        AND order_id = v_order_id
        AND tenant_id = p_tenant_id;
    ELSE
      INSERT INTO public.order_items (
        tenant_id, order_id, garment_name, service_type,
        measurement_specs, price, before_photo_path, after_photo_path
      )
      VALUES (
        p_tenant_id, v_order_id, v_item->>'garment_name', v_item->>'service_type',
        COALESCE(v_item->'measurement_specs', '{}'::jsonb),
        COALESCE(NULLIF(v_item->>'price', '')::numeric, 0),
        v_before_path, v_after_path
      )
      RETURNING id INTO v_item_id;

      v_keep_ids := array_append(v_keep_ids, v_item_id);
    END IF;
  END LOOP;

  DELETE FROM public.order_items
  WHERE tenant_id = p_tenant_id
    AND order_id = v_order_id
    AND NOT (id = ANY(v_keep_ids));

  IF v_is_new AND p_paid_amount > 0 THEN
    PERFORM public.record_order_payment_v3(
      p_tenant_id,
      v_order_id,
      p_paid_amount,
      'dp',
      'Tunai',
      'DP saat New Order',
      'new-order-dp:' || v_order_id::text
    );
  END IF;

  RETURN v_order_id;
END;
$$;

-- 9. Update `approve_quote_to_order` (exact 4-arg signature, service_role only)
CREATE OR REPLACE FUNCTION public.approve_quote_to_order(
  p_tenant_id uuid,
  p_approval_token text,
  p_new_order_id uuid,
  p_before_photo_path text DEFAULT NULL
)
RETURNS TABLE (
  order_id uuid,
  ticket_code text,
  order_type text,
  status text,
  already_approved boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_quote public.quote_requests%ROWTYPE;
  v_existing_order RECORD;
  v_tenant_prefix text;
  v_tenant_tz text;
  v_max_monthly integer;
  v_month_start timestamptz;
  v_month_count integer;
  v_yymm text;
  v_seq integer;
  v_ticket_code text;
  v_customer_id uuid;
  v_customer_email text;
  v_effective_email text;
  v_order_id uuid;
  v_initial_status text := 'received';
  v_estimated_date date;
  v_pin_summary text;
  v_composed_notes text;
  v_notes_parts text[] := ARRAY[]::text[];
  v_item jsonb;
  v_item_idx integer := 0;
  v_safe_before_path text := NULL;
  v_expected_prefix text;
BEGIN
  IF p_tenant_id IS NULL OR p_approval_token IS NULL OR btrim(p_approval_token) = '' THEN
    RAISE EXCEPTION 'Token persetujuan quote tidak valid.';
  END IF;

  SELECT *
  INTO v_quote
  FROM public.quote_requests qr
  WHERE qr.tenant_id = p_tenant_id
    AND qr.approval_token = btrim(p_approval_token)
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quote tidak ditemukan.';
  END IF;

  IF v_quote.status = 'approved' AND v_quote.converted_order_id IS NOT NULL THEN
    SELECT o.id, o.ticket_code::text AS ticket_code, o.order_type::text AS order_type, o.status::text AS status
    INTO v_existing_order
    FROM public.orders o
    WHERE o.tenant_id = p_tenant_id
      AND o.id = v_quote.converted_order_id;

    IF FOUND THEN
      RETURN QUERY SELECT v_existing_order.id, v_existing_order.ticket_code, v_existing_order.order_type, v_existing_order.status, true;
      RETURN;
    END IF;
  END IF;

  IF NOT private.tenant_has_active_subscription(p_tenant_id) THEN
    RAISE EXCEPTION 'SUBSCRIPTION_EXPIRED: Langganan workshop sedang tidak aktif untuk membuat order baru.';
  END IF;

  IF v_quote.status <> 'quoted' THEN
    RAISE EXCEPTION 'Quote belum siap disetujui atau sudah diproses (status: %).', v_quote.status;
  END IF;

  IF v_quote.quoted_items IS NULL OR jsonb_typeof(v_quote.quoted_items) <> 'array' OR jsonb_array_length(v_quote.quoted_items) = 0 THEN
    RAISE EXCEPTION 'Rincian item estimasi belum tersedia.';
  END IF;

  v_order_id := COALESCE(p_new_order_id, gen_random_uuid());

  IF p_before_photo_path IS NOT NULL AND btrim(p_before_photo_path) <> '' THEN
    v_expected_prefix := p_tenant_id::text || '/' || v_order_id::text || '/';
    IF left(btrim(p_before_photo_path), length(v_expected_prefix)) = v_expected_prefix THEN
      v_safe_before_path := btrim(p_before_photo_path);
    END IF;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('quote_ticket:' || p_tenant_id::text, 0));

  SELECT
    COALESCE(NULLIF(upper(btrim(t.ticket_prefix)), ''), 'MND'),
    COALESCE(NULLIF(btrim(t.timezone), ''), 'UTC'),
    p.max_orders_per_month
  INTO v_tenant_prefix, v_tenant_tz, v_max_monthly
  FROM public.tenants t
  LEFT JOIN public.tenant_subscriptions ts ON ts.tenant_id = t.id
  LEFT JOIN public.plans p ON p.code = COALESCE(ts.plan_code, 'pro')
  WHERE t.id = p_tenant_id
    AND t.is_active = true;

  IF v_tenant_prefix IS NULL THEN
    RAISE EXCEPTION 'Workshop tidak aktif atau tidak ditemukan.';
  END IF;

  IF v_max_monthly IS NOT NULL THEN
    v_month_start := date_trunc('month', now() AT TIME ZONE v_tenant_tz) AT TIME ZONE v_tenant_tz;
    SELECT count(*)::integer
    INTO v_month_count
    FROM public.orders o
    WHERE o.tenant_id = p_tenant_id
      AND o.created_at >= v_month_start;

    IF v_month_count >= v_max_monthly THEN
      RAISE EXCEPTION 'PLAN_LIMIT_ORDERS_MONTHLY: Kuota order bulanan workshop telah tercapai.';
    END IF;
  END IF;

  v_yymm := to_char(now(), 'YYMM');

  SELECT count(*)::integer + 1
  INTO v_seq
  FROM public.orders o
  WHERE o.tenant_id = p_tenant_id
    AND o.ticket_code LIKE (v_tenant_prefix || '-' || v_yymm || '-%');

  LOOP
    v_ticket_code := v_tenant_prefix || '-' || v_yymm || '-' || lpad(v_seq::text, 3, '0');
    EXIT WHEN NOT EXISTS (
      SELECT 1
      FROM public.orders o
      WHERE o.tenant_id = p_tenant_id
        AND o.ticket_code = v_ticket_code
    );
    v_seq := v_seq + 1;
  END LOOP;

  INSERT INTO public.customers (tenant_id, name, phone, email)
  VALUES (p_tenant_id, btrim(v_quote.customer_name), btrim(v_quote.customer_phone), v_quote.customer_email)
  ON CONFLICT (tenant_id, phone) DO NOTHING
  RETURNING id, email INTO v_customer_id, v_customer_email;

  IF v_customer_id IS NULL THEN
    SELECT c.id, c.email
    INTO v_customer_id, v_customer_email
    FROM public.customers c
    WHERE c.tenant_id = p_tenant_id
      AND c.phone = btrim(v_quote.customer_phone);

    IF v_customer_id IS NOT NULL AND v_customer_email IS NULL AND v_quote.customer_email IS NOT NULL THEN
      UPDATE public.customers
      SET email = v_quote.customer_email,
          updated_at = now()
      WHERE id = v_customer_id
        AND tenant_id = p_tenant_id
        AND email IS NULL;
      v_customer_email := v_quote.customer_email;
    END IF;
  END IF;

  v_effective_email := COALESCE(v_quote.customer_email, v_customer_email);
  v_initial_status := 'received';

  v_estimated_date := COALESCE(
    v_quote.estimated_done_date,
    CASE
      WHEN v_quote.estimated_days IS NOT NULL AND v_quote.estimated_days > 0
      THEN (CURRENT_DATE + v_quote.estimated_days)
      ELSE NULL
    END
  );

  v_notes_parts := array_append(v_notes_parts, '[Quote ' || v_quote.quote_code || ']');

  SELECT string_agg(
    'Pin #' || COALESCE(NULLIF(elem->>'id', ''), ordinality::text) || ': ' || btrim(COALESCE(elem->>'note', '')),
    '; '
    ORDER BY ordinality
  )
  INTO v_pin_summary
  FROM jsonb_array_elements(COALESCE(v_quote.damage_pins, '[]'::jsonb)) WITH ORDINALITY AS t(elem, ordinality)
  WHERE btrim(COALESCE(elem->>'note', '')) <> '';

  IF v_pin_summary IS NOT NULL AND btrim(v_pin_summary) <> '' THEN
    v_notes_parts := array_append(v_notes_parts, v_pin_summary);
  END IF;
  IF v_quote.customer_notes IS NOT NULL AND btrim(v_quote.customer_notes) <> '' THEN
    v_notes_parts := array_append(v_notes_parts, 'Catatan pelanggan: ' || btrim(v_quote.customer_notes));
  END IF;
  IF v_quote.workshop_notes IS NOT NULL AND btrim(v_quote.workshop_notes) <> '' THEN
    v_notes_parts := array_append(v_notes_parts, 'Catatan workshop: ' || btrim(v_quote.workshop_notes));
  END IF;
  v_composed_notes := array_to_string(v_notes_parts, ' | ');

  INSERT INTO public.orders (
    id, tenant_id, ticket_code, customer_id, customer_name, customer_phone, customer_email,
    status, estimated_done_date, notes, paid_amount, payment_status, order_type, source_quote_id
  )
  VALUES (
    v_order_id, p_tenant_id, v_ticket_code, v_customer_id, btrim(v_quote.customer_name),
    btrim(v_quote.customer_phone), v_effective_email, v_initial_status, v_estimated_date,
    NULLIF(btrim(v_composed_notes), ''), 0, 'unpaid', v_quote.order_type, v_quote.id
  );

  FOR v_item IN SELECT value FROM jsonb_array_elements(v_quote.quoted_items) LOOP
    v_item_idx := v_item_idx + 1;
    INSERT INTO public.order_items (
      tenant_id, order_id, garment_name, service_type,
      measurement_specs, price, before_photo_path, after_photo_path
    )
    VALUES (
      p_tenant_id,
      v_order_id,
      COALESCE(NULLIF(btrim(COALESCE(v_item->>'garment_name', '')), ''), v_quote.garment_name),
      COALESCE(NULLIF(btrim(COALESCE(v_item->>'service_type', '')), ''), COALESCE(v_quote.requested_service, 'Reparasi')),
      CASE
        WHEN jsonb_typeof(v_item->'measurement_specs') = 'object' THEN v_item->'measurement_specs'
        ELSE '{}'::jsonb
      END,
      GREATEST(0, COALESCE(NULLIF(v_item->>'price', '')::numeric, 0)),
      CASE WHEN v_item_idx = 1 THEN v_safe_before_path ELSE NULL END,
      NULL
    );
  END LOOP;

  INSERT INTO public.order_logs (tenant_id, order_id, status, log_note)
  VALUES (
    p_tenant_id,
    v_order_id,
    v_initial_status,
    'Order dibuat otomatis dari persetujuan quote ' || v_quote.quote_code
  );

  UPDATE public.quote_requests
  SET status = 'approved',
      converted_order_id = v_order_id,
      decided_at = now(),
      updated_at = now()
  WHERE id = v_quote.id
    AND tenant_id = p_tenant_id;

  RETURN QUERY SELECT v_order_id, v_ticket_code, v_quote.order_type, v_initial_status, false;
END;
$$;

-- 10. Update Team RPCs with Active Subscription & Fair-Use Seat Cap (10 seats)
CREATE OR REPLACE FUNCTION public.create_tenant_invitation(
  p_tenant_id uuid,
  p_email text,
  p_role text,
  p_expires_days integer DEFAULT 7
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_role text;
  v_email text;
  v_role text;
  v_days integer;
  v_token text;
  v_max_members integer := 10;
  v_active_members integer := 0;
  v_pending_invites integer := 0;
  v_inv public.tenant_invitations%ROWTYPE;
BEGIN
  v_caller_role := private.get_tenant_role(p_tenant_id);
  IF v_caller_role IS NULL OR v_caller_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'Akses ditolak. Hanya Owner atau Admin yang dapat membuat undangan.';
  END IF;

  IF NOT private.tenant_has_active_subscription(p_tenant_id) THEN
    RAISE EXCEPTION 'SUBSCRIPTION_EXPIRED: Aktifkan MendTrack Pro untuk mengundang anggota tim baru.';
  END IF;

  v_role := lower(btrim(COALESCE(p_role, '')));
  IF v_role NOT IN ('admin', 'staff') THEN
    RAISE EXCEPTION 'Peran undangan harus admin atau staff.';
  END IF;

  IF v_caller_role = 'admin' AND v_role <> 'staff' THEN
    RAISE EXCEPTION 'Admin hanya dapat mengundang anggota dengan peran Staff.';
  END IF;

  v_email := lower(btrim(COALESCE(p_email, '')));
  IF v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'Format alamat email undangan tidak valid.';
  END IF;

  v_days := GREATEST(1, LEAST(30, COALESCE(p_expires_days, 7)));

  PERFORM pg_advisory_xact_lock(hashtextextended('tenant_seats:' || p_tenant_id::text, 0));

  IF EXISTS (
    SELECT 1
    FROM public.tenant_members tm
    JOIN auth.users u ON u.id = tm.user_id
    WHERE tm.tenant_id = p_tenant_id
      AND tm.is_active = true
      AND lower(btrim(COALESCE(u.email, ''))) = v_email
  ) THEN
    RAISE EXCEPTION 'Email tersebut sudah terdaftar sebagai anggota aktif di workshop ini.';
  END IF;

  UPDATE public.tenant_invitations
  SET status = 'revoked',
      revoked_at = now()
  WHERE tenant_id = p_tenant_id
    AND email = v_email
    AND status = 'pending'
    AND expires_at <= now();

  IF EXISTS (
    SELECT 1
    FROM public.tenant_invitations
    WHERE tenant_id = p_tenant_id
      AND email = v_email
      AND status = 'pending'
      AND expires_at > now()
  ) THEN
    RAISE EXCEPTION 'Undangan aktif untuk email tersebut sudah ada. Salin tautan atau batalkan terlebih dahulu.';
  END IF;

  SELECT COALESCE(p.max_team_members, 10)
  INTO v_max_members
  FROM public.tenant_subscriptions ts
  JOIN public.plans p ON p.code = ts.plan_code
  WHERE ts.tenant_id = p_tenant_id;

  SELECT count(*)::integer
  INTO v_active_members
  FROM public.tenant_members tm
  WHERE tm.tenant_id = p_tenant_id
    AND tm.is_active = true;

  SELECT count(*)::integer
  INTO v_pending_invites
  FROM public.tenant_invitations ti
  WHERE ti.tenant_id = p_tenant_id
    AND ti.status = 'pending'
    AND ti.expires_at > now();

  IF (v_active_members + v_pending_invites) >= COALESCE(v_max_members, 10) THEN
    RAISE EXCEPTION 'PLAN_LIMIT_TEAM_MEMBERS: Batas maksimal % anggota tim (termasuk undangan aktif) telah tercapai.', COALESCE(v_max_members, 10);
  END IF;

  v_token := encode(extensions.gen_random_bytes(24), 'hex');

  INSERT INTO public.tenant_invitations (
    tenant_id, email, role, token, status, invited_by, expires_at
  )
  VALUES (
    p_tenant_id, v_email, v_role, v_token, 'pending', (SELECT auth.uid()), now() + make_interval(days => v_days)
  )
  RETURNING * INTO v_inv;

  RETURN jsonb_build_object(
    'id', v_inv.id,
    'tenant_id', v_inv.tenant_id,
    'email', v_inv.email,
    'role', v_inv.role,
    'token', v_inv.token,
    'status', v_inv.status,
    'expires_at', v_inv.expires_at,
    'created_at', v_inv.created_at
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.accept_tenant_invitation(p_token text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid;
  v_user_email text;
  v_confirmed_at timestamptz;
  v_display_name text;
  v_clean_token text;
  v_inv public.tenant_invitations%ROWTYPE;
  v_tenant public.tenants%ROWTYPE;
  v_max_members integer := 10;
  v_active_members integer := 0;
  v_already_active boolean := false;
BEGIN
  v_user_id := (SELECT auth.uid());
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'AUTH_REQUIRED: Masuk terlebih dahulu untuk menerima undangan.';
  END IF;

  SELECT
    lower(btrim(COALESCE(u.email, ''))),
    u.email_confirmed_at,
    COALESCE(
      NULLIF(btrim(u.raw_user_meta_data->>'full_name'), ''),
      NULLIF(btrim(u.raw_user_meta_data->>'name'), ''),
      NULLIF(split_part(COALESCE(u.email, ''), '@', 1), ''),
      'Member'
    )
  INTO v_user_email, v_confirmed_at, v_display_name
  FROM auth.users u
  WHERE u.id = v_user_id;

  IF v_confirmed_at IS NULL THEN
    RAISE EXCEPTION 'EMAIL_UNVERIFIED: Verifikasi email Anda terlebih dahulu sebelum menerima undangan.';
  END IF;

  v_clean_token := btrim(COALESCE(p_token, ''));
  IF length(v_clean_token) < 32 THEN
    RAISE EXCEPTION 'INVITE_INVALID: Tautan undangan tidak valid.';
  END IF;

  SELECT *
  INTO v_inv
  FROM public.tenant_invitations
  WHERE token = v_clean_token
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVITE_INVALID: Tautan undangan tidak ditemukan.';
  END IF;

  IF v_inv.status = 'revoked' THEN
    RAISE EXCEPTION 'INVITE_REVOKED: Undangan ini telah dibatalkan oleh workshop.';
  END IF;

  IF v_inv.status = 'accepted' THEN
    RAISE EXCEPTION 'INVITE_ACCEPTED: Undangan ini sudah pernah digunakan.';
  END IF;

  IF v_inv.expires_at <= now() THEN
    UPDATE public.tenant_invitations
    SET status = 'revoked',
        revoked_at = now()
    WHERE id = v_inv.id;
    RAISE EXCEPTION 'INVITE_EXPIRED: Masa berlaku undangan telah habis. Minta pemilik workshop mengirim tautan baru.';
  END IF;

  IF v_user_email <> lower(btrim(v_inv.email)) THEN
    RAISE EXCEPTION 'EMAIL_MISMATCH: Undangan ditujukan untuk % namun Anda masuk sebagai %.', v_inv.email, v_user_email;
  END IF;

  SELECT *
  INTO v_tenant
  FROM public.tenants
  WHERE id = v_inv.tenant_id
    AND is_active = true;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'TENANT_INACTIVE: Workshop tujuan tidak aktif.';
  END IF;

  IF NOT private.tenant_has_active_subscription(v_inv.tenant_id) THEN
    RAISE EXCEPTION 'SUBSCRIPTION_EXPIRED: Langganan workshop tujuan sedang tidak aktif. Minta Pemilik workshop memperpanjang MendTrack Pro.';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('tenant_seats:' || v_inv.tenant_id::text, 0));

  SELECT EXISTS (
    SELECT 1
    FROM public.tenant_members tm
    WHERE tm.tenant_id = v_inv.tenant_id
      AND tm.user_id = v_user_id
      AND tm.is_active = true
  ) INTO v_already_active;

  IF NOT v_already_active THEN
    SELECT COALESCE(p.max_team_members, 10)
    INTO v_max_members
    FROM public.tenant_subscriptions ts
    JOIN public.plans p ON p.code = ts.plan_code
    WHERE ts.tenant_id = v_inv.tenant_id;

    SELECT count(*)::integer
    INTO v_active_members
    FROM public.tenant_members tm
    WHERE tm.tenant_id = v_inv.tenant_id
      AND tm.is_active = true;

    IF v_active_members >= COALESCE(v_max_members, 10) THEN
      RAISE EXCEPTION 'PLAN_LIMIT_TEAM_MEMBERS: Batas maksimal % anggota tim pada workshop ini telah tercapai.', COALESCE(v_max_members, 10);
    END IF;
  END IF;

  INSERT INTO public.tenant_members (tenant_id, user_id, role, is_active, display_name)
  VALUES (v_inv.tenant_id, v_user_id, v_inv.role, true, v_display_name)
  ON CONFLICT (tenant_id, user_id) DO UPDATE
  SET role = EXCLUDED.role,
      is_active = true,
      display_name = COALESCE(NULLIF(btrim(public.tenant_members.display_name), ''), EXCLUDED.display_name);

  UPDATE public.tenant_invitations
  SET status = 'accepted',
      accepted_by = v_user_id,
      accepted_at = now()
  WHERE id = v_inv.id;

  RETURN jsonb_build_object(
    'tenant_id', v_tenant.id,
    'tenant_name', v_tenant.name,
    'tenant_slug', v_tenant.slug,
    'role', v_inv.role
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.update_tenant_member(
  p_tenant_id uuid,
  p_member_id uuid,
  p_role text DEFAULT NULL,
  p_is_active boolean DEFAULT NULL,
  p_display_name text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_target public.tenant_members%ROWTYPE;
  v_new_role text;
  v_new_active boolean;
  v_new_name text;
  v_other_active_owners integer;
  v_max_members integer := 10;
  v_active_members integer := 0;
BEGIN
  IF p_tenant_id IS NULL OR NOT private.has_tenant_role(p_tenant_id, ARRAY['owner']) THEN
    RAISE EXCEPTION 'Akses ditolak. Hanya Pemilik (Owner) yang dapat mengubah peran atau status anggota.';
  END IF;
  IF p_member_id IS NULL THEN
    RAISE EXCEPTION 'ID anggota wajib diisi.';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('tenant_owners:' || p_tenant_id::text, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('tenant_seats:' || p_tenant_id::text, 0));

  SELECT *
  INTO v_target
  FROM public.tenant_members
  WHERE id = p_member_id
    AND tenant_id = p_tenant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Anggota tim tidak ditemukan pada workshop ini.';
  END IF;

  v_new_role := COALESCE(NULLIF(lower(btrim(COALESCE(p_role, ''))), ''), v_target.role);
  IF v_new_role NOT IN ('owner', 'admin', 'staff') THEN
    RAISE EXCEPTION 'Peran tidak valid. Pilih owner, admin, atau staff.';
  END IF;

  v_new_active := COALESCE(p_is_active, v_target.is_active);
  v_new_name := CASE
    WHEN p_display_name IS NULL THEN v_target.display_name
    ELSE NULLIF(btrim(p_display_name), '')
  END;

  IF v_target.is_active = false AND v_new_active = true THEN
    IF NOT private.tenant_has_active_subscription(p_tenant_id) THEN
      RAISE EXCEPTION 'SUBSCRIPTION_EXPIRED: Aktifkan MendTrack Pro untuk mengaktifkan kembali anggota tim.';
    END IF;

    SELECT COALESCE(p.max_team_members, 10)
    INTO v_max_members
    FROM public.tenant_subscriptions ts
    JOIN public.plans p ON p.code = ts.plan_code
    WHERE ts.tenant_id = p_tenant_id;

    SELECT count(*)::integer
    INTO v_active_members
    FROM public.tenant_members tm
    WHERE tm.tenant_id = p_tenant_id
      AND tm.is_active = true;

    IF v_active_members >= COALESCE(v_max_members, 10) THEN
      RAISE EXCEPTION 'PLAN_LIMIT_TEAM_MEMBERS: Batas maksimal % anggota tim telah tercapai.', COALESCE(v_max_members, 10);
    END IF;
  END IF;

  IF v_target.role = 'owner' AND v_target.is_active = true AND (v_new_role <> 'owner' OR v_new_active = false) THEN
    SELECT count(*)::integer
    INTO v_other_active_owners
    FROM public.tenant_members tm
    WHERE tm.tenant_id = p_tenant_id
      AND tm.role = 'owner'
      AND tm.is_active = true
      AND tm.id <> v_target.id;

    IF v_other_active_owners < 1 THEN
      RAISE EXCEPTION 'LAST_OWNER_PROTECTED: Workshop harus memiliki minimal satu Pemilik (Owner) aktif.';
    END IF;
  END IF;

  UPDATE public.tenant_members
  SET role = v_new_role,
      is_active = v_new_active,
      display_name = COALESCE(v_new_name, display_name)
  WHERE id = v_target.id
    AND tenant_id = p_tenant_id
  RETURNING * INTO v_target;

  RETURN jsonb_build_object(
    'id', v_target.id,
    'user_id', v_target.user_id,
    'role', v_target.role,
    'is_active', v_target.is_active,
    'display_name', v_target.display_name
  );
END;
$$;

-- 11. Client Read RPCs (`SECURITY DEFINER`, locked search_path, strict auth.uid() checks)
CREATE OR REPLACE FUNCTION public.get_tenant_billing_summary(p_tenant_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_role text;
  v_tenant public.tenants%ROWTYPE;
  v_sub public.tenant_subscriptions%ROWTYPE;
  v_plan public.plans%ROWTYPE;
  v_is_active boolean;
  v_effective_status text;
  v_days_remaining integer := 0;
  v_grace_until timestamptz;
  v_month_start timestamptz;
  v_monthly_orders integer := 0;
  v_active_members integer := 0;
  v_pending_invites integer := 0;
  v_storage_bytes bigint := 0;
  v_invoices jsonb := '[]'::jsonb;
BEGIN
  v_role := private.get_tenant_role(p_tenant_id);
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'Akses ditolak.';
  END IF;

  SELECT * INTO v_tenant FROM public.tenants WHERE id = p_tenant_id;
  SELECT * INTO v_sub FROM public.tenant_subscriptions WHERE tenant_id = p_tenant_id;
  SELECT * INTO v_plan FROM public.plans WHERE code = COALESCE(v_sub.plan_code, 'pro');

  v_is_active := private.tenant_has_active_subscription(p_tenant_id);

  IF v_sub.status = 'trialing' AND v_sub.trial_ends_at IS NOT NULL AND v_sub.trial_ends_at > now() THEN
    v_effective_status := 'trialing';
    v_days_remaining := GREATEST(0, ceil(EXTRACT(EPOCH FROM (v_sub.trial_ends_at - now())) / 86400.0)::integer);
  ELSIF v_sub.status = 'active' AND (v_sub.current_period_end IS NULL OR v_sub.current_period_end > now()) THEN
    v_effective_status := 'active';
    v_days_remaining := CASE
      WHEN v_sub.current_period_end IS NULL THEN 999
      ELSE GREATEST(0, ceil(EXTRACT(EPOCH FROM (v_sub.current_period_end - now())) / 86400.0)::integer)
    END;
  ELSIF v_sub.status = 'active' AND v_sub.current_period_end IS NOT NULL AND v_sub.current_period_end + interval '3 days' > now() THEN
    v_effective_status := 'past_due';
    v_grace_until := v_sub.current_period_end + interval '3 days';
    v_days_remaining := GREATEST(0, ceil(EXTRACT(EPOCH FROM (v_grace_until - now())) / 86400.0)::integer);
  ELSIF v_sub.status = 'past_due' AND v_sub.grace_ends_at IS NOT NULL AND v_sub.grace_ends_at > now() THEN
    v_effective_status := 'past_due';
    v_grace_until := v_sub.grace_ends_at;
    v_days_remaining := GREATEST(0, ceil(EXTRACT(EPOCH FROM (v_sub.grace_ends_at - now())) / 86400.0)::integer);
  ELSIF v_sub.status = 'canceled' AND v_sub.current_period_end IS NOT NULL AND v_sub.current_period_end > now() THEN
    v_effective_status := 'canceled';
    v_days_remaining := GREATEST(0, ceil(EXTRACT(EPOCH FROM (v_sub.current_period_end - now())) / 86400.0)::integer);
  ELSE
    v_effective_status := 'expired';
    v_days_remaining := 0;
  END IF;

  v_month_start := date_trunc('month', now() AT TIME ZONE COALESCE(NULLIF(btrim(v_tenant.timezone), ''), 'UTC'))
    AT TIME ZONE COALESCE(NULLIF(btrim(v_tenant.timezone), ''), 'UTC');

  SELECT count(*)::integer INTO v_monthly_orders
  FROM public.orders o
  WHERE o.tenant_id = p_tenant_id
    AND o.created_at >= v_month_start;

  SELECT count(*)::integer INTO v_active_members
  FROM public.tenant_members tm
  WHERE tm.tenant_id = p_tenant_id
    AND tm.is_active = true;

  SELECT count(*)::integer INTO v_pending_invites
  FROM public.tenant_invitations ti
  WHERE ti.tenant_id = p_tenant_id
    AND ti.status = 'pending'
    AND ti.expires_at > now();

  v_storage_bytes := private.get_tenant_storage_bytes(p_tenant_id);

  IF v_role = 'owner' THEN
    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'id', bi.id,
          'plan_code', bi.plan_code,
          'billing_cycle', bi.billing_cycle,
          'provider', bi.provider,
          'currency', bi.currency,
          'amount', bi.amount,
          'status', bi.status,
          'period_start', bi.period_start,
          'period_end', bi.period_end,
          'paid_at', bi.paid_at,
          'created_at', bi.created_at
        )
        ORDER BY bi.created_at DESC
      ),
      '[]'::jsonb
    )
    INTO v_invoices
    FROM (
      SELECT *
      FROM public.billing_invoices
      WHERE tenant_id = p_tenant_id
      ORDER BY created_at DESC
      LIMIT 25
    ) bi;
  END IF;

  RETURN jsonb_build_object(
    'tenant_id', p_tenant_id,
    'caller_role', v_role,
    'is_active_subscription', v_is_active,
    'effective_status', v_effective_status,
    'days_remaining', v_days_remaining,
    'subscription', jsonb_build_object(
      'plan_code', COALESCE(v_sub.plan_code, 'pro'),
      'status', COALESCE(v_sub.status, 'expired'),
      'billing_cycle', COALESCE(v_sub.billing_cycle, 'none'),
      'provider', COALESCE(v_sub.provider, 'none'),
      'has_license_key', (v_sub.gumroad_license_key IS NOT NULL AND btrim(v_sub.gumroad_license_key) <> ''),
      'trial_ends_at', v_sub.trial_ends_at,
      'current_period_start', v_sub.current_period_start,
      'current_period_end', v_sub.current_period_end,
      'grace_ends_at', COALESCE(v_grace_until, v_sub.grace_ends_at)
    ),
    'plan', jsonb_build_object(
      'code', COALESCE(v_plan.code, 'pro'),
      'name_id', COALESCE(v_plan.name_id, 'MendTrack Pro'),
      'name_en', COALESCE(v_plan.name_en, 'MendTrack Pro'),
      'price_usd_monthly', COALESCE(v_plan.price_usd_monthly, 9),
      'price_usd_yearly', COALESCE(v_plan.price_usd_yearly, 90),
      'price_idr_monthly', COALESCE(v_plan.price_idr_monthly, 145000),
      'price_idr_yearly', COALESCE(v_plan.price_idr_yearly, 1450000),
      'max_orders_per_month', v_plan.max_orders_per_month,
      'max_team_members', COALESCE(v_plan.max_team_members, 10),
      'max_storage_bytes', COALESCE(v_plan.max_storage_bytes, 5368709120)
    ),
    'usage', jsonb_build_object(
      'monthly_orders', v_monthly_orders,
      'active_members', v_active_members,
      'pending_invites', v_pending_invites,
      'total_seats_used', v_active_members + v_pending_invites,
      'storage_bytes', v_storage_bytes
    ),
    'invoices', v_invoices
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_tenant_billing_summary(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_tenant_billing_summary(uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.check_tenant_storage_quota(
  p_tenant_id uuid,
  p_incoming_bytes bigint DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_used bigint := 0;
  v_max bigint := 5368709120;
  v_incoming bigint := GREATEST(0, COALESCE(p_incoming_bytes, 0));
  v_active boolean := false;
BEGIN
  IF p_tenant_id IS NULL OR NOT private.has_tenant_role(p_tenant_id, ARRAY['owner', 'admin']) THEN
    RAISE EXCEPTION 'Akses ditolak.';
  END IF;

  v_active := private.tenant_has_active_subscription(p_tenant_id);
  v_used := private.get_tenant_storage_bytes(p_tenant_id);

  SELECT COALESCE(p.max_storage_bytes, 5368709120)
  INTO v_max
  FROM public.tenant_subscriptions ts
  JOIN public.plans p ON p.code = ts.plan_code
  WHERE ts.tenant_id = p_tenant_id;

  RETURN jsonb_build_object(
    'allowed', (v_active AND (v_used + v_incoming) <= COALESCE(v_max, 5368709120)),
    'reason', CASE
      WHEN NOT v_active THEN 'SUBSCRIPTION_EXPIRED'
      WHEN (v_used + v_incoming) > COALESCE(v_max, 5368709120) THEN 'PLAN_LIMIT_STORAGE_BYTES'
      ELSE 'OK'
    END,
    'used_bytes', v_used,
    'max_bytes', COALESCE(v_max, 5368709120),
    'incoming_bytes', v_incoming
  );
END;
$$;

REVOKE ALL ON FUNCTION public.check_tenant_storage_quota(uuid, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.check_tenant_storage_quota(uuid, bigint) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_my_memberships_with_plan_status()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid;
  v_confirmed timestamptz;
  v_rows jsonb := '[]'::jsonb;
BEGIN
  v_user_id := (SELECT auth.uid());
  IF v_user_id IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT u.email_confirmed_at INTO v_confirmed FROM auth.users u WHERE u.id = v_user_id;
  IF v_confirmed IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'tenant_id', t.id,
        'tenant_name', t.name,
        'tenant_slug', t.slug,
        'role', tm.role,
        'is_tenant_active', t.is_active,
        'is_subscription_active', private.tenant_has_active_subscription(t.id),
        'paused_by_subscription', (tm.role <> 'owner' AND t.is_active = true AND NOT private.tenant_has_active_subscription(t.id))
      )
      ORDER BY tm.created_at ASC
    ),
    '[]'::jsonb
  )
  INTO v_rows
  FROM public.tenant_members tm
  JOIN public.tenants t ON t.id = tm.tenant_id
  WHERE tm.user_id = v_user_id
    AND tm.is_active = true;

  RETURN v_rows;
END;
$$;

REVOKE ALL ON FUNCTION public.get_my_memberships_with_plan_status() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_memberships_with_plan_status() TO authenticated, service_role;

COMMIT;
