-- MendTrack Stage 8B: Embeddable After-Sales Portal (B2B2C Brand Raw Denim)
-- Target project : mendtrack_dev (ncobbhceczfpxosgszwz)
-- DO NOT RUN on legacy production project mendtrack (zurtrvuyigwtmyfvrelb).
--
-- Purely additive & idempotent (zero DROP/DELETE):
--   1. Per-tenant embed configuration columns on public.tenants (Owner-only UPDATE via existing RLS).
--   2. B2B2C intake metadata columns + partial index on public.quote_requests.
--   3. Update public.approve_quote_to_order (exact 4-arg signature, service_role only, SET search_path = '')
--      to propagate claim_type = 'warranty_claim' into orders.is_warranty = true and include
--      partner brand / invoice reference context in orders.notes.

BEGIN;

-- 1. Per-tenant Embed Portal configuration on public.tenants
ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS embed_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS embed_allow_all_https boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS embed_allowed_domains text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS embed_default_mode text NOT NULL DEFAULT 'both',
  ADD COLUMN IF NOT EXISTS embed_default_theme text NOT NULL DEFAULT 'auto',
  ADD COLUMN IF NOT EXISTS embed_default_locale text NULL;

UPDATE public.tenants
SET embed_allowed_domains = '{}'::text[]
WHERE embed_allowed_domains IS NULL;

UPDATE public.tenants
SET embed_default_mode = 'both'
WHERE embed_default_mode IS NULL OR embed_default_mode NOT IN ('both', 'intake', 'track');

UPDATE public.tenants
SET embed_default_theme = 'auto'
WHERE embed_default_theme IS NULL OR embed_default_theme NOT IN ('auto', 'light', 'dark');

UPDATE public.tenants
SET embed_default_locale = NULL
WHERE embed_default_locale IS NOT NULL AND embed_default_locale NOT IN ('id', 'en');

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tenants_embed_allowed_domains_limit'
      AND conrelid = 'public.tenants'::regclass
  ) THEN
    ALTER TABLE public.tenants
      ADD CONSTRAINT tenants_embed_allowed_domains_limit
      CHECK (cardinality(embed_allowed_domains) <= 20);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tenants_embed_default_mode_check'
      AND conrelid = 'public.tenants'::regclass
  ) THEN
    ALTER TABLE public.tenants
      ADD CONSTRAINT tenants_embed_default_mode_check
      CHECK (embed_default_mode IN ('both', 'intake', 'track'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tenants_embed_default_theme_check'
      AND conrelid = 'public.tenants'::regclass
  ) THEN
    ALTER TABLE public.tenants
      ADD CONSTRAINT tenants_embed_default_theme_check
      CHECK (embed_default_theme IN ('auto', 'light', 'dark'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tenants_embed_default_locale_check'
      AND conrelid = 'public.tenants'::regclass
  ) THEN
    ALTER TABLE public.tenants
      ADD CONSTRAINT tenants_embed_default_locale_check
      CHECK (embed_default_locale IS NULL OR embed_default_locale IN ('id', 'en'));
  END IF;
END;
$$;

COMMENT ON COLUMN public.tenants.embed_enabled IS
  'Mengaktifkan portal iframe embed B2B2C pada rute /embed/:slug untuk workshop ini.';
COMMENT ON COLUMN public.tenants.embed_allow_all_https IS
  'Opsi eksplisit mengizinkan seluruh domain HTTPS memuat iframe embed (default false / fail-closed).';
COMMENT ON COLUMN public.tenants.embed_allowed_domains IS
  'Daftar origin domain partner yang diizinkan pada header CSP frame-ancestors (maksimal 20 origin).';
COMMENT ON COLUMN public.tenants.embed_default_mode IS
  'Mode default widget embed: both, intake, atau track.';
COMMENT ON COLUMN public.tenants.embed_default_theme IS
  'Tema default widget embed: auto, light, atau dark.';
COMMENT ON COLUMN public.tenants.embed_default_locale IS
  'Bahasa default opsional widget embed (id/en; NULL mengikuti tenants.locale).';

-- 2. B2B2C intake metadata on public.quote_requests
ALTER TABLE public.quote_requests
  ADD COLUMN IF NOT EXISTS intake_source text NOT NULL DEFAULT 'portal',
  ADD COLUMN IF NOT EXISTS claim_type text NOT NULL DEFAULT 'repair',
  ADD COLUMN IF NOT EXISTS partner_brand_name text NULL,
  ADD COLUMN IF NOT EXISTS partner_order_ref text NULL;

UPDATE public.quote_requests
SET intake_source = 'portal'
WHERE intake_source IS NULL OR intake_source NOT IN ('portal', 'embed');

UPDATE public.quote_requests
SET claim_type = 'repair'
WHERE claim_type IS NULL OR claim_type NOT IN ('repair', 'warranty_claim');

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'quote_requests_intake_source_check'
      AND conrelid = 'public.quote_requests'::regclass
  ) THEN
    ALTER TABLE public.quote_requests
      ADD CONSTRAINT quote_requests_intake_source_check
      CHECK (intake_source IN ('portal', 'embed'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'quote_requests_claim_type_check'
      AND conrelid = 'public.quote_requests'::regclass
  ) THEN
    ALTER TABLE public.quote_requests
      ADD CONSTRAINT quote_requests_claim_type_check
      CHECK (claim_type IN ('repair', 'warranty_claim'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'quote_requests_partner_brand_len'
      AND conrelid = 'public.quote_requests'::regclass
  ) THEN
    ALTER TABLE public.quote_requests
      ADD CONSTRAINT quote_requests_partner_brand_len
      CHECK (partner_brand_name IS NULL OR length(btrim(partner_brand_name)) <= 100);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'quote_requests_partner_order_ref_len'
      AND conrelid = 'public.quote_requests'::regclass
  ) THEN
    ALTER TABLE public.quote_requests
      ADD CONSTRAINT quote_requests_partner_order_ref_len
      CHECK (partner_order_ref IS NULL OR length(btrim(partner_order_ref)) <= 80);
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_quote_requests_tenant_claim_type
  ON public.quote_requests (tenant_id, claim_type, created_at DESC)
  WHERE claim_type = 'warranty_claim' OR intake_source = 'embed';

COMMENT ON COLUMN public.quote_requests.intake_source IS
  'Sumber pengajuan estimasi: portal (/t/:slug) atau embed (/embed/:slug).';
COMMENT ON COLUMN public.quote_requests.claim_type IS
  'Tipe permintaan: repair (reparasi reguler) atau warranty_claim (klaim garansi brand).';
COMMENT ON COLUMN public.quote_requests.partner_brand_name IS
  'Nama brand / toko mitra opsional yang mengajukan klaim after-sales.';
COMMENT ON COLUMN public.quote_requests.partner_order_ref IS
  'Nomor order / invoice pembelian brand opsional untuk verifikasi klaim garansi.';

-- 3. Update public.approve_quote_to_order (exact 4-arg signature, service_role only)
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
  v_is_warranty boolean := false;
  v_estimated_date date;
  v_pin_summary text;
  v_composed_notes text;
  v_notes_parts text[] := ARRAY[]::text[];
  v_brand_clean text;
  v_ref_clean text;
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
  v_is_warranty := (COALESCE(v_quote.claim_type, 'repair') = 'warranty_claim');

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

  v_brand_clean := NULLIF(btrim(COALESCE(v_quote.partner_brand_name, '')), '');
  v_ref_clean := NULLIF(btrim(COALESCE(v_quote.partner_order_ref, '')), '');

  IF v_is_warranty THEN
    v_notes_parts := array_append(v_notes_parts, '[Klaim Garansi Brand]');
  ELSIF COALESCE(v_quote.intake_source, 'portal') = 'embed' THEN
    v_notes_parts := array_append(v_notes_parts, '[Portal Embed]');
  END IF;

  IF v_brand_clean IS NOT NULL THEN
    v_notes_parts := array_append(v_notes_parts, 'Brand: ' || v_brand_clean);
  END IF;
  IF v_ref_clean IS NOT NULL THEN
    v_notes_parts := array_append(v_notes_parts, 'Ref Order: ' || v_ref_clean);
  END IF;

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
    status, estimated_done_date, notes, paid_amount, payment_status, order_type, source_quote_id,
    is_warranty
  )
  VALUES (
    v_order_id, p_tenant_id, v_ticket_code, v_customer_id, btrim(v_quote.customer_name),
    btrim(v_quote.customer_phone), v_effective_email, v_initial_status, v_estimated_date,
    NULLIF(btrim(v_composed_notes), ''), 0,
    CASE WHEN v_is_warranty AND COALESCE(v_quote.quoted_total, 0) = 0 THEN 'paid' ELSE 'unpaid' END,
    v_quote.order_type, v_quote.id, v_is_warranty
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
    CASE
      WHEN v_is_warranty THEN 'Order klaim garansi dibuat otomatis dari persetujuan quote ' || v_quote.quote_code
      ELSE 'Order dibuat otomatis dari persetujuan quote ' || v_quote.quote_code
    END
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

REVOKE ALL ON FUNCTION public.approve_quote_to_order(uuid, text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.approve_quote_to_order(uuid, text, uuid, text) TO service_role;

COMMIT;
