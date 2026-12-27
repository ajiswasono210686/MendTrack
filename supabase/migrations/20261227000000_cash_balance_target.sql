-- Add cash_balance_target column to tenants and an owner/admin-scoped RPC to update it from the Cash page.
ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS cash_balance_target numeric(14, 2) NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'tenants_cash_balance_target_non_negative'
      AND conrelid = 'public.tenants'::regclass
  ) THEN
    ALTER TABLE public.tenants
      ADD CONSTRAINT tenants_cash_balance_target_non_negative
      CHECK (cash_balance_target >= 0);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.update_cash_balance_target(
  p_tenant_id uuid,
  p_target numeric
)
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_clean numeric(14, 2);
BEGIN
  IF p_tenant_id IS NULL OR NOT private.has_tenant_role(p_tenant_id, ARRAY['owner', 'admin']) THEN
    RAISE EXCEPTION 'Akses ditolak. Hanya Owner atau Admin yang dapat mengubah target saldo kas.';
  END IF;

  v_clean := GREATEST(0, round(COALESCE(p_target, 0)::numeric, 2));

  UPDATE public.tenants
  SET
    cash_balance_target = v_clean,
    updated_at = now()
  WHERE id = p_tenant_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Tenant tidak ditemukan.';
  END IF;

  RETURN v_clean;
END;
$$;

REVOKE ALL ON FUNCTION public.update_cash_balance_target(uuid, numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.update_cash_balance_target(uuid, numeric) TO authenticated;
