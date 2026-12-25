-- Expose shop QRIS, bank accounts, and payment note in get_public_workshop_site for homepage order tracking.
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
      'locale', v_tenant.locale,
      'shop_qris_image_url', v_tenant.shop_qris_image_url,
      'shop_bank_accounts', COALESCE(v_tenant.shop_bank_accounts, '[]'::jsonb),
      'shop_payment_note', v_tenant.shop_payment_note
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
