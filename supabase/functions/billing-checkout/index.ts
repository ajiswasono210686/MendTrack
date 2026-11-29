import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
    if (url.protocol === "https:" && url.hostname.endsWith(".vercel.app")) {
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

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin");

  if (!isAllowedOrigin(origin)) {
    return jsonResponse({ ok: false, error: "Origin tidak diizinkan." }, origin, 403);
  }

  if (req.method === "OPTIONS") {
    return new Response("ok", { status: 200, headers: corsHeaders(origin) });
  }

  if (req.method !== "POST") {
    return jsonResponse({ ok: false, error: "Metode tidak diizinkan." }, origin, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ ok: false, error: "Konfigurasi server belum lengkap." }, origin, 500);
  }

  const authHeader = req.headers.get("authorization") || "";
  const tokenMatch = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  const jwt = tokenMatch ? tokenMatch[1].trim() : "";
  if (!jwt) {
    return jsonResponse({ ok: false, error: "Token autentikasi wajib disertakan." }, origin, 401);
  }

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: userData, error: userErr } = await supabaseAdmin.auth.getUser(jwt);
  if (userErr || !userData?.user) {
    return jsonResponse({ ok: false, error: "Sesi autentikasi tidak valid." }, origin, 401);
  }
  const caller = userData.user;
  if (!caller.email_confirmed_at) {
    return jsonResponse({ ok: false, error: "Email akun belum terverifikasi." }, origin, 403);
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse({ ok: false, error: "Payload tidak valid." }, origin, 400);
    }
  } catch {
    return jsonResponse({ ok: false, error: "Format JSON tidak valid." }, origin, 400);
  }

  const tenantId = String(body.tenant_id || "").trim();
  const billingCycle = String(body.billing_cycle || "monthly").trim().toLowerCase();

  if (!UUID_REGEX.test(tenantId)) {
    return jsonResponse({ ok: false, error: "Tenant ID tidak valid." }, origin, 400);
  }
  if (billingCycle !== "monthly" && billingCycle !== "yearly") {
    return jsonResponse({ ok: false, error: "Siklus tagihan harus monthly atau yearly." }, origin, 400);
  }

  const { data: membership, error: memErr } = await supabaseAdmin
    .from("tenant_members")
    .select("role, is_active")
    .eq("tenant_id", tenantId)
    .eq("user_id", caller.id)
    .eq("is_active", true)
    .maybeSingle();

  if (memErr || !membership || membership.role !== "owner") {
    return jsonResponse(
      { ok: false, error: "Hanya Pemilik (Owner) workshop yang dapat mengelola langganan." },
      origin,
      403
    );
  }

  const { data: tenant, error: tenantErr } = await supabaseAdmin
    .from("tenants")
    .select("id, name, slug, currency, is_active")
    .eq("id", tenantId)
    .eq("is_active", true)
    .maybeSingle();

  if (tenantErr || !tenant) {
    return jsonResponse({ ok: false, error: "Workshop tidak ditemukan atau tidak aktif." }, origin, 404);
  }

  const { data: plan } = await supabaseAdmin
    .from("plans")
    .select("code, price_usd_monthly, price_usd_yearly, price_idr_monthly, price_idr_yearly")
    .eq("code", "pro")
    .maybeSingle();

  const manualWhatsapp = String(Deno.env.get("BILLING_MANUAL_WHATSAPP") || "")
    .replace(/[^0-9]/g, "");
  const rawCheckoutUrl =
    billingCycle === "yearly"
      ? String(Deno.env.get("GUMROAD_CHECKOUT_URL_YEARLY") || "").trim()
      : String(Deno.env.get("GUMROAD_CHECKOUT_URL_MONTHLY") || "").trim();

  if (!rawCheckoutUrl) {
    const fallbackAmount =
      tenant.currency === "IDR"
        ? Number(billingCycle === "yearly" ? plan?.price_idr_yearly ?? 1450000 : plan?.price_idr_monthly ?? 145000)
        : Number(billingCycle === "yearly" ? plan?.price_usd_yearly ?? 90 : plan?.price_usd_monthly ?? 9);

    return jsonResponse(
      {
        ok: true,
        mode: "manual_fallback",
        provider: "manual",
        billing_cycle: billingCycle,
        currency: tenant.currency === "IDR" ? "IDR" : "USD",
        amount: fallbackAmount,
        manual_whatsapp: manualWhatsapp,
        tenant_slug: tenant.slug,
      },
      origin,
      200
    );
  }

  try {
    const checkoutUrl = new URL(rawCheckoutUrl);
    checkoutUrl.searchParams.set("wanted", "true");
    if (caller.email) {
      checkoutUrl.searchParams.set("email", caller.email);
    }
    checkoutUrl.searchParams.set("tenant_id", tenant.id);
    checkoutUrl.searchParams.set("tenant_slug", tenant.slug);
    checkoutUrl.searchParams.set("billing_cycle", billingCycle);

    return jsonResponse(
      {
        ok: true,
        mode: "gumroad_checkout",
        provider: "gumroad",
        billing_cycle: billingCycle,
        checkout_url: checkoutUrl.toString(),
        manual_whatsapp: manualWhatsapp,
      },
      origin,
      200
    );
  } catch {
    return jsonResponse(
      { ok: false, error: "URL checkout Gumroad pada konfigurasi server tidak valid." },
      origin,
      500
    );
  }
});
