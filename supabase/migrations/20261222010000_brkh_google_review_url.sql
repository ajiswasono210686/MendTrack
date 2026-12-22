-- Add dedicated direct Google Review URL column for completed-order WhatsApp messages.
ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS google_review_url text;
