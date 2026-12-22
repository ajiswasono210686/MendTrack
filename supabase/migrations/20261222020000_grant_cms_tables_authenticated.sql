-- Grant explicit DML table privileges on CMS tables for authenticated admin users (protected by RLS) and service_role.
REVOKE ALL ON TABLE public.blog_posts FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.gallery_items FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.blog_posts TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.gallery_items TO authenticated;

GRANT ALL ON TABLE public.blog_posts TO service_role;
GRANT ALL ON TABLE public.gallery_items TO service_role;
