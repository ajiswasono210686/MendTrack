-- BRKH Denim Website CMS: Hero banner, social & Google Business links, Blog posts, Gallery albums, and public Storage bucket.

-- 1. Extend public.tenants with website display, social, and Google Business highlight columns
ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS hero_banner_url text,
  ADD COLUMN IF NOT EXISTS instagram_url text,
  ADD COLUMN IF NOT EXISTS tiktok_url text,
  ADD COLUMN IF NOT EXISTS maps_url text,
  ADD COLUMN IF NOT EXISTS maps_embed_url text,
  ADD COLUMN IF NOT EXISTS google_rating numeric(2,1),
  ADD COLUMN IF NOT EXISTS google_review_count integer,
  ADD COLUMN IF NOT EXISTS google_reviews jsonb NOT NULL DEFAULT '[]'::jsonb;

-- Pre-populate BRKH Denim's known social & Google Maps links without overwriting custom values if already set
UPDATE public.tenants
SET
  instagram_url = COALESCE(NULLIF(instagram_url, ''), 'https://www.instagram.com/brkhdenim'),
  tiktok_url = COALESCE(NULLIF(tiktok_url, ''), 'https://www.tiktok.com/@brkhdenim'),
  maps_url = COALESCE(NULLIF(maps_url, ''), 'https://share.google/qkyIM2FzEHHHE0ifW'),
  maps_embed_url = COALESCE(NULLIF(maps_embed_url, ''), 'https://www.google.com/maps?q=BRKH+Denim+Jl.+Gajayana+21B+Malang&output=embed'),
  updated_at = now()
WHERE slug = 'brkh-denim';

-- 2. Blog posts table
CREATE TABLE IF NOT EXISTS public.blog_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  slug text NOT NULL,
  title text NOT NULL,
  category text NOT NULL DEFAULT 'aktivitas',
  excerpt text NOT NULL DEFAULT '',
  content text NOT NULL DEFAULT '',
  cover_image_url text,
  gallery_images jsonb NOT NULL DEFAULT '[]'::jsonb,
  is_published boolean NOT NULL DEFAULT false,
  published_at timestamptz,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT blog_posts_tenant_slug_unique UNIQUE (tenant_id, slug),
  CONSTRAINT blog_posts_category_check CHECK (category IN ('aktivitas', 'reparasi', 'tips', 'custom'))
);

CREATE INDEX IF NOT EXISTS idx_blog_posts_tenant_published
  ON public.blog_posts (tenant_id, is_published, published_at DESC NULLS LAST, created_at DESC);

ALTER TABLE public.blog_posts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS blog_posts_public_select ON public.blog_posts;
CREATE POLICY blog_posts_public_select
  ON public.blog_posts
  FOR SELECT
  TO anon, authenticated
  USING (is_published = true);

DROP POLICY IF EXISTS blog_posts_admin_select ON public.blog_posts;
CREATE POLICY blog_posts_admin_select
  ON public.blog_posts
  FOR SELECT
  TO authenticated
  USING (private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']));

DROP POLICY IF EXISTS blog_posts_admin_insert ON public.blog_posts;
CREATE POLICY blog_posts_admin_insert
  ON public.blog_posts
  FOR INSERT
  TO authenticated
  WITH CHECK (private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']));

DROP POLICY IF EXISTS blog_posts_admin_update ON public.blog_posts;
CREATE POLICY blog_posts_admin_update
  ON public.blog_posts
  FOR UPDATE
  TO authenticated
  USING (private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']))
  WITH CHECK (private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']));

DROP POLICY IF EXISTS blog_posts_admin_delete ON public.blog_posts;
CREATE POLICY blog_posts_admin_delete
  ON public.blog_posts
  FOR DELETE
  TO authenticated
  USING (private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']));

-- 3. Gallery items table (1-4 photos per album)
CREATE TABLE IF NOT EXISTS public.gallery_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  title text NOT NULL,
  caption text NOT NULL DEFAULT '',
  category text NOT NULL DEFAULT 'tambal',
  images jsonb NOT NULL DEFAULT '[]'::jsonb,
  is_visible boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT gallery_items_category_check CHECK (category IN ('tambal', 'hemming', 'vermak', 'hardware', 'custom', 'aktivitas'))
);

CREATE INDEX IF NOT EXISTS idx_gallery_items_tenant_visible
  ON public.gallery_items (tenant_id, is_visible, sort_order ASC, created_at DESC);

ALTER TABLE public.gallery_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS gallery_items_public_select ON public.gallery_items;
CREATE POLICY gallery_items_public_select
  ON public.gallery_items
  FOR SELECT
  TO anon, authenticated
  USING (is_visible = true);

DROP POLICY IF EXISTS gallery_items_admin_select ON public.gallery_items;
CREATE POLICY gallery_items_admin_select
  ON public.gallery_items
  FOR SELECT
  TO authenticated
  USING (private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']));

DROP POLICY IF EXISTS gallery_items_admin_insert ON public.gallery_items;
CREATE POLICY gallery_items_admin_insert
  ON public.gallery_items
  FOR INSERT
  TO authenticated
  WITH CHECK (private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']));

DROP POLICY IF EXISTS gallery_items_admin_update ON public.gallery_items;
CREATE POLICY gallery_items_admin_update
  ON public.gallery_items
  FOR UPDATE
  TO authenticated
  USING (private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']))
  WITH CHECK (private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']));

DROP POLICY IF EXISTS gallery_items_admin_delete ON public.gallery_items;
CREATE POLICY gallery_items_admin_delete
  ON public.gallery_items
  FOR DELETE
  TO authenticated
  USING (private.has_tenant_role(tenant_id, ARRAY['owner', 'admin']));

-- 4. Dedicated public storage bucket for website hero banner, blog photos, and gallery photos
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'workshop-media',
  'workshop-media',
  true,
  5242880,
  ARRAY['image/jpeg', 'image/png', 'image/webp']
)
ON CONFLICT (id) DO UPDATE
SET
  public = EXCLUDED.public,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

DROP POLICY IF EXISTS workshop_media_public_read ON storage.objects;
CREATE POLICY workshop_media_public_read
  ON storage.objects
  FOR SELECT
  TO anon, authenticated
  USING (bucket_id = 'workshop-media');

DROP POLICY IF EXISTS workshop_media_admin_insert ON storage.objects;
CREATE POLICY workshop_media_admin_insert
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'workshop-media'
    AND CASE
      WHEN (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN private.has_tenant_role(((storage.foldername(name))[1])::uuid, ARRAY['owner', 'admin'])
      ELSE false
    END
  );

DROP POLICY IF EXISTS workshop_media_admin_update ON storage.objects;
CREATE POLICY workshop_media_admin_update
  ON storage.objects
  FOR UPDATE
  TO authenticated
  USING (
    bucket_id = 'workshop-media'
    AND CASE
      WHEN (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN private.has_tenant_role(((storage.foldername(name))[1])::uuid, ARRAY['owner', 'admin'])
      ELSE false
    END
  )
  WITH CHECK (
    bucket_id = 'workshop-media'
    AND CASE
      WHEN (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN private.has_tenant_role(((storage.foldername(name))[1])::uuid, ARRAY['owner', 'admin'])
      ELSE false
    END
  );

DROP POLICY IF EXISTS workshop_media_admin_delete ON storage.objects;
CREATE POLICY workshop_media_admin_delete
  ON storage.objects
  FOR DELETE
  TO authenticated
  USING (
    bucket_id = 'workshop-media'
    AND CASE
      WHEN (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN private.has_tenant_role(((storage.foldername(name))[1])::uuid, ARRAY['owner', 'admin'])
      ELSE false
    END
  );

-- 5. Public website payload RPC (returns only curated public fields in one round trip)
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
    'posts', v_posts
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_public_workshop_site(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_workshop_site(text) TO anon, authenticated;

-- 6. Single blog post RPC for /blog/<slug>
CREATE OR REPLACE FUNCTION public.get_public_blog_post(p_slug text, p_workshop_slug text DEFAULT 'brkh-denim')
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant public.tenants%ROWTYPE;
  v_post public.blog_posts%ROWTYPE;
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
  INTO v_post
  FROM public.blog_posts
  WHERE tenant_id = v_tenant.id
    AND slug = lower(trim(COALESCE(p_slug, '')))
    AND is_published = true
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
        'maps_url', v_tenant.maps_url
      )
    );
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', r.id,
        'slug', r.slug,
        'title', r.title,
        'category', r.category,
        'excerpt', r.excerpt,
        'cover_image_url', r.cover_image_url,
        'published_at', COALESCE(r.published_at, r.created_at)
      )
      ORDER BY COALESCE(r.published_at, r.created_at) DESC
    ),
    '[]'::jsonb
  )
  INTO v_related
  FROM (
    SELECT id, slug, title, category, excerpt, cover_image_url, published_at, created_at
    FROM public.blog_posts
    WHERE tenant_id = v_tenant.id
      AND is_published = true
      AND id <> v_post.id
    ORDER BY COALESCE(published_at, created_at) DESC, created_at DESC
    LIMIT 3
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
      'maps_url', v_tenant.maps_url
    ),
    'post', jsonb_build_object(
      'id', v_post.id,
      'slug', v_post.slug,
      'title', v_post.title,
      'category', v_post.category,
      'excerpt', v_post.excerpt,
      'content', v_post.content,
      'cover_image_url', v_post.cover_image_url,
      'gallery_images', v_post.gallery_images,
      'published_at', COALESCE(v_post.published_at, v_post.created_at),
      'created_at', v_post.created_at
    ),
    'related', v_related
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_public_blog_post(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_blog_post(text, text) TO anon, authenticated;
