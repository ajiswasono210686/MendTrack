-- BRKH Denim Online Shop: Products catalog, Shop orders, QRIS & Bank Transfer settings, and Cashbook integration.

-- 1. Extend public.tenants with shop payment configuration
ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS shop_qris_image_url text,
  ADD COLUMN IF NOT EXISTS shop_bank_accounts jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS shop_payment_note text;

-- 2. Allow 'shop_order' source_type in public.cash_transactions
ALTER TABLE public.cash_transactions
  DROP CONSTRAINT IF EXISTS cash_transactions_source_type_check;
ALTER TABLE public.cash_transactions
  ADD CONSTRAINT cash_transactions_source_type_check
  CHECK (source_type IN ('manual', 'order_payment', 'shop_order'));

-- 3. Shop products table
CREATE TABLE IF NOT EXISTS public.shop_products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  slug text NOT NULL,
  name text NOT NULL,
  category text NOT NULL DEFAULT 'raw_denim',
  stock_status text NOT NULL DEFAULT 'ready',
  price numeric(14, 2) NOT NULL DEFAULT 0,
  description text NOT NULL DEFAULT '',
  specs jsonb NOT NULL DEFAULT '{}'::jsonb,
  sizes jsonb NOT NULL DEFAULT '[]'::jsonb,
  allow_hemming boolean NOT NULL DEFAULT false,
  size_chart text NOT NULL DEFAULT '',
  images jsonb NOT NULL DEFAULT '[]'::jsonb,
  external_links jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_visible boolean NOT NULL DEFAULT true,
  is_featured boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shop_products_tenant_slug_unique UNIQUE (tenant_id, slug),
  CONSTRAINT shop_products_category_check CHECK (category IN ('raw_denim', 'reworked', 'custom', 'jacket', 'accessories')),
  CONSTRAINT shop_products_stock_status_check CHECK (stock_status IN ('ready', 'preorder', 'sold_out')),
  CONSTRAINT shop_products_price_check CHECK (price >= 0)
);

CREATE INDEX IF NOT EXISTS idx_shop_products_tenant_catalog
  ON public.shop_products (tenant_id, is_visible, is_featured DESC, sort_order ASC, created_at DESC);

ALTER TABLE public.shop_products ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS shop_products_admin_select ON public.shop_products;
CREATE POLICY shop_products_admin_select
  ON public.shop_products
  FOR SELECT
  TO authenticated
  USING (private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']));

DROP POLICY IF EXISTS shop_products_admin_insert ON public.shop_products;
CREATE POLICY shop_products_admin_insert
  ON public.shop_products
  FOR INSERT
  TO authenticated
  WITH CHECK (private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']));

DROP POLICY IF EXISTS shop_products_admin_update ON public.shop_products;
CREATE POLICY shop_products_admin_update
  ON public.shop_products
  FOR UPDATE
  TO authenticated
  USING (private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']))
  WITH CHECK (private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']));

DROP POLICY IF EXISTS shop_products_admin_delete ON public.shop_products;
CREATE POLICY shop_products_admin_delete
  ON public.shop_products
  FOR DELETE
  TO authenticated
  USING (private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']));

REVOKE ALL ON TABLE public.shop_products FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.shop_products TO authenticated;
GRANT ALL ON TABLE public.shop_products TO service_role;

-- 4. Shop orders table
CREATE TABLE IF NOT EXISTS public.shop_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  order_code text NOT NULL,
  customer_name text NOT NULL,
  customer_phone text NOT NULL,
  delivery_method text NOT NULL DEFAULT 'shipping',
  shipping_address text NOT NULL DEFAULT '',
  payment_method text NOT NULL DEFAULT 'qris',
  payment_status text NOT NULL DEFAULT 'unpaid',
  status text NOT NULL DEFAULT 'pending_payment',
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  subtotal numeric(14, 2) NOT NULL DEFAULT 0,
  shipping_cost numeric(14, 2) NOT NULL DEFAULT 0,
  total_amount numeric(14, 2) NOT NULL DEFAULT 0,
  outbound_courier text,
  outbound_tracking text,
  customer_notes text NOT NULL DEFAULT '',
  cash_transaction_id uuid REFERENCES public.cash_transactions(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shop_orders_tenant_code_unique UNIQUE (tenant_id, order_code),
  CONSTRAINT shop_orders_delivery_check CHECK (delivery_method IN ('pickup', 'shipping')),
  CONSTRAINT shop_orders_payment_method_check CHECK (payment_method IN ('qris', 'transfer')),
  CONSTRAINT shop_orders_payment_status_check CHECK (payment_status IN ('unpaid', 'paid')),
  CONSTRAINT shop_orders_status_check CHECK (status IN ('pending_payment', 'processing', 'shipped', 'completed', 'cancelled')),
  CONSTRAINT shop_orders_amounts_check CHECK (subtotal >= 0 AND shipping_cost >= 0 AND total_amount >= 0)
);

CREATE INDEX IF NOT EXISTS idx_shop_orders_tenant_status
  ON public.shop_orders (tenant_id, status, created_at DESC);

ALTER TABLE public.shop_orders ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS shop_orders_admin_select ON public.shop_orders;
CREATE POLICY shop_orders_admin_select
  ON public.shop_orders
  FOR SELECT
  TO authenticated
  USING (private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']));

DROP POLICY IF EXISTS shop_orders_admin_insert ON public.shop_orders;
CREATE POLICY shop_orders_admin_insert
  ON public.shop_orders
  FOR INSERT
  TO authenticated
  WITH CHECK (private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']));

DROP POLICY IF EXISTS shop_orders_admin_update ON public.shop_orders;
CREATE POLICY shop_orders_admin_update
  ON public.shop_orders
  FOR UPDATE
  TO authenticated
  USING (private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']))
  WITH CHECK (private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']));

DROP POLICY IF EXISTS shop_orders_admin_delete ON public.shop_orders;
CREATE POLICY shop_orders_admin_delete
  ON public.shop_orders
  FOR DELETE
  TO authenticated
  USING (private.has_tenant_role(tenant_id, ARRAY['owner']));

REVOKE ALL ON TABLE public.shop_orders FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.shop_orders TO authenticated;
GRANT ALL ON TABLE public.shop_orders TO service_role;

-- 5. Update public.get_public_workshop_site to also return featured shop products
CREATE OR REPLACE FUNCTION public.get_public_workshop_site(p_slug text DEFAULT 'brkh-denim')
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant public.tenants%ROWTYPE;
  v_services jsonb;
  v_gallery jsonb;
  v_posts jsonb;
  v_products jsonb;
  v_product_count integer := 0;
BEGIN
  SELECT *
  INTO v_tenant
  FROM public.tenants
  WHERE slug = lower(trim(COALESCE(p_slug, 'brkh-denim')))
    AND is_active = true
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', false);
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', s.id,
        'name', s.name,
        'base_price', s.base_price,
        'estimated_minutes', s.estimated_minutes,
        'service_category', s.service_category
      )
      ORDER BY s.sort_order ASC, s.name ASC
    ),
    '[]'::jsonb
  )
  INTO v_services
  FROM public.services s
  WHERE s.tenant_id = v_tenant.id
    AND s.is_active = true;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', g.id,
        'title', g.title,
        'caption', g.caption,
        'category', g.category,
        'images', g.images,
        'created_at', g.created_at
      )
      ORDER BY g.sort_order ASC, g.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_gallery
  FROM (
    SELECT id, title, caption, category, images, sort_order, created_at
    FROM public.gallery_items
    WHERE tenant_id = v_tenant.id
      AND is_visible = true
    ORDER BY sort_order ASC, created_at DESC
    LIMIT 60
  ) g;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', b.id,
        'slug', b.slug,
        'title', b.title,
        'category', b.category,
        'excerpt', b.excerpt,
        'content', b.content,
        'cover_image_url', b.cover_image_url,
        'gallery_images', b.gallery_images,
        'published_at', COALESCE(b.published_at, b.created_at),
        'created_at', b.created_at
      )
      ORDER BY COALESCE(b.published_at, b.created_at) DESC, b.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_posts
  FROM (
    SELECT id, slug, title, category, excerpt, content, cover_image_url, gallery_images, published_at, created_at
    FROM public.blog_posts
    WHERE tenant_id = v_tenant.id
      AND is_published = true
    ORDER BY COALESCE(published_at, created_at) DESC, created_at DESC
    LIMIT 50
  ) b;

  SELECT count(*)
  INTO v_product_count
  FROM public.shop_products
  WHERE tenant_id = v_tenant.id
    AND is_visible = true;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', p.id,
        'slug', p.slug,
        'name', p.name,
        'category', p.category,
        'stock_status', p.stock_status,
        'price', p.price,
        'images', p.images,
        'specs', p.specs,
        'sizes', p.sizes,
        'is_featured', p.is_featured
      )
      ORDER BY p.is_featured DESC, p.sort_order ASC, p.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_products
  FROM (
    SELECT id, slug, name, category, stock_status, price, images, specs, sizes, is_featured, sort_order, created_at
    FROM public.shop_products
    WHERE tenant_id = v_tenant.id
      AND is_visible = true
    ORDER BY is_featured DESC, sort_order ASC, created_at DESC
    LIMIT 4
  ) p;

  RETURN jsonb_build_object(
    'found', true,
    'workshop', jsonb_build_object(
      'name', v_tenant.name,
      'slug', v_tenant.slug,
      'tagline', v_tenant.tagline,
      'address', v_tenant.address,
      'opening_hours', v_tenant.opening_hours,
      'admin_phone', v_tenant.admin_phone,
      'logo_data_url', v_tenant.logo_data_url,
      'hero_banner_url', v_tenant.hero_banner_url,
      'instagram_url', v_tenant.instagram_url,
      'tiktok_url', v_tenant.tiktok_url,
      'maps_url', v_tenant.maps_url,
      'maps_embed_url', v_tenant.maps_embed_url,
      'google_rating', v_tenant.google_rating,
      'google_review_count', v_tenant.google_review_count,
      'google_reviews', COALESCE(v_tenant.google_reviews, '[]'::jsonb),
      'currency', v_tenant.currency,
      'locale', v_tenant.locale
    ),
    'services', v_services,
    'gallery', v_gallery,
    'posts', v_posts,
    'featured_products', v_products,
    'shop_product_count', v_product_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_public_workshop_site(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_workshop_site(text) TO anon, authenticated;

-- 6. Public shop catalog RPC
CREATE OR REPLACE FUNCTION public.get_public_shop_catalog(p_slug text DEFAULT 'brkh-denim')
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant public.tenants%ROWTYPE;
  v_products jsonb;
BEGIN
  SELECT *
  INTO v_tenant
  FROM public.tenants
  WHERE slug = lower(trim(COALESCE(p_slug, 'brkh-denim')))
    AND is_active = true
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', false);
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', p.id,
        'slug', p.slug,
        'name', p.name,
        'category', p.category,
        'stock_status', p.stock_status,
        'price', p.price,
        'description', p.description,
        'specs', p.specs,
        'sizes', p.sizes,
        'allow_hemming', p.allow_hemming,
        'size_chart', p.size_chart,
        'images', p.images,
        'external_links', p.external_links,
        'is_featured', p.is_featured,
        'created_at', p.created_at
      )
      ORDER BY p.is_featured DESC, p.sort_order ASC, p.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_products
  FROM public.shop_products p
  WHERE p.tenant_id = v_tenant.id
    AND p.is_visible = true;

  RETURN jsonb_build_object(
    'found', true,
    'workshop', jsonb_build_object(
      'name', v_tenant.name,
      'slug', v_tenant.slug,
      'tagline', v_tenant.tagline,
      'address', v_tenant.address,
      'opening_hours', v_tenant.opening_hours,
      'admin_phone', v_tenant.admin_phone,
      'instagram_url', v_tenant.instagram_url,
      'tiktok_url', v_tenant.tiktok_url,
      'maps_url', v_tenant.maps_url,
      'currency', v_tenant.currency,
      'locale', v_tenant.locale,
      'shop_qris_image_url', v_tenant.shop_qris_image_url,
      'shop_bank_accounts', COALESCE(v_tenant.shop_bank_accounts, '[]'::jsonb),
      'shop_payment_note', v_tenant.shop_payment_note
    ),
    'products', v_products
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_public_shop_catalog(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_shop_catalog(text) TO anon, authenticated;

-- 7. Public single shop product RPC
CREATE OR REPLACE FUNCTION public.get_public_shop_product(p_slug text, p_workshop_slug text DEFAULT 'brkh-denim')
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant public.tenants%ROWTYPE;
  v_product public.shop_products%ROWTYPE;
  v_related jsonb;
BEGIN
  SELECT *
  INTO v_tenant
  FROM public.tenants
  WHERE slug = lower(trim(COALESCE(p_workshop_slug, 'brkh-denim')))
    AND is_active = true
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', false);
  END IF;

  SELECT *
  INTO v_product
  FROM public.shop_products
  WHERE tenant_id = v_tenant.id
    AND slug = lower(trim(COALESCE(p_slug, '')))
    AND is_visible = true
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'found', false,
      'workshop', jsonb_build_object(
        'name', v_tenant.name,
        'slug', v_tenant.slug,
        'tagline', v_tenant.tagline,
        'address', v_tenant.address,
        'opening_hours', v_tenant.opening_hours,
        'admin_phone', v_tenant.admin_phone,
        'instagram_url', v_tenant.instagram_url,
        'tiktok_url', v_tenant.tiktok_url,
        'maps_url', v_tenant.maps_url,
        'currency', v_tenant.currency,
        'shop_qris_image_url', v_tenant.shop_qris_image_url,
        'shop_bank_accounts', COALESCE(v_tenant.shop_bank_accounts, '[]'::jsonb),
        'shop_payment_note', v_tenant.shop_payment_note
      )
    );
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', r.id,
        'slug', r.slug,
        'name', r.name,
        'category', r.category,
        'stock_status', r.stock_status,
        'price', r.price,
        'images', r.images,
        'specs', r.specs
      )
      ORDER BY r.is_featured DESC, r.sort_order ASC, r.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_related
  FROM (
    SELECT id, slug, name, category, stock_status, price, images, specs, is_featured, sort_order, created_at
    FROM public.shop_products
    WHERE tenant_id = v_tenant.id
      AND is_visible = true
      AND id <> v_product.id
    ORDER BY (category = v_product.category) DESC, is_featured DESC, sort_order ASC, created_at DESC
    LIMIT 4
  ) r;

  RETURN jsonb_build_object(
    'found', true,
    'workshop', jsonb_build_object(
      'name', v_tenant.name,
      'slug', v_tenant.slug,
      'tagline', v_tenant.tagline,
      'address', v_tenant.address,
      'opening_hours', v_tenant.opening_hours,
      'admin_phone', v_tenant.admin_phone,
      'instagram_url', v_tenant.instagram_url,
      'tiktok_url', v_tenant.tiktok_url,
      'maps_url', v_tenant.maps_url,
      'currency', v_tenant.currency,
      'shop_qris_image_url', v_tenant.shop_qris_image_url,
      'shop_bank_accounts', COALESCE(v_tenant.shop_bank_accounts, '[]'::jsonb),
      'shop_payment_note', v_tenant.shop_payment_note
    ),
    'product', jsonb_build_object(
      'id', v_product.id,
      'slug', v_product.slug,
      'name', v_product.name,
      'category', v_product.category,
      'stock_status', v_product.stock_status,
      'price', v_product.price,
      'description', v_product.description,
      'specs', v_product.specs,
      'sizes', v_product.sizes,
      'allow_hemming', v_product.allow_hemming,
      'size_chart', v_product.size_chart,
      'images', v_product.images,
      'external_links', v_product.external_links,
      'is_featured', v_product.is_featured,
      'created_at', v_product.created_at
    ),
    'related', v_related
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_public_shop_product(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_shop_product(text, text) TO anon, authenticated;

-- 8. Public checkout RPC (verifies prices server-side from shop_products)
CREATE OR REPLACE FUNCTION public.create_public_shop_order(
  p_workshop_slug text,
  p_customer_name text,
  p_customer_phone text,
  p_delivery_method text,
  p_shipping_address text,
  p_payment_method text,
  p_customer_notes text,
  p_items jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant public.tenants%ROWTYPE;
  v_name text := btrim(COALESCE(p_customer_name, ''));
  v_phone text := regexp_replace(COALESCE(p_customer_phone, ''), '[^0-9]+', '', 'g');
  v_delivery text := lower(btrim(COALESCE(p_delivery_method, 'shipping')));
  v_address text := btrim(COALESCE(p_shipping_address, ''));
  v_pay_method text := lower(btrim(COALESCE(p_payment_method, 'qris')));
  v_notes text := left(btrim(COALESCE(p_customer_notes, '')), 500);
  v_item jsonb;
  v_prod public.shop_products%ROWTYPE;
  v_qty integer;
  v_size text;
  v_inseam text;
  v_line_total numeric(14, 2);
  v_subtotal numeric(14, 2) := 0;
  v_verified_items jsonb := '[]'::jsonb;
  v_yymm text := to_char(now() AT TIME ZONE 'Asia/Jakarta', 'YYMM');
  v_prefix text;
  v_seq integer := 1;
  v_order_code text;
  v_order_id uuid := gen_random_uuid();
BEGIN
  SELECT *
  INTO v_tenant
  FROM public.tenants
  WHERE slug = lower(trim(COALESCE(p_workshop_slug, 'brkh-denim')))
    AND is_active = true
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Workshop tidak ditemukan.';
  END IF;

  IF length(v_name) < 2 OR length(v_name) > 120 THEN
    RAISE EXCEPTION 'Nama pemesan wajib diisi (2-120 karakter).';
  END IF;

  IF v_phone LIKE '0%' THEN
    v_phone := '62' || substr(v_phone, 2);
  ELSIF v_phone LIKE '8%' THEN
    v_phone := '62' || v_phone;
  END IF;

  IF length(v_phone) < 10 OR length(v_phone) > 16 THEN
    RAISE EXCEPTION 'Nomor WhatsApp tidak valid.';
  END IF;

  IF v_delivery NOT IN ('pickup', 'shipping') THEN
    RAISE EXCEPTION 'Metode pengiriman tidak valid.';
  END IF;

  IF v_delivery = 'shipping' AND length(v_address) < 8 THEN
    RAISE EXCEPTION 'Alamat pengiriman wajib diisi lengkap.';
  END IF;

  IF v_pay_method NOT IN ('qris', 'transfer') THEN
    RAISE EXCEPTION 'Metode pembayaran hanya QRIS atau Transfer Bank.';
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) < 1 OR jsonb_array_length(p_items) > 20 THEN
    RAISE EXCEPTION 'Keranjang belanja kosong atau melebihi batas maksimal 20 item.';
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    SELECT *
    INTO v_prod
    FROM public.shop_products
    WHERE tenant_id = v_tenant.id
      AND id = NULLIF(v_item->>'product_id', '')::uuid
      AND is_visible = true
    LIMIT 1;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Salah satu produk tidak ditemukan atau sudah tidak tersedia.';
    END IF;

    IF v_prod.stock_status = 'sold_out' THEN
      RAISE EXCEPTION 'Produk "%" sedang habis (Sold Out).', v_prod.name;
    END IF;

    v_qty := COALESCE((v_item->>'qty')::integer, 1);
    IF v_qty < 1 OR v_qty > 20 THEN
      RAISE EXCEPTION 'Jumlah pembelian per item harus antara 1 sampai 20.';
    END IF;

    v_size := left(btrim(COALESCE(v_item->>'size', '')), 40);
    v_inseam := left(btrim(COALESCE(v_item->>'inseam_note', '')), 120);
    v_line_total := round((v_prod.price * v_qty)::numeric, 2);
    v_subtotal := v_subtotal + v_line_total;

    v_verified_items := v_verified_items || jsonb_build_array(
      jsonb_build_object(
        'product_id', v_prod.id,
        'slug', v_prod.slug,
        'name', v_prod.name,
        'category', v_prod.category,
        'stock_status', v_prod.stock_status,
        'size', v_size,
        'inseam_note', v_inseam,
        'qty', v_qty,
        'unit_price', v_prod.price,
        'line_total', v_line_total,
        'image', COALESCE(v_prod.images->>0, '')
      )
    );
  END LOOP;

  -- Generate sequential order code SHP-YYMM-NNN safely per tenant/month
  PERFORM pg_advisory_xact_lock(hashtext('shop_order:' || v_tenant.id::text || ':' || v_yymm));
  v_prefix := 'SHP-' || v_yymm || '-';
  SELECT COALESCE(
    max(NULLIF(regexp_replace(order_code, '^' || v_prefix, ''), '')::integer),
    0
  ) + 1
  INTO v_seq
  FROM public.shop_orders
  WHERE tenant_id = v_tenant.id
    AND order_code LIKE v_prefix || '%'
    AND order_code ~ ('^' || v_prefix || '[0-9]+$');

  v_order_code := v_prefix || lpad(v_seq::text, 3, '0');

  INSERT INTO public.shop_orders (
    id, tenant_id, order_code, customer_name, customer_phone,
    delivery_method, shipping_address, payment_method, payment_status, status,
    items, subtotal, shipping_cost, total_amount, customer_notes
  )
  VALUES (
    v_order_id, v_tenant.id, v_order_code, v_name, v_phone,
    v_delivery, CASE WHEN v_delivery = 'shipping' THEN left(v_address, 500) ELSE '' END,
    v_pay_method, 'unpaid', 'pending_payment',
    v_verified_items, v_subtotal, 0, v_subtotal, v_notes
  );

  RETURN jsonb_build_object(
    'id', v_order_id,
    'order_code', v_order_code,
    'customer_name', v_name,
    'customer_phone', v_phone,
    'delivery_method', v_delivery,
    'shipping_address', CASE WHEN v_delivery = 'shipping' THEN left(v_address, 500) ELSE '' END,
    'payment_method', v_pay_method,
    'items', v_verified_items,
    'subtotal', v_subtotal,
    'total_amount', v_subtotal,
    'qris_image_url', v_tenant.shop_qris_image_url,
    'bank_accounts', COALESCE(v_tenant.shop_bank_accounts, '[]'::jsonb),
    'payment_note', v_tenant.shop_payment_note
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_public_shop_order(text, text, text, text, text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_public_shop_order(text, text, text, text, text, text, text, jsonb) TO anon, authenticated;

-- 9. Admin RPC to confirm shop order payment & post income to cashbook idempotently
CREATE OR REPLACE FUNCTION public.mark_shop_order_paid(
  p_tenant_id uuid,
  p_shop_order_id uuid,
  p_shipping_cost numeric DEFAULT NULL,
  p_payment_method text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order public.shop_orders%ROWTYPE;
  v_ship numeric(14, 2);
  v_total numeric(14, 2);
  v_pay_method text;
  v_cash_method text;
  v_cash_cat text := 'custom';
  v_cash_id uuid;
  v_next_status text;
  v_categories text[];
BEGIN
  IF p_tenant_id IS NULL OR NOT private.has_tenant_role(p_tenant_id, ARRAY['owner', 'admin']) THEN
    RAISE EXCEPTION 'Akses ditolak. Hanya Owner atau Admin yang dapat mengonfirmasi pembayaran pesanan toko.';
  END IF;

  SELECT *
  INTO v_order
  FROM public.shop_orders
  WHERE id = p_shop_order_id
    AND tenant_id = p_tenant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pesanan toko tidak ditemukan.';
  END IF;

  IF v_order.status = 'cancelled' THEN
    RAISE EXCEPTION 'Pesanan yang sudah dibatalkan tidak dapat ditandai lunas.';
  END IF;

  v_ship := GREATEST(0, COALESCE(p_shipping_cost, v_order.shipping_cost, 0));
  v_total := round((COALESCE(v_order.subtotal, 0) + v_ship)::numeric, 2);
  IF v_total <= 0 THEN
    RAISE EXCEPTION 'Total pembayaran harus lebih dari nol.';
  END IF;

  v_pay_method := lower(COALESCE(NULLIF(btrim(p_payment_method), ''), v_order.payment_method, 'qris'));
  IF v_pay_method NOT IN ('qris', 'transfer') THEN
    v_pay_method := 'qris';
  END IF;
  v_cash_method := CASE WHEN v_pay_method = 'transfer' THEN 'Transfer' ELSE 'QRIS' END;

  SELECT array_agg(DISTINCT (elem->>'category'))
  INTO v_categories
  FROM jsonb_array_elements(COALESCE(v_order.items, '[]'::jsonb)) elem;

  IF v_categories = ARRAY['reworked'] THEN
    v_cash_cat := 'reparasi';
  ELSIF v_categories = ARRAY['accessories'] THEN
    v_cash_cat := 'lain_lain';
  ELSE
    v_cash_cat := 'custom';
  END IF;

  v_cash_id := v_order.cash_transaction_id;
  IF v_cash_id IS NULL THEN
    v_cash_id := gen_random_uuid();
    INSERT INTO public.cash_transactions (
      id, tenant_id, transaction_type, category, amount, occurred_at,
      payment_method, description, order_id, source_type, source_key, created_by
    )
    VALUES (
      v_cash_id,
      p_tenant_id,
      'income',
      v_cash_cat,
      v_total,
      now(),
      v_cash_method,
      concat('Penjualan Toko - ', v_order.order_code, ' - ', v_order.customer_name),
      NULL,
      'shop_order',
      'shop_order:' || v_order.id::text,
      auth.uid()
    );
  ELSE
    UPDATE public.cash_transactions
    SET
      amount = v_total,
      payment_method = v_cash_method,
      description = concat('Penjualan Toko - ', v_order.order_code, ' - ', v_order.customer_name)
    WHERE id = v_cash_id
      AND tenant_id = p_tenant_id;
  END IF;

  v_next_status := CASE WHEN v_order.status = 'pending_payment' THEN 'processing' ELSE v_order.status END;

  UPDATE public.shop_orders
  SET
    shipping_cost = v_ship,
    total_amount = v_total,
    payment_method = v_pay_method,
    payment_status = 'paid',
    status = v_next_status,
    cash_transaction_id = v_cash_id,
    updated_at = now()
  WHERE id = p_shop_order_id
    AND tenant_id = p_tenant_id;

  RETURN v_cash_id;
END;
$$;

REVOKE ALL ON FUNCTION public.mark_shop_order_paid(uuid, uuid, numeric, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mark_shop_order_paid(uuid, uuid, numeric, text) TO authenticated;
