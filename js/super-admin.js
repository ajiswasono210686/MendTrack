import { SUPABASE_CONFIG } from './config.js';
import { supabase, isSupabaseConfigured } from './supabase-client.js';
import { escapeHTML, formatDateID } from './utils.js';
import {
  t,
  getLocale,
  setLocale,
  getIntlLocale,
  detectPreferredLocale,
  applyTranslations,
} from './i18n.js';

let hqPayload = null;
let hqAuditLogs = [];
let activeHqTab = 'overview';
let currentUserEmail = '';
let lastFocusedElement = null;

function formatBytesReadable(bytes) {
  const value = Math.max(0, Number(bytes || 0));
  if (value >= 1073741824) {
    const gb = value / 1073741824;
    return `${gb >= 10 || Number.isInteger(gb) ? gb.toFixed(0) : gb.toFixed(2)} GB`;
  }
  if (value >= 1048576) {
    const mb = value / 1048576;
    return `${mb >= 100 ? mb.toFixed(0) : mb.toFixed(1)} MB`;
  }
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${Math.round(value)} B`;
}

function formatMoney(amount, currency) {
  const curr = String(currency || 'USD').toUpperCase();
  const num = Number(amount || 0);
  try {
    return new Intl.NumberFormat(getIntlLocale(), {
      style: 'currency',
      currency: curr,
      maximumFractionDigits: curr === 'IDR' ? 0 : 2,
    }).format(num);
  } catch (_) {
    return `${curr} ${num}`;
  }
}

function getHqRedirectUrl() {
  const path = window.location.pathname.endsWith('.html') ? '/hq.html' : '/hq';
  return `${window.location.origin}${path}`;
}

function showView(viewId) {
  ['hq-loading-screen', 'hq-auth-screen', 'hq-unauthorized-screen', 'hq-workspace'].forEach((id) => {
    document.getElementById(id)?.classList.toggle('hidden', id !== viewId);
  });
  if (window.lucide) window.lucide.createIcons();
}

function setFeedback(message = '', tone = 'ok') {
  const el = document.getElementById('hq-feedback-banner');
  if (!el) return;
  if (!message) {
    el.textContent = '';
    el.className = 'hidden mb-4 p-3 text-xs font-medium';
    return;
  }
  const cls = tone === 'error' ? 'mt-notice-error' : tone === 'warn' ? 'mt-notice-warn' : 'mt-notice-ok';
  el.textContent = message;
  el.className = `mb-4 p-3 text-xs font-medium ${cls}`;
}

function setAuthError(message = '') {
  const el = document.getElementById('hq-auth-error');
  if (!el) return;
  if (!message) {
    el.textContent = '';
    el.classList.add('hidden');
    return;
  }
  el.textContent = message;
  el.classList.remove('hidden');
}

async function callPlatformAdmin(payload) {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  const token = session?.access_token || '';
  if (!token) {
    const err = new Error('NO_SESSION');
    err.status = 401;
    throw err;
  }

  const endpoint = `${SUPABASE_CONFIG.URL.replace(/\/+$/, '')}/functions/v1/platform-admin`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      apikey: SUPABASE_CONFIG.ANON_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) {
    const err = new Error(data?.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data?.code || '';
    throw err;
  }
  return data;
}

function getStatusBadgeMeta(eff, isActiveTenant) {
  if (!isActiveTenant) {
    return { label: t('hq.filterSuspended'), cls: 'mt-badge-unpaid' };
  }
  const key = `billing.status.${eff || 'expired'}`;
  const label = t(key) === key ? eff || 'expired' : t(key);
  if (eff === 'active') return { label, cls: 'mt-badge-paid' };
  if (eff === 'trialing') return { label, cls: 'mt-badge-queued' };
  if (eff === 'past_due' || eff === 'canceled') return { label, cls: 'mt-badge-partial' };
  return { label, cls: 'mt-badge-unpaid' };
}

function renderOverviewTab() {
  const kpiGrid = document.getElementById('hq-kpi-grid');
  const churnEl = document.getElementById('hq-churn-list');
  const webhooksEl = document.getElementById('hq-webhooks-list');
  if (!hqPayload?.kpis) return;

  const k = hqPayload.kpis;
  const cards = [
    {
      label: t('hq.kpiWorkshops'),
      value: String(k.total_workshops ?? 0),
      sub: t('hq.kpiWorkshopsSub', {
        active: k.active_workshops ?? 0,
        suspended: k.suspended_workshops ?? 0,
        new7: k.new_workshops_7d ?? 0,
        new30: k.new_workshops_30d ?? 0,
      }),
    },
    {
      label: t('hq.kpiActiveUsers'),
      value: `${k.waw ?? 0} / ${k.maw ?? 0}`,
      sub: t('hq.kpiActiveUsersSub', {
        waw: k.waw ?? 0,
        maw: k.maw ?? 0,
        churn: k.churn_risk_count ?? 0,
      }),
    },
    {
      label: t('hq.kpiMrrUsd'),
      value: formatMoney(k.mrr_usd ?? 0, 'USD'),
      sub: t('hq.kpiSubsMix', {
        paid: k.active_paid_count ?? 0,
        trial: k.trialing_count ?? 0,
        grace: k.past_due_count ?? 0,
        expired: k.expired_count ?? 0,
      }),
    },
    {
      label: t('hq.kpiMrrIdr'),
      value: formatMoney(k.mrr_idr ?? 0, 'IDR'),
      sub: `${k.active_paid_count ?? 0} Pro`,
    },
    {
      label: t('hq.kpiOrders'),
      value: String(k.orders_30d ?? 0),
      sub: t('hq.kpiOrdersSub', {
        orders30: k.orders_30d ?? 0,
        walkIn: k.walk_in_orders ?? 0,
        mailIn: k.mail_in_orders ?? 0,
        quotes30: k.quotes_30d ?? 0,
      }),
    },
    {
      label: t('hq.kpiTrackerVisits'),
      value: String(k.tracker_visits_30d ?? 0),
      sub: t('hq.kpiTrackerVisitsSub', { visits7: k.tracker_visits_7d ?? 0 }),
    },
    {
      label: t('hq.kpiStorage'),
      value: formatBytesReadable(k.total_storage_bytes ?? 0),
      sub: `${k.total_orders ?? 0} orders / ${k.total_quotes ?? 0} quotes`,
    },
    {
      label: t('hq.kpiHealth'),
      value: `${k.email_sent_7d ?? 0} / ${k.email_failed_7d ?? 0}`,
      sub: t('hq.kpiHealthSub', {
        sent: k.email_sent_7d ?? 0,
        failed: k.email_failed_7d ?? 0,
        skipped: k.email_skipped_7d ?? 0,
        whFail: k.webhook_failed_recent ?? 0,
      }),
    },
  ];

  if (kpiGrid) {
    kpiGrid.innerHTML = cards
      .map(
        (c) => `
        <article class="mt-card p-4 space-y-1.5">
          <p class="text-xs font-semibold mt-muted">${escapeHTML(c.label)}</p>
          <p class="text-xl font-extrabold font-mono-code mt-text">${escapeHTML(c.value)}</p>
          <p class="text-xs mt-muted leading-relaxed">${escapeHTML(c.sub)}</p>
        </article>
      `
      )
      .join('');
  }

  if (churnEl) {
    const list = Array.isArray(hqPayload.churn_risk) ? hqPayload.churn_risk : [];
    if (!list.length) {
      churnEl.innerHTML = `<p class="text-xs mt-muted">${escapeHTML(t('hq.churnEmpty'))}</p>`;
    } else {
      churnEl.innerHTML = list
        .map(
          (item) => `
          <div class="p-3 rounded-lg mt-card-muted flex flex-wrap items-center justify-between gap-2 text-xs">
            <div class="min-w-0">
              <p class="font-bold mt-text truncate">${escapeHTML(item.name || '-')}</p>
              <p class="font-mono-code mt-muted">/t/${escapeHTML(item.slug || '-')}</p>
            </div>
            <div class="text-right font-mono-code">
              <p class="mt-text font-semibold">${escapeHTML(String(item.total_orders || 0))} ${escapeHTML(t('hq.ordersShort'))}</p>
              <p class="mt-muted">${escapeHTML(item.last_activity_at ? formatDateID(item.last_activity_at) : '-')}</p>
            </div>
          </div>
        `
        )
        .join('');
    }
  }

  if (webhooksEl) {
    const hooks = Array.isArray(hqPayload.recent_webhooks) ? hqPayload.recent_webhooks : [];
    if (!hooks.length) {
      webhooksEl.innerHTML = `<p class="text-xs mt-muted">${escapeHTML(t('hq.webhooksEmpty'))}</p>`;
    } else {
      webhooksEl.innerHTML = `
        <table class="mt-hq-table">
          <thead>
            <tr>
              <th>${escapeHTML(t('hq.colTime'))}</th>
              <th>${escapeHTML(t('hq.colEvent'))}</th>
              <th>${escapeHTML(t('hq.colStatus'))}</th>
            </tr>
          </thead>
          <tbody>
            ${hooks
              .map((w) => {
                const badgeCls =
                  w.processing_status === 'processed'
                    ? 'mt-badge-paid'
                    : w.processing_status === 'ignored'
                      ? 'mt-badge-queued'
                      : 'mt-badge-unpaid';
                return `
                  <tr>
                    <td class="font-mono-code text-xs">${escapeHTML(w.received_at ? formatDateID(w.received_at) : '-')}</td>
                    <td class="text-xs">
                      <span class="font-mono-code font-semibold mt-text">${escapeHTML(w.event_type || '-')}</span>
                      ${w.error_message ? `<p class="mt-danger-text text-xs mt-0.5">${escapeHTML(w.error_message)}</p>` : ''}
                    </td>
                    <td><span class="mt-badge ${badgeCls}">${escapeHTML(w.processing_status || '-')}</span></td>
                  </tr>
                `;
              })
              .join('')}
          </tbody>
        </table>
      `;
    }
  }
}

function renderDirectoryTab() {
  const wrap = document.getElementById('hq-directory-table-wrap');
  if (!wrap || !hqPayload) return;

  const query = String(document.getElementById('hq-dir-search')?.value || '').trim().toLowerCase();
  const filter = String(document.getElementById('hq-dir-filter')?.value || 'all');

  const tenants = Array.isArray(hqPayload.tenants) ? hqPayload.tenants : [];
  const filtered = tenants.filter((item) => {
    if (query) {
      const hay = `${item.name || ''} ${item.slug || ''} ${item.owner_name || ''} ${item.notification_email || ''}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    if (filter === 'suspended') return !item.is_active;
    if (filter !== 'all') {
      if (!item.is_active) return false;
      const eff = String(item.subscription?.effective_status || 'expired');
      if (filter === 'active') return eff === 'active' || eff === 'canceled';
      return eff === filter;
    }
    return true;
  });

  if (!filtered.length) {
    wrap.innerHTML = `<p class="p-5 text-xs mt-muted">${escapeHTML(t('hq.directoryEmpty'))}</p>`;
    return;
  }

  const rowsHtml = filtered
    .map((item) => {
      const sub = item.subscription || {};
      const m = item.metrics || {};
      const badge = getStatusBadgeMeta(sub.effective_status, item.is_active);
      const validEnd =
        sub.effective_status === 'trialing'
          ? sub.trial_ends_at
          : sub.effective_status === 'past_due'
            ? sub.grace_ends_at || sub.current_period_end
            : sub.current_period_end || sub.trial_ends_at;
      const pct = Math.min(100, Math.round(Number(m.storage_percent || 0)));
      const fillCls = pct >= 95 ? 'mt-meter-fill-danger' : pct >= 80 ? 'mt-meter-fill-warn' : '';
      const toggleAction = item.is_active ? 'suspend' : 'reactivate';
      const toggleLabel = item.is_active ? t('hq.btnSuspend') : t('hq.btnReactivate');
      const toggleBtnCls = item.is_active ? 'mt-btn-danger' : 'mt-btn-success';

      return `
        <tr>
          <td>
            <p class="font-bold mt-text">${escapeHTML(item.name || '-')}</p>
            <p class="font-mono-code text-xs mt-muted">/t/${escapeHTML(item.slug || '-')} · ${escapeHTML(String(item.currency || 'IDR'))}</p>
            <p class="text-xs mt-muted mt-0.5">${escapeHTML(item.owner_name || '-')}${item.notification_email ? ` (${escapeHTML(item.notification_email)})` : ''}</p>
          </td>
          <td>
            <span class="mt-badge ${badge.cls}">${escapeHTML(badge.label)}</span>
            <p class="text-xs mt-muted mt-1 font-mono-code">${escapeHTML(sub.provider || 'none')} / ${escapeHTML(sub.billing_cycle || 'none')}</p>
            <p class="text-xs mt-muted font-mono-code">${escapeHTML(validEnd ? formatDateID(validEnd) : '-')}</p>
          </td>
          <td class="font-mono-code text-xs">
            <p class="mt-text font-semibold">${escapeHTML(String(m.monthly_orders || 0))} ${escapeHTML(t('hq.perMonthShort'))} (${escapeHTML(String(m.total_orders || 0))} ${escapeHTML(t('hq.totalShort'))})</p>
            <p class="mt-muted mt-0.5">${escapeHTML(String(m.active_members || 0))} ${escapeHTML(t('hq.teamShort'))} · ${escapeHTML(String(m.tracker_visits_30d || 0))} ${escapeHTML(t('hq.visitsShort'))}</p>
          </td>
          <td style="min-width: 150px;">
            <p class="font-mono-code text-xs mt-text">${escapeHTML(formatBytesReadable(m.storage_bytes || 0))} / ${escapeHTML(formatBytesReadable(m.max_storage_bytes || 5368709120))}</p>
            <div class="mt-meter-track mt-1.5">
              <div class="mt-meter-fill ${fillCls}" style="width: ${pct}%;"></div>
            </div>
          </td>
          <td>
            <div class="flex flex-wrap gap-1.5">
              <button type="button" data-hq-override="${escapeHTML(item.id)}" class="mt-btn mt-btn-secondary mt-btn-sm-inline">
                ${escapeHTML(t('hq.btnOverride'))}
              </button>
              <button type="button" data-hq-toggle="${escapeHTML(item.id)}" data-hq-toggle-action="${toggleAction}" class="mt-btn ${toggleBtnCls} mt-btn-sm-inline">
                ${escapeHTML(toggleLabel)}
              </button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  wrap.innerHTML = `
    <table class="mt-hq-table">
      <thead>
        <tr>
          <th>${escapeHTML(t('hq.colWorkshop'))}</th>
          <th>${escapeHTML(t('hq.colSub'))}</th>
          <th>${escapeHTML(t('hq.colUsage'))}</th>
          <th>${escapeHTML(t('hq.colStorage'))}</th>
          <th>${escapeHTML(t('hq.colActions'))}</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  `;
}

function renderPlanEditorTab() {
  const plans = Array.isArray(hqPayload?.plans) ? hqPayload.plans : [];
  const pro = plans.find((p) => p.code === 'pro') || plans[0];
  if (!pro) return;

  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = val ?? '';
  };

  setVal('hq-plan-usd-monthly', pro.price_usd_monthly ?? 9);
  setVal('hq-plan-usd-yearly', pro.price_usd_yearly ?? 90);
  setVal('hq-plan-idr-monthly', pro.price_idr_monthly ?? 145000);
  setVal('hq-plan-idr-yearly', pro.price_idr_yearly ?? 1450000);
  setVal('hq-plan-max-orders', pro.max_orders_per_month ?? '');
  setVal('hq-plan-max-team', pro.max_team_members ?? 10);
  const gb = Number(pro.max_storage_bytes ?? 5368709120) / 1073741824;
  setVal('hq-plan-max-storage-gb', Number.isInteger(gb) ? gb : gb.toFixed(2));
}

function renderAuditLogsTab() {
  const wrap = document.getElementById('hq-audit-table-wrap');
  if (!wrap) return;

  if (!Array.isArray(hqAuditLogs) || !hqAuditLogs.length) {
    wrap.innerHTML = `<p class="p-5 text-xs mt-muted">${escapeHTML(t('hq.auditEmpty'))}</p>`;
    return;
  }

  const tenantMap = new Map();
  (hqPayload?.tenants || []).forEach((item) => {
    tenantMap.set(item.id, `${item.name} (/t/${item.slug})`);
  });

  const rowsHtml = hqAuditLogs
    .map((log) => {
      const target = log.target_tenant_id
        ? tenantMap.get(log.target_tenant_id) || log.target_tenant_id
        : log.target_plan_code
          ? `plan:${log.target_plan_code}`
          : '-';
      return `
        <tr>
          <td class="font-mono-code text-xs">${escapeHTML(log.created_at ? formatDateID(log.created_at) : '-')}</td>
          <td class="font-mono-code text-xs font-semibold mt-text">${escapeHTML(log.action || '-')}</td>
          <td class="text-xs mt-text">${escapeHTML(target)}</td>
          <td class="text-xs mt-muted">${escapeHTML(log.reason || '-')}</td>
        </tr>
      `;
    })
    .join('');

  wrap.innerHTML = `
    <table class="mt-hq-table">
      <thead>
        <tr>
          <th>${escapeHTML(t('hq.colTime'))}</th>
          <th>${escapeHTML(t('hq.colAction'))}</th>
          <th>${escapeHTML(t('hq.colTarget'))}</th>
          <th>${escapeHTML(t('hq.colReason'))}</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  `;
}

function setActiveTab(tabKey, { focusTab = false } = {}) {
  activeHqTab = tabKey;
  ['overview', 'directory', 'plans', 'audit'].forEach((key) => {
    const btn = document.getElementById(`hq-tab-${key}`);
    const panel = document.getElementById(`hq-panel-${key}`);
    const isActive = key === tabKey;
    btn?.classList.toggle('is-active', isActive);
    btn?.setAttribute('aria-selected', isActive ? 'true' : 'false');
    btn?.setAttribute('tabindex', isActive ? '0' : '-1');
    panel?.classList.toggle('hidden', !isActive);
    if (isActive && focusTab) btn?.focus();
  });

  if (tabKey === 'audit') {
    loadAuditLogs();
  }
}

async function loadOverview() {
  const refreshBtn = document.getElementById('hq-refresh-btn');
  if (refreshBtn) refreshBtn.disabled = true;
  try {
    const data = await callPlatformAdmin({ action: 'overview' });
    hqPayload = data;
    const adminEmailEl = document.getElementById('hq-admin-email');
    if (adminEmailEl) adminEmailEl.textContent = data.admin?.email || currentUserEmail || '-';
    showView('hq-workspace');
    renderOverviewTab();
    renderDirectoryTab();
    renderPlanEditorTab();
    if (activeHqTab === 'audit') {
      await loadAuditLogs();
    }
  } catch (err) {
    if (err.status === 403 && err.code === 'FORBIDDEN_PLATFORM_ADMIN') {
      const emailEl = document.getElementById('hq-unauth-email');
      const descEl = document.getElementById('hq-unauth-desc');
      if (emailEl) emailEl.textContent = currentUserEmail || '-';
      if (descEl) descEl.textContent = t('hq.unauthorizedDesc', { email: currentUserEmail || '-' });
      showView('hq-unauthorized-screen');
      return;
    }
    if (err.status === 401) {
      showView('hq-auth-screen');
      return;
    }
    setFeedback(err.message || t('common.genericError'), 'error');
    showView('hq-workspace');
  } finally {
    if (refreshBtn) refreshBtn.disabled = false;
  }
}

async function loadAuditLogs() {
  try {
    const data = await callPlatformAdmin({ action: 'audit_logs' });
    hqAuditLogs = Array.isArray(data.logs) ? data.logs : [];
    renderAuditLogsTab();
  } catch (err) {
    setFeedback(err.message || t('common.genericError'), 'error');
  }
}

function syncOverrideModalFields() {
  const mode = document.getElementById('hq-override-mode')?.value || 'activate_pro';
  const durationWrap = document.getElementById('hq-override-duration-wrap');
  const cycleWrap = document.getElementById('hq-override-cycle-wrap');
  const invoiceSection = document.getElementById('hq-override-invoice-section');
  const recordCheck = document.getElementById('hq-override-record-invoice');
  const invoiceFields = document.getElementById('hq-override-invoice-fields');

  durationWrap?.classList.toggle('hidden', mode === 'expire_now');
  cycleWrap?.classList.toggle('hidden', mode !== 'activate_pro');
  invoiceSection?.classList.toggle('hidden', mode !== 'activate_pro');
  invoiceFields?.classList.toggle('hidden', mode !== 'activate_pro' || !recordCheck?.checked);
}

function prefillOverrideInvoiceAmount() {
  const plans = Array.isArray(hqPayload?.plans) ? hqPayload.plans : [];
  const pro = plans.find((p) => p.code === 'pro') || plans[0] || {};
  const cycle = document.getElementById('hq-override-cycle')?.value || 'monthly';
  const currency = document.getElementById('hq-override-currency')?.value || 'IDR';
  const amountEl = document.getElementById('hq-override-amount');
  const daysEl = document.getElementById('hq-override-days');
  if (daysEl && document.getElementById('hq-override-mode')?.value === 'activate_pro') {
    daysEl.value = cycle === 'yearly' ? '365' : '30';
  }
  if (amountEl) {
    if (currency === 'USD') {
      amountEl.value = String(cycle === 'yearly' ? pro.price_usd_yearly ?? 90 : pro.price_usd_monthly ?? 9);
    } else {
      amountEl.value = String(cycle === 'yearly' ? pro.price_idr_yearly ?? 1450000 : pro.price_idr_monthly ?? 145000);
    }
  }
}

function openOverrideModal(tenantId) {
  const item = (hqPayload?.tenants || []).find((x) => x.id === tenantId);
  if (!item) return;
  lastFocusedElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  document.getElementById('hq-override-tenant-id').value = item.id;
  document.getElementById('hq-override-target-label').textContent = `${item.name} (/t/${item.slug})`;
  document.getElementById('hq-override-mode').value = 'activate_pro';
  document.getElementById('hq-override-cycle').value = 'monthly';
  document.getElementById('hq-override-days').value = '30';
  document.getElementById('hq-override-record-invoice').checked = false;
  document.getElementById('hq-override-currency').value = item.currency === 'USD' ? 'USD' : 'IDR';
  document.getElementById('hq-override-reason').value = '';
  const errEl = document.getElementById('hq-override-error');
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }
  prefillOverrideInvoiceAmount();
  syncOverrideModalFields();

  document.getElementById('hq-override-modal')?.classList.remove('hidden');
  document.getElementById('hq-override-mode')?.focus();
}

function closeOverrideModal() {
  document.getElementById('hq-override-modal')?.classList.add('hidden');
  lastFocusedElement?.focus?.();
  lastFocusedElement = null;
}

async function handleOverrideSubmit(event) {
  event.preventDefault();
  const submitBtn = document.getElementById('hq-override-submit-btn');
  const errEl = document.getElementById('hq-override-error');
  const tenantId = document.getElementById('hq-override-tenant-id')?.value || '';
  const mode = document.getElementById('hq-override-mode')?.value || 'activate_pro';
  const days = Number(document.getElementById('hq-override-days')?.value || 30);
  const cycle = document.getElementById('hq-override-cycle')?.value || 'monthly';
  const recordInvoice = Boolean(document.getElementById('hq-override-record-invoice')?.checked);
  const currency = document.getElementById('hq-override-currency')?.value || 'IDR';
  const amount = Number(document.getElementById('hq-override-amount')?.value || 0);
  const reason = String(document.getElementById('hq-override-reason')?.value || '').trim();

  if (!reason) {
    if (errEl) {
      errEl.textContent = t('hq.modalReasonLabel');
      errEl.classList.remove('hidden');
    }
    return;
  }

  if (submitBtn) submitBtn.disabled = true;
  if (errEl) errEl.classList.add('hidden');

  try {
    await callPlatformAdmin({
      action: 'tenant_action',
      sub_action: 'override_subscription',
      tenant_id: tenantId,
      override_mode: mode,
      days,
      billing_cycle: cycle,
      record_manual_invoice: recordInvoice,
      currency,
      amount,
      reason,
    });
    closeOverrideModal();
    setFeedback(t('hq.overrideSaved'), 'ok');
    await loadOverview();
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message || t('common.genericError');
      errEl.classList.remove('hidden');
    }
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

async function handleToggleTenantStatus(tenantId, actionType) {
  const item = (hqPayload?.tenants || []).find((x) => x.id === tenantId);
  if (!item) return;
  const promptKey = actionType === 'suspend' ? 'hq.suspendPrompt' : 'hq.reactivatePrompt';
  const reason = window.prompt(t(promptKey, { name: item.name || item.slug || tenantId }));
  if (reason === null) return;
  const cleanReason = reason.trim();
  if (!cleanReason) return;

  try {
    await callPlatformAdmin({
      action: 'tenant_action',
      sub_action: actionType,
      tenant_id: tenantId,
      reason: cleanReason,
    });
    setFeedback(
      t(actionType === 'suspend' ? 'hq.suspendedSaved' : 'hq.reactivatedSaved', {
        name: item.name || item.slug || tenantId,
      }),
      'ok'
    );
    await loadOverview();
  } catch (err) {
    setFeedback(err.message || t('common.genericError'), 'error');
  }
}

async function handlePlanSaveSubmit(event) {
  event.preventDefault();
  const btn = document.getElementById('hq-plan-save-btn');
  const feedbackEl = document.getElementById('hq-plan-feedback');
  const rawMaxOrders = String(document.getElementById('hq-plan-max-orders')?.value || '').trim();
  const maxStorageGb = Number(document.getElementById('hq-plan-max-storage-gb')?.value || 5);
  const reason = String(document.getElementById('hq-plan-reason')?.value || '').trim();

  if (btn) btn.disabled = true;
  if (feedbackEl) feedbackEl.classList.add('hidden');

  try {
    await callPlatformAdmin({
      action: 'update_plan',
      code: 'pro',
      price_usd_monthly: Number(document.getElementById('hq-plan-usd-monthly')?.value || 9),
      price_usd_yearly: Number(document.getElementById('hq-plan-usd-yearly')?.value || 90),
      price_idr_monthly: Number(document.getElementById('hq-plan-idr-monthly')?.value || 145000),
      price_idr_yearly: Number(document.getElementById('hq-plan-idr-yearly')?.value || 1450000),
      max_orders_per_month: rawMaxOrders === '' ? null : Number(rawMaxOrders),
      max_team_members: Number(document.getElementById('hq-plan-max-team')?.value || 10),
      max_storage_bytes: Math.round(maxStorageGb * 1073741824),
      reason,
    });
    if (document.getElementById('hq-plan-reason')) {
      document.getElementById('hq-plan-reason').value = '';
    }
    if (feedbackEl) {
      feedbackEl.textContent = t('hq.planSaved');
      feedbackEl.className = 'p-3 text-xs font-medium mt-notice-ok';
    }
    await loadOverview();
  } catch (err) {
    if (feedbackEl) {
      feedbackEl.textContent = err.message || t('common.genericError');
      feedbackEl.className = 'p-3 text-xs font-medium mt-notice-error';
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

function applyHqLocalization() {
  applyTranslations(document);
  if (hqPayload) {
    renderOverviewTab();
    renderDirectoryTab();
    renderAuditLogsTab();
  }
  const descEl = document.getElementById('hq-unauth-desc');
  if (descEl && !document.getElementById('hq-unauthorized-screen')?.classList.contains('hidden')) {
    descEl.textContent = t('hq.unauthorizedDesc', { email: currentUserEmail || '-' });
  }
}

function bindEvents() {
  document.querySelectorAll('[data-mt-lang-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setLocale(getLocale() === 'id' ? 'en' : 'id');
      applyHqLocalization();
    });
  });

  document.getElementById('hq-login-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    setAuthError('');
    const btn = document.getElementById('hq-login-submit-btn');
    const email = String(document.getElementById('hq-login-email')?.value || '').trim();
    const password = String(document.getElementById('hq-login-password')?.value || '');
    if (btn) btn.disabled = true;
    try {
      const { error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) throw error;
    } catch (err) {
      setAuthError(err.message || t('common.genericError'));
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById('hq-google-sso-btn')?.addEventListener('click', async () => {
    setAuthError('');
    try {
      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: getHqRedirectUrl() },
      });
      if (error) throw error;
    } catch (err) {
      setAuthError(err.message || t('common.genericError'));
    }
  });

  ['hq-logout-btn', 'hq-unauth-logout-btn'].forEach((id) => {
    document.getElementById(id)?.addEventListener('click', async () => {
      hqPayload = null;
      hqAuditLogs = [];
      await supabase.auth.signOut();
    });
  });

  document.getElementById('hq-refresh-btn')?.addEventListener('click', () => {
    setFeedback('');
    loadOverview();
  });

  const tabOrder = ['overview', 'directory', 'plans', 'audit'];
  document.querySelectorAll('[data-hq-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-hq-tab');
      if (key) setActiveTab(key);
    });
    btn.addEventListener('keydown', (event) => {
      const current = btn.getAttribute('data-hq-tab');
      const idx = tabOrder.indexOf(current || '');
      if (idx < 0) return;
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        setActiveTab(tabOrder[(idx + 1) % tabOrder.length], { focusTab: true });
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        setActiveTab(tabOrder[(idx - 1 + tabOrder.length) % tabOrder.length], { focusTab: true });
      } else if (event.key === 'Home') {
        event.preventDefault();
        setActiveTab(tabOrder[0], { focusTab: true });
      } else if (event.key === 'End') {
        event.preventDefault();
        setActiveTab(tabOrder[tabOrder.length - 1], { focusTab: true });
      }
    });
  });

  document.getElementById('hq-dir-search')?.addEventListener('input', renderDirectoryTab);
  document.getElementById('hq-dir-filter')?.addEventListener('change', renderDirectoryTab);

  document.getElementById('hq-directory-table-wrap')?.addEventListener('click', (event) => {
    const overrideBtn = event.target.closest('[data-hq-override]');
    if (overrideBtn) {
      openOverrideModal(overrideBtn.getAttribute('data-hq-override'));
      return;
    }
    const toggleBtn = event.target.closest('[data-hq-toggle]');
    if (toggleBtn) {
      handleToggleTenantStatus(
        toggleBtn.getAttribute('data-hq-toggle'),
        toggleBtn.getAttribute('data-hq-toggle-action')
      );
    }
  });

  document.getElementById('hq-plan-form')?.addEventListener('submit', handlePlanSaveSubmit);
  document.getElementById('hq-override-form')?.addEventListener('submit', handleOverrideSubmit);
  document.getElementById('hq-override-close-btn')?.addEventListener('click', closeOverrideModal);
  document.getElementById('hq-override-cancel-btn')?.addEventListener('click', closeOverrideModal);
  document.getElementById('hq-override-modal')?.addEventListener('click', (event) => {
    if (event.target.id === 'hq-override-modal') closeOverrideModal();
  });
  document.getElementById('hq-override-mode')?.addEventListener('change', () => {
    syncOverrideModalFields();
    prefillOverrideInvoiceAmount();
  });
  document.getElementById('hq-override-cycle')?.addEventListener('change', prefillOverrideInvoiceAmount);
  document.getElementById('hq-override-currency')?.addEventListener('change', prefillOverrideInvoiceAmount);
  document.getElementById('hq-override-record-invoice')?.addEventListener('change', syncOverrideModalFields);

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      const modal = document.getElementById('hq-override-modal');
      if (modal && !modal.classList.contains('hidden')) {
        closeOverrideModal();
      }
    }
  });
}

async function resolveHqSession(session) {
  if (!session?.user) {
    currentUserEmail = '';
    hqPayload = null;
    showView('hq-auth-screen');
    return;
  }
  currentUserEmail = session.user.email || '';
  showView('hq-loading-screen');
  await loadOverview();
}

async function initHq() {
  setLocale(detectPreferredLocale());
  applyTranslations(document);
  bindEvents();

  if (!isSupabaseConfigured || !supabase) {
    setAuthError('Supabase belum dikonfigurasi.');
    showView('hq-auth-screen');
    return;
  }

  supabase.auth.onAuthStateChange((_event, session) => {
    resolveHqSession(session);
  });

  const {
    data: { session },
  } = await supabase.auth.getSession();
  await resolveHqSession(session);
}

initHq();
