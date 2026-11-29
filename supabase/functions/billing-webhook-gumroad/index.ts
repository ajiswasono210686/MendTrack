import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function constantTimeEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

function parseFormOrJson(contentType: string, rawText: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (contentType.includes("application/json")) {
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (v !== null && typeof v === "object") {
            for (const [nk, nv] of Object.entries(v as Record<string, unknown>)) {
              out[`${k}[${nk}]`] = String(nv ?? "");
            }
          } else {
            out[k] = String(v ?? "");
          }
        }
      }
    } catch {
      // handled by empty object check below
    }
    return out;
  }

  const params = new URLSearchParams(rawText);
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

function inferBillingCycle(payload: Record<string, string>): "monthly" | "yearly" {
  const recurrence = String(
    payload.recurrence || payload["url_params[billing_cycle]"] || payload.billing_cycle || ""
  )
    .trim()
    .toLowerCase();
  if (recurrence.includes("year") || recurrence.includes("annual")) {
    return "yearly";
  }
  return "monthly";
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

function parseGumroadPriceUsd(rawPrice: string): number {
  const cleaned = String(rawPrice || "").replace(/[^0-9.]/g, "");
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num <= 0) return 0;
  // Gumroad Ping sends `price` in cents (e.g. 900 = $9.00)
  return cleaned.includes(".") ? Number(num.toFixed(2)) : Number((num / 100).toFixed(2));
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ ok: false, error: "Method not allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json" },
    });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const expectedToken = String(Deno.env.get("GUMROAD_WEBHOOK_TOKEN") || "").trim();
  const expectedSellerId = String(Deno.env.get("GUMROAD_SELLER_ID") || "").trim();

  if (!supabaseUrl || !serviceRoleKey || !expectedToken || !expectedSellerId) {
    return new Response(
      JSON.stringify({ ok: false, error: "Webhook configuration incomplete" }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }

  const url = new URL(req.url);
  const providedToken = String(
    url.searchParams.get("token") || req.headers.get("x-webhook-token") || ""
  ).trim();

  if (!constantTimeEqual(providedToken, expectedToken)) {
    return new Response(JSON.stringify({ ok: false, error: "Invalid webhook token" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  const rawText = await req.text();
  const contentType = String(req.headers.get("content-type") || "").toLowerCase();
  const payload = parseFormOrJson(contentType, rawText);

  const sellerId = String(payload.seller_id || "").trim();
  if (!constantTimeEqual(sellerId, expectedSellerId)) {
    return new Response(JSON.stringify({ ok: false, error: "Seller mismatch" }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });
  }

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const resourceName = String(payload.resource_name || "sale").trim().toLowerCase();
  const saleId = String(payload.sale_id || "").trim();
  const subscriptionId = String(payload.subscription_id || "").trim();
  const licenseKey = String(payload.license_key || "").trim().toUpperCase();
  const buyerEmail = String(payload.email || payload.purchaser_email || "").trim().toLowerCase();
  const isRefunded = payload.refunded === "true" || resourceName === "refund";
  const isDisputed = payload.disputed === "true" || resourceName === "dispute";
  const eventTimestamp = String(payload.sale_timestamp || payload.ended_at || payload.cancelled_at || "").trim();

  const providerEventId = [
    resourceName,
    saleId || subscriptionId || licenseKey || "evt",
    eventTimestamp || (isRefunded ? "refunded" : isDisputed ? "disputed" : "ok"),
  ].join(":");

  // Idempotency gate via unique (provider, provider_event_id)
  const { data: insertedEvt, error: evtInsertErr } = await supabaseAdmin
    .from("billing_webhook_events")
    .insert({
      provider: "gumroad",
      provider_event_id: providerEventId,
      event_type: resourceName,
      processing_status: "received",
      payload,
    })
    .select("id")
    .maybeSingle();

  if (evtInsertErr) {
    if (evtInsertErr.code === "23505") {
      return new Response(JSON.stringify({ ok: true, idempotent: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ok: false, error: evtInsertErr.message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }

  const eventRowId = insertedEvt?.id || null;

  try {
    // Resolve tenant_id via url_params[tenant_id], gumroad_subscription_id, or gumroad_license_key
    let tenantId = String(
      payload["url_params[tenant_id]"] || payload.tenant_id || ""
    ).trim();
    if (!UUID_REGEX.test(tenantId)) {
      tenantId = "";
    }

    if (!tenantId && subscriptionId) {
      const { data: subBySubId } = await supabaseAdmin
        .from("tenant_subscriptions")
        .select("tenant_id")
        .eq("gumroad_subscription_id", subscriptionId)
        .maybeSingle();
      if (subBySubId?.tenant_id) tenantId = subBySubId.tenant_id;
    }

    if (!tenantId && licenseKey) {
      const { data: subByKey } = await supabaseAdmin
        .from("tenant_subscriptions")
        .select("tenant_id")
        .ilike("gumroad_license_key", licenseKey)
        .maybeSingle();
      if (subByKey?.tenant_id) tenantId = subByKey.tenant_id;
    }

    if (!tenantId) {
      if (eventRowId) {
        await supabaseAdmin
          .from("billing_webhook_events")
          .update({
            processing_status: "ignored",
            error_message: "Tenant not matched; owner can redeem via Gumroad License Key in /admin.",
            processed_at: new Date().toISOString(),
          })
          .eq("id", eventRowId);
      }
      return new Response(
        JSON.stringify({ ok: true, matched: false, note: "Awaiting license key redemption" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    const { data: existingSub } = await supabaseAdmin
      .from("tenant_subscriptions")
      .select("*")
      .eq("tenant_id", tenantId)
      .maybeSingle();

    const now = new Date();
    const billingCycle = inferBillingCycle(payload);
    let invoiceId: string | null = null;

    if (isRefunded || isDisputed) {
      if (saleId) {
        const { data: invRow } = await supabaseAdmin
          .from("billing_invoices")
          .update({ status: "refunded" })
          .eq("provider", "gumroad")
          .eq("provider_invoice_id", saleId)
          .select("id")
          .maybeSingle();
        invoiceId = invRow?.id || null;
      }

      await supabaseAdmin
        .from("tenant_subscriptions")
        .upsert({
          tenant_id: tenantId,
          plan_code: "pro",
          status: "expired",
          provider: "gumroad",
          current_period_end: now.toISOString(),
          grace_ends_at: null,
        });
    } else if (resourceName === "subscription_ended") {
      await supabaseAdmin
        .from("tenant_subscriptions")
        .upsert({
          tenant_id: tenantId,
          plan_code: "pro",
          status: "expired",
          provider: "gumroad",
          gumroad_subscription_id: subscriptionId || existingSub?.gumroad_subscription_id || null,
          current_period_end: now.toISOString(),
          grace_ends_at: null,
        });
    } else if (resourceName === "cancellation") {
      await supabaseAdmin
        .from("tenant_subscriptions")
        .upsert({
          tenant_id: tenantId,
          plan_code: "pro",
          status: "canceled",
          billing_cycle: existingSub?.billing_cycle || billingCycle,
          provider: "gumroad",
          gumroad_subscription_id: subscriptionId || existingSub?.gumroad_subscription_id || null,
          current_period_end: existingSub?.current_period_end || now.toISOString(),
        });
    } else if (resourceName === "subscription_payment_failed") {
      const baseEnd =
        existingSub?.current_period_end && new Date(existingSub.current_period_end) > now
          ? new Date(existingSub.current_period_end)
          : now;
      const graceEnd = new Date(baseEnd.getTime() + 3 * 24 * 60 * 60 * 1000);
      await supabaseAdmin
        .from("tenant_subscriptions")
        .upsert({
          tenant_id: tenantId,
          plan_code: "pro",
          status: "past_due",
          billing_cycle: existingSub?.billing_cycle || billingCycle,
          provider: "gumroad",
          gumroad_subscription_id: subscriptionId || existingSub?.gumroad_subscription_id || null,
          grace_ends_at: graceEnd.toISOString(),
        });
    } else {
      // sale / subscription_restarted / subscription_updated
      const baseStart =
        existingSub?.status === "active" &&
        existingSub?.current_period_end &&
        new Date(existingSub.current_period_end) > now
          ? new Date(existingSub.current_period_end)
          : now;
      const periodEnd = addPeriod(baseStart, billingCycle);
      const amountUsd =
        parseGumroadPriceUsd(payload.price || "") || (billingCycle === "yearly" ? 90 : 9);

      if (saleId) {
        const { data: existingInv } = await supabaseAdmin
          .from("billing_invoices")
          .select("id, status")
          .eq("provider", "gumroad")
          .eq("provider_invoice_id", saleId)
          .maybeSingle();

        if (existingInv?.id) {
          invoiceId = existingInv.id;
        } else {
          const { data: newInv } = await supabaseAdmin
            .from("billing_invoices")
            .insert({
              tenant_id: tenantId,
              plan_code: "pro",
              billing_cycle: billingCycle,
              provider: "gumroad",
              provider_invoice_id: saleId,
              currency: "USD",
              amount: amountUsd,
              status: "paid",
              period_start: baseStart.toISOString(),
              period_end: periodEnd.toISOString(),
              paid_at: now.toISOString(),
              metadata: {
                resource_name: resourceName,
                buyer_email: buyerEmail || null,
                gumroad_subscription_id: subscriptionId || null,
              },
            })
            .select("id")
            .maybeSingle();
          invoiceId = newInv?.id || null;
        }
      }

      await supabaseAdmin
        .from("tenant_subscriptions")
        .upsert({
          tenant_id: tenantId,
          plan_code: "pro",
          status: "active",
          billing_cycle: billingCycle,
          provider: "gumroad",
          gumroad_license_key: licenseKey || existingSub?.gumroad_license_key || null,
          gumroad_subscription_id: subscriptionId || existingSub?.gumroad_subscription_id || null,
          gumroad_sale_id: saleId || existingSub?.gumroad_sale_id || null,
          provider_customer_email: buyerEmail || existingSub?.provider_customer_email || null,
          current_period_start: existingSub?.current_period_start || now.toISOString(),
          current_period_end: periodEnd.toISOString(),
          grace_ends_at: null,
        });
    }

    if (eventRowId) {
      await supabaseAdmin
        .from("billing_webhook_events")
        .update({
          tenant_id: tenantId,
          invoice_id: invoiceId,
          processing_status: "processed",
          processed_at: new Date().toISOString(),
        })
        .eq("id", eventRowId);
    }

    return new Response(JSON.stringify({ ok: true, tenant_id: tenantId }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (eventRowId) {
      await supabaseAdmin
        .from("billing_webhook_events")
        .update({
          processing_status: "failed",
          error_message: errMsg.slice(0, 500),
          processed_at: new Date().toISOString(),
        })
        .eq("id", eventRowId);
    }
    return new Response(JSON.stringify({ ok: false, error: errMsg }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
