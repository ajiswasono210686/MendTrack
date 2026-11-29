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

function resolveEffectiveStatus(sub: Record<string, unknown> | undefined, nowMs: number): string {
  if (!sub) return "expired";
  const status = String(sub.status || "expired");
  const trialEnds = sub.trial_ends_at ? new Date(String(sub.trial_ends_at)).getTime() : 0;
  const periodEnd = sub.current_period_end ? new Date(String(sub.current_period_end)).getTime() : 0;
  const graceEnds = sub.grace_ends_at ? new Date(String(sub.grace_ends_at)).getTime() : 0;
  const threeDaysMs = 3 * 24 * 60 * 60 * 1000;

  if (status === "trialing" && trialEnds > nowMs) return "trialing";
  if (status === "active" && (!periodEnd || periodEnd > nowMs)) return "active";
  if (status === "active" && periodEnd && periodEnd + threeDaysMs > nowMs) return "past_due";
  if (status === "past_due" && graceEnds > nowMs) return "past_due";
  if (status === "canceled" && periodEnd > nowMs) return "canceled";
  return "expired";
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

  // Strict platform_admins gate (zero cross-tenant RLS loosening)
  const { data: adminRow, error: adminErr } = await supabaseAdmin
    .from("platform_admins")
    .select("user_id, email, display_name, is_active")
    .eq("user_id", caller.id)
    .eq("is_active", true)
    .maybeSingle();

  if (adminErr || !adminRow) {
    return jsonResponse(
      { ok: false, code: "FORBIDDEN_PLATFORM_ADMIN", error: "Akses ditolak. Akun Anda tidak terdaftar sebagai Super Admin." },
      origin,
      403
    );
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

  const action = String(body.action || "overview").trim().toLowerCase();

  try {
    if (action === "overview" || action === "tenants") {
      const now = new Date();
      const nowMs = now.getTime();
      const d7Iso = new Date(nowMs - 7 * 86400000).toISOString();
      const d14Iso = new Date(nowMs - 14 * 86400000).toISOString();
      const d30Iso = new Date(nowMs - 30 * 86400000).toISOString();
      const d30Date = new Date(nowMs - 30 * 86400000).toISOString().slice(0, 10);
      const monthStartIso = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();

      const [
        tenantsRes,
        subsRes,
        plansRes,
        membersRes,
        ordersRes,
        quotesRes,
        metricsRes,
        emailsRes,
        webhooksRes,
        invoicesRes,
        storageRes,
      ] = await Promise.all([
        supabaseAdmin
          .from("tenants")
          .select("id, name, slug, locale, currency, timezone, admin_phone, notification_email, is_active, created_at")
          .order("created_at", { ascending: false }),
        supabaseAdmin.from("tenant_subscriptions").select("*"),
        supabaseAdmin.from("plans").select("*").order("code", { ascending: true }),
        supabaseAdmin
          .from("tenant_members")
          .select("tenant_id, user_id, role, is_active, display_name"),
        supabaseAdmin
          .from("orders")
          .select("tenant_id, order_type, created_at"),
        supabaseAdmin
          .from("quote_requests")
          .select("tenant_id, status, created_at"),
        supabaseAdmin
          .from("tenant_daily_metrics")
          .select("tenant_id, metric_date, tracker_visits")
          .gte("metric_date", d30Date),
        supabaseAdmin
          .from("email_logs")
          .select("tenant_id, status, created_at")
          .gte("created_at", d7Iso),
        supabaseAdmin
          .from("billing_webhook_events")
          .select("id, provider, event_type, tenant_id, processing_status, error_message, received_at")
          .order("received_at", { ascending: false })
          .limit(20),
        supabaseAdmin
          .from("billing_invoices")
          .select("tenant_id, currency, amount, billing_cycle, status, paid_at, created_at")
          .eq("status", "paid")
          .order("created_at", { ascending: false }),
        supabaseAdmin.rpc("get_all_tenant_storage_usage"),
      ]);

      const tenants = tenantsRes.data || [];
      const subs = subsRes.data || [];
      const plans = plansRes.data || [];
      const members = membersRes.data || [];
      const orders = ordersRes.data || [];
      const quotes = quotesRes.data || [];
      const dailyMetrics = metricsRes.data || [];
      const recentEmails = emailsRes.data || [];
      const recentWebhooks = webhooksRes.data || [];
      const paidInvoices = invoicesRes.data || [];
      const storageRows = Array.isArray(storageRes.data) ? storageRes.data : [];

      const subMap = new Map<string, Record<string, unknown>>();
      for (const s of subs) subMap.set(String(s.tenant_id), s as Record<string, unknown>);

      const planMap = new Map<string, Record<string, unknown>>();
      for (const p of plans) planMap.set(String(p.code), p as Record<string, unknown>);

      const storageMap = new Map<string, { bytes: number; count: number }>();
      let totalStorageBytes = 0;
      for (const r of storageRows) {
        const bytes = Number(r.storage_bytes || 0);
        const count = Number(r.object_count || 0);
        totalStorageBytes += bytes;
        storageMap.set(String(r.tenant_id), { bytes, count });
      }

      const activeMemberCountMap = new Map<string, number>();
      const ownerNameMap = new Map<string, string>();
      for (const m of members) {
        const tid = String(m.tenant_id);
        if (m.is_active) {
          activeMemberCountMap.set(tid, (activeMemberCountMap.get(tid) || 0) + 1);
          if (m.role === "owner" && !ownerNameMap.has(tid)) {
            ownerNameMap.set(tid, String(m.display_name || "Owner"));
          }
        }
      }

      const monthlyOrdersMap = new Map<string, number>();
      const totalOrdersMap = new Map<string, number>();
      const lastActivityMap = new Map<string, number>();
      const wawSet = new Set<string>();
      const mawSet = new Set<string>();
      let orders30d = 0;
      let walkInCount = 0;
      let mailInCount = 0;

      const d7Ms = nowMs - 7 * 86400000;
      const d14Ms = nowMs - 14 * 86400000;
      const d30Ms = nowMs - 30 * 86400000;
      const monthStartMs = new Date(monthStartIso).getTime();

      for (const o of orders) {
        const tid = String(o.tenant_id);
        const ts = o.created_at ? new Date(String(o.created_at)).getTime() : 0;
        totalOrdersMap.set(tid, (totalOrdersMap.get(tid) || 0) + 1);
        if (ts >= monthStartMs) {
          monthlyOrdersMap.set(tid, (monthlyOrdersMap.get(tid) || 0) + 1);
        }
        if (ts >= d30Ms) {
          orders30d++;
          mawSet.add(tid);
        }
        if (ts >= d7Ms) {
          wawSet.add(tid);
        }
        if (ts > (lastActivityMap.get(tid) || 0)) {
          lastActivityMap.set(tid, ts);
        }
        if (o.order_type === "mail_in") mailInCount++;
        else walkInCount++;
      }

      let quotes30d = 0;
      for (const q of quotes) {
        const tid = String(q.tenant_id);
        const ts = q.created_at ? new Date(String(q.created_at)).getTime() : 0;
        if (ts >= d30Ms) {
          quotes30d++;
          mawSet.add(tid);
        }
        if (ts >= d7Ms) wawSet.add(tid);
        if (ts > (lastActivityMap.get(tid) || 0)) {
          lastActivityMap.set(tid, ts);
        }
      }

      const visits30dByTenant = new Map<string, number>();
      let totalTrackerVisits30d = 0;
      let totalTrackerVisits7d = 0;
      const d7Date = new Date(d7Ms).toISOString().slice(0, 10);
      for (const m of dailyMetrics) {
        const tid = String(m.tenant_id);
        const v = Number(m.tracker_visits || 0);
        totalTrackerVisits30d += v;
        if (String(m.metric_date) >= d7Date) totalTrackerVisits7d += v;
        visits30dByTenant.set(tid, (visits30dByTenant.get(tid) || 0) + v);
      }

      // Latest paid invoice per tenant to attribute MRR currency accurately (USD vs manual IDR)
      const latestPaidInvoiceMap = new Map<string, Record<string, unknown>>();
      for (const inv of paidInvoices) {
        const tid = String(inv.tenant_id);
        if (!latestPaidInvoiceMap.has(tid)) {
          latestPaidInvoiceMap.set(tid, inv as Record<string, unknown>);
        }
      }

      let newWorkshops7d = 0;
      let newWorkshops30d = 0;
      let trialingCount = 0;
      let activePaidCount = 0;
      let pastDueCount = 0;
      let expiredCount = 0;
      let suspendedCount = 0;
      let mrrUsd = 0;
      let mrrIdr = 0;
      const churnRiskList: Array<Record<string, unknown>> = [];

      const defaultProPlan = planMap.get("pro");
      const defaultMaxStorage = Number(defaultProPlan?.max_storage_bytes ?? 5368709120);

      const directory = tenants.map((t) => {
        const tid = String(t.id);
        const createdMs = t.created_at ? new Date(String(t.created_at)).getTime() : 0;
        if (createdMs >= d7Ms) newWorkshops7d++;
        if (createdMs >= d30Ms) newWorkshops30d++;
        if (!t.is_active) suspendedCount++;

        const sub = subMap.get(tid);
        const effStatus = resolveEffectiveStatus(sub, nowMs);
        if (effStatus === "trialing") trialingCount++;
        else if (effStatus === "active" || effStatus === "canceled") activePaidCount++;
        else if (effStatus === "past_due") pastDueCount++;
        else expiredCount++;

        if (effStatus === "active" || effStatus === "past_due") {
          const latestInv = latestPaidInvoiceMap.get(tid);
          const cycle = String(sub?.billing_cycle || latestInv?.billing_cycle || "monthly");
          const invCurrency = String(latestInv?.currency || "USD").toUpperCase();
          const invAmount = Number(latestInv?.amount || 0);
          if (invCurrency === "IDR") {
            const monthlyEq =
              invAmount > 0
                ? cycle === "yearly"
                  ? invAmount / 12
                  : invAmount
                : Number(defaultProPlan?.price_idr_monthly ?? 145000);
            mrrIdr += monthlyEq;
          } else {
            const monthlyEq =
              invAmount > 0
                ? cycle === "yearly"
                  ? invAmount / 12
                  : invAmount
                : Number(defaultProPlan?.price_usd_monthly ?? 9);
            mrrUsd += monthlyEq;
          }
        }

        const storage = storageMap.get(tid) || { bytes: 0, count: 0 };
        const plan = planMap.get(String(sub?.plan_code || "pro")) || defaultProPlan;
        const maxBytes = Number(plan?.max_storage_bytes ?? defaultMaxStorage);
        const lastActMs = lastActivityMap.get(tid) || 0;
        const totalOrders = totalOrdersMap.get(tid) || 0;
        const isChurnRisk =
          Boolean(t.is_active) &&
          totalOrders > 0 &&
          lastActMs > 0 &&
          lastActMs < d14Ms;

        if (isChurnRisk) {
          churnRiskList.push({
            tenant_id: tid,
            name: t.name,
            slug: t.slug,
            effective_status: effStatus,
            total_orders: totalOrders,
            last_activity_at: new Date(lastActMs).toISOString(),
          });
        }

        return {
          id: tid,
          name: t.name,
          slug: t.slug,
          locale: t.locale,
          currency: t.currency,
          admin_phone: t.admin_phone,
          notification_email: t.notification_email,
          owner_name: ownerNameMap.get(tid) || "-",
          is_active: Boolean(t.is_active),
          created_at: t.created_at,
          subscription: {
            plan_code: String(sub?.plan_code || "pro"),
            raw_status: String(sub?.status || "expired"),
            effective_status: effStatus,
            billing_cycle: String(sub?.billing_cycle || "none"),
            provider: String(sub?.provider || "none"),
            trial_ends_at: sub?.trial_ends_at || null,
            current_period_end: sub?.current_period_end || null,
            grace_ends_at: sub?.grace_ends_at || null,
            manual_override_note: sub?.manual_override_note || null,
          },
          metrics: {
            monthly_orders: monthlyOrdersMap.get(tid) || 0,
            total_orders: totalOrders,
            active_members: activeMemberCountMap.get(tid) || 0,
            storage_bytes: storage.bytes,
            storage_objects: storage.count,
            max_storage_bytes: maxBytes,
            storage_percent: maxBytes > 0 ? Math.min(100, Math.round((storage.bytes / maxBytes) * 1000) / 10) : 0,
            tracker_visits_30d: visits30dByTenant.get(tid) || 0,
            last_activity_at: lastActMs ? new Date(lastActMs).toISOString() : null,
            is_churn_risk: isChurnRisk,
          },
        };
      });

      const emailSent7d = recentEmails.filter((e) => e.status === "sent").length;
      const emailFailed7d = recentEmails.filter((e) => e.status === "failed").length;
      const emailSkipped7d = recentEmails.filter((e) => e.status === "skipped").length;
      const webhookFailedCount = recentWebhooks.filter((w) => w.processing_status === "failed").length;

      return jsonResponse(
        {
          ok: true,
          admin: {
            email: adminRow.email,
            display_name: adminRow.display_name,
          },
          kpis: {
            total_workshops: tenants.length,
            active_workshops: tenants.filter((t) => t.is_active).length,
            suspended_workshops: suspendedCount,
            new_workshops_7d: newWorkshops7d,
            new_workshops_30d: newWorkshops30d,
            waw: wawSet.size,
            maw: mawSet.size,
            churn_risk_count: churnRiskList.length,
            trialing_count: trialingCount,
            active_paid_count: activePaidCount,
            past_due_count: pastDueCount,
            expired_count: expiredCount,
            mrr_usd: Number(mrrUsd.toFixed(2)),
            mrr_idr: Math.round(mrrIdr),
            total_orders: orders.length,
            orders_30d: orders30d,
            walk_in_orders: walkInCount,
            mail_in_orders: mailInCount,
            total_quotes: quotes.length,
            quotes_30d: quotes30d,
            tracker_visits_7d: totalTrackerVisits7d,
            tracker_visits_30d: totalTrackerVisits30d,
            total_storage_bytes: totalStorageBytes,
            email_sent_7d: emailSent7d,
            email_failed_7d: emailFailed7d,
            email_skipped_7d: emailSkipped7d,
            webhook_failed_recent: webhookFailedCount,
          },
          churn_risk: churnRiskList.slice(0, 20),
          recent_webhooks: recentWebhooks,
          plans,
          tenants: directory,
        },
        origin,
        200
      );
    }

    if (action === "tenant_action") {
      const subAction = String(body.sub_action || "").trim().toLowerCase();
      const targetTenantId = String(body.tenant_id || "").trim();
      const reason = String(body.reason || "").trim();

      if (!UUID_REGEX.test(targetTenantId)) {
        return jsonResponse({ ok: false, error: "Tenant ID tidak valid." }, origin, 400);
      }
      if (!reason) {
        return jsonResponse({ ok: false, error: "Alasan aksi moderasi wajib diisi untuk catatan audit." }, origin, 400);
      }

      const { data: targetTenant } = await supabaseAdmin
        .from("tenants")
        .select("id, name, slug, is_active")
        .eq("id", targetTenantId)
        .maybeSingle();

      if (!targetTenant) {
        return jsonResponse({ ok: false, error: "Workshop tidak ditemukan." }, origin, 404);
      }

      if (subAction === "suspend" || subAction === "reactivate") {
        const nextActive = subAction === "reactivate";
        const { error: updErr } = await supabaseAdmin
          .from("tenants")
          .update({ is_active: nextActive })
          .eq("id", targetTenantId);

        if (updErr) throw updErr;

        await supabaseAdmin.from("platform_audit_logs").insert({
          actor_user_id: caller.id,
          action: nextActive ? "reactivate_tenant" : "suspend_tenant",
          target_tenant_id: targetTenantId,
          reason,
          before_snapshot: { is_active: targetTenant.is_active },
          after_snapshot: { is_active: nextActive },
        });

        return jsonResponse({ ok: true, tenant_id: targetTenantId, is_active: nextActive }, origin, 200);
      }

      if (subAction === "override_subscription") {
        const mode = String(body.override_mode || "activate_pro").trim().toLowerCase();
        const days = Math.max(1, Math.min(730, Math.round(Number(body.days || 30))));
        const billingCycle = String(body.billing_cycle || (days >= 300 ? "yearly" : "monthly")).toLowerCase() === "yearly"
          ? "yearly"
          : "monthly";
        const recordManualInvoice = Boolean(body.record_manual_invoice);
        const invoiceCurrency = String(body.currency || "IDR").trim().toUpperCase() === "USD" ? "USD" : "IDR";
        const invoiceAmount = Math.max(0, Number(body.amount || 0));

        const { data: beforeSub } = await supabaseAdmin
          .from("tenant_subscriptions")
          .select("*")
          .eq("tenant_id", targetTenantId)
          .maybeSingle();

        const now = new Date();
        let upsertPayload: Record<string, unknown>;

        if (mode === "extend_trial") {
          const base =
            beforeSub?.trial_ends_at && new Date(String(beforeSub.trial_ends_at)) > now
              ? new Date(String(beforeSub.trial_ends_at))
              : now;
          const nextTrialEnd = new Date(base.getTime() + days * 86400000);
          upsertPayload = {
            tenant_id: targetTenantId,
            plan_code: "pro",
            status: "trialing",
            billing_cycle: "none",
            provider: "manual",
            trial_started_at: beforeSub?.trial_started_at || now.toISOString(),
            trial_ends_at: nextTrialEnd.toISOString(),
            grace_ends_at: null,
            manual_override_note: reason,
          };
        } else if (mode === "expire_now") {
          upsertPayload = {
            tenant_id: targetTenantId,
            plan_code: "pro",
            status: "expired",
            billing_cycle: "none",
            provider: beforeSub?.provider || "manual",
            trial_ends_at: beforeSub?.trial_ends_at ? now.toISOString() : null,
            current_period_end: now.toISOString(),
            grace_ends_at: null,
            manual_override_note: reason,
          };
        } else {
          // activate_pro
          const base =
            beforeSub?.status === "active" &&
            beforeSub?.current_period_end &&
            new Date(String(beforeSub.current_period_end)) > now
              ? new Date(String(beforeSub.current_period_end))
              : now;
          const nextPeriodEnd = new Date(base.getTime() + days * 86400000);
          upsertPayload = {
            tenant_id: targetTenantId,
            plan_code: "pro",
            status: "active",
            billing_cycle: billingCycle,
            provider: "manual",
            current_period_start: base.toISOString(),
            current_period_end: nextPeriodEnd.toISOString(),
            grace_ends_at: null,
            manual_override_note: reason,
          };

          if (recordManualInvoice) {
            await supabaseAdmin.from("billing_invoices").insert({
              tenant_id: targetTenantId,
              plan_code: "pro",
              billing_cycle: billingCycle,
              provider: "manual",
              currency: invoiceCurrency,
              amount: invoiceAmount,
              status: "paid",
              period_start: base.toISOString(),
              period_end: nextPeriodEnd.toISOString(),
              paid_at: now.toISOString(),
              metadata: {
                manual_by_admin: caller.id,
                note: reason,
              },
            });
          }
        }

        const { data: afterSub, error: subErr } = await supabaseAdmin
          .from("tenant_subscriptions")
          .upsert(upsertPayload)
          .select("*")
          .single();

        if (subErr) throw subErr;

        await supabaseAdmin.from("platform_audit_logs").insert({
          actor_user_id: caller.id,
          action: "override_subscription",
          target_tenant_id: targetTenantId,
          reason,
          before_snapshot: beforeSub || null,
          after_snapshot: afterSub,
        });

        return jsonResponse({ ok: true, subscription: afterSub }, origin, 200);
      }

      return jsonResponse({ ok: false, error: "Sub-aksi moderasi tidak dikenali." }, origin, 400);
    }

    if (action === "update_plan") {
      const code = String(body.code || "pro").trim().toLowerCase();
      const reason = String(body.reason || "Pembaruan harga/kuota paket dari /hq").trim();

      const { data: beforePlan } = await supabaseAdmin
        .from("plans")
        .select("*")
        .eq("code", code)
        .maybeSingle();

      if (!beforePlan) {
        return jsonResponse({ ok: false, error: "Paket tidak ditemukan." }, origin, 404);
      }

      const priceUsdMonthly = Number(body.price_usd_monthly);
      const priceUsdYearly = Number(body.price_usd_yearly);
      const priceIdrMonthly = Number(body.price_idr_monthly);
      const priceIdrYearly = Number(body.price_idr_yearly);
      const maxTeamMembers = Math.round(Number(body.max_team_members));
      const maxStorageBytes = Math.round(Number(body.max_storage_bytes));
      const rawMaxOrders = body.max_orders_per_month;
      const maxOrdersPerMonth =
        rawMaxOrders === null || rawMaxOrders === "" || rawMaxOrders === undefined
          ? null
          : Math.round(Number(rawMaxOrders));

      if (
        !Number.isFinite(priceUsdMonthly) || priceUsdMonthly < 0 ||
        !Number.isFinite(priceUsdYearly) || priceUsdYearly < 0 ||
        !Number.isFinite(priceIdrMonthly) || priceIdrMonthly < 0 ||
        !Number.isFinite(priceIdrYearly) || priceIdrYearly < 0 ||
        !Number.isFinite(maxTeamMembers) || maxTeamMembers < 1 ||
        !Number.isFinite(maxStorageBytes) || maxStorageBytes < 1048576 ||
        (maxOrdersPerMonth !== null && (!Number.isFinite(maxOrdersPerMonth) || maxOrdersPerMonth < 1))
      ) {
        return jsonResponse({ ok: false, error: "Nilai harga atau batas kuota paket tidak valid." }, origin, 400);
      }

      const { data: afterPlan, error: planErr } = await supabaseAdmin
        .from("plans")
        .update({
          price_usd_monthly: priceUsdMonthly,
          price_usd_yearly: priceUsdYearly,
          price_idr_monthly: priceIdrMonthly,
          price_idr_yearly: priceIdrYearly,
          max_orders_per_month: maxOrdersPerMonth,
          max_team_members: maxTeamMembers,
          max_storage_bytes: maxStorageBytes,
        })
        .eq("code", code)
        .select("*")
        .single();

      if (planErr) throw planErr;

      await supabaseAdmin.from("platform_audit_logs").insert({
        actor_user_id: caller.id,
        action: "update_plan",
        target_plan_code: code,
        reason,
        before_snapshot: beforePlan,
        after_snapshot: afterPlan,
      });

      return jsonResponse({ ok: true, plan: afterPlan }, origin, 200);
    }

    if (action === "audit_logs") {
      const { data: logs, error: logErr } = await supabaseAdmin
        .from("platform_audit_logs")
        .select("id, actor_user_id, action, target_tenant_id, target_plan_code, reason, before_snapshot, after_snapshot, created_at")
        .order("created_at", { ascending: false })
        .limit(50);

      if (logErr) throw logErr;
      return jsonResponse({ ok: true, logs: logs || [] }, origin, 200);
    }

    return jsonResponse({ ok: false, error: "Aksi tidak dikenali." }, origin, 400);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return jsonResponse({ ok: false, error: errMsg }, origin, 500);
  }
});
