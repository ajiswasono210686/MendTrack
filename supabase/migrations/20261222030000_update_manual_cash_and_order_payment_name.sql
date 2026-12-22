-- 1. RPC to edit manual cash transactions safely (Owner/Admin only, manual rows only)
CREATE OR REPLACE FUNCTION public.update_manual_cash_transaction(
  p_tenant_id uuid,
  p_transaction_id uuid,
  p_transaction_type text,
  p_category text,
  p_amount numeric,
  p_payment_method text DEFAULT 'Tunai'::text,
  p_description text DEFAULT NULL::text
)
RETURNS void
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
DECLARE
  v_row public.cash_transactions%ROWTYPE;
BEGIN
  IF p_tenant_id IS NULL OR NOT private.has_tenant_role(p_tenant_id, ARRAY['owner', 'admin']) THEN
    RAISE EXCEPTION 'Akses ditolak. Hanya Owner atau Admin yang dapat mengubah transaksi kas.';
  END IF;
  IF p_transaction_id IS NULL THEN
    RAISE EXCEPTION 'ID transaksi kas wajib diisi.';
  END IF;
  IF p_transaction_type NOT IN ('income', 'expense') THEN
    RAISE EXCEPTION 'Jenis transaksi tidak valid.';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Nominal harus lebih dari nol.';
  END IF;
  IF COALESCE(p_payment_method, 'Tunai') NOT IN ('Tunai', 'Transfer', 'QRIS', 'Lainnya') THEN
    RAISE EXCEPTION 'Metode pembayaran tidak valid.';
  END IF;
  IF p_transaction_type = 'income' AND p_category NOT IN ('custom', 'reparasi', 'lain_lain') THEN
    RAISE EXCEPTION 'Kategori uang masuk tidak valid.';
  END IF;
  IF p_transaction_type = 'expense' AND p_category NOT IN ('alat_bahan', 'operasional', 'makan_minum', 'gaji', 'lain_lain') THEN
    RAISE EXCEPTION 'Kategori uang keluar tidak valid.';
  END IF;

  SELECT *
  INTO v_row
  FROM public.cash_transactions
  WHERE id = p_transaction_id
    AND tenant_id = p_tenant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Transaksi kas tidak ditemukan atau tidak dapat diakses.';
  END IF;

  IF v_row.source_type <> 'manual' OR v_row.order_id IS NOT NULL THEN
    RAISE EXCEPTION 'Transaksi kas dari pembayaran order tidak dapat diedit secara manual.';
  END IF;

  UPDATE public.cash_transactions
  SET
    transaction_type = p_transaction_type,
    category = p_category,
    amount = p_amount,
    payment_method = COALESCE(p_payment_method, 'Tunai'),
    description = NULLIF(btrim(p_description), '')
  WHERE id = p_transaction_id
    AND tenant_id = p_tenant_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.update_manual_cash_transaction(uuid, uuid, text, text, numeric, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.update_manual_cash_transaction(uuid, uuid, text, text, numeric, text, text) TO authenticated;

-- 2. Include customer name in record_order_payment_v3 cash_transactions description
CREATE OR REPLACE FUNCTION public.record_order_payment_v3(
  p_tenant_id uuid,
  p_order_id uuid,
  p_amount numeric,
  p_payment_type text,
  p_pay_method text DEFAULT 'Tunai'::text,
  p_note text DEFAULT NULL::text,
  p_idempotency_key text DEFAULT NULL::text
)
RETURNS uuid
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
DECLARE
  v_order public.orders%ROWTYPE;
  v_payment_id uuid := gen_random_uuid();
  v_existing_payment_id uuid;
  v_cash_id uuid := gen_random_uuid();
  v_old_paid numeric(14, 2);
  v_due numeric(14, 2);
  v_new_paid numeric(14, 2);
  v_category text := 'lain_lain';
  v_item_count integer := 0;
  v_matched_count integer := 0;
  v_distinct_categories integer := 0;
  v_method text;
  v_customer_suffix text := '';
BEGIN
  IF p_tenant_id IS NULL OR NOT private.has_tenant_role(p_tenant_id, ARRAY['owner', 'admin']) THEN
    RAISE EXCEPTION 'Akses ditolak. Hanya Owner atau Admin yang dapat mencatat pembayaran.';
  END IF;
  IF p_order_id IS NULL THEN
    RAISE EXCEPTION 'Order ID wajib diisi.';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Nominal pembayaran harus lebih dari nol.';
  END IF;
  IF p_payment_type NOT IN ('dp', 'pelunasan') THEN
    RAISE EXCEPTION 'Jenis pembayaran hanya DP atau Pelunasan.';
  END IF;
  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' THEN
    RAISE EXCEPTION 'Kunci idempotensi pembayaran wajib diisi.';
  END IF;

  v_method := COALESCE(NULLIF(btrim(p_pay_method), ''), 'Tunai');
  IF v_method NOT IN ('Tunai', 'Transfer', 'QRIS', 'Lainnya') THEN
    RAISE EXCEPTION 'Metode pembayaran tidak valid.';
  END IF;

  SELECT *
  INTO v_order
  FROM public.orders
  WHERE id = p_order_id
    AND tenant_id = p_tenant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order tidak ditemukan atau tidak dapat diakses.';
  END IF;

  SELECT id
  INTO v_existing_payment_id
  FROM public.order_payments
  WHERE tenant_id = p_tenant_id
    AND idempotency_key = p_idempotency_key;

  IF FOUND THEN
    RETURN v_existing_payment_id;
  END IF;

  v_payment_id := gen_random_uuid();
  v_old_paid := COALESCE(v_order.paid_amount, 0);
  v_due := GREATEST(0, COALESCE(v_order.total_amount, 0) - v_old_paid);

  IF p_amount > v_due THEN
    RAISE EXCEPTION 'Pembayaran melebihi sisa tagihan. Sisa: %', v_due;
  END IF;
  IF p_payment_type = 'pelunasan' AND p_amount <> v_due THEN
    RAISE EXCEPTION 'Nominal pelunasan harus sama dengan sisa tagihan: %', v_due;
  END IF;
  IF p_payment_type = 'dp' AND v_old_paid > 0 THEN
    RAISE EXCEPTION 'DP awal sudah tercatat. Gunakan tombol Pelunasan untuk pembayaran berikutnya.';
  END IF;

  SELECT count(*), count(s.id), count(DISTINCT s.service_category)
  INTO v_item_count, v_matched_count, v_distinct_categories
  FROM public.order_items oi
  LEFT JOIN public.services s
    ON s.tenant_id = v_order.tenant_id
   AND lower(btrim(s.name)) = lower(btrim(oi.service_type))
  WHERE oi.tenant_id = v_order.tenant_id
    AND oi.order_id = p_order_id;

  IF v_item_count > 0 AND v_matched_count = v_item_count AND v_distinct_categories = 1 THEN
    SELECT min(s.service_category)
    INTO v_category
    FROM public.order_items oi
    JOIN public.services s
      ON s.tenant_id = v_order.tenant_id
     AND lower(btrim(s.name)) = lower(btrim(oi.service_type))
    WHERE oi.tenant_id = v_order.tenant_id
      AND oi.order_id = p_order_id;
  END IF;

  IF NULLIF(btrim(v_order.customer_name), '') IS NOT NULL THEN
    v_customer_suffix := ' - ' || btrim(v_order.customer_name);
  END IF;

  INSERT INTO public.order_payments (
    id, tenant_id, order_id, amount, payment_type, payment_method,
    paid_at, note, idempotency_key, created_by
  )
  VALUES (
    v_payment_id, p_tenant_id, p_order_id, p_amount, p_payment_type, v_method,
    now(), p_note, p_idempotency_key, auth.uid()
  );

  INSERT INTO public.cash_transactions (
    id, tenant_id, transaction_type, category, amount, occurred_at,
    payment_method, description, order_id, source_type, source_key, created_by
  )
  VALUES (
    v_cash_id, p_tenant_id, 'income', v_category, p_amount, now(), v_method,
    concat('Pembayaran ', upper(p_payment_type), ' - ', COALESCE(v_order.ticket_code, p_order_id::text), v_customer_suffix),
    p_order_id, 'order_payment', 'order_payment:' || v_payment_id::text, auth.uid()
  );

  UPDATE public.order_payments
  SET cash_transaction_id = v_cash_id
  WHERE id = v_payment_id
    AND tenant_id = p_tenant_id;

  v_new_paid := v_old_paid + p_amount;

  UPDATE public.orders
  SET paid_amount = v_new_paid,
      payment_status = CASE
        WHEN v_new_paid >= COALESCE(total_amount, 0) THEN 'paid'
        WHEN v_new_paid > 0 THEN 'partial'
        ELSE 'unpaid'
      END,
      updated_at = now()
  WHERE id = p_order_id
    AND tenant_id = p_tenant_id;

  INSERT INTO public.order_logs (tenant_id, order_id, status, log_note)
  VALUES (
    p_tenant_id,
    p_order_id,
    v_order.status,
    format(
      'Pembayaran %s diterima: %s via %s',
      upper(p_payment_type),
      to_char(p_amount, 'FM999G999G999G990D00'),
      v_method
    )
  );

  RETURN v_payment_id;
END;
$function$;

-- 3. Backfill customer name on existing order_payment cash rows that don't have it yet
UPDATE public.cash_transactions ct
SET description = concat(ct.description, ' - ', btrim(o.customer_name))
FROM public.orders o
WHERE ct.order_id = o.id
  AND ct.tenant_id = o.tenant_id
  AND ct.source_type = 'order_payment'
  AND NULLIF(btrim(o.customer_name), '') IS NOT NULL
  AND ct.description IS NOT NULL
  AND ct.description NOT ILIKE '%' || btrim(o.customer_name) || '%';
