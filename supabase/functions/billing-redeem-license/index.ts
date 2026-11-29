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

function addPeriod(base: Date, cycle: "monthly" | "yearly"): Date {
  const next = new Date(base.getTime());
  if (cycle === "yearly") {
    next.setUTCFullYear(next.getUTCFullYear() + 1);
  } else {
    next.setUTCMonth(next.getUTCMonth() + 1);
  }
  return next;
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
  const gumroadProductId = String(Deno.env.get("GUMROAD_PRODUCT_ID") || "").trim();

  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ ok: false, error: "Konfigurasi server belum lengkap." }, origin, 500);
  }
  if (!gumroadProductId) {
    return jsonResponse(
      { ok: false, code: "GUMROAD_NOT_CONFIGURED", error: "Integrasi verifikasi License Key Gumroad belum dikonfigurasi." },
      origin,
      503
    );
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
  const licenseKey = String(body.license_key || "").trim().toUpperCase();

  if (!UUID_REGEX.test(tenantId)) {
    return jsonResponse({ ok: false, error: "Tenant ID tidak valid." }, origin, 400);
  }
  if (licenseKey.length < 8 || licenseKey.length > 120) {
    return jsonResponse({ ok: false, code: "INVALID_KEY", error: "Format License Key tidak valid." }, origin, 400);
  }

  const { data: membership } = await supabaseAdmin
    .from("tenant_members")
    .select("role, is_active")
    .eq("tenant_id", tenantId)
    .eq("user_id", caller.id)
    .eq("is_active", true)
    .maybeSingle();

  if (!membership || membership.role !== "owner") {
    return jsonResponse(
      { ok: false, error: "Hanya Pemilik (Owner) workshop yang dapat mengaktifkan License Key." },
      origin,
      403
    );
  }

  // Ensure license key is not bound to a different workshop
  const { data: boundSub } = await supabaseAdmin
    .from("tenant_subscriptions")
    .select("tenant_id")
    .ilike("gumroad_license_key", licenseKey)
    .maybeSingle();

  if (boundSub && boundSub.tenant_id !== tenantId) {
    return jsonResponse(
      {
        ok: false,
        code: "LICENSE_ALREADY_BOUND",
        error: "License Key ini sudah tertaut ke workshop lain.",
      },
      origin,
      409
    );
  }

  // Verify against Gumroad License API
  const formBody = new URLSearchParams({
    product_id: gumroadProductId,
    license_key: licenseKey,
    increment_uses_count: "false",
  });

  let verifyRes: Response;
  let verifyJson: Record<string, unknown>;
  try {
    verifyRes = await fetch("https://api.gumroad.com/v2/licenses/verify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody.toString(),
    });
    verifyJson = await verifyRes.json();
  } catch {
    return jsonResponse(
      { ok: false, code: "GUMROAD_UNREACHABLE", error: "Gagal menghubungi server verifikasi Gumroad. Coba lagi sebentar." },
      origin,
      502
    );
  }

  if (!verifyRes.ok || verifyJson?.success !== true) {
    return jsonResponse(
      {
        ok: false,
        code: "LICENSE_INVALID",
        error: "License Key tidak valid atau tidak cocok dengan produk MendTrack Pro.",
      },
      origin,
      400
    );
  }

  const purchase = (verifyJson.purchase || {}) as Record<string, unknown>;
  if (purchase.refunded === true || purchase.chargebacked === true || purchase.disputed === true) {
    return jsonResponse(
      {
        ok: false,
        code: "LICENSE_REFUNDED",
        error: "License Key ini sudah direfund atau dibatalkan.",
      },
      origin,
      400
    );
  }

  const now = new Date();
  if (purchase.subscription_ended_at) {
    const endedAt = new Date(String(purchase.subscription_ended_at));
    if (!Number.isNaN(endedAt.getTime()) && endedAt <= now) {
      return jsonResponse(
        {
          ok: false,
          code: "LICENSE_ENDED",
          error: "Langganan pada License Key ini sudah berakhir.",
        },
        origin,
        400
      );
    }
  }

  const recurrenceRaw = String(purchase.recurrence || "").toLowerCase();
  const billingCycle: "monthly" | "yearly" =
    recurrenceRaw.includes("year") || recurrenceRaw.includes("annual") ? "yearly" : "monthly";
  const saleId = String(purchase.sale_id || purchase.id || "").trim();
  const subscriptionId = String(purchase.subscription_id || "").trim();
  const buyerEmail = String(purchase.email || caller.email || "").trim().toLowerCase();
  const rawPrice = Number(purchase.price || 0);
  const amountUsd =
    Number.isFinite(rawPrice) && rawPrice > 0
      ? Number((rawPrice / 100).toFixed(2))
      : billingCycle === "yearly"
        ? 90
        : 9;

  const { data: existingSub } = await supabaseAdmin
    .from("tenant_subscriptions")
    .select("*")
    .eq("tenant_id", tenantId)
    .maybeSingle();

  const alreadySameSale = saleId && existingSub?.gumroad_sale_id === saleId;
  let periodStart = now;
  let periodEnd = addPeriod(now, billingCycle);

  if (alreadySameSale && existingSub?.current_period_end && new Date(existingSub.current_period_end) > now) {
    periodStart = existingSub.current_period_start
      ? new Date(existingSub.current_period_start)
      : now;
    periodEnd = new Date(existingSub.current_period_end);
  } else if (
    !alreadySameSale &&
    existingSub?.status === "active" &&
    existingSub?.current_period_end &&
    new Date(existingSub.current_period_end) > now
  ) {
    periodStart = new Date(existingSub.current_period_end);
    periodEnd = addPeriod(periodStart, billingCycle);
  }

  const nextStatus = purchase.subscription_cancelled_at ? "canceled" : "active";

  const { error: upsertErr } = await supabaseAdmin
    .from("tenant_subscriptions")
    .upsert({
      tenant_id: tenantId,
      plan_code: "pro",
      status: nextStatus,
      billing_cycle: billingCycle,
      provider: "gumroad",
      gumroad_license_key: licenseKey,
      gumroad_subscription_id: subscriptionId || existingSub?.gumroad_subscription_id || null,
      gumroad_sale_id: saleId || existingSub?.gumroad_sale_id || null,
      provider_customer_email: buyerEmail || null,
      current_period_start: periodStart.toISOString(),
      current_period_end: periodEnd.toISOString(),
      grace_ends_at: null,
    });

  if (upsertErr) {
    return jsonResponse({ ok: false, error: upsertErr.message }, origin, 500);
  }

  if (saleId) {
    const { data: existingInv } = await supabaseAdmin
      .from("billing_invoices")
      .select("id")
      .eq("provider", "gumroad")
      .eq("provider_invoice_id", saleId)
      .maybeSingle();

    if (!existingInv) {
      await supabaseAdmin.from("billing_invoices").insert({
        tenant_id: tenantId,
        plan_code: "pro",
        billing_cycle: billingCycle,
        provider: "gumroad",
        provider_invoice_id: saleId,
        currency: "USD",
        amount: amountUsd,
        status: "paid",
        period_start: periodStart.toISOString(),
        period_end: periodEnd.toISOString(),
        paid_at: now.toISOString(),
        metadata: {
          redeemed_via: "license_key",
          buyer_email: buyerEmail || null,
          gumroad_subscription_id: subscriptionId || null,
        },
      });
    }
  }

  return jsonResponse(
    {
      ok: true,
      status: nextStatus,
      billing_cycle: billingCycle,
      current_period_end: periodEnd.toISOString(),
    },
    origin,
    200
  );
});
