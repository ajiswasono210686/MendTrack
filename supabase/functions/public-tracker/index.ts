import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const BUCKET_NAME = "garment-photos";
const SIGNED_URL_TTL_SECONDS = 1800; // 30 minutes
const SLUG_REGEX = /^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$/;

function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return true;
  const extraOrigins = (Deno.env.get("ALLOWED_ORIGINS") || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (extraOrigins.includes(origin)) return true;

  try {
    const url = new URL(origin);
    if (
      (url.protocol === "http:" || url.protocol === "https:") &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1")
    ) {
      return true;
    }
    if (
      url.protocol === "https:" &&
      (url.hostname.endsWith(".vercel.app") ||
        url.hostname === "brkhdenim.com" ||
        url.hostname === "www.brkhdenim.com")
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function corsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Vary": "Origin",
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  };
  if (origin && isAllowedOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function jsonResponse(body: unknown, origin: string | null, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: corsHeaders(origin),
  });
}

function normalizeSlug(raw: unknown): string {
  const slug = String(raw || "").trim().toLowerCase();
  return SLUG_REGEX.test(slug) ? slug : "";
}

const VALID_HOSTNAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const VALID_WILDCARD_HOST_RE = /^\*\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function sanitizeAllowedEmbedOrigin(raw: unknown): string | null {
  const input = String(raw || "").trim().toLowerCase();
  if (!input || input.length > 200 || /[\s;"'<>\\]/.test(input)) return null;

  if (input.startsWith("https://*.")) {
    const rest = input.slice("https://".length);
    const [hostPart, portPart, ...extra] = rest.split(":");
    if (extra.length > 0 || !VALID_WILDCARD_HOST_RE.test(hostPart)) return null;
    if (portPart !== undefined) {
      if (!/^\d{1,5}$/.test(portPart)) return null;
      const portNum = Number(portPart);
      if (portNum < 1 || portNum > 65535) return null;
      return `https://${hostPart}:${portNum}`;
    }
    return `https://${hostPart}`;
  }

  try {
    const parsed = new URL(input);
    if (parsed.username || parsed.password) return null;
    if (parsed.pathname && parsed.pathname !== "/") return null;
    if (parsed.search || parsed.hash) return null;

    if (parsed.protocol === "https:") {
      if (!VALID_HOSTNAME_RE.test(parsed.hostname)) return null;
      return parsed.origin.toLowerCase();
    }

    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    ) {
      return parsed.origin.toLowerCase();
    }
  } catch {
    return null;
  }
  return null;
}

function sanitizeAllowedEmbedDomains(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const item of raw) {
    const normalized = sanitizeAllowedEmbedOrigin(item);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      clean.push(normalized);
      if (clean.length >= 20) break;
    }
  }
  return clean;
}

function normalizeEmbedMode(raw: unknown): "both" | "intake" | "track" {
  const val = String(raw || "").trim().toLowerCase();
  if (val === "intake" || val === "track") return val;
  return "both";
}

function normalizeEmbedTheme(raw: unknown): "auto" | "light" | "dark" {
  const val = String(raw || "").trim().toLowerCase();
  if (val === "light" || val === "dark") return val;
  return "auto";
}

function normalizeOptionalLocale(raw: unknown): "id" | "en" | null {
  const val = String(raw || "").trim().toLowerCase();
  if (val === "id" || val === "en") return val;
  return null;
}

function normalizePhone(raw: unknown): string {
  let digits = String(raw || "").replace(/[^0-9]/g, "");
  if (digits.startsWith("0")) {
    digits = "62" + digits.slice(1);
  } else if (digits.startsWith("8")) {
    digits = "62" + digits;
  }
  return digits;
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin");

  if (!isAllowedOrigin(origin)) {
    return jsonResponse({ found: false, error: "Origin tidak diizinkan." }, origin, 403);
  }

  if (req.method === "OPTIONS") {
    return new Response("ok", { status: 200, headers: corsHeaders(origin) });
  }

  if (req.method !== "POST") {
    return jsonResponse({ found: false, error: "Metode tidak diizinkan." }, origin, 405);
  }

  let payload: Record<string, unknown>;
  try {
    payload = await req.json();
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return jsonResponse({ found: false, error: "Payload tidak valid." }, origin, 400);
    }
  } catch {
    return jsonResponse({ found: false, error: "Format JSON tidak valid." }, origin, 400);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ found: false, error: "Konfigurasi server belum lengkap." }, origin, 500);
  }

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const action = String(payload.action || "").trim().toLowerCase();
  const slug = normalizeSlug(payload.slug);

  if (!slug) {
    return jsonResponse(
      { found: false, mode: "tenant_not_found", message: "Workshop tidak ditemukan." },
      origin
    );
  }

  const { data: tenant, error: tenantError } = await supabaseAdmin
    .from("tenants")
    .select(
      "id, slug, name, tagline, address, admin_phone, opening_hours, logo_data_url, locale, currency, timezone, is_active, embed_enabled, embed_allow_all_https, embed_allowed_domains, embed_default_mode, embed_default_theme, embed_default_locale, shop_qris_image_url, shop_bank_accounts, shop_payment_note"
    )
    .eq("slug", slug)
    .eq("is_active", true)
    .maybeSingle();

  if (tenantError) {
    console.error("public-tracker tenant query failed:", tenantError.message);
    return jsonResponse({ found: false, error: "Gagal memuat data workshop." }, origin, 500);
  }

  if (!tenant) {
    return jsonResponse(
      { found: false, mode: "tenant_not_found", message: "Workshop tidak ditemukan atau tidak aktif." },
      origin
    );
  }

  if (action === "embed_config") {
    const entRes = await supabaseAdmin.rpc("get_tenant_entitlement_status", { p_tenant_id: tenant.id });
    const ent = entRes?.data && typeof entRes.data === "object" ? (entRes.data as Record<string, unknown>) : null;
    const visualQuoteEnabled = ent
      ? Boolean(ent.is_active_subscription) && ent.allow_visual_quotes !== false
      : true;

    return jsonResponse(
      {
        found: true,
        embed: {
          enabled: Boolean(tenant.embed_enabled),
          allow_all_https: Boolean(tenant.embed_allow_all_https),
          allowed_domains: sanitizeAllowedEmbedDomains(tenant.embed_allowed_domains),
          default_mode: normalizeEmbedMode(tenant.embed_default_mode),
          default_theme: normalizeEmbedTheme(tenant.embed_default_theme),
          default_locale: normalizeOptionalLocale(tenant.embed_default_locale) || (tenant.locale === "en" ? "en" : "id"),
        },
        store: {
          slug: tenant.slug,
          name: tenant.name,
          locale: tenant.locale || "id",
          currency: tenant.currency || "IDR",
          timezone: tenant.timezone || "Asia/Jakarta",
          visual_quote_enabled: visualQuoteEnabled,
        },
      },
      origin
    );
  }

  if (action === "profile") {
    const [{ data: servicesData, error: servicesError }, entRes] = await Promise.all([
      supabaseAdmin
        .from("services")
        .select("id, name, service_category, estimated_minutes, base_price")
        .eq("tenant_id", tenant.id)
        .eq("is_active", true)
        .order("sort_order", { ascending: true })
        .order("name", { ascending: true }),
      supabaseAdmin.rpc("get_tenant_entitlement_status", { p_tenant_id: tenant.id }),
    ]);

    // Non-blocking privacy-safe daily visit counter (zero visitor PII).
    try {
      await supabaseAdmin.rpc("increment_tracker_visit", { p_tenant_id: tenant.id });
    } catch {
      // Never block public tracking response if metrics upsert fails.
    }

    if (servicesError) {
      console.error("public-tracker services query failed:", servicesError.message);
    }

    const ent = entRes?.data && typeof entRes.data === "object" ? (entRes.data as Record<string, unknown>) : null;
    const visualQuoteEnabled = ent
      ? Boolean(ent.is_active_subscription) && ent.allow_visual_quotes !== false
      : true;

    const services = Array.isArray(servicesData)
      ? servicesData.map((svc) => ({
          id: svc.id,
          name: svc.name,
          service_category: svc.service_category || "reparasi",
          estimated_minutes: Number(svc.estimated_minutes || 60),
          base_price: Math.max(0, Number(svc.base_price || 0)),
        }))
      : [];

    return jsonResponse(
      {
        found: true,
        store: {
          slug: tenant.slug,
          name: tenant.name,
          tagline: tenant.tagline || "",
          address: tenant.address || "",
          admin_phone: tenant.admin_phone || "",
          opening_hours: tenant.opening_hours || "",
          logo_data_url: tenant.logo_data_url || "",
          locale: tenant.locale || "id",
          currency: tenant.currency || "IDR",
          timezone: tenant.timezone || "Asia/Jakarta",
          visual_quote_enabled: visualQuoteEnabled,
          embed_enabled: Boolean(tenant.embed_enabled),
          embed_default_mode: normalizeEmbedMode(tenant.embed_default_mode),
          embed_default_theme: normalizeEmbedTheme(tenant.embed_default_theme),
          embed_default_locale: normalizeOptionalLocale(tenant.embed_default_locale),
          shop_qris_image_url: tenant.shop_qris_image_url || "",
          shop_bank_accounts: Array.isArray(tenant.shop_bank_accounts) ? tenant.shop_bank_accounts : [],
          shop_payment_note: tenant.shop_payment_note || "",
        },
        services,
      },
      origin
    );
  }

  const normalizedPhone = normalizePhone(payload.phone);
  if (normalizedPhone.length < 10) {
    return jsonResponse(
      {
        found: false,
        mode: "invalid_phone",
        message: "Masukkan nomor WhatsApp terdaftar minimal 10 digit.",
      },
      origin
    );
  }

  if (action === "lookup") {
    const { data: orders, error: ordersError } = await supabaseAdmin
      .from("orders")
      .select("id, ticket_code, order_type, is_warranty, status, estimated_done_date, created_at, order_items(id)")
      .eq("tenant_id", tenant.id)
      .eq("customer_phone", normalizedPhone)
      .order("created_at", { ascending: false });

    if (ordersError) {
      console.error("public-tracker lookup failed:", ordersError.message);
      return jsonResponse({ found: false, error: "Gagal mencari daftar order." }, origin, 500);
    }

    if (!orders || orders.length === 0) {
      return jsonResponse(
        {
          found: false,
          mode: "not_found",
          message: "Order tidak ditemukan. Periksa kembali nomor WhatsApp Anda.",
        },
        origin
      );
    }

    const tickets = orders.map((order) => ({
      ticket_code: order.ticket_code,
      order_type: order.order_type || "walk_in",
      is_warranty: Boolean(order.is_warranty),
      status: order.status,
      estimated_done_date: order.estimated_done_date,
      created_at: order.created_at,
      item_count: Array.isArray(order.order_items) ? order.order_items.length : 0,
    }));

    return jsonResponse({ found: true, mode: "list", tickets }, origin);
  }

  if (action === "detail") {
    const ticketCode = String(payload.ticket_code || "").trim().toUpperCase();
    if (!ticketCode) {
      return jsonResponse(
        { found: false, mode: "not_found", message: "Kode tiket wajib diisi." },
        origin
      );
    }

    const { data: order, error: orderError } = await supabaseAdmin
      .from("orders")
      .select(
        "id, ticket_code, customer_name, order_type, is_warranty, voucher_code, discount_amount, inbound_courier, inbound_tracking, outbound_courier, outbound_tracking, status, total_amount, paid_amount, payment_status, estimated_done_date, notes, created_at, updated_at"
      )
      .eq("tenant_id", tenant.id)
      .eq("customer_phone", normalizedPhone)
      .eq("ticket_code", ticketCode)
      .maybeSingle();

    if (orderError) {
      console.error("public-tracker detail order failed:", orderError.message);
      return jsonResponse({ found: false, error: "Gagal memuat detail order." }, origin, 500);
    }

    if (!order) {
      return jsonResponse(
        {
          found: false,
          mode: "not_found",
          message: "Order tidak ditemukan untuk kombinasi nomor WhatsApp dan kode tiket tersebut.",
        },
        origin
      );
    }

    const [itemsResult, logsResult] = await Promise.all([
      supabaseAdmin
        .from("order_items")
        .select("id, garment_name, service_type, measurement_specs, price, before_photo_path, after_photo_path")
        .eq("tenant_id", tenant.id)
        .eq("order_id", order.id)
        .order("created_at", { ascending: true }),
      supabaseAdmin
        .from("order_logs")
        .select("id, status, log_note, created_at")
        .eq("tenant_id", tenant.id)
        .eq("order_id", order.id)
        .order("created_at", { ascending: true }),
    ]);

    if (itemsResult.error || logsResult.error) {
      console.error(
        "public-tracker detail items/logs failed:",
        itemsResult.error?.message || logsResult.error?.message
      );
      return jsonResponse({ found: false, error: "Gagal memuat rincian order." }, origin, 500);
    }

    const rawItems = itemsResult.data || [];
    const expectedPrefix = `${tenant.id}/${order.id}/`;
    const photoPathsToSign = Array.from(
      new Set(
        rawItems
          .flatMap((it) => [it.before_photo_path, it.after_photo_path])
          .filter((p): p is string => typeof p === "string" && p.startsWith(expectedPrefix))
      )
    );

    const signedUrlMap = new Map<string, string>();
    if (photoPathsToSign.length > 0) {
      const { data: signedList, error: signError } = await supabaseAdmin.storage
        .from(BUCKET_NAME)
        .createSignedUrls(photoPathsToSign, SIGNED_URL_TTL_SECONDS);

      if (signError) {
        console.error("public-tracker signed URL generation failed:", signError.message);
      } else if (Array.isArray(signedList)) {
        for (const entry of signedList) {
          if (entry.path && entry.signedUrl) {
            signedUrlMap.set(entry.path, entry.signedUrl);
          }
        }
      }
    }

    const items = rawItems.map((it) => ({
      id: it.id,
      garment_name: it.garment_name,
      service_type: it.service_type,
      measurement_specs: it.measurement_specs || {},
      price: it.price,
      before_photo_url:
        it.before_photo_path && it.before_photo_path.startsWith(expectedPrefix)
          ? signedUrlMap.get(it.before_photo_path) || null
          : null,
      after_photo_url:
        it.after_photo_path && it.after_photo_path.startsWith(expectedPrefix)
          ? signedUrlMap.get(it.after_photo_path) || null
          : null,
    }));

    return jsonResponse(
      {
        found: true,
        mode: "detail",
        order: {
          ticket_code: order.ticket_code,
          customer_name: order.customer_name,
          order_type: order.order_type || "walk_in",
          is_warranty: Boolean(order.is_warranty),
          voucher_code: order.voucher_code || null,
          discount_amount: Math.max(0, Number(order.discount_amount || 0)),
          inbound_courier: order.inbound_courier || null,
          inbound_tracking: order.inbound_tracking || null,
          outbound_courier: order.outbound_courier || null,
          outbound_tracking: order.outbound_tracking || null,
          status: order.status,
          total_amount: order.total_amount,
          paid_amount: order.paid_amount,
          payment_status: order.payment_status,
          estimated_done_date: order.estimated_done_date,
          notes: order.notes,
          created_at: order.created_at,
          updated_at: order.updated_at,
        },
        items,
        logs: logsResult.data || [],
      },
      origin
    );
  }

  return jsonResponse({ found: false, error: "Aksi tidak dikenal." }, origin, 400);
});
