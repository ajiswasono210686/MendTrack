-- MendTrack: Starter Measurement Templates & Workflow (BRKH DENIM baseline) + Locale Sync
-- Target project : mendtrack_dev (ncobbhceczfpxosgszwz)
--
-- Summary:
--   1. Updates private.seed_default_workstations(uuid, text) to seed the universal tailoring
--      workflow: Prep, Pola & Potong, Jahit, QC (ID) / Prep, Pattern & Cutting, Sewing, QC (EN).
--   2. Updates public.create_tenant_workspace (exact 11-arg signature preserved) to seed the
--      expanded Trousers/Celana measurement template (9 fields including Front/Back rise, Knee,
--      Outseam, Inseam) plus Jacket/Jaket, Skirt/Rok, and Other/Lainnya in the chosen locale.
--   3. Adds private.sync_tenant_starter_locale_internal(uuid, text) and owner-only RPC
--      public.sync_tenant_starter_locale(uuid, text) so changing workshop language in Store
--      Settings automatically translates starter templates and workflow steps between ID and EN
--      without overwriting custom user-defined templates, fields, or workstations.

BEGIN;

-- 1. Update starter workstation seeder (idempotent per tenant).
CREATE OR REPLACE FUNCTION private.seed_default_workstations(p_tenant_id uuid, p_locale text DEFAULT 'id')
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_tenant_id IS NULL THEN
    RETURN;
  END IF;

  IF lower(COALESCE(p_locale, 'id')) = 'en' THEN
    INSERT INTO public.workstations (tenant_id, name, sort_order, is_active)
    VALUES
      (p_tenant_id, 'Prep', 1, true),
      (p_tenant_id, 'Pattern & Cutting', 2, true),
      (p_tenant_id, 'Sewing', 3, true),
      (p_tenant_id, 'QC', 4, true)
    ON CONFLICT (tenant_id, name) DO NOTHING;
  ELSE
    INSERT INTO public.workstations (tenant_id, name, sort_order, is_active)
    VALUES
      (p_tenant_id, 'Prep', 1, true),
      (p_tenant_id, 'Pola & Potong', 2, true),
      (p_tenant_id, 'Jahit', 3, true),
      (p_tenant_id, 'QC', 4, true)
    ON CONFLICT (tenant_id, name) DO NOTHING;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION private.seed_default_workstations(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.seed_default_workstations(uuid, text) TO service_role;

-- 2. Internal helper to translate starter measurement templates, fields, and workstations
--    between Indonesian ('id') and English ('en') safely without touching custom items.
CREATE OR REPLACE FUNCTION private.sync_tenant_starter_locale_internal(
  p_tenant_id uuid,
  p_locale text DEFAULT 'id'
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_locale text;
  v_tpl RECORD;
  v_ws RECORD;
BEGIN
  IF p_tenant_id IS NULL THEN
    RETURN;
  END IF;

  v_locale := lower(btrim(COALESCE(p_locale, 'id')));
  IF v_locale NOT IN ('id', 'en') THEN
    RAISE EXCEPTION 'Bahasa tidak didukung (%). Pilih id atau en.', v_locale;
  END IF;

  -- Translate starter measurement template names & descriptions safely (skip if target already exists).
  FOR v_tpl IN
    SELECT *
    FROM (
      VALUES
        ('Celana', 'Template ukuran celana', 'Trousers', 'Trouser measurement template', 'Trouser and denim measurement template'),
        ('Jaket', 'Template ukuran jaket', 'Jacket', 'Jacket measurement template', 'Jacket measurement template'),
        ('Rok', 'Template ukuran rok', 'Skirt', 'Skirt measurement template', 'Skirt measurement template'),
        ('Lainnya', 'Template fleksibel; komponen dapat ditambahkan sendiri', 'Other', 'Flexible template; add custom measurement fields as needed', 'Flexible template; add custom measurement fields as needed')
    ) AS m(id_type, id_desc, en_type, en_desc, en_desc_legacy)
  LOOP
    IF v_locale = 'en' THEN
      UPDATE public.measurement_templates t
      SET garment_type = v_tpl.en_type,
          description = CASE
            WHEN lower(btrim(COALESCE(t.description, ''))) IN (
              '', lower(v_tpl.id_desc), lower(v_tpl.en_desc), lower(v_tpl.en_desc_legacy)
            ) THEN v_tpl.en_desc
            ELSE t.description
          END,
          updated_at = now()
      WHERE t.tenant_id = p_tenant_id
        AND lower(btrim(t.garment_type)) = lower(v_tpl.id_type)
        AND NOT EXISTS (
          SELECT 1
          FROM public.measurement_templates other
          WHERE other.tenant_id = p_tenant_id
            AND other.id <> t.id
            AND lower(btrim(other.garment_type)) = lower(v_tpl.en_type)
        );
    ELSE
      UPDATE public.measurement_templates t
      SET garment_type = v_tpl.id_type,
          description = CASE
            WHEN lower(btrim(COALESCE(t.description, ''))) IN (
              '', lower(v_tpl.id_desc), lower(v_tpl.en_desc), lower(v_tpl.en_desc_legacy)
            ) THEN v_tpl.id_desc
            ELSE t.description
          END,
          updated_at = now()
      WHERE t.tenant_id = p_tenant_id
        AND lower(btrim(t.garment_type)) = lower(v_tpl.en_type)
        AND NOT EXISTS (
          SELECT 1
          FROM public.measurement_templates other
          WHERE other.tenant_id = p_tenant_id
            AND other.id <> t.id
            AND lower(btrim(other.garment_type)) = lower(v_tpl.id_type)
        );
    END IF;
  END LOOP;

  -- Translate starter measurement template field labels matched by canonical field_key
  -- and known starter labels (preserves custom labels edited by the workshop).
  WITH field_map(field_key, id_label, en_label, aliases) AS (
    VALUES
      ('pesak_depan', 'Pesak depan', 'Front rise', ARRAY['pesak depan', 'front rise']),
      ('pesak_belakang', 'Pesak belakang', 'Back rise', ARRAY['pesak belakang', 'back rise']),
      ('waist_circumference', 'Lingkar pinggang', 'Waist', ARRAY['lingkar pinggang', 'waist']),
      ('hip_circumference', 'Lingkar pinggul', 'Hip', ARRAY['lingkar pinggul', 'hip']),
      ('thigh_circumference', 'Lingkar paha', 'Thigh', ARRAY['lingkar paha', 'thigh']),
      ('lutut', 'Lutut', 'Knee', ARRAY['lutut', 'knee']),
      ('leg_opening', 'Bukaan kaki', 'Leg opening', ARRAY['bukaan kaki', 'leg opening']),
      ('trouser_length', 'Panjang celana/outseam', 'Trouser length / Outseam', ARRAY['panjang celana', 'panjang celana/outseam', 'trouser length', 'trouser length / outseam']),
      ('inseam', 'Inseam', 'Inseam', ARRAY['inseam']),
      ('shoulder_width', 'Lebar bahu', 'Shoulder width', ARRAY['lebar bahu', 'shoulder width']),
      ('chest_circumference', 'Lingkar dada', 'Chest', ARRAY['lingkar dada', 'chest']),
      ('body_length', 'Panjang badan', 'Body length', ARRAY['panjang badan', 'body length']),
      ('sleeve_length', 'Panjang lengan', 'Sleeve length', ARRAY['panjang lengan', 'sleeve length']),
      ('upper_arm_circumference', 'Lingkar lengan', 'Upper arm', ARRAY['lingkar lengan', 'upper arm']),
      ('bottom_circumference', 'Lingkar bawah', 'Hem width', ARRAY['lingkar bawah', 'hem width']),
      ('skirt_length', 'Panjang rok', 'Skirt length', ARRAY['panjang rok', 'skirt length']),
      ('bottom_width', 'Lebar bawah', 'Bottom width', ARRAY['lebar bawah', 'bottom width'])
  )
  UPDATE public.measurement_template_fields f
  SET field_label = CASE WHEN v_locale = 'en' THEN fm.en_label ELSE fm.id_label END
  FROM field_map fm
  WHERE f.tenant_id = p_tenant_id
    AND f.field_key = fm.field_key
    AND lower(btrim(f.field_label)) = ANY(fm.aliases)
    AND f.field_label IS DISTINCT FROM (CASE WHEN v_locale = 'en' THEN fm.en_label ELSE fm.id_label END);

  -- Translate starter workflow (sub-task) names safely without creating duplicates.
  FOR v_ws IN
    SELECT *
    FROM (
      VALUES
        ('Pola & Potong', 'Pattern & Cutting'),
        ('Jahit', 'Sewing'),
        ('Prep / Cuci', 'Prep / Wash')
    ) AS wm(id_name, en_name)
  LOOP
    IF v_locale = 'en' THEN
      UPDATE public.workstations w
      SET name = v_ws.en_name,
          updated_at = now()
      WHERE w.tenant_id = p_tenant_id
        AND lower(btrim(w.name)) = lower(v_ws.id_name)
        AND NOT EXISTS (
          SELECT 1
          FROM public.workstations other
          WHERE other.tenant_id = p_tenant_id
            AND other.id <> w.id
            AND lower(btrim(other.name)) = lower(v_ws.en_name)
        );
    ELSE
      UPDATE public.workstations w
      SET name = v_ws.id_name,
          updated_at = now()
      WHERE w.tenant_id = p_tenant_id
        AND lower(btrim(w.name)) = lower(v_ws.en_name)
        AND NOT EXISTS (
          SELECT 1
          FROM public.workstations other
          WHERE other.tenant_id = p_tenant_id
            AND other.id <> w.id
            AND lower(btrim(other.name)) = lower(v_ws.id_name)
        );
    END IF;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION private.sync_tenant_starter_locale_internal(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.sync_tenant_starter_locale_internal(uuid, text) TO service_role;

-- 3. Owner-callable RPC invoked when workshop language changes in Store Settings.
CREATE OR REPLACE FUNCTION public.sync_tenant_starter_locale(
  p_tenant_id uuid,
  p_locale text DEFAULT 'id'
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_tenant_id IS NULL OR NOT private.has_tenant_role(p_tenant_id, ARRAY['owner']) THEN
    RAISE EXCEPTION 'Akses ditolak. Hanya Owner yang dapat menyinkronkan bahasa template.';
  END IF;

  PERFORM private.sync_tenant_starter_locale_internal(p_tenant_id, p_locale);
END;
$$;

REVOKE ALL ON FUNCTION public.sync_tenant_starter_locale(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_tenant_starter_locale(uuid, text) TO authenticated, service_role;

-- 4. Update `create_tenant_workspace` (exact 11-arg signature preserved)
--    Seeds starter measurement templates (BRKH DENIM baseline) and starter workflow steps
--    in the workshop's chosen locale ('id' or 'en').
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
      (v_tenant.id, 'Trousers', 'Trouser measurement template'),
      (v_tenant.id, 'Jacket', 'Jacket measurement template'),
      (v_tenant.id, 'Skirt', 'Skirt measurement template'),
      (v_tenant.id, 'Other', 'Flexible template; add custom measurement fields as needed')
    ON CONFLICT (tenant_id, garment_type) DO NOTHING;

    WITH seed_fields(field_key, field_label, is_required, sort_order) AS (
      VALUES
        ('pesak_depan', 'Front rise', false, 1),
        ('pesak_belakang', 'Back rise', false, 2),
        ('waist_circumference', 'Waist', true, 3),
        ('hip_circumference', 'Hip', true, 4),
        ('thigh_circumference', 'Thigh', true, 5),
        ('lutut', 'Knee', false, 6),
        ('leg_opening', 'Leg opening', true, 7),
        ('trouser_length', 'Trouser length / Outseam', true, 8),
        ('inseam', 'Inseam', false, 9)
    )
    INSERT INTO public.measurement_template_fields (
      tenant_id, template_id, field_key, field_label, unit, is_required, sort_order
    )
    SELECT v_tenant.id, t.id, sf.field_key, sf.field_label, 'cm', sf.is_required, sf.sort_order
    FROM public.measurement_templates t
    CROSS JOIN seed_fields sf
    WHERE t.tenant_id = v_tenant.id AND t.garment_type = 'Trousers'
    ON CONFLICT (template_id, field_key) DO NOTHING;

    WITH seed_fields(field_key, field_label, is_required, sort_order) AS (
      VALUES
        ('shoulder_width', 'Shoulder width', true, 1),
        ('chest_circumference', 'Chest', true, 2),
        ('body_length', 'Body length', true, 3),
        ('sleeve_length', 'Sleeve length', true, 4),
        ('upper_arm_circumference', 'Upper arm', true, 5),
        ('bottom_circumference', 'Hem width', true, 6)
    )
    INSERT INTO public.measurement_template_fields (
      tenant_id, template_id, field_key, field_label, unit, is_required, sort_order
    )
    SELECT v_tenant.id, t.id, sf.field_key, sf.field_label, 'cm', sf.is_required, sf.sort_order
    FROM public.measurement_templates t
    CROSS JOIN seed_fields sf
    WHERE t.tenant_id = v_tenant.id AND t.garment_type = 'Jacket'
    ON CONFLICT (template_id, field_key) DO NOTHING;

    WITH seed_fields(field_key, field_label, is_required, sort_order) AS (
      VALUES
        ('waist_circumference', 'Waist', true, 1),
        ('hip_circumference', 'Hip', true, 2),
        ('skirt_length', 'Skirt length', true, 3),
        ('bottom_width', 'Bottom width', true, 4)
    )
    INSERT INTO public.measurement_template_fields (
      tenant_id, template_id, field_key, field_label, unit, is_required, sort_order
    )
    SELECT v_tenant.id, t.id, sf.field_key, sf.field_label, 'cm', sf.is_required, sf.sort_order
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

    WITH seed_fields(field_key, field_label, is_required, sort_order) AS (
      VALUES
        ('pesak_depan', 'Pesak depan', false, 1),
        ('pesak_belakang', 'Pesak belakang', false, 2),
        ('waist_circumference', 'Lingkar pinggang', true, 3),
        ('hip_circumference', 'Lingkar pinggul', true, 4),
        ('thigh_circumference', 'Lingkar paha', true, 5),
        ('lutut', 'Lutut', false, 6),
        ('leg_opening', 'Bukaan kaki', true, 7),
        ('trouser_length', 'Panjang celana/outseam', true, 8),
        ('inseam', 'Inseam', false, 9)
    )
    INSERT INTO public.measurement_template_fields (
      tenant_id, template_id, field_key, field_label, unit, is_required, sort_order
    )
    SELECT v_tenant.id, t.id, sf.field_key, sf.field_label, 'cm', sf.is_required, sf.sort_order
    FROM public.measurement_templates t
    CROSS JOIN seed_fields sf
    WHERE t.tenant_id = v_tenant.id AND t.garment_type = 'Celana'
    ON CONFLICT (template_id, field_key) DO NOTHING;

    WITH seed_fields(field_key, field_label, is_required, sort_order) AS (
      VALUES
        ('shoulder_width', 'Lebar bahu', true, 1),
        ('chest_circumference', 'Lingkar dada', true, 2),
        ('body_length', 'Panjang badan', true, 3),
        ('sleeve_length', 'Panjang lengan', true, 4),
        ('upper_arm_circumference', 'Lingkar lengan', true, 5),
        ('bottom_circumference', 'Lingkar bawah', true, 6)
    )
    INSERT INTO public.measurement_template_fields (
      tenant_id, template_id, field_key, field_label, unit, is_required, sort_order
    )
    SELECT v_tenant.id, t.id, sf.field_key, sf.field_label, 'cm', sf.is_required, sf.sort_order
    FROM public.measurement_templates t
    CROSS JOIN seed_fields sf
    WHERE t.tenant_id = v_tenant.id AND t.garment_type = 'Jaket'
    ON CONFLICT (template_id, field_key) DO NOTHING;

    WITH seed_fields(field_key, field_label, is_required, sort_order) AS (
      VALUES
        ('waist_circumference', 'Lingkar pinggang', true, 1),
        ('hip_circumference', 'Lingkar pinggul', true, 2),
        ('skirt_length', 'Panjang rok', true, 3),
        ('bottom_width', 'Lebar bawah', true, 4)
    )
    INSERT INTO public.measurement_template_fields (
      tenant_id, template_id, field_key, field_label, unit, is_required, sort_order
    )
    SELECT v_tenant.id, t.id, sf.field_key, sf.field_label, 'cm', sf.is_required, sf.sort_order
    FROM public.measurement_templates t
    CROSS JOIN seed_fields sf
    WHERE t.tenant_id = v_tenant.id AND t.garment_type = 'Rok'
    ON CONFLICT (template_id, field_key) DO NOTHING;
  END IF;

  PERFORM private.seed_default_workstations(v_tenant.id, v_locale);

  RETURN v_tenant;
END;
$$;

REVOKE ALL ON FUNCTION public.create_tenant_workspace(
  text, text, text, text, text, text, integer, text, text, text, text
) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.create_tenant_workspace(
  text, text, text, text, text, text, integer, text, text, text, text
) TO authenticated, service_role;

-- 5. Sync starter templates & workflow labels for existing English-locale workshops (e.g. BRKH DENIM).
DO $$
DECLARE
  v_t RECORD;
BEGIN
  FOR v_t IN
    SELECT id, locale
    FROM public.tenants
    WHERE lower(COALESCE(locale, 'id')) = 'en'
  LOOP
    PERFORM private.sync_tenant_starter_locale_internal(v_t.id, 'en');
  END LOOP;
END;
$$;

COMMIT;
