import { SUPABASE_CONFIG, SITE_CONFIG } from './config.js';
import { supabase, isSupabaseConfigured } from './supabase-client.js';
import {
  formatCurrency,
  formatDateID,
  normalizePhone,
  generateTicketCode,
  buildWhatsAppLink,
  escapeHTML,
  debounce,
  compressImage,
  getDeadlineStatus,
} from './utils.js';
import {
  initConnectionMonitor,
  saveOrderDraft,
  loadOrderDraft,
  clearOrderDraft,
} from './storage-draft.js';
import {
  DEFAULT_STORE_SETTINGS,
  mapTenantToSettings,
  fetchStoreSettings,
  persistStoreSettings,
  persistCashBalanceTarget,
  parseEmbedAllowedDomainsText,
  applyStoreIdentity,
  fetchServices,
  createService,
  updateService,
  deactivateService,
  activateService,
  fetchWorkstations,
  createWorkstation,
  updateWorkstation,
  deleteWorkstation,
} from './store-settings.js';
import {
  t,
  getLocale,
  setLocale,
  getIntlLocale,
  setCurrency,
  setTimezone,
  getCurrencyMeta,
  roundCurrencyAmount,
  detectPreferredLocale,
  applyTranslations,
  SUPPORTED_CURRENCIES,
  SUPPORTED_TIMEZONES,
  LOCALE_STORAGE_KEY,
  getStatusMeta,
  getOrderTypeMeta,
  getQuoteStatusMeta,
  getDenimFabricLabel,
  getPaymentStatusMeta,
  getCashCategories,
  getCashCategoryLabel,
  getPaymentMethodLabel,
  getServiceCategoryLabel,
  getRoleMeta,
  getInvitationStatusMeta,
} from './i18n.js';
import {
  renderQrSvg,
  downloadQrTagCardPng,
  renderQrTagCardPngBlob,
} from './qr-svg.js';
import { createPinCanvas } from './pin-canvas.js';
import {
  downloadVoucherCardPng,
  renderVoucherCardPngBase64,
  renderVoucherCardPngBlob,
} from './voucher-card.js';
import { createAdminCmsController } from './admin-cms.js';
import { createAdminShopController } from './admin-shop.js';

const PENDING_ADMIN_TICKET_KEY = 'mendtrack_pending_admin_ticket';
const PENDING_ADMIN_INVITE_KEY = 'mendtrack_pending_admin_invite';
const ACTIVE_TENANT_STORAGE_PREFIX = 'mendtrack_active_tenant_v1';
const QR_TAG_FORMAT_KEY = 'mendtrack-qr-tag-format';

let activeSessionUser = null;
let activeMemberships = [];
let activeTenant = null;
let activeRole = 'staff';
let pendingVerifyEmail = '';
let authResolutionSeq = 0;
let currentAppPage = 'orders';
let currentAuthMode = 'login';
let isPasswordRecoveryActive = false;

let emailLogsCache = [];
let activeQuoteEmailState = null;
let activeAppliedVoucher = null;
let currentVoucherModalRecord = null;
let activeOrderWarrantySourceTicket = '';
let lastReportsLoyalCustomers = [];
let workshopVouchersCache = [];
let voucherListFilter = 'all';
let currentPausedMembership = null;
let adminCms = null;
let adminShop = null;

const EMAIL_FORMAT_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeOptionalEmail(raw) {
  return String(raw || '').trim().toLowerCase();
}

function isValidEmailFormat(email) {
  return Boolean(email && email.length <= 254 && EMAIL_FORMAT_REGEX.test(email));
}

function isPasswordRecoveryUrl() {
  const hash = String(window.location.hash || '');
  const search = String(window.location.search || '');
  return /(?:^|[#&?])type=recovery(?:&|$)/i.test(hash) || /(?:^|[?&])type=recovery(?:&|$)/i.test(search);
}

async function dispatchTransactionalEmail(payload) {
  if (!isSupabaseConfigured || !payload?.tenant_id || !payload?.event_type) {
    return { ok: false, status: 'skipped', reason: 'invalid_payload' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const accessToken = session?.access_token || '';
    if (!accessToken) {
      return { ok: false, status: 'failed', reason: 'no_session' };
    }
    const endpoint = `${SUPABASE_CONFIG.URL.replace(/\/+$/, '')}/functions/v1/send-transactional-email`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        apikey: SUPABASE_CONFIG.ANON_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    let data = null;
    try {
      data = await response.json();
    } catch (_) {
      data = null;
    }
    if (!response.ok || !data) {
      return {
        ok: false,
        status: 'failed',
        reason: data?.error || `HTTP ${response.status}`,
      };
    }
    return data;
  } catch (err) {
    return {
      ok: false,
      status: 'failed',
      reason: err?.name === 'AbortError' ? 'timeout' : err?.message || 'network_error',
    };
  } finally {
    clearTimeout(timer);
  }
}

function getEmailEventLabel(eventType) {
  const key = `email.event.${eventType || ''}`;
  const translated = t(key);
  return translated === key ? String(eventType || '-') : translated;
}

function renderEmailStatusBadgeHtml(status) {
  if (status === 'sending') {
    return `<span class="mt-email-badge is-skipped">${escapeHTML(t('email.statusSending'))}</span>`;
  }
  if (status === 'sent') {
    return `<span class="mt-email-badge is-sent">${escapeHTML(t('email.statusSent'))}</span>`;
  }
  if (status === 'failed') {
    return `<span class="mt-email-badge is-failed">${escapeHTML(t('email.statusFailed'))}</span>`;
  }
  if (status === 'skipped') {
    return `<span class="mt-email-badge is-skipped">${escapeHTML(t('email.statusSkipped'))}</span>`;
  }
  return '';
}

function findLatestEmailLog(entityType, entityId, eventType = null, fallbackRecipient = null) {
  if (!Array.isArray(emailLogsCache) || !emailLogsCache.length) return null;
  const direct = emailLogsCache.find(
    (log) =>
      (!entityType || log.related_entity_type === entityType) &&
      entityId &&
      log.related_entity_id === entityId &&
      (!eventType || log.event_type === eventType)
  );
  if (direct) return direct;
  if (fallbackRecipient) {
    const cleanEmail = normalizeOptionalEmail(fallbackRecipient);
    return (
      emailLogsCache.find(
        (log) =>
          (!eventType || log.event_type === eventType) &&
          normalizeOptionalEmail(log.recipient_email) === cleanEmail
      ) || null
    );
  }
  return null;
}

async function fetchRecentEmailLogs({ render = true } = {}) {
  const tenantId = getActiveTenantId();
  const listEl = document.getElementById('team-email-logs-list');
  const refreshBtn = render ? document.getElementById('refresh-email-logs-btn') : null;
  if (!tenantId || !isAdminOrOwnerRole()) return [];
  if (refreshBtn) refreshBtn.disabled = true;
  if (render && listEl) {
    listEl.innerHTML = `<p class="text-xs mt-muted" role="status">${escapeHTML(t('email.logsLoading'))}</p>`;
  }
  try {
    const { data, error } = await supabase
      .from('email_logs')
      .select(
        'id, event_type, recipient_email, subject, locale, status, error_message, related_entity_type, related_entity_id, created_at'
      )
      .eq('tenant_id', tenantId)
      .order('created_at', { ascending: false })
      .limit(30);
    if (error) throw error;
    emailLogsCache = Array.isArray(data) ? data : [];
    if (render) renderEmailLogsList();
    return emailLogsCache;
  } catch (err) {
    if (render && listEl) {
      listEl.innerHTML = `<div role="alert" class="mt-notice-error p-3 text-xs flex flex-wrap items-center justify-between gap-2">
        <span>${escapeHTML(t('email.logsLoadFailed', { message: err.message || '' }))}</span>
        <button type="button" data-retry-email-logs class="mt-btn mt-btn-secondary text-xs">${escapeHTML(t('common.reload'))}</button>
      </div>`;
      listEl.querySelector('[data-retry-email-logs]')?.addEventListener('click', () => fetchRecentEmailLogs({ render: true }));
    }
    return emailLogsCache;
  } finally {
    if (refreshBtn) refreshBtn.disabled = false;
  }
}

function renderEmailLogsList() {
  const listEl = document.getElementById('team-email-logs-list');
  if (!listEl || !isAdminOrOwnerRole()) return;
  if (!emailLogsCache.length) {
    listEl.innerHTML = `<p class="text-xs mt-muted">${escapeHTML(t('email.logsEmpty'))}</p>`;
    return;
  }
  listEl.innerHTML = emailLogsCache
    .map((log) => {
      const badgeHtml = renderEmailStatusBadgeHtml(log.status);
      const errLine =
        log.error_message && log.status !== 'sent'
          ? `<p class="text-xs mt-danger-text mt-break-words">${escapeHTML(log.error_message)}</p>`
          : '';
      return `<article class="mt-email-log-row">
        <div class="min-w-0 space-y-1">
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-xs font-bold mt-text">${escapeHTML(getEmailEventLabel(log.event_type))}</span>
            ${badgeHtml}
          </div>
          <p class="font-mono-code text-xs mt-text mt-break-all">${escapeHTML(log.recipient_email)}</p>
          <p class="text-xs mt-muted truncate">${escapeHTML(log.subject || '')}</p>
          ${errLine}
        </div>
        <span class="font-mono-code text-xs mt-muted shrink-0">${escapeHTML(formatDateID(log.created_at, true))}</span>
      </article>`;
    })
    .join('');
}

let allOrders = [];
let workloadDateFilter = null;
let searchQuery = '';
let orderStatusFilter = 'all';
let orderTypeFilter = 'all';
let focusedOrderId = null;
let currentReceiptOrder = null;
let currentQrTagOrder = null;
let activeWorkstationGateOrderId = null;
let matchedCustomerPassports = [];
let matchedCustomerPhoneKey = '';
let pendingMeasurementOrderRow = null;
let workloadServices = [];
const workloadToday = new Date();
let workloadViewMonth = new Date(workloadToday.getFullYear(), workloadToday.getMonth(), 1);
let workloadSelectedDate = toLocalDateKey(workloadToday);

let workshopSettings = { ...DEFAULT_STORE_SETTINGS };
let activeServiceCatalog = [];
let workshopWorkstations = [];
let tenantStaffLabels = [];
let teamDataCache = { caller_role: null, members: [], invitations: [] };
let expandedWorkstationOrderIds = new Set();
let activeStaffOrderDetailId = null;
let pendingInviteNotice = null;
let modalTriggerStack = [];
let itemRowCounter = 0;

let allQuoteRequests = [];
let quoteStatusFilter = 'all';
let quoteSearchQuery = '';
let activeQuoteDetail = null;
let activeQuotePinCanvas = null;
let quoteItemRowCounter = 0;

function detectBrowserTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Jakarta';
  } catch (_) {
    return 'Asia/Jakarta';
  }
}

function populateRegionalSelects(extraTimezone = '') {
  const currencyOptionsHTML = SUPPORTED_CURRENCIES.map(
    (c) => `<option value="${c.code}">${escapeHTML(c.label)}</option>`
  ).join('');

  ['onboard-currency', 'store-currency-input'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = currencyOptionsHTML;
  });

  const knownTz = new Set(SUPPORTED_TIMEZONES.map((tz) => tz.value));
  const tzList = [...SUPPORTED_TIMEZONES];
  [detectBrowserTimezone(), extraTimezone].forEach((tz) => {
    const cleaned = String(tz || '').trim();
    if (cleaned && !knownTz.has(cleaned)) {
      knownTz.add(cleaned);
      tzList.push({ value: cleaned, label: cleaned });
    }
  });

  const tzOptionsHTML = tzList
    .map((tz) => `<option value="${escapeHTML(tz.value)}">${escapeHTML(tz.label)}</option>`)
    .join('');

  ['onboard-timezone', 'store-timezone-input'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = tzOptionsHTML;
  });
}

function syncCurrencyInputs(root = document) {
  const meta = getCurrencyMeta();
  root.querySelectorAll('[data-currency-label]').forEach((el) => {
    el.textContent = meta.shortLabel;
  });
  root.querySelectorAll('[data-currency-input]').forEach((input) => {
    const mode = input.getAttribute('data-currency-input');
    input.setAttribute('inputmode', meta.decimals > 0 ? 'decimal' : 'numeric');
    if (mode === 'positive') {
      input.setAttribute('min', meta.minPositive);
      input.setAttribute('step', meta.decimals === 0 ? '1' : meta.step);
    } else {
      input.setAttribute('min', '0');
      input.setAttribute('step', meta.step);
    }
  });
}

function formatOptionalNumericValue(val) {
  const num = Number(val || 0);
  return Number.isFinite(num) && num > 0 ? String(num) : '';
}

function getActiveRole() {
  return activeRole === 'owner' || activeRole === 'admin' ? activeRole : 'staff';
}

function isOwnerRole() {
  return getActiveRole() === 'owner';
}

function isAdminOrOwnerRole() {
  const role = getActiveRole();
  return role === 'owner' || role === 'admin';
}

function isStaffRole() {
  return getActiveRole() === 'staff';
}

function canAccessPage(page) {
  const role = getActiveRole();
  if (page === 'orders' || page === 'schedule') return true;
  if (page === 'reports') return role === 'owner';
  if (['shop_products', 'shop_orders', 'blog', 'gallery', 'customers', 'cash', 'services', 'measurements', 'workstations', 'archive', 'team'].includes(page)) {
    return role === 'owner' || role === 'admin';
  }
  return false;
}

function canOpenStoreSettings() {
  return isOwnerRole();
}

function canDeleteOrders() {
  return isOwnerRole();
}

function canDeleteCash() {
  return isOwnerRole();
}

function getPreferredTenantKey(userId) {
  const clean = String(userId || '').trim();
  return clean ? `${ACTIVE_TENANT_STORAGE_PREFIX}:${clean}` : null;
}

function savePreferredTenantId(userId, tenantId) {
  const key = getPreferredTenantKey(userId);
  if (!key || !tenantId) return;
  try {
    localStorage.setItem(key, String(tenantId));
  } catch (_) {}
}

function loadPreferredTenantId(userId) {
  const key = getPreferredTenantKey(userId);
  if (!key) return null;
  try {
    return localStorage.getItem(key) || null;
  } catch (_) {
    return null;
  }
}

function setElementVisibility(el, visible) {
  if (!el) return;
  el.classList.toggle('hidden', !visible);
  el.hidden = !visible;
}

function applyRoleNavigationGating() {
  const staff = isStaffRole();
  const adminOrOwner = isAdminOrOwnerRole();
  const owner = isOwnerRole();

  const roleBadge = document.getElementById('sidebar-role-badge');
  if (roleBadge) {
    if (activeTenant) {
      const meta = getRoleMeta(getActiveRole());
      roleBadge.className = `mt-sb-role-wrap ${meta.badgeClass}`;
      roleBadge.hidden = false;
      roleBadge.textContent = meta.label;
      roleBadge.setAttribute('aria-label', t('role.badgeAria', { role: meta.label }));
    } else {
      setElementVisibility(roleBadge, false);
    }
  }

  setElementVisibility(document.getElementById('sidebar-new-order-btn'), adminOrOwner);
  setElementVisibility(document.getElementById('open-new-order-btn'), adminOrOwner);
  setElementVisibility(document.getElementById('bottom-nav-customers'), adminOrOwner);
  setElementVisibility(document.getElementById('mobile-dock-new-order'), adminOrOwner);
  setElementVisibility(document.getElementById('mobile-dock-customers'), adminOrOwner);
  setElementVisibility(document.getElementById('open-store-settings-btn'), owner);
  setElementVisibility(document.getElementById('sidebar-cms-group-label'), adminOrOwner);
  setElementVisibility(document.getElementById('sidebar-settings-group-label'), adminOrOwner);

  document.querySelectorAll('#admin-sidebar [data-app-page]').forEach((btn) => {
    const page = btn.dataset.appPage;
    setElementVisibility(btn, canAccessPage(page));
  });
  if (adminOrOwner) adminShop?.refreshPendingOrdersBadgeQuiet();

  setElementVisibility(document.getElementById('metric-unpaid-card'), !staff);
  const activeCard = document.getElementById('metric-active-card');
  if (activeCard) {
    activeCard.classList.toggle('lg:col-span-6', staff);
    activeCard.classList.toggle('lg:col-span-3', !staff);
  }
}

function renderWorkspaceSwitchers() {
  const hasMultiple = activeMemberships.length > 1;
  const pairs = [
    ['sidebar-workspace-switcher', 'sidebar-workspace-select'],
    ['mobile-workspace-switcher', 'mobile-workspace-select'],
  ];
  const optionsHTML = activeMemberships
    .map((m) => {
      const tenant = m.tenants;
      const roleLabel = getRoleMeta(m.role).label;
      const label = t('workspace.roleSuffix', { name: tenant?.name || 'Workshop', role: roleLabel });
      return `<option value="${escapeHTML(m.tenant_id)}"${m.tenant_id === activeTenant?.id ? ' selected' : ''}>${escapeHTML(label)}</option>`;
    })
    .join('');

  document.getElementById('mobile-topbar-store-name')?.classList.toggle('hidden', hasMultiple);

  pairs.forEach(([wrapId, selectId]) => {
    const wrap = document.getElementById(wrapId);
    const select = document.getElementById(selectId);
    if (!wrap || !select) return;
    wrap.classList.toggle('hidden', !hasMultiple);
    if (hasMultiple) {
      select.innerHTML = optionsHTML;
      select.value = activeTenant?.id || activeMemberships[0]?.tenant_id || '';
    } else {
      select.innerHTML = '';
    }
  });
}

function getPageHeading(page) {
  const key = [
    'orders',
    'shop_orders',
    'shop_products',
    'blog',
    'gallery',
    'customers',
    'schedule',
    'cash',
    'reports',
    'services',
    'measurements',
    'workstations',
    'archive',
    'team',
  ].includes(page)
    ? page
    : 'orders';
  return {
    title: t(`page.${key}.title`),
    subtitle: key === 'orders' && isStaffRole() ? t('page.orders.subtitleStaff') : t(`page.${key}.subtitle`),
  };
}

function applyWorkspaceLocalization() {
  applyTranslations(document);
  syncCurrencyInputs(document);
  updateCashCategoryOptions();

  const heading = getPageHeading(currentAppPage);
  const titleEl = document.getElementById('workspace-page-title');
  const subtitleEl = document.getElementById('workspace-page-subtitle');
  if (titleEl) titleEl.textContent = heading.title;
  if (subtitleEl) subtitleEl.textContent = heading.subtitle;

  if (activeTenant) {
    if (adminDocHeading) adminDocHeading.textContent = t('admin.docHeadingWorkspace', { name: workshopSettings.NAME });
    applyRoleNavigationGating();
    renderWorkspaceSwitchers();
    populateWorkstationFilterSelect();
    updateDashboardMetrics();
    renderWorkloadCalendar();
    renderOrdersList();
    renderArchiveOrders();
    if (isAdminOrOwnerRole()) {
      checkSavedDraftBanner();
    }
    if (currentAppPage === 'blog' && isAdminOrOwnerRole()) adminCms?.renderBlogList();
    if (currentAppPage === 'gallery' && isAdminOrOwnerRole()) adminCms?.renderGalleryList();
    const quoteModalEl = document.getElementById('quote-detail-modal');
    if (activeQuoteDetail && quoteModalEl && !quoteModalEl.classList.contains('hidden')) {
      renderPublishedQuoteBox(activeQuoteDetail);
      activeQuotePinCanvas?.rerender();
      recalculateQuoteBuilderTotal();
      if (!document.getElementById('quote-date-picker')?.classList.contains('hidden')) {
        renderQuoteDatePicker();
      }
    }
    if (currentAppPage === 'customers' && isAdminOrOwnerRole()) renderCustomersList();
    if (currentAppPage === 'cash' && isAdminOrOwnerRole()) renderCash();
    if (currentAppPage === 'reports' && isOwnerRole()) renderReports();
    if (currentAppPage === 'services' && isAdminOrOwnerRole()) renderServicesList();
    if (currentAppPage === 'measurements' && isAdminOrOwnerRole()) renderMeasurementTemplateSettings();
    if (currentAppPage === 'workstations' && isAdminOrOwnerRole()) renderWorkstationsManagementList();
    if (currentAppPage === 'team' && isAdminOrOwnerRole()) {
      renderTeamPage();
      renderEmailLogsList();
    }
    const staffModalEl = document.getElementById('staff-order-detail-modal');
    if (activeStaffOrderDetailId && staffModalEl && !staffModalEl.classList.contains('hidden')) {
      const target = allOrders.find((o) => o.id === activeStaffOrderDetailId);
      if (target) openStaffOrderDetailModal(target, { preserveTrigger: true });
    }
  } else if (currentPausedMembership && !document.getElementById('paused-team-screen')?.classList.contains('hidden')) {
    renderPausedTeamCopy();
  }
}

function getActiveTenantId() {
  return activeTenant?.id || null;
}

function getPublicTrackingUrl() {
  const isLocalHtml =
    (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost') &&
    window.location.pathname.endsWith('.html');
  return isLocalHtml
    ? `${window.location.origin}/index.html#cek-order`
    : `${window.location.origin}/#cek-order`;
}

function getPublicQuoteUrl() {
  const slug = activeTenant?.slug || workshopSettings.SLUG || '';
  return slug ? `${window.location.origin}/t/${encodeURIComponent(slug)}?tab=quote` : `${window.location.origin}/`;
}

function getQuoteApprovalUrl(token) {
  const slug = activeTenant?.slug || workshopSettings.SLUG || '';
  if (!slug || !token) return getPublicTrackingUrl();
  return `${window.location.origin}/t/${encodeURIComponent(slug)}?quote=${encodeURIComponent(token)}`;
}

function getAdminRedirectUrl() {
  const path = window.location.pathname.endsWith('.html') ? '/admin.html' : '/admin';
  return `${window.location.origin}${path}`;
}

function slugifyWorkshopName(raw) {
  return String(raw || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 48)
    .replace(/-+$/g, '');
}

function isValidWorkshopSlug(slug) {
  return /^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$/.test(String(slug || ''));
}

function rememberTrigger() {
  if (document.activeElement instanceof HTMLElement) {
    modalTriggerStack.push(document.activeElement);
  }
}

function restoreTriggerFocus() {
  while (modalTriggerStack.length > 0) {
    const trigger = modalTriggerStack.pop();
    if (trigger && document.contains(trigger) && trigger.offsetParent !== null) {
      trigger.focus();
      return;
    }
  }
}

function applyStoreSettings() {
  const nameEl = document.getElementById('header-store-name');
  if (nameEl) nameEl.textContent = workshopSettings.NAME;
  const logoWrap = document.getElementById('header-store-logo-wrap');
  if (logoWrap) {
    logoWrap.classList.toggle('mt-brand-tile', !workshopSettings.LOGO);
    logoWrap.innerHTML = workshopSettings.LOGO
      ? `<img src="${workshopSettings.LOGO}" width="40" height="40" alt="${escapeHTML(t('common.logoAlt', { name: workshopSettings.NAME }))}" class="w-full h-full object-contain">`
      : '<img src="/icons/icon-192.png" alt="BRKH Denim" width="36" height="36" class="w-full h-full object-contain" />';
  }
  applyStoreIdentity(document, workshopSettings);
  if (window.lucide) window.lucide.createIcons();
}

function setStoreSettingsTab(tabName) {
  const activeTab = ['website', 'embed'].includes(tabName) ? tabName : 'store';
  const modal = document.getElementById('store-settings-modal');
  if (!modal) return;
  modal.querySelectorAll('[data-settings-tab]').forEach((btn) => {
    const isSelected = btn.getAttribute('data-settings-tab') === activeTab;
    btn.classList.toggle('is-active', isSelected);
    btn.setAttribute('aria-selected', String(isSelected));
  });
  modal.querySelectorAll('[data-settings-panel="store"], [data-settings-panel="website"], [data-settings-panel="embed"]').forEach((panel) => {
    const isPanel = panel.getAttribute('data-settings-panel') === activeTab;
    panel.classList.toggle('hidden', !isPanel);
  });
  if (activeTab === 'embed') {
    updateEmbedSettingsLiveUi({ refreshPreview: true });
  }
}

function getEmbedSnippetOptionsFromForm() {
  const slug = activeTenant?.slug || workshopSettings.SLUG || '';
  const mode = document.getElementById('store-embed-mode-input')?.value || 'both';
  const theme = document.getElementById('store-embed-theme-input')?.value || 'auto';
  const locale = document.getElementById('store-embed-locale-input')?.value || '';
  const brand = String(document.getElementById('embed-snippet-brand-input')?.value || '').trim().slice(0, 100);
  const warranty = Boolean(document.getElementById('embed-snippet-warranty-input')?.checked);
  return { slug, mode, theme, locale, brand, warranty };
}

function buildEmbedPortalUrl(opts, forLocalStaticPreview = false) {
  const { slug, mode, theme, locale, brand, warranty } = opts;
  const origin = window.location.origin;
  const params = new URLSearchParams();
  if (forLocalStaticPreview && slug) params.set('slug', slug);
  if (mode && mode !== 'both') params.set('mode', mode);
  if (theme && theme !== 'auto') params.set('theme', theme);
  if (locale === 'id' || locale === 'en') params.set('lang', locale);
  if (brand) params.set('brand', brand);
  if (warranty) params.set('claim', 'warranty');

  const query = params.toString();
  const basePath = forLocalStaticPreview
    ? `${origin}/embed.html`
    : `${origin}/embed/${encodeURIComponent(slug || 'your-slug')}`;
  return query ? `${basePath}?${query}` : basePath;
}

function buildEmbedIframeHtml(opts) {
  const src = buildEmbedPortalUrl(opts, false);
  const height = opts.mode === 'track' ? 560 : 780;
  const safeName = (workshopSettings.NAME || 'BRKH Denim').replace(/"/g, '&quot;');
  const frameId = `mendtrack-embed-${(opts.slug || 'workshop').replace(/[^a-z0-9-]/gi, '')}`;
  return `<iframe\n  id="${frameId}"\n  src="${src}"\n  title="${safeName} After-Sales Portal"\n  width="100%"\n  height="${height}"\n  loading="lazy"\n  style="width:100%;border:0;border-radius:12px;overflow:hidden;"\n></iframe>`;
}

function buildEmbedResizeScript(opts) {
  const origin = window.location.origin;
  const frameId = `mendtrack-embed-${(opts.slug || 'workshop').replace(/[^a-z0-9-]/gi, '')}`;
  return `<script>\n(function () {\n  var frame = document.getElementById('${frameId}');\n  window.addEventListener('message', function (event) {\n    if (event.origin !== '${origin}') return;\n    var data = event.data;\n    if (!data || data.type !== 'mendtrack:embed:resize' || !frame) return;\n    var h = Math.max(480, Math.min(3000, Number(data.height) || 780));\n    frame.style.height = h + 'px';\n  });\n})();\n<\/script>`;
}

function refreshEmbedLivePreview() {
  const iframe = document.getElementById('embed-live-preview-iframe');
  if (!iframe) return;
  const opts = getEmbedSnippetOptionsFromForm();
  if (!opts.slug) {
    iframe.src = 'about:blank';
    return;
  }
  const isLocalStatic =
    window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  const url = buildEmbedPortalUrl(opts, isLocalStatic);
  const sep = url.includes('?') ? '&' : '?';
  iframe.src = `${url}${sep}_preview=${Date.now()}`;
}

function updateEmbedSettingsLiveUi(options = {}) {
  const enabled = Boolean(document.getElementById('store-embed-enabled-input')?.checked);
  const allowAll = Boolean(document.getElementById('store-embed-allow-all-input')?.checked);
  const domainsText = document.getElementById('store-embed-domains-input')?.value || '';
  const parsed = parseEmbedAllowedDomainsText(domainsText);
  const isExpired = false;

  const errBox = document.getElementById('embed-domains-error');
  if (errBox) {
    if (!parsed.ok) {
      errBox.textContent = t(parsed.errorKey, { value: parsed.invalidValue });
      errBox.classList.remove('hidden');
    } else {
      errBox.textContent = '';
      errBox.classList.add('hidden');
    }
  }

  const isFailClosed = enabled && !allowAll && parsed.ok && parsed.domains.length === 0;
  const warnBox = document.getElementById('embed-fail-closed-warning');
  if (warnBox) {
    warnBox.classList.toggle('hidden', !isFailClosed);
  }

  const badge = document.getElementById('embed-settings-status-badge');
  if (badge) {
    if (!enabled) {
      badge.className = 'mt-badge mt-badge-received shrink-0';
      badge.textContent = t('settings.embedStatusDisabled');
    } else if (isExpired) {
      badge.className = 'mt-badge mt-badge-partial shrink-0';
      badge.textContent = t('settings.embedStatusExpired');
    } else if (isFailClosed) {
      badge.className = 'mt-badge mt-badge-partial shrink-0';
      badge.textContent = t('settings.embedStatusFailClosed');
    } else {
      badge.className = 'mt-badge mt-badge-paid shrink-0';
      badge.textContent = t('settings.embedStatusActive');
    }
  }

  const opts = getEmbedSnippetOptionsFromForm();
  const iframeOut = document.getElementById('embed-iframe-snippet-output');
  if (iframeOut) iframeOut.value = buildEmbedIframeHtml(opts);

  const resizeToggle = document.getElementById('embed-include-resize-toggle');
  const resizeWrap = document.getElementById('embed-resize-snippet-wrap');
  const resizeOut = document.getElementById('embed-resize-snippet-output');
  const showResize = Boolean(resizeToggle && resizeToggle.checked);
  if (resizeWrap) resizeWrap.classList.toggle('hidden', !showResize);
  if (resizeOut && showResize) resizeOut.value = buildEmbedResizeScript(opts);

  if (options.refreshPreview) {
    refreshEmbedLivePreview();
  }
}

function openStoreSettings() {
  if (!canOpenStoreSettings()) {
    alert(t('rbac.ownerOnly'));
    return;
  }
  const modal = document.getElementById('store-settings-modal');
  if (!modal) return;
  rememberTrigger();
  delete modal.dataset.pendingLogo;
  populateRegionalSelects(workshopSettings.TIMEZONE);
  const trackUrlInput = document.getElementById('store-tracking-url-display');
  if (trackUrlInput) trackUrlInput.value = getPublicTrackingUrl();
  const quoteUrlInput = document.getElementById('store-quote-url-display');
  if (quoteUrlInput) quoteUrlInput.value = getPublicQuoteUrl();
  document.getElementById('store-logo-input').value = '';
  document.getElementById('store-name-input').value = workshopSettings.NAME;
  document.getElementById('store-address-input').value = workshopSettings.ADDRESS;
  document.getElementById('store-phone-input').value = workshopSettings.ADMIN_PHONE;
  const notifEmailInput = document.getElementById('store-notification-email-input');
  if (notifEmailInput) notifEmailInput.value = workshopSettings.NOTIFICATION_EMAIL || '';
  document.getElementById('store-tagline-input').value = workshopSettings.TAGLINE;
  document.getElementById('store-hours-input').value = workshopSettings.OPENING_HOURS;
  const localeSelect = document.getElementById('store-locale-input');
  if (localeSelect) localeSelect.value = workshopSettings.LOCALE || 'id';
  const currencySelect = document.getElementById('store-currency-input');
  if (currencySelect) currencySelect.value = workshopSettings.CURRENCY || 'IDR';
  const timezoneSelect = document.getElementById('store-timezone-input');
  if (timezoneSelect) timezoneSelect.value = workshopSettings.TIMEZONE || 'Asia/Jakarta';
  const prefixInput = document.getElementById('store-ticket-prefix-input');
  if (prefixInput) prefixInput.value = workshopSettings.TICKET_PREFIX || 'MND';
  const capacity = workshopSettings.DAILY_CAPACITY_MINUTES || 480;
  document.getElementById('daily-capacity-hours').value = Math.floor(capacity / 60);
  document.getElementById('daily-capacity-minutes').value = formatOptionalNumericValue(capacity % 60);
  renderStoreLogoPreview(workshopSettings.LOGO);

  const slug = activeTenant?.slug || workshopSettings.SLUG || '';
  const embedEnableLabel = document.getElementById('store-embed-enabled-label');
  if (embedEnableLabel) {
    embedEnableLabel.textContent = t('settings.embedEnableLabel', { slug: slug || 'slug' });
  }
  const embedEnabledInput = document.getElementById('store-embed-enabled-input');
  if (embedEnabledInput) embedEnabledInput.checked = Boolean(workshopSettings.EMBED_ENABLED);
  const embedAllowAllInput = document.getElementById('store-embed-allow-all-input');
  if (embedAllowAllInput) embedAllowAllInput.checked = Boolean(workshopSettings.EMBED_ALLOW_ALL_HTTPS);
  const embedDomainsInput = document.getElementById('store-embed-domains-input');
  if (embedDomainsInput) {
    embedDomainsInput.value = Array.isArray(workshopSettings.EMBED_ALLOWED_DOMAINS)
      ? workshopSettings.EMBED_ALLOWED_DOMAINS.join('\n')
      : '';
  }
  const embedModeInput = document.getElementById('store-embed-mode-input');
  if (embedModeInput) embedModeInput.value = workshopSettings.EMBED_DEFAULT_MODE || 'both';
  const embedThemeInput = document.getElementById('store-embed-theme-input');
  if (embedThemeInput) embedThemeInput.value = workshopSettings.EMBED_DEFAULT_THEME || 'auto';
  const embedLocaleInput = document.getElementById('store-embed-locale-input');
  if (embedLocaleInput) embedLocaleInput.value = workshopSettings.EMBED_DEFAULT_LOCALE || '';
  const brandPresetInput = document.getElementById('embed-snippet-brand-input');
  if (brandPresetInput) brandPresetInput.value = '';
  const warrantyPresetInput = document.getElementById('embed-snippet-warranty-input');
  if (warrantyPresetInput) warrantyPresetInput.checked = false;
  const resizeToggle = document.getElementById('embed-include-resize-toggle');
  if (resizeToggle) resizeToggle.checked = false;

  setStoreSettingsTab('store');
  adminCms?.hydrateWebsiteSettingsFields(workshopSettings);
  adminShop?.hydrateShopPaymentSettings(workshopSettings);
  updateEmbedSettingsLiveUi({ refreshPreview: false });

  modal.classList.remove('hidden');
  modal.classList.add('flex');
  if (window.lucide) window.lucide.createIcons();
  document.getElementById('store-name-input')?.focus();
}

// Browsers may restore this page from bfcache after returning from WhatsApp Web without rerunning startup.
async function refreshVisibleStoreServices() {
  const tenantId = getActiveTenantId();
  if (!tenantId) return;
  const modal = document.getElementById('store-settings-modal');
  const servicesPage = document.getElementById('services-page');
  const isModalVisible = modal && !modal.classList.contains('hidden');
  const isServicesPageVisible = servicesPage && !servicesPage.classList.contains('hidden');
  if (!isModalVisible && !isServicesPageVisible) return;
  await renderServicesList();
  try {
    activeServiceCatalog = (await fetchServices(tenantId)).filter((service) => service.is_active);
  } catch (error) {
    console.warn('Katalog layanan gagal diperbarui saat halaman aktif:', error);
  }
}

window.addEventListener('pageshow', () => {
  refreshVisibleStoreServices();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refreshVisibleStoreServices();
});

async function renderServicesList() {
  const container = document.getElementById('services-list');
  const tenantId = getActiveTenantId();
  if (!container || !tenantId) return;
  try {
    const services = await fetchServices(tenantId);
    if (!services.length) {
      container.innerHTML = `<p class="text-xs mt-muted">${escapeHTML(t('services.empty'))}</p>`;
      return;
    }
    container.innerHTML = services
      .map((service) => {
        const duration = t('duration.hm', {
          hours: Math.floor(service.estimated_minutes / 60),
          minutes: service.estimated_minutes % 60,
        });
        const categoryLabel = getServiceCategoryLabel(service.service_category);
        const basePrice = Math.max(0, Number(service.base_price || 0));
        const priceLabel =
          basePrice > 0
            ? t('services.startingFrom', { price: formatCurrency(basePrice) })
            : t('services.dynamicPrice');
        return `<div class="mt-card p-3 flex flex-wrap items-center justify-between gap-2 ${service.is_active ? '' : 'opacity-65'}">
          <div class="min-w-0">
            <p class="text-sm font-semibold mt-text">${escapeHTML(service.name)}</p>
            <p class="text-xs mt-muted font-mono-code">${escapeHTML(categoryLabel)} · ${escapeHTML(duration)} · ${escapeHTML(priceLabel)} · ${escapeHTML(service.is_active ? t('common.active') : t('common.inactive'))}</p>
          </div>
          <div class="flex gap-2 shrink-0">
            ${
              service.is_active
                ? `<button type="button" data-edit-service="${service.id}" class="mt-btn mt-btn-secondary text-xs">${escapeHTML(t('common.edit'))}</button>
                   <button type="button" data-disable-service="${service.id}" class="mt-btn mt-btn-danger-ghost text-xs">${escapeHTML(t('common.deactivate'))}</button>`
                : `<button type="button" data-activate-service="${service.id}" class="mt-btn mt-btn-success text-xs">${escapeHTML(t('common.activate'))}</button>`
            }
          </div>
        </div>`;
      })
      .join('');
  } catch (error) {
    container.innerHTML = `<p class="text-xs mt-danger-text">${escapeHTML(t('services.loadFailed', { message: error.message || '' }))}</p>`;
  }
}

function closeStoreSettings() {
  const modal = document.getElementById('store-settings-modal');
  modal?.classList.add('hidden');
  modal?.classList.remove('flex');
  const previewFrame = document.getElementById('embed-live-preview-iframe');
  if (previewFrame) previewFrame.src = 'about:blank';
  restoreTriggerFocus();
}

function openServiceEditModal(service) {
  const modal = document.getElementById('service-edit-modal');
  if (!modal || !service) return;
  rememberTrigger();
  document.getElementById('edit-service-id').value = service.id;
  document.getElementById('edit-service-name').value = service.name || '';
  document.getElementById('edit-service-category').value =
    service.service_category === 'custom' ? 'custom' : 'reparasi';
  document.getElementById('edit-service-minutes').value = String(service.estimated_minutes || 1);
  const editPriceInput = document.getElementById('edit-service-base-price');
  if (editPriceInput) {
    const bp = Math.max(0, Number(service.base_price || 0));
    editPriceInput.value = bp > 0 ? String(bp) : '';
  }
  syncCurrencyInputs(modal);
  modal.classList.remove('hidden');
  document.getElementById('edit-service-name')?.focus();
  if (window.lucide) window.lucide.createIcons();
}

function closeServiceEditModal() {
  const modal = document.getElementById('service-edit-modal');
  modal?.classList.add('hidden');
  restoreTriggerFocus();
}

async function handleServiceEditSubmit(event) {
  event.preventDefault();
  const id = document.getElementById('edit-service-id')?.value || '';
  const name = document.getElementById('edit-service-name')?.value.trim() || '';
  const category = document.getElementById('edit-service-category')?.value === 'custom' ? 'custom' : 'reparasi';
  const totalMinutes = Number(document.getElementById('edit-service-minutes')?.value || 0);
  const rawBasePrice = document.getElementById('edit-service-base-price')?.value ?? '';
  const basePrice = rawBasePrice === '' ? 0 : Math.max(0, roundCurrencyAmount(Number(rawBasePrice)));

  if (!id) return;
  if (!name) {
    alert(t('services.editNameRequired'));
    document.getElementById('edit-service-name')?.focus();
    return;
  }
  if (!Number.isInteger(totalMinutes) || totalMinutes <= 0) {
    alert(t('services.editMinutesInvalid'));
    document.getElementById('edit-service-minutes')?.focus();
    return;
  }

  const submitBtn = document.getElementById('save-service-edit-btn');
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = t('common.saving');
  }
  try {
    const tenantId = getActiveTenantId();
    if (!tenantId) throw new Error(t('common.noActiveTenant'));
    await updateService(tenantId, id, name, totalMinutes, category, basePrice);
    closeServiceEditModal();
    await renderServicesList();
    await loadWorkloadServices();
    renderWorkloadCalendar();
  } catch (error) {
    alert(t('services.editFailed', { message: error.message || t('common.genericError') }));
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = t('common.saveChanges');
    }
  }
}

function renderStoreLogoPreview(dataUrl) {
  const preview = document.getElementById('store-logo-preview-wrap');
  if (!preview) return;
  preview.innerHTML = dataUrl
    ? `<img src="${dataUrl}" width="80" height="80" alt="${escapeHTML(t('common.logoPreviewAlt'))}" class="w-full h-full object-contain">`
    : '<i data-lucide="image" class="w-7 h-7 mt-muted" aria-hidden="true"></i>';
  if (window.lucide) window.lucide.createIcons();
}

async function imageFileToDataUrl(file) {
  if (!file || !['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
    throw new Error(t('settings.logoInvalidType'));
  }
  if (file.size > 8 * 1024 * 1024) throw new Error(t('settings.logoMaxSize'));
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 480 / Math.max(bitmap.width, bitmap.height));
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  return canvas.toDataURL('image/webp', 0.8);
}

const authLoadingScreen = document.getElementById('auth-loading-screen');
const authScreen = document.getElementById('auth-screen');
const onboardingScreen = document.getElementById('onboarding-screen');
const adminWorkspace = document.getElementById('admin-workspace');
const adminDocHeading = document.getElementById('admin-doc-heading');
const loginForm = document.getElementById('login-form');
const signupForm = document.getElementById('signup-form');
const verifyEmailPanel = document.getElementById('verify-email-panel');
const forgotPasswordForm = document.getElementById('forgot-password-form');
const recoveryPasswordForm = document.getElementById('recovery-password-form');
const authModeTabs = document.getElementById('auth-mode-tabs');
const authTabLogin = document.getElementById('auth-tab-login');
const authTabSignup = document.getElementById('auth-tab-signup');
const authSsoSection = document.getElementById('auth-sso-section');
const googleSsoBtn = document.getElementById('google-sso-btn');
const googleSsoLabel = document.getElementById('google-sso-label');
const authErrorBox = document.getElementById('auth-error-box');
const authInfoBox = document.getElementById('auth-info-box');
const onboardingErrorBox = document.getElementById('onboarding-error-box');
const logoutBtn = document.getElementById('logout-btn');
const openStoreSettingsBtn = document.getElementById('open-store-settings-btn');

const draftBanner = document.getElementById('draft-restore-banner');
const draftSavedTime = document.getElementById('draft-saved-time');
const restoreDraftBtn = document.getElementById('restore-draft-btn');
const discardDraftBtn = document.getElementById('discard-draft-btn');

const ordersListContainer = document.getElementById('orders-list-container');
const adminSearchInput = document.getElementById('admin-search-input');
const refreshOrdersBtn = document.getElementById('refresh-orders-btn');
const customersSection = document.getElementById('customers-section');
const customersList = document.getElementById('customers-list');
let customerRecords = [];

const orderFormModal = document.getElementById('order-form-modal');
const orderCrudForm = document.getElementById('order-crud-form');
const openNewOrderBtn = document.getElementById('open-new-order-btn');
const closeOrderModalBtn = document.getElementById('close-order-modal-btn');
const cancelOrderModalBtn = document.getElementById('cancel-order-modal-btn');
const orderStepPrevBtn = document.getElementById('order-step-prev-btn');
const orderStepNextBtn = document.getElementById('order-step-next-btn');
const saveOrderSubmitBtn = document.getElementById('save-order-submit-btn');
const orderStepErrorEl = document.getElementById('order-step-error');
const orderFormStepper = document.getElementById('order-form-stepper');
let currentOrderFormStep = 1;
const addItemRowBtn = document.getElementById('add-item-row-btn');
const formItemsContainer = document.getElementById('form-items-container');
const formPaidAmountInput = document.getElementById('form-paid-amount');

const paymentModal = document.getElementById('payment-modal');
const paymentForm = document.getElementById('payment-form');
const closePaymentModalBtn = document.getElementById('close-payment-modal-btn');
const payFullQuickBtn = document.getElementById('pay-full-quick-btn');

const receiptModal = document.getElementById('receipt-modal');
const receiptContent = document.getElementById('receipt-content');
const closeReceiptModalBtn = document.getElementById('close-receipt-modal-btn');
const copyReceiptWaBtn = document.getElementById('copy-receipt-wa-btn');
const printReceiptBtn = document.getElementById('print-receipt-btn');

const waReadyToast = document.getElementById('wa-ready-toast');
const waToastDesc = document.getElementById('wa-toast-desc');
const waToastSendLink = document.getElementById('wa-toast-send-link');
const closeWaToastBtn = document.getElementById('close-wa-toast-btn');

const exitAppModal = document.getElementById('exit-app-modal');
const closeExitAppModalBtn = document.getElementById('close-exit-app-modal-btn');
const exitAppCancelBtn = document.getElementById('exit-app-cancel-btn');
const exitAppConfirmBtn = document.getElementById('exit-app-confirm-btn');
const exitAppToast = document.getElementById('exit-app-toast');
const closeExitAppToastBtn = document.getElementById('close-exit-app-toast-btn');

const BACK_STAGE_EXIT = 'exit';
const BACK_STAGE_HOME = 'home';
const BACK_STAGE_SUB = 'sub';
const BACK_STAGE_OVERLAY = 'overlay';

let hasMobileBackUserActivation = false;
let isHandlingBackPopstate = false;
let pendingHistoryCollapse = false;
let pendingHistoryCollapseTimer = null;
let pendingPostCollapseState = null;
let isExitConfirmUnlocked = false;
let exitToastHideTimer = null;
let exitFallbackTimer = null;

function replaceUrlPreservingHistoryState(nextUrl) {
  const currentState =
    window.history.state && typeof window.history.state === 'object' ? window.history.state : {};
  window.history.replaceState(currentState, '', nextUrl);
}

function getBackHistoryState() {
  const s = window.history.state && typeof window.history.state === 'object' ? window.history.state : {};
  const stage = typeof s.mtBackStage === 'string' ? s.mtBackStage : null;
  const depth = Number.isInteger(s.mtDepth) ? s.mtDepth : 0;
  return { stage, depth };
}

function makeBackState(stage, depth, extra = {}) {
  const base =
    window.history.state && typeof window.history.state === 'object' ? { ...window.history.state } : {};
  delete base.mtPage;
  return { ...base, ...extra, mtBackStage: stage, mtDepth: depth };
}

function isBackUserActivated() {
  return Boolean(hasMobileBackUserActivation || navigator.userActivation?.hasBeenActive);
}

function isExitAppModalOpen() {
  return Boolean(exitAppModal && !exitAppModal.classList.contains('hidden'));
}

function isWorkspaceScreenVisible() {
  return Boolean(adminWorkspace && !adminWorkspace.classList.contains('hidden'));
}

function isAuthSubModeVisible() {
  return Boolean(
    authScreen &&
      !authScreen.classList.contains('hidden') &&
      (currentAuthMode === 'signup' || currentAuthMode === 'forgot' || currentAuthMode === 'verify')
  );
}

function isOnAppMainMenu() {
  if (isWorkspaceScreenVisible()) return currentAppPage === 'orders';
  if (authScreen && !authScreen.classList.contains('hidden')) return !isAuthSubModeVisible();
  return true;
}

function hasAnyOpenAppOverlay() {
  if (window.MendTrackSidebar?.isOpen?.()) return true;
  if (document.querySelector('.mt-actions-menu:not(.hidden)')) return true;
  const orderPicker = document.getElementById('order-date-picker');
  if (orderPicker && !orderPicker.classList.contains('hidden')) return true;
  const quotePicker = document.getElementById('quote-date-picker');
  if (quotePicker && !quotePicker.classList.contains('hidden')) return true;
  const openDialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]:not(.hidden)');
  for (const dialog of openDialogs) {
    if (dialog.id !== 'exit-app-modal') return true;
  }
  return false;
}

function closeTopAppOverlayForBack() {
  if (window.MendTrackSidebar?.isOpen?.()) {
    window.MendTrackSidebar.close(false);
    return true;
  }
  return closeActiveDialogOnEscape({ skipExitModal: true });
}

function closeAllAppOverlaysForBack() {
  let closedAny = false;
  for (let i = 0; i < 12; i += 1) {
    if (!hasAnyOpenAppOverlay()) break;
    if (!closeTopAppOverlayForBack()) break;
    closedAny = true;
  }
  return closedAny;
}

function hideExitAppToast() {
  clearTimeout(exitToastHideTimer);
  exitToastHideTimer = null;
  exitAppToast?.classList.add('hidden');
}

function showExitAppToast() {
  if (!exitAppToast) return;
  clearTimeout(exitToastHideTimer);
  exitAppToast.classList.remove('hidden');
  exitToastHideTimer = setTimeout(() => {
    exitAppToast.classList.add('hidden');
  }, 4500);
}

function collapseHistoryToDepth(targetDepth, postState = null) {
  const { depth } = getBackHistoryState();
  const delta = targetDepth - depth;
  if (delta >= 0) {
    if (postState) window.history.replaceState(postState, '', window.location.href);
    return;
  }
  pendingHistoryCollapse = true;
  pendingPostCollapseState = postState;
  clearTimeout(pendingHistoryCollapseTimer);
  pendingHistoryCollapseTimer = setTimeout(() => {
    pendingHistoryCollapse = false;
    pendingPostCollapseState = null;
  }, 450);
  window.history.go(delta);
}

function armHomeBackGuard() {
  if (isExitConfirmUnlocked || isExitAppModalOpen() || pendingHistoryCollapse) return;
  const { stage, depth } = getBackHistoryState();
  if (stage === BACK_STAGE_EXIT || depth < 1) {
    window.history.pushState(makeBackState(BACK_STAGE_HOME, 1), '', window.location.href);
  }
}

function syncHistoryForRootOrSub(isRoot, subKey, { fromPopstate = false } = {}) {
  if (fromPopstate || isHandlingBackPopstate || !isBackUserActivated()) return;
  isExitConfirmUnlocked = false;
  hideExitAppToast();
  const { stage, depth } = getBackHistoryState();

  if (isRoot) {
    if (depth > 1) {
      collapseHistoryToDepth(1, makeBackState(BACK_STAGE_HOME, 1));
    } else if (depth < 1) {
      window.history.pushState(makeBackState(BACK_STAGE_HOME, 1), '', window.location.href);
    } else if (stage !== BACK_STAGE_HOME) {
      window.history.replaceState(makeBackState(BACK_STAGE_HOME, 1), '', window.location.href);
    }
    return;
  }

  if (depth < 1) {
    window.history.pushState(makeBackState(BACK_STAGE_HOME, 1), '', window.location.href);
    window.history.pushState(makeBackState(BACK_STAGE_SUB, 2, { mtPage: subKey }), '', window.location.href);
  } else if (depth === 1) {
    window.history.pushState(makeBackState(BACK_STAGE_SUB, 2, { mtPage: subKey }), '', window.location.href);
  } else if (depth === 2) {
    window.history.replaceState(makeBackState(BACK_STAGE_SUB, 2, { mtPage: subKey }), '', window.location.href);
  } else {
    collapseHistoryToDepth(2, makeBackState(BACK_STAGE_SUB, 2, { mtPage: subKey }));
  }
}

function syncHistoryOnOverlayOpen() {
  if (isHandlingBackPopstate || pendingHistoryCollapse || !isBackUserActivated()) return;
  isExitConfirmUnlocked = false;
  hideExitAppToast();
  const { stage, depth } = getBackHistoryState();
  if (stage === BACK_STAGE_OVERLAY) return;
  const baseDepth = isOnAppMainMenu() ? 1 : 2;
  if (depth < 1) {
    window.history.pushState(makeBackState(BACK_STAGE_HOME, 1), '', window.location.href);
  }
  const currentDepth = getBackHistoryState().depth;
  const targetDepth = Math.max(currentDepth, baseDepth) + 1;
  window.history.pushState(makeBackState(BACK_STAGE_OVERLAY, targetDepth), '', window.location.href);
}

function syncHistoryOnOverlayClose() {
  if (isHandlingBackPopstate || pendingHistoryCollapse) return;
  if (hasAnyOpenAppOverlay()) return;
  const { stage, depth } = getBackHistoryState();
  if (stage !== BACK_STAGE_OVERLAY) return;
  const onMain = isOnAppMainMenu();
  const targetDepth = onMain ? 1 : 2;
  const targetState = onMain
    ? makeBackState(BACK_STAGE_HOME, 1)
    : makeBackState(BACK_STAGE_SUB, 2, { mtPage: isWorkspaceScreenVisible() ? currentAppPage : currentAuthMode });
  if (depth > targetDepth) {
    collapseHistoryToDepth(targetDepth, targetState);
  }
}

function openExitAppModal() {
  if (!exitAppModal || isExitAppModalOpen()) return;
  hideExitAppToast();
  clearTimeout(exitFallbackTimer);
  rememberTrigger();
  exitAppModal.classList.remove('hidden');
  if (window.lucide) window.lucide.createIcons();
  exitAppCancelBtn?.focus();
}

function closeExitAppModal({ rearm = true } = {}) {
  if (!exitAppModal) return;
  const wasOpen = !exitAppModal.classList.contains('hidden');
  exitAppModal.classList.add('hidden');
  if (wasOpen) restoreTriggerFocus();
  if (rearm) {
    isExitConfirmUnlocked = false;
    clearTimeout(exitFallbackTimer);
    armHomeBackGuard();
  }
}

function confirmExitApp() {
  closeExitAppModal({ rearm: false });
  hideExitAppToast();
  isExitConfirmUnlocked = true;
  clearTimeout(exitFallbackTimer);

  const stepsOut = Math.max(1, getBackHistoryState().depth + 1);

  try {
    if (window.navigator?.app && typeof window.navigator.app.exitApp === 'function') {
      window.navigator.app.exitApp();
    }
  } catch (_) {}
  try {
    if (window.Android && typeof window.Android.exitApp === 'function') {
      window.Android.exitApp();
    }
  } catch (_) {}
  try {
    window.close();
  } catch (_) {}
  try {
    if (stepsOut > 1) {
      window.history.go(-stepsOut);
    } else {
      window.history.back();
    }
  } catch (_) {}
}

function handleMobileBackPopstate(event) {
  if (isExitConfirmUnlocked) {
    return;
  }
  if (pendingHistoryCollapse) {
    pendingHistoryCollapse = false;
    clearTimeout(pendingHistoryCollapseTimer);
    const nextState = pendingPostCollapseState;
    pendingPostCollapseState = null;
    if (nextState) {
      window.history.replaceState(nextState, '', window.location.href);
    }
    return;
  }

  const state = event.state && typeof event.state === 'object' ? event.state : {};
  const stage = state.mtBackStage || BACK_STAGE_EXIT;

  isHandlingBackPopstate = true;
  try {
    if (isExitAppModalOpen()) {
      closeExitAppModal({ rearm: false });
      return;
    }

    if (stage === BACK_STAGE_SUB) {
      if (hasAnyOpenAppOverlay()) {
        closeTopAppOverlayForBack();
      }
      return;
    }

    if (stage === BACK_STAGE_HOME) {
      const hadOverlay = hasAnyOpenAppOverlay();
      if (hadOverlay) {
        closeAllAppOverlaysForBack();
      }
      if (isWorkspaceScreenVisible() && currentAppPage !== 'orders') {
        showAppPage('orders', { fromPopstate: true });
        return;
      }
      if (isAuthSubModeVisible()) {
        setAuthMode('login', { fromPopstate: true });
        return;
      }
      if (!hadOverlay) {
        openExitAppModal();
      }
      return;
    }

    // stage === BACK_STAGE_EXIT (depth 0)
    if (hasAnyOpenAppOverlay()) {
      closeAllAppOverlaysForBack();
    }
    if (isWorkspaceScreenVisible() && currentAppPage !== 'orders') {
      showAppPage('orders', { fromPopstate: true });
      return;
    }
    if (isAuthSubModeVisible()) {
      setAuthMode('login', { fromPopstate: true });
      return;
    }

    openExitAppModal();
  } finally {
    setTimeout(() => {
      isHandlingBackPopstate = false;
    }, 0);
  }
}

function initMobileBackNavigation() {
  const { stage } = getBackHistoryState();
  if (!stage) {
    window.history.replaceState(makeBackState(BACK_STAGE_EXIT, 0), '', window.location.href);
  }

  const handleUserActivation = (event) => {
    if (
      event.target instanceof Element &&
      (event.target.closest('#exit-app-modal') || event.target.closest('#exit-app-toast'))
    ) {
      return;
    }
    hasMobileBackUserActivation = true;
    if (isExitConfirmUnlocked) {
      isExitConfirmUnlocked = false;
      hideExitAppToast();
    }
    armHomeBackGuard();
  };

  window.addEventListener('pointerdown', handleUserActivation, { capture: true, passive: true });
  window.addEventListener('keydown', handleUserActivation, { capture: true, passive: true });
  window.addEventListener('popstate', handleMobileBackPopstate);
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    pendingHistoryCollapse = false;
    pendingPostCollapseState = null;
    isExitConfirmUnlocked = false;
    exitAppModal?.classList.add('hidden');
    hideExitAppToast();
  });

  document.addEventListener('mendtrack:drawerchange', (event) => {
    if (event.detail?.open) {
      syncHistoryOnOverlayOpen();
    } else {
      syncHistoryOnOverlayClose();
    }
  });

  const modalObserver = new MutationObserver((mutations) => {
    let opened = false;
    let closed = false;
    for (const mutation of mutations) {
      const target = mutation.target;
      if (!(target instanceof HTMLElement) || target.id === 'exit-app-modal') continue;
      if (target.classList.contains('hidden')) closed = true;
      else opened = true;
    }
    if (opened) syncHistoryOnOverlayOpen();
    else if (closed) syncHistoryOnOverlayClose();
  });

  document.querySelectorAll('[role="dialog"][aria-modal="true"]').forEach((dialog) => {
    if (dialog.id === 'exit-app-modal') return;
    modalObserver.observe(dialog, { attributes: true, attributeFilter: ['class'] });
  });

  exitAppCancelBtn?.addEventListener('click', () => closeExitAppModal({ rearm: true }));
  closeExitAppModalBtn?.addEventListener('click', () => closeExitAppModal({ rearm: true }));
  exitAppModal?.addEventListener('click', (event) => {
    if (event.target === exitAppModal) closeExitAppModal({ rearm: true });
  });
  exitAppConfirmBtn?.addEventListener('click', confirmExitApp);
  closeExitAppToastBtn?.addEventListener('click', hideExitAppToast);
}

function mountSeparatedManagementPages() {
  const workload = document.getElementById('daily-workload-section');
  const schedule = document.getElementById('schedule-page');
  if (workload && schedule) schedule.appendChild(workload);

  const servicePanel = document.querySelector('[data-settings-panel="services"]');
  const serviceTarget = document.getElementById('services-page-content');
  if (servicePanel && serviceTarget) {
    while (servicePanel.firstChild) serviceTarget.appendChild(servicePanel.firstChild);
    servicePanel.remove();
  }

  const measurementPanel = document.querySelector('[data-settings-panel="measurements"]');
  const measurementTarget = document.getElementById('measurements-page-content');
  if (measurementPanel && measurementTarget) {
    while (measurementPanel.firstChild) measurementTarget.appendChild(measurementPanel.firstChild);
    measurementPanel.remove();
  }

  document.querySelector('[data-settings-panel="store"]')?.classList.remove('hidden');
  document.querySelector('[data-store-save-btn]')?.classList.remove('hidden');
}

function showAppPage(page, options = {}) {
  let targetPage = page || 'orders';
  if (!canAccessPage(targetPage)) {
    targetPage = 'orders';
  }
  currentAppPage = targetPage;
  const heading = getPageHeading(currentAppPage);
  const titleEl = document.getElementById('workspace-page-title');
  const subtitleEl = document.getElementById('workspace-page-subtitle');
  if (titleEl) titleEl.textContent = heading.title;
  if (subtitleEl) subtitleEl.textContent = heading.subtitle;

  const ids = [
    'reports-page',
    'schedule-page',
    'services-page',
    'measurements-page',
    'workstations-page',
    'cash-page',
    'archive-page',
    'shop-orders-page',
    'shop-products-page',
    'blog-page',
    'gallery-page',
    'team-page',
  ];
  ids.forEach((id) => document.getElementById(id)?.classList.add('hidden'));

  document.getElementById('dashboard-metrics-section')?.classList.toggle('hidden', targetPage !== 'orders');
  document.getElementById('orders-filter-section')?.classList.toggle('hidden', targetPage !== 'orders');
  ordersListContainer?.classList.toggle('hidden', targetPage !== 'orders');
  customersSection?.classList.toggle('hidden', targetPage !== 'customers');
  document.getElementById('daily-workload-section')?.classList.toggle('hidden', targetPage !== 'schedule');

  const pageMap = {
    shop_orders: 'shop-orders-page',
    shop_products: 'shop-products-page',
    blog: 'blog-page',
    gallery: 'gallery-page',
    reports: 'reports-page',
    schedule: 'schedule-page',
    services: 'services-page',
    measurements: 'measurements-page',
    workstations: 'workstations-page',
    cash: 'cash-page',
    archive: 'archive-page',
    team: 'team-page',
  };
  if (pageMap[targetPage]) document.getElementById(pageMap[targetPage])?.classList.remove('hidden');

  document.querySelectorAll('[data-app-page], #bottom-nav-orders, #bottom-nav-customers').forEach((btn) => {
    const key =
      btn.dataset.appPage ||
      (btn.id === 'bottom-nav-orders' ? 'orders' : btn.id === 'bottom-nav-customers' ? 'customers' : '');
    btn.classList.toggle('is-active', key === targetPage);
    if (key === targetPage) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });

  if (targetPage === 'shop_orders') adminShop?.loadShopOrdersPage();
  if (targetPage === 'shop_products') adminShop?.loadShopProductsPage();
  if (targetPage === 'blog') adminCms?.loadBlogPage();
  if (targetPage === 'gallery') adminCms?.loadGalleryPage();
  if (targetPage === 'customers') fetchCustomers();
  if (targetPage === 'services') {
    syncCurrencyInputs(document.getElementById('services-page'));
    renderServicesList();
    loadWorkloadServices();
  }
  if (targetPage === 'measurements') renderMeasurementTemplateSettings();
  if (targetPage === 'workstations') loadWorkstationsPage();
  if (targetPage === 'team') loadTeamPage();
  if (targetPage === 'reports') renderReports();
  if (targetPage === 'cash') renderCash();
  if (targetPage === 'archive') renderArchiveOrders();
  syncHistoryForRootOrSub(targetPage === 'orders', targetPage, options);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function renderWarrantyBadgeHTML(order) {
  if (!order?.is_warranty) return '';
  return `<span class="mt-badge mt-badge-warranty">${escapeHTML(t('warranty.badge'))}</span>`;
}

function buildCatalogServiceSelectOptionsHTML(selectedValue = '') {
  const rawSelected = String(selectedValue || '').trim();
  const normalizedSelected = rawSelected.toLocaleLowerCase();
  const activeServices = [...activeServiceCatalog]
    .filter((svc) => svc && svc.is_active !== false && String(svc.name || '').trim())
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));

  if (!activeServices.length && !rawSelected) {
    return `<option value="" disabled selected>${escapeHTML(t('orderForm.serviceCatalogEmpty'))}</option>`;
  }

  let matchedActive = false;
  const optionParts = [
    `<option value=""${rawSelected ? '' : ' selected'}>${escapeHTML(t('orderForm.serviceSelectPlaceholder'))}</option>`,
  ];

  const activeOptions = activeServices.map((svc) => {
    const svcName = String(svc.name).trim();
    const isMatch = Boolean(normalizedSelected) && svcName.toLocaleLowerCase() === normalizedSelected;
    if (isMatch) matchedActive = true;
    const basePrice = Number(svc.base_price || 0);
    const optionLabel = basePrice > 0 ? `${svcName} (${formatCurrency(basePrice)})` : svcName;
    return `<option value="${escapeHTML(svcName)}"${isMatch ? ' selected' : ''}>${escapeHTML(optionLabel)}</option>`;
  });

  if (rawSelected && !matchedActive) {
    optionParts.push(
      `<option value="${escapeHTML(rawSelected)}" selected>${escapeHTML(rawSelected)} ${escapeHTML(
        t('orderForm.serviceLegacyTag')
      )}</option>`
    );
  }

  return optionParts.concat(activeOptions).join('');
}

function buildPhoneSearchContext(rawQuery) {
  const trimmed = String(rawQuery || '').trim();
  if (!trimmed || !/^[+\d\s().-]+$/.test(trimmed)) return null;
  const rawDigits = trimmed.replace(/\D/g, '');
  if (rawDigits.length < 2) return null;
  return {
    rawDigits,
    normalized: normalizePhone(trimmed),
  };
}

function matchesPhoneSearch(storedPhone, phoneCtx) {
  if (!phoneCtx || !storedPhone) return false;
  const normalizedStored = normalizePhone(storedPhone);
  if (!normalizedStored) return false;
  if (phoneCtx.normalized && normalizedStored.includes(phoneCtx.normalized)) return true;
  if (phoneCtx.rawDigits && normalizedStored.includes(phoneCtx.rawDigits)) return true;
  return false;
}

function renderArchiveOrders() {
  const target = document.getElementById('archive-orders-list');
  if (!target) return;
  const rawQuery = (document.getElementById('archive-search-input')?.value || '').trim();
  const query = rawQuery.toLowerCase();
  const phoneCtx = buildPhoneSearchContext(rawQuery);
  const completedOrders = allOrders.filter((order) => order.status === 'completed');
  const archived = query
    ? completedOrders.filter((order) => {
        const itemDetails = (order.order_items || [])
          .map((item) => `${item.garment_name || ''} ${item.service_type || ''}`)
          .join(' ');
        const textMatches = `${order.ticket_code || ''} ${order.customer_name || ''} ${order.customer_phone || ''} ${itemDetails}`
          .toLowerCase()
          .includes(query);
        const phoneMatches = matchesPhoneSearch(order.customer_phone, phoneCtx);
        return textMatches || phoneMatches;
      })
    : completedOrders;
  const canCreateWarranty = isAdminOrOwnerRole();
  const canDelete = canDeleteOrders();
  target.innerHTML = archived.length
    ? archived
        .map((order) => {
          const isMailIn = order.order_type === 'mail_in';
          const typeMeta = isMailIn ? getOrderTypeMeta('mail_in') : null;
          const isFocused = focusedOrderId === order.id;
          return `<article data-archive-order-id="${order.id}" class="mt-card p-4 flex flex-wrap items-center justify-between gap-3 ${isFocused ? 'mt-card-focused' : ''}">
            <div>
              <div class="flex items-center gap-2 flex-wrap">
                <p class="font-mono-code font-bold mt-text">${escapeHTML(order.ticket_code || '')}</p>
                ${typeMeta ? `<span class="${typeMeta.badgeClass}">${escapeHTML(typeMeta.label)}</span>` : ''}
                ${renderWarrantyBadgeHTML(order)}
              </div>
              <p class="mt-customer-name mt-1">${escapeHTML(order.customer_name || '')}</p>
              <p class="text-xs mt-muted">${escapeHTML(t('archive.completedMeta', { date: formatDateID(order.updated_at || order.created_at) }))}</p>
            </div>
            <div class="text-right flex flex-col items-end gap-1.5">
              <p class="font-mono-code font-bold mt-text">${escapeHTML(formatCurrency(order.total_amount))}</p>
              <div class="flex flex-wrap items-center justify-end gap-2">
                ${
                  canCreateWarranty
                    ? `<button type="button" data-warranty-claim="${order.id}" class="mt-btn mt-btn-secondary text-xs">
                        <i data-lucide="shield-check" class="w-4 h-4" aria-hidden="true"></i>
                        <span>${escapeHTML(t('warranty.claimBtn'))}</span>
                      </button>`
                    : ''
                }
                <button type="button" data-edit-order="${order.id}" class="mt-btn mt-btn-secondary text-xs">${escapeHTML(t('archive.viewOrder'))}</button>
                ${
                  canDelete
                    ? `<button type="button" data-archive-delete-order="${order.id}" aria-label="${escapeHTML(t('orders.deleteAria', { code: order.ticket_code || '' }))}" title="${escapeHTML(t('orders.deleteShort'))}" class="mt-btn-icon mt-btn-danger-ghost">
                        <i data-lucide="trash-2" class="w-4 h-4" aria-hidden="true"></i>
                      </button>`
                    : ''
                }
              </div>
            </div>
          </article>`;
        })
        .join('')
    : `<div class="mt-card p-8 text-center text-sm mt-muted">${escapeHTML(t(query ? 'archive.emptySearch' : 'archive.empty'))}</div>`;
  if (window.lucide) window.lucide.createIcons();
}

async function renderReports() {
  if (!isOwnerRole()) return;
  const target = document.getElementById('reports-content');
  if (!target) return;
  const period = document.getElementById('report-period')?.value || 'week';
  const now = new Date();
  now.setHours(23, 59, 59, 999);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  if (period === 'week') start.setDate(start.getDate() - 6);
  else if (period === 'month') start.setDate(1);
  else if (period === 'all') start.setTime(0);

  const inRange = allOrders.filter((o) => {
    const d = new Date(o.created_at);
    return period === 'all' || (d >= start && d <= now);
  });
  const totalSales = inRange.reduce((s, o) => s + Number(o.total_amount || 0), 0);
  const paidNow = inRange.reduce((s, o) => s + Number(o.paid_amount || 0), 0);
  const receivable = inRange.reduce((s, o) => s + Math.max(0, Number(o.total_amount || 0) - Number(o.paid_amount || 0)), 0);
  const unpaidOrders = inRange.filter((o) => Number(o.total_amount || 0) > Number(o.paid_amount || 0));
  const warrantyClaimsCount = inRange.filter((o) => Boolean(o.is_warranty)).length;

  // Merge service names case-insensitively, preferring canonical catalog casing when available.
  const catalogCanonicalMap = new Map();
  [...workloadServices, ...activeServiceCatalog].forEach((svc) => {
    const clean = String(svc?.name || '').trim();
    if (!clean) return;
    const key = clean.toLocaleLowerCase();
    if (!catalogCanonicalMap.has(key)) catalogCanonicalMap.set(key, clean);
  });

  const serviceAggMap = new Map();
  inRange.forEach((o) =>
    (o.order_items || []).forEach((it) => {
      const rawName = String(it.service_type || '').trim() || t('cashCategory.lain_lain');
      const normKey = rawName.toLocaleLowerCase();
      const canonicalLabel = catalogCanonicalMap.get(normKey) || rawName;
      if (!serviceAggMap.has(normKey)) {
        serviceAggMap.set(normKey, { label: canonicalLabel, count: 0 });
      }
      serviceAggMap.get(normKey).count += 1;
    })
  );
  const top = [...serviceAggMap.values()]
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .slice(0, 5);

  // Aggregate Top 5 Loyal Customers by highest total transaction value in selected reporting range.
  const customerLookupById = new Map();
  const customerLookupByPhone = new Map();
  customerRecords.forEach((c) => {
    if (c.id) customerLookupById.set(c.id, c);
    const normPhone = normalizePhone(c.phone || '');
    if (normPhone) customerLookupByPhone.set(normPhone, c);
  });

  const loyalMap = new Map();
  inRange.forEach((o) => {
    const normPhone = normalizePhone(o.customer_phone || '');
    const cleanName = String(o.customer_name || '').trim();
    const key = o.customer_id
      ? `id:${o.customer_id}`
      : normPhone
        ? `phone:${normPhone}`
        : cleanName
          ? `name:${cleanName.toLocaleLowerCase()}`
          : '';
    if (!key) return;
    const matchedCustomer =
      (o.customer_id && customerLookupById.get(o.customer_id)) ||
      (normPhone && customerLookupByPhone.get(normPhone)) ||
      null;
    if (!loyalMap.has(key)) {
      loyalMap.set(key, {
        customer_id: o.customer_id || matchedCustomer?.id || null,
        customer_name: cleanName || matchedCustomer?.name || '-',
        customer_phone: normPhone || normalizePhone(matchedCustomer?.phone || '') || '',
        customer_email:
          normalizeOptionalEmail(o.customer_email) || normalizeOptionalEmail(matchedCustomer?.email) || '',
        order_count: 0,
        total_spend: 0,
      });
    }
    const entry = loyalMap.get(key);
    entry.order_count += 1;
    entry.total_spend += Math.max(0, Number(o.total_amount || 0));
    if (!entry.customer_email && o.customer_email) {
      entry.customer_email = normalizeOptionalEmail(o.customer_email);
    }
  });

  const loyalCustomers = [...loyalMap.values()]
    .sort((a, b) => b.total_spend - a.total_spend || b.order_count - a.order_count || a.customer_name.localeCompare(b.customer_name))
    .slice(0, 5);
  lastReportsLoyalCustomers = loyalCustomers;

  let cashRows = [];
  let priorCashRows = [];
  let cashFetchError = null;
  let vouchersFetchError = null;
  const tenantId = getActiveTenantId();
  try {
    if (!tenantId) throw new Error(t('common.noActiveTenant'));
    let q = supabase
      .from('cash_transactions')
      .select('transaction_type,category,amount,occurred_at')
      .eq('tenant_id', tenantId);
    if (period !== 'all') q = q.gte('occurred_at', start.toISOString()).lte('occurred_at', now.toISOString());
    const priorQuery =
      period !== 'all'
        ? supabase
            .from('cash_transactions')
            .select('transaction_type,amount')
            .eq('tenant_id', tenantId)
            .lt('occurred_at', start.toISOString())
        : Promise.resolve({ data: [], error: null });
    const [cashRes, priorRes, vouchersRes] = await Promise.all([
      q,
      priorQuery,
      supabase
        .from('vouchers')
        .select('*')
        .eq('tenant_id', tenantId)
        .order('created_at', { ascending: false })
        .limit(100),
    ]);
    if (cashRes.error) throw cashRes.error;
    if (priorRes.error) throw priorRes.error;
    cashRows = cashRes.data || [];
    priorCashRows = priorRes.data || [];
    if (vouchersRes.error) {
      vouchersFetchError = vouchersRes.error.message || t('common.genericError');
    } else {
      workshopVouchersCache = vouchersRes.data || [];
    }
  } catch (err) {
    console.warn('Data diagram kas gagal dimuat:', err);
    cashFetchError = err.message || t('reports.cashLoadError');
  }

  const incomeRows = cashRows.filter((x) => x.transaction_type === 'income');
  const expenseRows = cashRows.filter((x) => x.transaction_type === 'expense');
  const sumRows = (rows) => rows.reduce((a, x) => a + Number(x.amount || 0), 0);
  const incomeTotal = sumRows(incomeRows);
  const expenseTotal = sumRows(expenseRows);

  const pie = (rows, title, requiredKeys = []) => {
    const totals = {};
    requiredKeys.forEach((key) => {
      totals[key] = 0;
    });
    rows.forEach((x) => {
      const k = x.category || 'lain_lain';
      totals[k] = (totals[k] || 0) + Number(x.amount || 0);
    });
    const hasTransactions = rows.length > 0;
    const entries = hasTransactions
      ? Object.entries(totals).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      : [];
    const fixedColors = {
      reparasi: '#18253E',
      custom: '#9E4316',
      lain_lain: '#4A5568',
    };
    const palette = ['#18253E', '#9E4316', '#166534', '#B45309', '#9F1239', '#4A5568'];
    const colorFor = (key, idx) => fixedColors[key] || palette[idx % palette.length];
    let acc = 0;
    const total = sumRows(rows);
    const stops = entries
      .filter(([, v]) => v > 0)
      .map(([k, v], i) => {
        const a = acc;
        acc += total ? (v / total) * 100 : 0;
        return `${colorFor(k, i)} ${a}% ${acc}%`;
      })
      .join(',');
    return `<section class="mt-card p-4 min-w-0">
      <h3 class="font-bold text-sm mt-text mb-3">${escapeHTML(title)}</h3>
      ${
        entries.length
          ? `<div class="mt-pie-layout">
              <div class="mt-pie-circle" style="background:conic-gradient(${stops});" aria-hidden="true"></div>
              <div class="mt-pie-legend">
                ${entries
                  .map(
                    ([k, v], i) => `<div class="mt-pie-legend-row">
                      <i class="w-2.5 h-2.5 rounded-sm shrink-0" style="background:${colorFor(k, i)}" aria-hidden="true"></i>
                      <span class="mt-pie-legend-label" title="${escapeHTML(getCashCategoryLabel(k))}">${escapeHTML(getCashCategoryLabel(k))}</span>
                      <span class="mt-pie-legend-amount">${escapeHTML(formatCurrency(v))}</span>
                      <b class="mt-pie-legend-pct">${Math.round((v / (total || 1)) * 100)}%</b>
                    </div>`
                  )
                  .join('')}
              </div>
            </div>`
          : `<p class="text-xs mt-muted">${escapeHTML(t('reports.noTransactions'))}</p>`
      }
    </section>`;
  };

  // Day/week/month group by day; all-time groups by month so long histories remain legible.
  const bucketMap = new Map();
  const keyFor = (d) =>
    period === 'all'
      ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
      : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  cashRows.forEach((row) => {
    const d = new Date(row.occurred_at);
    if (Number.isNaN(d.getTime())) return;
    const key = keyFor(d);
    if (!bucketMap.has(key)) bucketMap.set(key, { income: 0, expense: 0 });
    const bucket = bucketMap.get(key);
    if (row.transaction_type === 'income') bucket.income += Number(row.amount || 0);
    else if (row.transaction_type === 'expense') bucket.expense += Number(row.amount || 0);
  });

  const intlLoc = getIntlLocale();
  const chartData = [...bucketMap.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const labelFor = (key) => {
    const d =
      period === 'all'
        ? new Date(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, 1)
        : new Date(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, Number(key.slice(8, 10)));
    return period === 'all'
      ? new Intl.DateTimeFormat(intlLoc, { month: 'short', year: '2-digit' }).format(d)
      : new Intl.DateTimeFormat(intlLoc, { day: 'numeric', month: 'short' }).format(d);
  };
  const maxValue = Math.max(1, ...chartData.flatMap(([, v]) => [v.income, v.expense]));
  const stepX = period === 'day' ? 72 : period === 'week' ? 56 : period === 'month' ? 48 : 54;
  const svgHeight = 168;
  const padTop = 14;
  const padBottom = 28;
  const padX = 28;
  const plotHeight = svgHeight - padTop - padBottom;
  const chartWidth = Math.max(300, padX * 2 + Math.max(0, chartData.length - 1) * stepX);

  let lineChartPoints = [];
  const lineChartHTML = chartData.length
    ? (() => {
        const points = chartData.map(([key, v], idx) => {
          const x =
            chartData.length === 1
              ? chartWidth / 2
              : padX + (idx * (chartWidth - padX * 2)) / (chartData.length - 1);
          const yIncome = padTop + plotHeight - (v.income / maxValue) * plotHeight;
          const yExpense = padTop + plotHeight - (v.expense / maxValue) * plotHeight;
          return { idx, key, label: labelFor(key), income: v.income, expense: v.expense, x, yIncome, yExpense };
        });
        lineChartPoints = points;

        const incomePolyline = points.map((p) => `${p.x.toFixed(1)},${p.yIncome.toFixed(1)}`).join(' ');
        const expensePolyline = points.map((p) => `${p.x.toFixed(1)},${p.yExpense.toFixed(1)}`).join(' ');
        const gridLines = [0, 0.5, 1]
          .map((ratio) => {
            const y = (padTop + plotHeight * ratio).toFixed(1);
            return `<line x1="${padX}" y1="${y}" x2="${chartWidth - padX}" y2="${y}" stroke="var(--mt-border)" stroke-width="1" stroke-dasharray="${ratio === 1 ? 'none' : '3 3'}" />`;
          })
          .join('');

        const guideLines = points
          .map(
            (p) =>
              `<line data-chart-guide="${p.idx}" class="mt-chart-guide" x1="${p.x.toFixed(1)}" y1="${padTop}" x2="${p.x.toFixed(1)}" y2="${(padTop + plotHeight).toFixed(1)}" stroke="var(--mt-accent)" stroke-width="1.5" stroke-dasharray="3 3" />`
          )
          .join('');

        const incomeDots = points
          .map(
            (p) =>
              `<circle data-chart-dot="${p.idx}" class="mt-chart-dot" cx="${p.x.toFixed(1)}" cy="${p.yIncome.toFixed(1)}" r="4.5" fill="var(--mt-success-text)" stroke="var(--mt-surface)" stroke-width="2"><title>${escapeHTML(p.label)} | ${escapeHTML(t('reports.income'))}: ${escapeHTML(formatCurrency(p.income))}</title></circle>`
          )
          .join('');
        const expenseDots = points
          .map(
            (p) =>
              `<circle data-chart-dot="${p.idx}" class="mt-chart-dot" cx="${p.x.toFixed(1)}" cy="${p.yExpense.toFixed(1)}" r="4.5" fill="var(--mt-danger-text)" stroke="var(--mt-surface)" stroke-width="2"><title>${escapeHTML(p.label)} | ${escapeHTML(t('reports.expense'))}: ${escapeHTML(formatCurrency(p.expense))}</title></circle>`
          )
          .join('');
        const hitHalf = points.length > 1 ? Math.max(22, (points[1].x - points[0].x) / 2) : Math.max(44, chartWidth / 2);
        const hitTargets = points
          .map((p) => {
            const rx = Math.max(0, p.x - hitHalf);
            const rw = Math.min(chartWidth - rx, hitHalf * 2);
            const aria = `${p.label} | ${t('reports.income')}: ${formatCurrency(p.income)}, ${t('reports.expense')}: ${formatCurrency(p.expense)}`;
            return `<rect data-chart-hit="${p.idx}" class="mt-chart-hit-col" x="${rx.toFixed(1)}" y="0" width="${rw.toFixed(1)}" height="${svgHeight}" fill="transparent" tabindex="0" role="button" aria-label="${escapeHTML(aria)}"><title>${escapeHTML(aria)}</title></rect>`;
          })
          .join('');
        const xLabels = points
          .map(
            (p) =>
              `<text x="${p.x.toFixed(1)}" y="${svgHeight - 8}" text-anchor="middle" font-size="11" fill="var(--mt-text-muted)" pointer-events="none">${escapeHTML(p.label)}</text>`
          )
          .join('');

        return `<svg id="reports-line-chart-svg" role="img" aria-label="${escapeHTML(t('reports.incomeVsExpense'))}" width="${chartWidth}" height="${svgHeight}" viewBox="0 0 ${chartWidth} ${svgHeight}" class="block min-w-full">
          ${gridLines}
          ${guideLines}
          ${points.length > 1 ? `<polyline fill="none" stroke="var(--mt-success-text)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" points="${incomePolyline}" />` : ''}
          ${points.length > 1 ? `<polyline fill="none" stroke="var(--mt-danger-text)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" points="${expensePolyline}" />` : ''}
          ${incomeDots}
          ${expenseDots}
          ${xLabels}
          ${hitTargets}
        </svg>`;
      })()
    : `<p class="text-xs mt-muted p-4">${escapeHTML(t('reports.noTransactions'))}</p>`;

  const cashErrorBanner = cashFetchError
    ? `<div role="alert" class="mt-notice-error p-4 text-xs flex flex-wrap items-center justify-between gap-2">
        <span>${escapeHTML(t('reports.cashBannerError', { message: cashFetchError }))}</span>
        <button type="button" data-retry-reports class="mt-btn mt-btn-secondary text-xs">${escapeHTML(t('common.reload'))}</button>
      </div>`
    : '';

  const chart = `<section class="mt-card p-4 min-w-0">
    <h3 class="font-bold text-sm mt-text mb-2">${escapeHTML(t('reports.incomeVsExpense'))}</h3>
    <div class="flex gap-4 text-xs mb-2">
      <span class="inline-flex items-center gap-1.5 mt-success-text font-semibold"><span class="inline-block w-3 h-0.5 rounded-full" style="background:var(--mt-success-text)" aria-hidden="true"></span>${escapeHTML(t('reports.income'))}</span>
      <span class="inline-flex items-center gap-1.5 mt-danger-text font-semibold"><span class="inline-block w-3 h-0.5 rounded-full" style="background:var(--mt-danger-text)" aria-hidden="true"></span>${escapeHTML(t('reports.expense'))}</span>
    </div>
    ${
      lineChartPoints.length
        ? `<div id="reports-line-readout" class="mt-chart-readout" aria-live="polite">
            <span class="mt-muted">${escapeHTML(t('reports.lineChartHint'))}</span>
          </div>`
        : ''
    }
    <div class="overflow-x-auto">
      <div class="min-w-full" style="min-height:168px">${lineChartHTML}</div>
    </div>
    <div class="flex justify-between text-xs mt-2 font-mono-code">
      <b class="mt-success-text">${escapeHTML(t('reports.inShort', { amount: formatCurrency(incomeTotal) }))}</b>
      <b class="mt-danger-text">${escapeHTML(t('reports.outShort', { amount: formatCurrency(expenseTotal) }))}</b>
    </div>
    <p class="text-xs mt-muted mt-2">${escapeHTML(period === 'all' ? t('reports.groupedByMonth') : t('reports.groupedByDay'))}</p>
  </section>`;

  const openingBalance = priorCashRows.reduce((sum, r) => {
    const amt = Number(r.amount || 0);
    if (r.transaction_type === 'income') return sum + amt;
    if (r.transaction_type === 'expense') return sum - amt;
    return sum;
  }, 0);

  let runningBalance = openingBalance;
  let balanceChartPoints = [];
  const balanceRawSeries = chartData.map(([key, v], idx) => {
    const net = v.income - v.expense;
    runningBalance += net;
    return {
      idx,
      key,
      label: labelFor(key),
      balance: runningBalance,
      net,
      income: v.income,
      expense: v.expense,
    };
  });
  const closingBalance = balanceRawSeries.length
    ? balanceRawSeries[balanceRawSeries.length - 1].balance
    : openingBalance;
  const netPeriodChange = closingBalance - openingBalance;
  const balanceHigh = balanceRawSeries.length
    ? Math.max(...balanceRawSeries.map((p) => p.balance))
    : openingBalance;
  const balanceLow = balanceRawSeries.length
    ? Math.min(...balanceRawSeries.map((p) => p.balance))
    : openingBalance;

  const formatSignedCurrency = (val) => {
    if (val > 0) return `+${formatCurrency(val)}`;
    if (val < 0) return `-${formatCurrency(Math.abs(val))}`;
    return formatCurrency(0);
  };

  const compactAxisFmt = new Intl.NumberFormat(intlLoc, {
    notation: 'compact',
    maximumFractionDigits: 1,
  });
  const formatAxisCurrency = (val) => compactAxisFmt.format(Math.round(val));

  const balanceChartHTML = balanceRawSeries.length
    ? (() => {
        const bHeight = 196;
        const bPadTop = 18;
        const bPadBottom = 28;
        const bPadLeft = 58;
        const bPadRight = 24;
        const bPlotH = bHeight - bPadTop - bPadBottom;
        const bStepX = period === 'day' ? 84 : period === 'week' ? 72 : period === 'month' ? 56 : 64;
        const bWidth = Math.max(480, bPadLeft + bPadRight + Math.max(0, balanceRawSeries.length - 1) * bStepX);

        const rawMin = Math.min(...balanceRawSeries.map((p) => p.balance));
        const rawMax = Math.max(...balanceRawSeries.map((p) => p.balance));
        let yMin = rawMin;
        let yMax = rawMax;
        if (rawMin === rawMax) {
          const pad = Math.max(1000, Math.abs(rawMin) * 0.2);
          yMin = rawMin - pad;
          yMax = rawMax + pad;
        } else {
          const span = rawMax - rawMin;
          yMin = rawMin - span * 0.12;
          yMax = rawMax + span * 0.12;
        }
        const ySpan = Math.max(1, yMax - yMin);
        const yFor = (val) => bPadTop + bPlotH - ((val - yMin) / ySpan) * bPlotH;

        const points = balanceRawSeries.map((p, idx) => {
          const x =
            balanceRawSeries.length === 1
              ? bPadLeft + (bWidth - bPadLeft - bPadRight) / 2
              : bPadLeft + (idx * (bWidth - bPadLeft - bPadRight)) / (balanceRawSeries.length - 1);
          const y = yFor(p.balance);
          return { ...p, x, y };
        });
        balanceChartPoints = points;

        const polylineStr = points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
        const baselineY = (bPadTop + bPlotH).toFixed(1);
        const areaStr =
          points.length > 1
            ? `${points[0].x.toFixed(1)},${baselineY} ${polylineStr} ${points[points.length - 1].x.toFixed(1)},${baselineY}`
            : '';

        const yTicks = [yMax, (yMax + yMin) / 2, yMin];
        const bGridLines = yTicks
          .map((tickVal, tIdx) => {
            const y = yFor(tickVal).toFixed(1);
            return `
              <line x1="${bPadLeft}" y1="${y}" x2="${bWidth - bPadRight}" y2="${y}" stroke="var(--mt-border)" stroke-width="1" stroke-dasharray="${tIdx === 2 ? 'none' : '3 3'}" />
              <text x="${bPadLeft - 8}" y="${(Number(y) + 4).toFixed(1)}" text-anchor="end" font-size="10" font-family="var(--mt-font-mono)" fill="var(--mt-text-muted)">${escapeHTML(formatAxisCurrency(tickVal))}</text>
            `;
          })
          .join('');

        const zeroLine =
          yMin < 0 && yMax > 0
            ? `<line x1="${bPadLeft}" y1="${yFor(0).toFixed(1)}" x2="${bWidth - bPadRight}" y2="${yFor(0).toFixed(1)}" stroke="var(--mt-text-muted)" stroke-width="1" stroke-dasharray="4 2" opacity="0.6" />`
            : '';

        const bGuides = points
          .map(
            (p) =>
              `<line data-balance-guide="${p.idx}" class="mt-chart-guide" x1="${p.x.toFixed(1)}" y1="${bPadTop}" x2="${p.x.toFixed(1)}" y2="${baselineY}" stroke="var(--mt-accent)" stroke-width="1.5" stroke-dasharray="3 3" />`
          )
          .join('');

        const bDots = points
          .map(
            (p) =>
              `<circle data-balance-dot="${p.idx}" class="mt-chart-dot" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4.5" fill="var(--mt-accent)" stroke="var(--mt-surface)" stroke-width="2"><title>${escapeHTML(p.label)} | ${escapeHTML(t('reports.balancePointLabel', { amount: formatCurrency(p.balance) }))} (${escapeHTML(formatSignedCurrency(p.net))})</title></circle>`
          )
          .join('');

        const hitHalf = points.length > 1 ? Math.max(22, (points[1].x - points[0].x) / 2) : Math.max(44, (bWidth - bPadLeft) / 2);
        const bHitTargets = points
          .map((p) => {
            const rx = Math.max(bPadLeft, p.x - hitHalf);
            const rw = Math.min(bWidth - rx, hitHalf * 2);
            const aria = `${p.label} | ${t('reports.balancePointLabel', { amount: formatCurrency(p.balance) })}, ${t('reports.balanceDeltaLabel', { amount: formatSignedCurrency(p.net) })}`;
            return `<rect data-balance-hit="${p.idx}" class="mt-chart-hit-col" x="${rx.toFixed(1)}" y="0" width="${rw.toFixed(1)}" height="${bHeight}" fill="transparent" tabindex="0" role="button" aria-label="${escapeHTML(aria)}"><title>${escapeHTML(aria)}</title></rect>`;
          })
          .join('');

        const bXLabels = points
          .map(
            (p) =>
              `<text x="${p.x.toFixed(1)}" y="${bHeight - 8}" text-anchor="middle" font-size="11" fill="var(--mt-text-muted)" pointer-events="none">${escapeHTML(p.label)}</text>`
          )
          .join('');

        return `<svg id="reports-balance-chart-svg" role="img" aria-label="${escapeHTML(t('reports.balanceTrendAria'))}" width="${bWidth}" height="${bHeight}" viewBox="0 0 ${bWidth} ${bHeight}" class="block min-w-full">
          <defs>
            <linearGradient id="mt-balance-area-grad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="var(--mt-accent)" stop-opacity="0.18" />
              <stop offset="100%" stop-color="var(--mt-accent)" stop-opacity="0" />
            </linearGradient>
          </defs>
          ${bGridLines}
          ${zeroLine}
          ${bGuides}
          ${areaStr ? `<polygon fill="url(#mt-balance-area-grad)" points="${areaStr}" />` : ''}
          ${points.length > 1 ? `<polyline fill="none" stroke="var(--mt-accent)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" points="${polylineStr}" />` : ''}
          ${bDots}
          ${bXLabels}
          ${bHitTargets}
        </svg>`;
      })()
    : `<p class="text-xs mt-muted p-4">${escapeHTML(t('reports.noTransactions'))}</p>`;

  const netChangeClass =
    netPeriodChange > 0 ? 'mt-success-text' : netPeriodChange < 0 ? 'mt-danger-text' : 'mt-text';

  const cashBalanceTarget = Math.max(0, Number(workshopSettings.CASH_BALANCE_TARGET || 0));
  const hasCashTarget = cashBalanceTarget > 0;
  const rawTargetPct = hasCashTarget ? (closingBalance / cashBalanceTarget) * 100 : 0;
  const clampedTargetPct = Math.max(0, Math.min(100, rawTargetPct));
  const formattedTargetPct = new Intl.NumberFormat(intlLoc, { maximumFractionDigits: 1 }).format(
    Math.max(0, rawTargetPct)
  );
  const isTargetReached = hasCashTarget && closingBalance >= cashBalanceTarget;

  const balanceTargetHero = `<div class="mt-balance-target-hero">
    <div class="min-w-0 flex-1">
      <p class="text-xs font-semibold mt-muted">${escapeHTML(t('reports.balanceTargetTitle'))}</p>
      <p class="mt-balance-target-amount mt-1">${escapeHTML(formatCurrency(cashBalanceTarget))}</p>
      ${
        hasCashTarget
          ? `<div class="mt-target-progress-track" role="progressbar" aria-valuenow="${Math.round(clampedTargetPct)}" aria-valuemin="0" aria-valuemax="100" aria-label="${escapeHTML(t('reports.balanceTargetTitle'))}">
              <div class="mt-target-progress-fill ${isTargetReached ? 'is-reached' : ''}" style="width:${clampedTargetPct.toFixed(1)}%"></div>
            </div>`
          : `<p class="text-xs mt-muted mt-1">${escapeHTML(t('reports.balanceTargetUnset'))}</p>`
      }
    </div>
    ${
      hasCashTarget
        ? `<div class="text-left sm:text-right shrink-0 font-mono-code">
            <p class="text-sm font-bold ${isTargetReached ? 'mt-success-text' : 'mt-accent'}">${escapeHTML(
              t('reports.balanceTargetPercent', { pct: formattedTargetPct })
            )}</p>
            <p class="text-xs mt-muted mt-1">${escapeHTML(t('reports.balanceClosing'))}: <b class="mt-text">${escapeHTML(formatCurrency(closingBalance))}</b></p>
          </div>`
        : ''
    }
  </div>`;

  const balanceChartCard = `<section class="mt-card p-4 min-w-0">
    <div class="flex flex-wrap items-start justify-between gap-3 mb-3">
      <div>
        <div class="flex flex-wrap items-center gap-2">
          <h3 class="font-bold text-sm mt-text">${escapeHTML(t('reports.balanceTrendTitle'))}</h3>
          ${
            hasCashTarget
              ? `<span class="mt-balance-pct-pill ${isTargetReached ? 'is-reached' : ''}">${escapeHTML(
                  t('reports.balanceHeaderPct', { pct: formattedTargetPct })
                )}</span>`
              : ''
          }
        </div>
        <p class="text-xs mt-muted mt-0.5">${escapeHTML(period === 'all' ? t('reports.groupedByMonth') : t('reports.groupedByDay'))}</p>
      </div>
      <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-mono-code">
        <span class="mt-muted">${escapeHTML(t('reports.balanceOpening'))}: <b class="mt-text">${escapeHTML(formatCurrency(openingBalance))}</b></span>
        <span class="mt-muted">${escapeHTML(t('reports.balanceClosing'))}: <b class="mt-text">${escapeHTML(formatCurrency(closingBalance))}</b></span>
        <span class="mt-muted">${escapeHTML(t('reports.balanceNetChange'))}: <b class="${netChangeClass}">${escapeHTML(formatSignedCurrency(netPeriodChange))}</b></span>
      </div>
    </div>
    ${balanceTargetHero}
    ${
      balanceChartPoints.length
        ? `<div id="reports-balance-readout" class="mt-chart-readout" aria-live="polite">
            <span class="mt-muted">${escapeHTML(t('reports.balanceChartHint'))}</span>
          </div>`
        : ''
    }
    <div class="overflow-x-auto">
      <div class="min-w-full" style="min-height:196px">${balanceChartHTML}</div>
    </div>
    ${
      balanceChartPoints.length
        ? `<p class="text-xs mt-muted font-mono-code mt-2">${escapeHTML(
            t('reports.balanceRangeNote', { high: formatCurrency(balanceHigh), low: formatCurrency(balanceLow) })
          )}</p>`
        : ''
    }
  </section>`;

  const cashCharts = `<div class="grid grid-cols-1 md:grid-cols-3 gap-3 items-stretch">${chart}${pie(incomeRows, t('reports.incomeCategories'), ['reparasi', 'custom'])}${pie(expenseRows, t('reports.expenseCategories'))}</div>`;
  const moneyCard = (label, value, sub) =>
    `<article class="mt-card p-4">
      <p class="text-xs font-semibold mt-muted">${escapeHTML(label)}</p>
      <p class="font-mono-code text-xl font-bold mt-text mt-1">${escapeHTML(formatCurrency(value))}</p>
      <p class="text-xs mt-muted mt-1">${escapeHTML(sub)}</p>
    </article>`;

  target.innerHTML = `
    ${cashErrorBanner}
    ${balanceChartCard}
    ${cashCharts}
    <div class="mt-reports-kpi-grid">
      ${moneyCard(t('reports.orderValue'), totalSales, t('reports.orderValueSub', { count: inRange.length }))}
      ${moneyCard(t('reports.recordedPayments'), paidNow, t('reports.recordedPaymentsSub'))}
      ${moneyCard(t('reports.unpaidReceivables'), receivable, t('reports.unpaidOrdersSub', { count: unpaidOrders.length }))}
      <article class="mt-card p-4">
        <p class="text-xs font-semibold mt-muted">${escapeHTML(t('reports.warrantyClaimsLabel'))}</p>
        <p class="font-mono-code text-xl font-bold mt-text mt-1">${escapeHTML(t('reports.warrantyClaimsCount', { count: warrantyClaimsCount }))}</p>
        <p class="text-xs mt-muted mt-1">${escapeHTML(t('reports.warrantyClaimsSub'))}</p>
      </article>
    </div>
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-3">
      <section class="mt-card p-4">
        <div class="mb-3">
          <h3 class="font-bold mt-text">${escapeHTML(t('reports.loyalCustomersTitle'))}</h3>
          <p class="text-xs mt-muted mt-0.5">${escapeHTML(t('reports.loyalCustomersDesc'))}</p>
        </div>
        ${
          loyalCustomers.length
            ? loyalCustomers
                .map((cust, idx) => {
                  const activeVoucher = findActiveVoucherForCustomer(workshopVouchersCache, cust);
                  return `<div class="mt-loyal-row">
                    <div class="flex items-center gap-2.5 min-w-0 flex-1">
                      <span class="mt-loyal-rank ${idx === 0 ? 'is-top' : ''}">#${idx + 1}</span>
                      <div class="min-w-0">
                        <p class="mt-customer-name truncate">${escapeHTML(cust.customer_name)}</p>
                        <p class="text-xs mt-muted">
                          <span>${escapeHTML(t('reports.orderCountLabel', { count: cust.order_count }))}</span>
                          <span aria-hidden="true"> · </span>
                          <b class="font-mono-code mt-text">${escapeHTML(formatCurrency(cust.total_spend))}</b>
                        </p>
                        ${
                          activeVoucher
                            ? `<span class="mt-badge mt-badge-voucher-active font-mono-code mt-1">${escapeHTML(
                                t('voucher.activeBadgeInline', { code: activeVoucher.code })
                              )}</span>`
                            : ''
                        }
                      </div>
                    </div>
                    <button type="button" data-create-loyal-voucher="${idx}" class="mt-btn mt-btn-secondary text-xs shrink-0">
                      <i data-lucide="ticket" class="w-4 h-4" aria-hidden="true"></i>
                      <span>${escapeHTML(activeVoucher ? t('voucher.viewActiveBtn') : t('reports.createVoucherBtn'))}</span>
                    </button>
                  </div>`;
                })
                .join('')
            : `<p class="text-sm mt-muted">${escapeHTML(t('reports.noLoyalCustomers'))}</p>`
        }
      </section>
      <section class="mt-card p-4">
        <h3 class="font-bold mt-text mb-3">${escapeHTML(t('reports.topServicesTitle'))}</h3>
        ${
          top.length
            ? top
                .map(
                  (svc, i) => `<div class="py-2.5 border-b flex justify-between text-sm" style="border-color: var(--mt-border);">
                    <span class="mt-text">${i + 1}. ${escapeHTML(svc.label)}</span>
                    <b class="font-mono-code mt-text">${escapeHTML(t('common.itemCount', { count: svc.count }))}</b>
                  </div>`
                )
                .join('')
            : `<p class="text-sm mt-muted">${escapeHTML(t('reports.noServiceData'))}</p>`
        }
      </section>
    </div>
    <section id="reports-vouchers-section" class="mt-card p-4 space-y-3">
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 class="font-bold mt-text">${escapeHTML(t('voucher.listHeading'))}</h3>
          <p class="text-xs mt-muted mt-0.5">${escapeHTML(t('voucher.listDesc'))}</p>
        </div>
        <button type="button" id="reports-refresh-vouchers-btn" class="mt-btn mt-btn-secondary text-xs shrink-0">
          <i data-lucide="refresh-cw" class="w-4 h-4" aria-hidden="true"></i>
          <span>${escapeHTML(t('common.reload'))}</span>
        </button>
      </div>
      <div id="reports-voucher-filters" class="mt-filter-pills" role="group" aria-label="${escapeHTML(t('voucher.listHeading'))}">
        <button type="button" data-voucher-filter="all" aria-pressed="${voucherListFilter === 'all'}" class="mt-filter-pill ${voucherListFilter === 'all' ? 'is-active' : ''}">${escapeHTML(t('voucher.filterAll'))}</button>
        <button type="button" data-voucher-filter="active" aria-pressed="${voucherListFilter === 'active'}" class="mt-filter-pill ${voucherListFilter === 'active' ? 'is-active' : ''}">${escapeHTML(t('voucher.filterActive'))}</button>
        <button type="button" data-voucher-filter="used" aria-pressed="${voucherListFilter === 'used'}" class="mt-filter-pill ${voucherListFilter === 'used' ? 'is-active' : ''}">${escapeHTML(t('voucher.filterUsed'))}</button>
        <button type="button" data-voucher-filter="inactive" aria-pressed="${voucherListFilter === 'inactive'}" class="mt-filter-pill ${voucherListFilter === 'inactive' ? 'is-active' : ''}">${escapeHTML(t('voucher.filterInactive'))}</button>
      </div>
      ${
        vouchersFetchError
          ? `<div role="alert" class="mt-notice-error p-3 text-xs">${escapeHTML(t('voucher.loadFailed', { message: vouchersFetchError }))}</div>`
          : `<div id="reports-vouchers-list" class="space-y-2.5">${renderWorkshopVouchersRowsHTML()}</div>`
      }
    </section>
    <p class="text-xs mt-muted">${escapeHTML(t('reports.footnote'))}</p>
  `;

  target.querySelector('[data-retry-reports]')?.addEventListener('click', renderReports);

  const balanceSvg = target.querySelector('#reports-balance-chart-svg');
  const balanceReadout = target.querySelector('#reports-balance-readout');
  if (balanceSvg && balanceReadout && balanceChartPoints.length) {
    const activateBalancePoint = (idx) => {
      const pt = balanceChartPoints[idx];
      if (!pt) return;
      balanceSvg.querySelectorAll('[data-balance-guide]').forEach((el) => {
        el.classList.toggle('is-active', Number(el.getAttribute('data-balance-guide')) === idx);
      });
      balanceSvg.querySelectorAll('[data-balance-dot]').forEach((el) => {
        el.classList.toggle('is-active', Number(el.getAttribute('data-balance-dot')) === idx);
      });
      const deltaClass = pt.net > 0 ? 'mt-success-text' : pt.net < 0 ? 'mt-danger-text' : 'mt-muted';
      balanceReadout.innerHTML = `
        <span class="mt-chart-readout-date">${escapeHTML(pt.label)}</span>
        <span class="mt-chart-readout-values">
          <span class="mt-text">${escapeHTML(t('reports.balancePointLabel', { amount: formatCurrency(pt.balance) }))}</span>
          <span class="${deltaClass}">${escapeHTML(t('reports.balanceDeltaLabel', { amount: formatSignedCurrency(pt.net) }))}</span>
        </span>
      `;
    };
    balanceSvg.querySelectorAll('[data-balance-hit]').forEach((rect) => {
      const idx = Number(rect.getAttribute('data-balance-hit'));
      rect.addEventListener('pointerenter', () => activateBalancePoint(idx));
      rect.addEventListener('pointerdown', () => activateBalancePoint(idx));
      rect.addEventListener('click', () => activateBalancePoint(idx));
      rect.addEventListener('focus', () => activateBalancePoint(idx));
      rect.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          activateBalancePoint(idx);
        }
      });
    });
  }

  const chartSvg = target.querySelector('#reports-line-chart-svg');
  const chartReadout = target.querySelector('#reports-line-readout');
  if (chartSvg && chartReadout && lineChartPoints.length) {
    const activateChartPoint = (idx) => {
      const pt = lineChartPoints[idx];
      if (!pt) return;
      chartSvg.querySelectorAll('[data-chart-guide]').forEach((el) => {
        el.classList.toggle('is-active', Number(el.getAttribute('data-chart-guide')) === idx);
      });
      chartSvg.querySelectorAll('[data-chart-dot]').forEach((el) => {
        el.classList.toggle('is-active', Number(el.getAttribute('data-chart-dot')) === idx);
      });
      chartReadout.innerHTML = `
        <span class="mt-chart-readout-date">${escapeHTML(pt.label)}</span>
        <span class="mt-chart-readout-values">
          <span class="mt-success-text">${escapeHTML(t('reports.inShort', { amount: formatCurrency(pt.income) }))}</span>
          <span class="mt-danger-text">${escapeHTML(t('reports.outShort', { amount: formatCurrency(pt.expense) }))}</span>
        </span>
      `;
    };
    chartSvg.querySelectorAll('[data-chart-hit]').forEach((rect) => {
      const idx = Number(rect.getAttribute('data-chart-hit'));
      rect.addEventListener('pointerenter', () => activateChartPoint(idx));
      rect.addEventListener('pointerdown', () => activateChartPoint(idx));
      rect.addEventListener('click', () => activateChartPoint(idx));
      rect.addEventListener('focus', () => activateChartPoint(idx));
    });
  }

  target.querySelectorAll('[data-create-loyal-voucher]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-create-loyal-voucher'));
      const picked = lastReportsLoyalCustomers[idx];
      if (picked) openVoucherModal(picked);
    });
  });
  bindReportsVouchersEvents(target);
  if (window.lucide) window.lucide.createIcons();
}

// Workload assigns all estimated minutes to estimated_done_date; ready/completed orders are excluded immediately.
function toLocalDateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function parseLocalDateKey(key) {
  if (!key) return null;
  const parts = key.split('-').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return null;
  return new Date(parts[0], parts[1] - 1, parts[2]);
}

function getOrderEstimatedMinutes(order) {
  const items = order.order_items || [];
  return items.reduce((sum, item) => {
    const serviceName = String(item.service_type || '').trim().toLocaleLowerCase();
    const service = workloadServices.find(
      (entry) => String(entry.name || '').trim().toLocaleLowerCase() === serviceName
    );
    return sum + (service ? Number(service.estimated_minutes || 0) : 0);
  }, 0);
}

function getWorkloadForDate(dateKey) {
  const orders = allOrders.filter(
    (order) => order.estimated_done_date === dateKey && !['ready', 'shipped', 'completed'].includes(order.status)
  );
  const minutes = orders.reduce((sum, order) => sum + getOrderEstimatedMinutes(order), 0);
  const unknownItems = orders.reduce((sum, order) => {
    const items = order.order_items || [];
    return (
      sum +
      items.filter(
        (item) =>
          !workloadServices.some(
            (service) =>
              String(service.name || '').trim().toLocaleLowerCase() ===
              String(item.service_type || '').trim().toLocaleLowerCase()
          )
      ).length
    );
  }, 0);
  const capacity = Number(workshopSettings.DAILY_CAPACITY_MINUTES || 480);
  return { orders, minutes, capacity, percent: capacity > 0 ? (minutes / capacity) * 100 : 0, unknownItems };
}

function workloadLevel(percent, orderCount) {
  if (!orderCount) return 'workload-empty';
  if (percent > 100) return 'workload-over';
  if (percent >= 80) return 'workload-high';
  if (percent >= 40) return 'workload-medium';
  return 'workload-low';
}

function formatWorkloadDuration(minutes) {
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hours && mins) return t('duration.hm', { hours, minutes: mins });
  if (hours) return t('duration.h', { hours });
  return t('duration.m', { minutes: mins });
}

function renderWorkloadCalendar() {
  const grid = document.getElementById('workload-calendar-grid');
  if (!grid) return;
  const monthLabel = document.getElementById('workload-month-label');
  const selectedDateEl = document.getElementById('workload-selected-date');
  const selectedLoadEl = document.getElementById('workload-selected-load');
  const selectedProgress = document.getElementById('workload-selected-progress');
  const selectedNote = document.getElementById('workload-selected-note');

  const intlLoc = getIntlLocale();
  const year = workloadViewMonth.getFullYear();
  const month = workloadViewMonth.getMonth();
  monthLabel.textContent = new Intl.DateTimeFormat(intlLoc, { month: 'long', year: 'numeric' }).format(workloadViewMonth);

  const firstDay = new Date(year, month, 1);
  const mondayOffset = (firstDay.getDay() + 6) % 7;
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cells = Math.ceil((mondayOffset + daysInMonth) / 7) * 7;
  const todayKey = toLocalDateKey(new Date());

  let markup = '';
  for (let i = 0; i < cells; i++) {
    const dayNumber = i - mondayOffset + 1;
    const date = new Date(year, month, dayNumber);
    const key = toLocalDateKey(date);
    const inMonth = date.getMonth() === month;
    const workload = inMonth
      ? getWorkloadForDate(key)
      : { orders: [], minutes: 0, capacity: Number(workshopSettings.DAILY_CAPACITY_MINUTES || 480), percent: 0 };
    const level = workloadLevel(workload.percent, workload.orders.length);
    const selected = key === workloadSelectedDate;
    const orderCountLabel = t('common.orderCount', { count: workload.orders.length });
    markup += `
      <button type="button" class="mt-calendar-day ${inMonth ? '' : 'is-outside'} ${workload.orders.length ? level : 'workload-empty'} ${selected ? 'is-selected' : ''} ${key === todayKey ? 'is-today' : ''}"
        data-workload-date="${key}" ${inMonth ? '' : 'disabled'} aria-pressed="${selected}" aria-label="${escapeHTML(formatDateID(key))}, ${escapeHTML(orderCountLabel)}">
        <span class="mt-calendar-day-number">${date.getDate()}</span>
        ${
          inMonth && workload.orders.length
            ? `<span class="mt-calendar-day-count">${escapeHTML(orderCountLabel)}</span>
               <span class="mt-calendar-day-percent font-mono-code">${workload.percent > 100 ? escapeHTML(t('workload.overShort')) : `${Math.round(workload.percent)}%`}</span>`
            : `<span class="mt-calendar-day-empty">${inMonth ? '-' : ''}</span>`
        }
      </button>`;
  }
  grid.innerHTML = markup;

  const selected = getWorkloadForDate(workloadSelectedDate);
  const capacityBadge = document.getElementById('workload-daily-capacity-badge');
  if (capacityBadge) {
    capacityBadge.textContent = t('workload.teamCapacitySummary', {
      duration: formatWorkloadDuration(selected.capacity),
    });
  }
  const selectedDate = parseLocalDateKey(workloadSelectedDate);
  selectedDateEl.textContent = selectedDate
    ? new Intl.DateTimeFormat(intlLoc, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(selectedDate)
    : '-';
  selectedLoadEl.textContent = `${formatWorkloadDuration(selected.minutes)} / ${formatWorkloadDuration(selected.capacity)}`;
  selectedProgress.style.width = `${Math.min(100, Math.round(selected.percent))}%`;
  selectedProgress.className = `mt-calendar-progress-fill ${workloadLevel(selected.percent, selected.orders.length)}`;
  selectedNote.textContent = selected.unknownItems
    ? t('workload.noteUnknownItems', { orders: selected.orders.length, unknown: selected.unknownItems })
    : selected.orders.length
      ? t('workload.noteScheduled', { orders: selected.orders.length })
      : t('workload.noteEmpty');

  renderWorkloadSelectedOrders(workloadSelectedDate);
}

function renderWorkloadSelectedOrders(dateKey) {
  const listEl = document.getElementById('workload-orders-list');
  const countEl = document.getElementById('workload-orders-count');
  if (!listEl) return;

  const dueOrders = allOrders
    .filter((order) => order.status !== 'completed' && order.estimated_done_date === dateKey)
    .sort((a, b) => {
      const aDone = ['ready', 'shipped'].includes(a.status) ? 1 : 0;
      const bDone = ['ready', 'shipped'].includes(b.status) ? 1 : 0;
      if (aDone !== bDone) return aDone - bDone;
      return String(a.ticket_code || '').localeCompare(String(b.ticket_code || ''));
    });

  if (countEl) {
    countEl.textContent = t('common.orderCount', { count: dueOrders.length });
  }

  if (dueOrders.length === 0) {
    listEl.innerHTML = `<div class="mt-card-muted p-5 text-center text-xs mt-muted">${escapeHTML(t('workload.ordersEmpty'))}</div>`;
    return;
  }

  listEl.innerHTML = dueOrders
    .map((order) => {
      const orderType = order.order_type === 'mail_in' ? 'mail_in' : 'walk_in';
      const isMailIn = orderType === 'mail_in';
      const statusMeta = getStatusMeta(order.status, null, orderType);
      const typeMeta = isMailIn ? getOrderTypeMeta(orderType) : null;
      const items = order.order_items || [];
      const estMinutes = getOrderEstimatedMinutes(order);
      const nextStep = getNextOrderStep(order);

      const itemSummary =
        items.length > 0
          ? items
              .map(
                (it) =>
                  `<span class="inline-flex items-center px-2 py-1 rounded text-xs mt-card-muted">${escapeHTML(
                    it.garment_name
                  )} · <strong class="ml-1">${escapeHTML(it.service_type)}</strong></span>`
              )
              .join(' ')
          : `<span class="text-xs mt-muted">${escapeHTML(t('orders.noItems'))}</span>`;

      const durationLabel =
        estMinutes > 0
          ? t('workload.estDuration', { duration: formatWorkloadDuration(estMinutes) })
          : t('workload.estUnset');
      const staff = isStaffRole();

      return `
        <article class="mt-card p-4 space-y-3">
          <div class="flex flex-col sm:flex-row sm:items-start justify-between gap-2">
            <div class="min-w-0">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="font-mono-code font-bold text-sm mt-text">${escapeHTML(order.ticket_code)}</span>
                ${typeMeta ? `<span class="${typeMeta.badgeClass}">${escapeHTML(typeMeta.label)}</span>` : ''}
                ${renderWarrantyBadgeHTML(order)}
                <span class="${statusMeta.badgeClass}">
                  <span class="${statusMeta.dotClass}" aria-hidden="true"></span>
                  <span>${escapeHTML(statusMeta.label)}</span>
                </span>
              </div>
              <p class="mt-1.5 mt-customer-row text-xs sm:text-sm mt-muted">
                <span class="mt-customer-name">${escapeHTML(order.customer_name)}</span>
                ${
                  !staff && order.customer_phone
                    ? `<span aria-hidden="true">·</span><span class="font-mono-code text-xs">+${escapeHTML(order.customer_phone)}</span>`
                    : ''
                }
              </p>
            </div>
            <div class="sm:text-right shrink-0">
              <p class="font-mono-code text-xs font-semibold mt-text">${escapeHTML(durationLabel)}</p>
              ${!staff ? `<p class="font-mono-code text-xs mt-muted">${escapeHTML(formatCurrency(order.total_amount))}</p>` : ''}
            </div>
          </div>
          <div class="flex flex-wrap gap-1.5">${itemSummary}</div>
          <div class="pt-3 mt-seam-t flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2 flex-wrap">
              ${
                nextStep
                  ? `<button type="button" data-schedule-quick-next="${order.id}" data-next-status="${nextStep.next}" class="mt-btn mt-btn-primary text-xs">
                      <i data-lucide="arrow-right-circle" class="w-4 h-4" aria-hidden="true"></i>
                      <span>${escapeHTML(nextStep.label)}</span>
                    </button>`
                  : ''
              }
            </div>
            <button type="button" data-schedule-open-order="${order.id}" class="mt-btn mt-btn-secondary text-xs ml-auto">
              <span>${escapeHTML(t('workload.openOrderBtn'))}</span>
              <i data-lucide="arrow-up-right" class="w-4 h-4" aria-hidden="true"></i>
            </button>
          </div>
        </article>
      `;
    })
    .join('');

  if (window.lucide) window.lucide.createIcons();
}

async function loadWorkloadServices() {
  const tenantId = getActiveTenantId();
  if (!tenantId) {
    workloadServices = [];
    activeServiceCatalog = [];
    return;
  }
  try {
    if (isStaffRole()) {
      const { data, error } = await supabase.rpc('get_staff_workload_services', {
        p_tenant_id: tenantId,
      });
      if (error) throw error;
      workloadServices = Array.isArray(data) ? data : [];
      activeServiceCatalog = workloadServices.filter((service) => service.is_active);
    } else {
      workloadServices = await fetchServices(tenantId);
      activeServiceCatalog = workloadServices.filter((service) => service.is_active);
    }
  } catch (error) {
    console.warn('Katalog estimasi beban kerja gagal dimuat:', error);
    workloadServices = [];
    activeServiceCatalog = [];
  }
}

function bindWorkloadCalendarEvents() {
  document.getElementById('workload-prev-month')?.addEventListener('click', () => {
    workloadViewMonth = new Date(workloadViewMonth.getFullYear(), workloadViewMonth.getMonth() - 1, 1);
    workloadSelectedDate = toLocalDateKey(workloadViewMonth);
    renderWorkloadCalendar();
  });
  document.getElementById('workload-next-month')?.addEventListener('click', () => {
    workloadViewMonth = new Date(workloadViewMonth.getFullYear(), workloadViewMonth.getMonth() + 1, 1);
    workloadSelectedDate = toLocalDateKey(workloadViewMonth);
    renderWorkloadCalendar();
  });
  document.getElementById('workload-today-btn')?.addEventListener('click', () => {
    const today = new Date();
    workloadViewMonth = new Date(today.getFullYear(), today.getMonth(), 1);
    workloadSelectedDate = toLocalDateKey(today);
    renderWorkloadCalendar();
  });
  document.getElementById('workload-calendar-grid')?.addEventListener('click', (event) => {
    const day = event.target.closest('[data-workload-date]');
    if (!day || day.disabled) return;
    workloadSelectedDate = day.dataset.workloadDate;
    renderWorkloadCalendar();
  });
  document.getElementById('workload-orders-list')?.addEventListener('click', (event) => {
    const quickBtn = event.target.closest('[data-schedule-quick-next]');
    if (quickBtn) {
      updateOrderStatus(quickBtn.getAttribute('data-schedule-quick-next'), quickBtn.getAttribute('data-next-status'));
      return;
    }
    const openBtn = event.target.closest('[data-schedule-open-order]');
    if (openBtn) {
      const matched = allOrders.find((order) => order.id === openBtn.getAttribute('data-schedule-open-order'));
      if (matched) focusOrderInWorkspace(matched);
    }
  });
}

function consumeAuthRedirectError() {
  const searchParams = new URLSearchParams(window.location.search);
  const hashRaw = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : '';
  const hashParams = new URLSearchParams(hashRaw);

  const errCode = searchParams.get('error') || hashParams.get('error');
  const errDesc = searchParams.get('error_description') || hashParams.get('error_description');
  if (!errCode && !errDesc) return null;

  const cleanUrl = `${window.location.origin}${window.location.pathname}`;
  replaceUrlPreservingHistoryState(cleanUrl);

  if (errCode === 'access_denied') {
    return t('admin.googleCancelled');
  }
  return errDesc || t('admin.googleAuthError');
}

function capturePendingDeepLinkTicket() {
  try {
    const params = new URLSearchParams(window.location.search);
    const raw = String(params.get('ticket') || '').trim().toUpperCase();
    if (raw) {
      sessionStorage.setItem(PENDING_ADMIN_TICKET_KEY, raw);
    }
  } catch (_) {}
}

function capturePendingInviteToken() {
  try {
    const params = new URLSearchParams(window.location.search);
    const raw = String(params.get('invite') || '').trim();
    if (raw) {
      sessionStorage.setItem(PENDING_ADMIN_INVITE_KEY, raw);
    }
  } catch (_) {}
}

function getPendingInviteToken() {
  try {
    const params = new URLSearchParams(window.location.search);
    const urlToken = String(params.get('invite') || '').trim();
    const storedToken = String(sessionStorage.getItem(PENDING_ADMIN_INVITE_KEY) || '').trim();
    return urlToken || storedToken || '';
  } catch (_) {
    return '';
  }
}

function clearPendingInviteToken(cleanUrlParam = true) {
  try {
    sessionStorage.removeItem(PENDING_ADMIN_INVITE_KEY);
    if (cleanUrlParam) {
      const cleanUrl = new URL(window.location.href);
      if (cleanUrl.searchParams.has('invite')) {
        cleanUrl.searchParams.delete('invite');
        replaceUrlPreservingHistoryState(cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
      }
    }
  } catch (_) {}
}

function mapInviteErrorMessage(rawMessage) {
  const msg = String(rawMessage || '');
  if (msg.includes('EMAIL_MISMATCH')) return { text: t('invite.emailMismatch'), isMismatch: true };
  if (msg.includes('INVITE_EXPIRED')) return { text: t('invite.expired'), isMismatch: false };
  if (msg.includes('INVITE_REVOKED')) return { text: t('invite.revoked'), isMismatch: false };
  if (msg.includes('INVITE_ACCEPTED')) return { text: t('invite.alreadyUsed'), isMismatch: false };
  if (msg.includes('INVITE_INVALID')) return { text: t('invite.invalid'), isMismatch: false };
  if (msg.includes('SUBSCRIPTION_EXPIRED') || msg.includes('PLAN_LIMIT_TEAM_MEMBERS')) {
    return { text: formatQuotaError(msg), isMismatch: false };
  }
  return { text: t('invite.acceptFailed', { message: msg || t('common.genericError') }), isMismatch: false };
}

function renderWorkspaceInviteBanners() {
  const errBanner = document.getElementById('workspace-invite-banner');
  const errText = document.getElementById('workspace-invite-banner-text');
  const switchBtn = document.getElementById('workspace-invite-switch-btn');
  const okBanner = document.getElementById('workspace-invite-ok-banner');
  const okText = document.getElementById('workspace-invite-ok-text');

  errBanner?.classList.add('hidden');
  okBanner?.classList.add('hidden');

  if (!pendingInviteNotice) return;
  if (pendingInviteNotice.type === 'ok') {
    if (okText) okText.textContent = pendingInviteNotice.message;
    okBanner?.classList.remove('hidden');
  } else {
    if (errText) errText.textContent = pendingInviteNotice.message;
    switchBtn?.classList.toggle('hidden', !pendingInviteNotice.allowSwitch);
    errBanner?.classList.remove('hidden');
  }
}

function syncAuthInviteBanner() {
  const banner = document.getElementById('auth-invite-banner');
  if (!banner) return;
  banner.classList.toggle('hidden', !getPendingInviteToken());
}

function focusOrderInWorkspace(order) {
  if (!order) return;
  focusedOrderId = order.id;
  if (order.status === 'completed') {
    if (!canAccessPage('archive')) {
      alert(t('qrTag.deepLinkArchivedStaff', { ticket: order.ticket_code || '' }));
      return;
    }
    showAppPage('archive');
    const card = document.querySelector(`[data-archive-order-id="${order.id}"]`);
    card?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }
  orderStatusFilter = 'all';
  orderTypeFilter = 'all';
  workloadDateFilter = null;
  searchQuery = String(order.ticket_code || '').trim().toLowerCase();
  if (adminSearchInput) adminSearchInput.value = order.ticket_code;
  const statusSelect = document.getElementById('order-status-filter');
  if (statusSelect) statusSelect.value = 'all';
  const typeSelect = document.getElementById('order-type-filter');
  if (typeSelect) typeSelect.value = 'all';
  showAppPage('orders');
  renderOrdersList();
  const card = ordersListContainer?.querySelector(`[data-order-card-id="${order.id}"]`);
  card?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  (card?.querySelector('[data-quick-next]') || card?.querySelector('[data-open-staff-detail]'))?.focus();
}

function consumePendingDeepLinkTicket() {
  let targetTicket = '';
  try {
    const params = new URLSearchParams(window.location.search);
    const urlTicket = String(params.get('ticket') || '').trim().toUpperCase();
    const storedTicket = String(sessionStorage.getItem(PENDING_ADMIN_TICKET_KEY) || '').trim().toUpperCase();
    targetTicket = urlTicket || storedTicket;
    if (!targetTicket) return;
    sessionStorage.removeItem(PENDING_ADMIN_TICKET_KEY);
    if (urlTicket) {
      const cleanUrl = new URL(window.location.href);
      cleanUrl.searchParams.delete('ticket');
      replaceUrlPreservingHistoryState(cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
    }
  } catch (_) {
    return;
  }

  const matched = allOrders.find(
    (order) => String(order.ticket_code || '').trim().toUpperCase() === targetTicket
  );
  if (matched) {
    focusOrderInWorkspace(matched);
  } else if (isStaffRole()) {
    alert(t('qrTag.deepLinkArchivedStaff', { ticket: targetTicket }));
  } else {
    alert(t('qrTag.deepLinkNotFound', { ticket: targetTicket }));
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  capturePendingDeepLinkTicket();
  capturePendingInviteToken();
  setLocale(detectPreferredLocale());
  populateRegionalSelects();
  mountSeparatedManagementPages();
  applyTranslations(document);
  syncCurrencyInputs(document);
  syncAuthInviteBanner();
  document.title = t('admin.titleDefault');
  applyStoreSettings();
  if (window.lucide) window.lucide.createIcons();
  initConnectionMonitor('connection-badge');
  bindGlobalEvents();
  adminCms = createAdminCmsController({
    getActiveTenantId,
    getActiveUserId: () => activeSessionUser?.id || null,
    isAdminOrOwnerRole,
    rememberTrigger,
    restoreTriggerFocus,
  });
  adminShop = createAdminShopController({
    getActiveTenantId,
    getActiveUserId: () => activeSessionUser?.id || null,
    getWorkshopSettings: () => workshopSettings,
    isAdminOrOwnerRole,
    isOwnerRole,
    rememberTrigger,
    restoreTriggerFocus,
    onCashUpdated: () => {
      if (currentAppPage === 'cash') renderCash();
      if (currentAppPage === 'reports' && isOwnerRole()) renderReports();
    },
  });
  initMobileBackNavigation();

  if (!isSupabaseConfigured) {
    showAuthScreen(getRequestedAuthModeFromUrl());
    showAuthError(t('admin.configMissingError'));
    return;
  }

  const oauthRedirectError = consumeAuthRedirectError();
  if (isPasswordRecoveryUrl()) {
    isPasswordRecoveryActive = true;
  }

  const {
    data: { session },
  } = await supabase.auth.getSession();

  await resolveAuthSession(session);
  if (!session && oauthRedirectError) {
    showAuthError(oauthRedirectError);
  }

  supabase.auth.onAuthStateChange((event, newSession) => {
    if (event === 'PASSWORD_RECOVERY') {
      isPasswordRecoveryActive = true;
      showAuthScreen('recovery');
      return;
    }
    if (event === 'SIGNED_OUT') {
      isPasswordRecoveryActive = false;
      resetTenantState({ clearMemberships: true });
      showAuthScreen('login');
      return;
    }
    resolveAuthSession(newSession);
  });
});

function clearAuthNotices() {
  authErrorBox?.classList.add('hidden');
  authInfoBox?.classList.add('hidden');
  if (authErrorBox) authErrorBox.textContent = '';
  if (authInfoBox) authInfoBox.textContent = '';
}

function syncVerifyEmailCopy() {
  const suffixEl = document.getElementById('verify-email-desc-suffix');
  if (!suffixEl) return;
  const key = getPendingInviteToken() ? 'admin.verifyDescInviteSuffix' : 'admin.verifyDescSuffix';
  suffixEl.setAttribute('data-i18n', key);
  suffixEl.textContent = t(key);
}

function setAuthMode(mode = 'login', options = {}) {
  const hasInvite = Boolean(getPendingInviteToken());
  const resolvedMode = mode === 'signup' && !hasInvite ? 'login' : mode;
  currentAuthMode = resolvedMode;
  clearAuthNotices();
  const isLogin = resolvedMode === 'login';
  const isSignup = resolvedMode === 'signup';
  const isVerify = resolvedMode === 'verify';
  const isForgot = resolvedMode === 'forgot';
  const isRecovery = resolvedMode === 'recovery';
  const hideStandardChrome = isVerify || isForgot || isRecovery;

  authModeTabs?.classList.toggle('hidden', hideStandardChrome || !hasInvite);
  loginForm?.classList.toggle('hidden', !isLogin);
  signupForm?.classList.toggle('hidden', !isSignup);
  authSsoSection?.classList.toggle('hidden', hideStandardChrome);
  verifyEmailPanel?.classList.toggle('hidden', !isVerify);
  forgotPasswordForm?.classList.toggle('hidden', !isForgot);
  recoveryPasswordForm?.classList.toggle('hidden', !isRecovery);

  if (isVerify) {
    syncVerifyEmailCopy();
  }

  if (googleSsoLabel) {
    googleSsoLabel.textContent = isSignup ? t('admin.googleSignup') : t('admin.googleContinue');
  }

  if (authTabLogin) {
    authTabLogin.setAttribute('aria-selected', String(isLogin));
    authTabLogin.tabIndex = isLogin ? 0 : -1;
    authTabLogin.className = `mt-btn text-xs ${isLogin ? 'mt-btn-primary' : 'mt-btn-secondary'}`;
  }
  if (authTabSignup) {
    authTabSignup.setAttribute('aria-selected', String(isSignup));
    authTabSignup.tabIndex = isSignup ? 0 : -1;
    authTabSignup.className = `mt-btn text-xs ${isSignup ? 'mt-btn-primary' : 'mt-btn-secondary'}`;
  }

  const subheading = document.getElementById('auth-subheading');
  if (subheading) {
    subheading.textContent = isRecovery
      ? t('admin.authSubRecovery')
      : isForgot
        ? t('admin.authSubForgot')
        : isVerify
          ? t('admin.authSubVerify')
          : isSignup
            ? t('admin.authSubSignup')
            : t('admin.authSubLogin');
  }
  if (adminDocHeading) {
    adminDocHeading.textContent = isRecovery
      ? t('admin.docHeadingRecovery')
      : isForgot
        ? t('admin.docHeadingForgot')
        : isVerify
          ? t('admin.docHeadingVerify')
          : isSignup
            ? t('admin.docHeadingSignup')
            : t('admin.docHeadingLogin');
  }
  if (window.lucide) window.lucide.createIcons();
  if (authScreen && !authScreen.classList.contains('hidden')) {
    const isAuthRoot = resolvedMode === 'login' || resolvedMode === 'recovery';
    syncHistoryForRootOrSub(isAuthRoot, `auth:${resolvedMode}`, options);
  }
}

function getRequestedAuthModeFromUrl() {
  if (!getPendingInviteToken()) return 'login';
  try {
    const mode = String(new URLSearchParams(window.location.search).get('mode') || '')
      .trim()
      .toLowerCase();
    if (mode === 'register' || mode === 'signup') return 'signup';
  } catch (_) {}
  return 'login';
}

function showAuthScreen(mode = 'login') {
  authLoadingScreen?.classList.add('hidden');
  authScreen?.classList.remove('hidden');
  onboardingScreen?.classList.add('hidden');
  document.getElementById('paused-team-screen')?.classList.add('hidden');
  adminWorkspace?.classList.add('hidden');
  document.title = t('admin.titleDefault');
  applyTranslations(document);
  syncAuthInviteBanner();
  setAuthMode(mode);
}

function showVerifyEmailPanel(email = '') {
  pendingVerifyEmail = email || pendingVerifyEmail;
  const emailEl = document.getElementById('verify-email-address');
  if (emailEl) emailEl.textContent = pendingVerifyEmail || '-';
  showAuthScreen('verify');
  syncVerifyEmailCopy();
}

function showOnboardingScreen(userEmail = '') {
  authLoadingScreen?.classList.add('hidden');
  authScreen?.classList.add('hidden');
  adminWorkspace?.classList.add('hidden');
  onboardingScreen?.classList.remove('hidden');
  onboardingErrorBox?.classList.add('hidden');

  if (adminDocHeading) adminDocHeading.textContent = t('admin.docHeadingOnboarding');
  document.title = t('admin.titleDefault');
  const emailEl = document.getElementById('onboarding-user-email');
  if (emailEl) emailEl.textContent = userEmail || '-';
  applyTranslations(document);
  if (window.lucide) window.lucide.createIcons();
}

function showOnboardingError(msg) {
  if (!onboardingErrorBox) return;
  onboardingErrorBox.textContent = msg;
  onboardingErrorBox.classList.remove('hidden');
}

function resetTenantState({ clearMemberships = true } = {}) {
  if (clearMemberships) {
    activeSessionUser = null;
    activeMemberships = [];
    pendingInviteNotice = null;
  }
  activeTenant = null;
  activeRole = 'staff';
  allOrders = [];
  allQuoteRequests = [];
  activeQuoteDetail = null;
  activeQuotePinCanvas = null;
  quoteStatusFilter = 'all';
  quoteSearchQuery = '';
  updateQuotesSidebarBadge();
  customerRecords = [];
  workloadServices = [];
  activeServiceCatalog = [];
  workshopWorkstations = [];
  tenantStaffLabels = [];
  teamDataCache = { caller_role: null, members: [], invitations: [] };
  emailLogsCache = [];
  activeQuoteEmailState = null;
  activeAppliedVoucher = null;
  currentVoucherModalRecord = null;
  activeOrderWarrantySourceTicket = '';
  lastReportsLoyalCustomers = [];
  workshopVouchersCache = [];
  voucherListFilter = 'all';
  expandedWorkstationOrderIds = new Set();
  activeStaffOrderDetailId = null;
  activeCustomerDetail = null;
  activeMeasurementTemplates = [];
  activeMeasurementTemplateFields = [];
  customerMeasurementRecords = [];
  currentReceiptOrder = null;
  currentQrTagOrder = null;
  matchedCustomerPassports = [];
  matchedCustomerPhoneKey = '';
  pendingMeasurementOrderRow = null;
  modalTriggerStack = [];
  workloadDateFilter = null;
  searchQuery = '';
  orderStatusFilter = 'all';
  orderTypeFilter = 'all';
  focusedOrderId = null;
  if (adminSearchInput) adminSearchInput.value = '';
  const statusSelect = document.getElementById('order-status-filter');
  if (statusSelect) statusSelect.value = 'all';
  const typeSelect = document.getElementById('order-type-filter');
  if (typeSelect) typeSelect.value = 'all';

  workshopSettings = { ...DEFAULT_STORE_SETTINGS };
  if (clearMemberships) {
    setLocale(detectPreferredLocale());
    setCurrency('IDR');
    setTimezone('Asia/Jakarta');
    applyTranslations(document);
    syncCurrencyInputs(document);
    applyStoreSettings();
    document.title = t('admin.titleDefault');
  }

  draftBanner?.classList.add('hidden');
  waReadyToast?.classList.add('hidden');
  exitAppModal?.classList.add('hidden');
  hideExitAppToast();
  orderFormModal?.classList.add('hidden');
  paymentModal?.classList.add('hidden');
  receiptModal?.classList.add('hidden');
  document.getElementById('qr-tag-modal')?.classList.add('hidden');
  document.getElementById('voucher-modal')?.classList.add('hidden');
  document.body.classList.remove('mt-printing-voucher-card');
  document.getElementById('quote-detail-modal')?.classList.add('hidden');
  document.getElementById('staff-order-detail-modal')?.classList.add('hidden');
  document.getElementById('admin-photo-lightbox')?.classList.add('hidden');
  document.getElementById('outbound-shipment-modal')?.classList.add('hidden');
  document.getElementById('workstation-gate-modal')?.classList.add('hidden');
  activeWorkstationGateOrderId = null;
  document.getElementById('store-settings-modal')?.classList.add('hidden');
  document.getElementById('service-edit-modal')?.classList.add('hidden');
  document.getElementById('cash-modal')?.classList.add('hidden');
  document.getElementById('customer-form-modal')?.classList.add('hidden');
  document.getElementById('customer-detail-modal')?.classList.add('hidden');

  if (ordersListContainer) ordersListContainer.innerHTML = '';
  if (customersList) customersList.innerHTML = '';
  const archiveEl = document.getElementById('archive-orders-list');
  if (archiveEl) archiveEl.innerHTML = '';
  const cashEl = document.getElementById('cash-transactions');
  if (cashEl) cashEl.innerHTML = '';
  const reportsEl = document.getElementById('reports-content');
  if (reportsEl) reportsEl.innerHTML = '';
  const teamMembersEl = document.getElementById('team-members-list');
  if (teamMembersEl) teamMembersEl.innerHTML = '';
  const teamInvEl = document.getElementById('team-invitations-list');
  if (teamInvEl) teamInvEl.innerHTML = '';
  const emailLogsEl = document.getElementById('team-email-logs-list');
  if (emailLogsEl) emailLogsEl.innerHTML = '';
  const wsListEl = document.getElementById('workstations-list');
  if (wsListEl) wsListEl.innerHTML = '';
}

async function resolveAuthSession(session) {
  const seq = ++authResolutionSeq;
  if (!session?.user) {
    resetTenantState({ clearMemberships: true });
    showAuthScreen(getRequestedAuthModeFromUrl());
    return;
  }

  if (isPasswordRecoveryActive) {
    showAuthScreen('recovery');
    return;
  }

  if (!session.user.email_confirmed_at) {
    resetTenantState({ clearMemberships: true });
    showVerifyEmailPanel(session.user.email || '');
    return;
  }

  activeSessionUser = session.user;
  let invitePreferredTenantId = null;

  const pendingInviteToken = getPendingInviteToken();
  if (pendingInviteToken) {
    try {
      const { data: accepted, error: acceptErr } = await supabase.rpc('accept_tenant_invitation', {
        p_token: pendingInviteToken,
      });
      if (seq !== authResolutionSeq) return;
      if (acceptErr) throw acceptErr;

      clearPendingInviteToken(true);
      invitePreferredTenantId = accepted?.tenant_id || null;
      if (invitePreferredTenantId) {
        savePreferredTenantId(session.user.id, invitePreferredTenantId);
      }
      pendingInviteNotice = {
        type: 'ok',
        message: t('invite.accepted', {
          store: accepted?.tenant_name || 'Workshop',
          role: getRoleMeta(accepted?.role || 'staff').label,
        }),
        allowSwitch: false,
      };
    } catch (invErr) {
      if (seq !== authResolutionSeq) return;
      const mapped = mapInviteErrorMessage(invErr?.message || '');
      if (!mapped.isMismatch) {
        clearPendingInviteToken(true);
      }
      pendingInviteNotice = {
        type: 'error',
        message: mapped.text,
        allowSwitch: mapped.isMismatch,
      };
    }
  }

  try {
    const { data: memberships, error } = await supabase
      .from('tenant_members')
      .select('tenant_id, role, is_active, display_name, created_at, tenants(*)')
      .eq('user_id', session.user.id)
      .eq('is_active', true)
      .order('created_at', { ascending: true });

    if (seq !== authResolutionSeq) return;
    if (error) throw error;

    const validMemberships = (memberships || []).filter((m) => m?.tenants && m.tenants.is_active);
    activeMemberships = validMemberships;

    if (validMemberships.length === 0) {
      // Check if user is a non-Owner team member paused by expired workshop subscription.
      try {
        const { data: planMemberships } = await supabase.rpc('get_my_memberships_with_plan_status');
        const pausedList = Array.isArray(planMemberships)
          ? planMemberships.filter((m) => m?.paused_by_subscription)
          : [];
        if (pausedList.length > 0) {
          resetTenantState({ clearMemberships: false });
          showPausedTeamScreen(pausedList[0], session.user.email || '');
          return;
        }
      } catch (_) {
        // Fallback smoothly to onboarding if RPC is not deployed yet.
      }
      const savedNotice = pendingInviteNotice;
      resetTenantState({ clearMemberships: false });
      showOnboardingScreen(session.user.email || '');
      if (savedNotice && savedNotice.type === 'error') {
        showOnboardingError(savedNotice.message);
      }
      return;
    }

    const preferredId = invitePreferredTenantId || loadPreferredTenantId(session.user.id);
    const selectedMembership =
      validMemberships.find((m) => m.tenant_id === preferredId) || validMemberships[0];

    await enterWorkspace(selectedMembership);
  } catch (err) {
    if (seq !== authResolutionSeq) return;
    console.error('Gagal memeriksa keanggotaan workshop:', err);
    resetTenantState({ clearMemberships: true });
    showAuthScreen('login');
    showAuthError(t('admin.loadTenantFailed', { message: err.message || t('admin.retrySignIn') }));
  }
}

async function enterWorkspace(membershipOrTenant) {
  const isMembership = Boolean(membershipOrTenant?.tenants);
  const tenant = isMembership ? membershipOrTenant.tenants : membershipOrTenant;
  const role = isMembership ? membershipOrTenant.role : activeRole || 'owner';
  if (!tenant?.id) return;

  const switchedTenant = activeTenant?.id !== tenant.id || activeRole !== role;
  if (switchedTenant) {
    resetTenantState({ clearMemberships: false });
  }

  activeTenant = tenant;
  activeRole = role === 'owner' || role === 'admin' ? role : 'staff';
  if (activeSessionUser?.id) {
    savePreferredTenantId(activeSessionUser.id, tenant.id);
  }

  workshopSettings = mapTenantToSettings(tenant);
  setLocale(workshopSettings.LOCALE);
  setCurrency(workshopSettings.CURRENCY);
  setTimezone(workshopSettings.TIMEZONE);
  applyTranslations(document);
  syncCurrencyInputs(document);
  applyStoreSettings();
  applyRoleNavigationGating();
  renderWorkspaceSwitchers();
  renderWorkspaceInviteBanners();

  authLoadingScreen?.classList.add('hidden');
  authScreen?.classList.add('hidden');
  onboardingScreen?.classList.add('hidden');
  document.getElementById('paused-team-screen')?.classList.add('hidden');
  adminWorkspace?.classList.remove('hidden');
  if (adminDocHeading) adminDocHeading.textContent = t('admin.docHeadingWorkspace', { name: workshopSettings.NAME });

  if (switchedTenant || !canAccessPage(currentAppPage)) {
    showAppPage('orders');
  } else {
    applyWorkspaceLocalization();
  }

  if (isAdminOrOwnerRole()) {
    checkSavedDraftBanner();
  } else {
    draftBanner?.classList.add('hidden');
  }

  await loadWorkstationCatalog();
  await loadWorkloadServices();
  await fetchOrders();
  if (isAdminOrOwnerRole()) {
    await fetchCustomers();
    await fetchQuoteRequests({ silent: true });
  }
  consumePendingDeepLinkTicket();
}

async function switchActiveWorkspace(targetTenantId) {
  if (!targetTenantId || targetTenantId === activeTenant?.id) return;
  const targetMembership = activeMemberships.find((m) => m.tenant_id === targetTenantId);
  if (!targetMembership) return;
  pendingInviteNotice = null;
  await enterWorkspace(targetMembership);
}

function showAuthError(msg) {
  if (!authErrorBox) return;
  authInfoBox?.classList.add('hidden');
  authErrorBox.textContent = msg;
  authErrorBox.classList.remove('hidden');
}

function showAuthInfo(msg) {
  if (!authInfoBox) return;
  authErrorBox?.classList.add('hidden');
  authInfoBox.textContent = msg;
  authInfoBox.classList.remove('hidden');
}

let orderDatePickerMonth = new Date();
let orderDatePickerSelectedDate = '';

function renderOrderDatePicker() {
  const grid = document.getElementById('order-date-grid');
  if (!grid) return;
  const y = orderDatePickerMonth.getFullYear();
  const m = orderDatePickerMonth.getMonth();
  document.getElementById('order-date-month').textContent = new Intl.DateTimeFormat(getIntlLocale(), {
    month: 'long',
    year: 'numeric',
  }).format(orderDatePickerMonth);
  const offset = (new Date(y, m, 1).getDay() + 6) % 7;
  const count = new Date(y, m + 1, 0).getDate();
  const selected = orderDatePickerSelectedDate || toLocalDateKey(new Date());

  let html = '';
  for (let i = 0; i < offset; i++) html += '<span></span>';
  for (let d = 1; d <= count; d++) {
    const key = toLocalDateKey(new Date(y, m, d));
    const workload = getWorkloadForDate(key);
    const today = key === toLocalDateKey(new Date());
    const level = workloadLevel(workload.percent, workload.orders.length);
    const isSelected = selected === key;
    html += `<button type="button" data-order-date="${key}" aria-pressed="${isSelected}" aria-label="${escapeHTML(formatDateID(key))}" class="order-date-day ${level} ${isSelected ? 'is-selected' : ''} ${today ? 'is-today' : ''}"><span>${d}</span></button>`;
  }
  grid.innerHTML = html;

  const selectedWorkload = getWorkloadForDate(selected);
  const selectedPercent = Math.round(selectedWorkload.percent);
  const progress = document.getElementById('order-date-workload');
  if (progress) {
    const safeWidth = Math.max(0, Math.min(100, selectedWorkload.percent));
    const fillLevel = workloadLevel(selectedWorkload.percent, selectedWorkload.orders.length);
    const loadSummary = `${formatWorkloadDuration(selectedWorkload.minutes)} / ${formatWorkloadDuration(selectedWorkload.capacity)}`;
    progress.innerHTML = `
      <div class="flex items-center justify-between gap-2 mb-1">
        <span class="text-xs font-medium mt-muted">${escapeHTML(t('workload.capacityDate', { date: formatDateID(selected) }))}</span>
        <strong class="text-xs font-bold font-mono-code mt-text">${selectedPercent}%</strong>
      </div>
      <p class="text-xs font-mono-code mt-muted mb-1.5">${escapeHTML(loadSummary)}</p>
      <div class="mt-calendar-progress-track">
        <div class="mt-calendar-progress-fill ${fillLevel}" style="width:${safeWidth}%"></div>
      </div>`;
  }
}

function openOrderDatePicker() {
  const pop = document.getElementById('order-date-picker');
  const input = document.getElementById('form-estimated-date');
  if (!pop || !input) return;
  const current = parseLocalDateKey(input.value);
  orderDatePickerSelectedDate = input.value || toLocalDateKey(new Date());
  orderDatePickerMonth = new Date(current || new Date());
  orderDatePickerMonth.setDate(1);
  pop.classList.remove('hidden');
  input.setAttribute('aria-expanded', 'true');
  renderOrderDatePicker();
}

function closeOrderDatePicker() {
  document.getElementById('order-date-picker')?.classList.add('hidden');
  document.getElementById('form-estimated-date')?.setAttribute('aria-expanded', 'false');
}

function bindOrderDatePicker() {
  const input = document.getElementById('form-estimated-date');
  input?.addEventListener('click', () => {
    const pop = document.getElementById('order-date-picker');
    if (pop && !pop.classList.contains('hidden')) closeOrderDatePicker();
    else openOrderDatePicker();
  });
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openOrderDatePicker();
    }
  });
  document.getElementById('order-date-prev')?.addEventListener('click', () => {
    orderDatePickerMonth = new Date(orderDatePickerMonth.getFullYear(), orderDatePickerMonth.getMonth() - 1, 1);
    renderOrderDatePicker();
  });
  document.getElementById('order-date-next')?.addEventListener('click', () => {
    orderDatePickerMonth = new Date(orderDatePickerMonth.getFullYear(), orderDatePickerMonth.getMonth() + 1, 1);
    renderOrderDatePicker();
  });
  document.getElementById('order-date-today')?.addEventListener('click', () => {
    const d = new Date();
    orderDatePickerSelectedDate = toLocalDateKey(d);
    orderDatePickerMonth = new Date(d.getFullYear(), d.getMonth(), 1);
    renderOrderDatePicker();
  });
  document.getElementById('order-date-grid')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-order-date]');
    if (!button) return;
    orderDatePickerSelectedDate = button.dataset.orderDate;
    renderOrderDatePicker();
  });
  document.getElementById('order-date-confirm')?.addEventListener('click', () => {
    if (!orderDatePickerSelectedDate) return;
    input.value = orderDatePickerSelectedDate;
    clearEstimatedDateError();
    input.dispatchEvent(new Event('change', { bubbles: true }));
    triggerAutoSaveDraft();
    closeOrderDatePicker();
    input.focus();
  });
  document.addEventListener('click', (e) => {
    const pop = document.getElementById('order-date-picker');
    if (!pop || pop.classList.contains('hidden')) return;
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    const clickedInside = path.includes(pop) || pop.contains(e.target);
    if (!clickedInside && e.target !== input) closeOrderDatePicker();
  });
}

let quoteDatePickerMonth = new Date();
let quoteDatePickerSelectedDate = '';

function renderQuoteDatePicker() {
  const grid = document.getElementById('quote-date-grid');
  if (!grid) return;
  const y = quoteDatePickerMonth.getFullYear();
  const m = quoteDatePickerMonth.getMonth();
  const monthLabel = document.getElementById('quote-date-month');
  if (monthLabel) {
    monthLabel.textContent = new Intl.DateTimeFormat(getIntlLocale(), {
      month: 'long',
      year: 'numeric',
    }).format(quoteDatePickerMonth);
  }
  const offset = (new Date(y, m, 1).getDay() + 6) % 7;
  const count = new Date(y, m + 1, 0).getDate();
  const selected = quoteDatePickerSelectedDate || toLocalDateKey(new Date());

  let html = '';
  for (let i = 0; i < offset; i++) html += '<span></span>';
  for (let d = 1; d <= count; d++) {
    const key = toLocalDateKey(new Date(y, m, d));
    const workload = getWorkloadForDate(key);
    const today = key === toLocalDateKey(new Date());
    const level = workloadLevel(workload.percent, workload.orders.length);
    const isSelected = selected === key;
    html += `<button type="button" data-quote-date="${key}" aria-pressed="${isSelected}" aria-label="${escapeHTML(formatDateID(key))}" class="order-date-day ${level} ${isSelected ? 'is-selected' : ''} ${today ? 'is-today' : ''}"><span>${d}</span></button>`;
  }
  grid.innerHTML = html;

  const selectedWorkload = getWorkloadForDate(selected);
  const selectedPercent = Math.round(selectedWorkload.percent);
  const progress = document.getElementById('quote-date-workload');
  if (progress) {
    const safeWidth = Math.max(0, Math.min(100, selectedWorkload.percent));
    const fillLevel = workloadLevel(selectedWorkload.percent, selectedWorkload.orders.length);
    const loadSummary = `${formatWorkloadDuration(selectedWorkload.minutes)} / ${formatWorkloadDuration(selectedWorkload.capacity)}`;
    progress.innerHTML = `
      <div class="flex items-center justify-between gap-2 mb-1">
        <span class="text-xs font-medium mt-muted">${escapeHTML(t('workload.capacityDate', { date: formatDateID(selected) }))}</span>
        <strong class="text-xs font-bold font-mono-code mt-text">${selectedPercent}%</strong>
      </div>
      <p class="text-xs font-mono-code mt-muted mb-1.5">${escapeHTML(loadSummary)}</p>
      <div class="mt-calendar-progress-track">
        <div class="mt-calendar-progress-fill ${fillLevel}" style="width:${safeWidth}%"></div>
      </div>`;
  }
}

function openQuoteDatePicker() {
  const pop = document.getElementById('quote-date-picker');
  const input = document.getElementById('quote-est-date-input');
  if (!pop || !input || input.disabled) return;
  const current = parseLocalDateKey(input.value);
  quoteDatePickerSelectedDate = input.value || toLocalDateKey(new Date());
  quoteDatePickerMonth = new Date(current || new Date());
  quoteDatePickerMonth.setDate(1);
  pop.classList.remove('hidden');
  input.setAttribute('aria-expanded', 'true');
  renderQuoteDatePicker();
}

function closeQuoteDatePicker() {
  document.getElementById('quote-date-picker')?.classList.add('hidden');
  document.getElementById('quote-est-date-input')?.setAttribute('aria-expanded', 'false');
}

function bindQuoteDatePicker() {
  const input = document.getElementById('quote-est-date-input');
  input?.addEventListener('click', () => {
    if (input.disabled) return;
    const pop = document.getElementById('quote-date-picker');
    if (pop && !pop.classList.contains('hidden')) closeQuoteDatePicker();
    else openQuoteDatePicker();
  });
  input?.addEventListener('keydown', (e) => {
    if (input.disabled) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openQuoteDatePicker();
    }
  });
  document.getElementById('quote-date-prev')?.addEventListener('click', () => {
    quoteDatePickerMonth = new Date(quoteDatePickerMonth.getFullYear(), quoteDatePickerMonth.getMonth() - 1, 1);
    renderQuoteDatePicker();
  });
  document.getElementById('quote-date-next')?.addEventListener('click', () => {
    quoteDatePickerMonth = new Date(quoteDatePickerMonth.getFullYear(), quoteDatePickerMonth.getMonth() + 1, 1);
    renderQuoteDatePicker();
  });
  document.getElementById('quote-date-today')?.addEventListener('click', () => {
    const d = new Date();
    quoteDatePickerSelectedDate = toLocalDateKey(d);
    quoteDatePickerMonth = new Date(d.getFullYear(), d.getMonth(), 1);
    renderQuoteDatePicker();
  });
  document.getElementById('quote-date-clear')?.addEventListener('click', () => {
    if (!input) return;
    input.value = '';
    quoteDatePickerSelectedDate = '';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    closeQuoteDatePicker();
    input.focus();
  });
  document.getElementById('quote-date-grid')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-quote-date]');
    if (!button) return;
    quoteDatePickerSelectedDate = button.dataset.quoteDate;
    renderQuoteDatePicker();
  });
  document.getElementById('quote-date-confirm')?.addEventListener('click', () => {
    if (!input || !quoteDatePickerSelectedDate) return;
    input.value = quoteDatePickerSelectedDate;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    closeQuoteDatePicker();
    input.focus();
  });
  document.addEventListener('click', (e) => {
    const pop = document.getElementById('quote-date-picker');
    if (!pop || pop.classList.contains('hidden')) return;
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    const clickedInside = path.includes(pop) || pop.contains(e.target);
    if (!clickedInside && e.target !== input) closeQuoteDatePicker();
  });
}

function closeAllOrderActionMenus(exceptMenuId = null) {
  document.querySelectorAll('.mt-actions-menu').forEach((menu) => {
    if (exceptMenuId && menu.id === exceptMenuId) return;
    menu.classList.add('hidden');
  });
  document.querySelectorAll('[data-toggle-actions]').forEach((btn) => {
    const controls = btn.getAttribute('aria-controls');
    if (exceptMenuId && controls === exceptMenuId) return;
    btn.setAttribute('aria-expanded', 'false');
  });
}

function closeActiveDialogOnEscape({ skipExitModal = false } = {}) {
  if (!skipExitModal && isExitAppModalOpen()) {
    closeExitAppModal({ rearm: true });
    return true;
  }
  const openActionMenu = document.querySelector('.mt-actions-menu:not(.hidden)');
  if (openActionMenu) {
    const trigger = document.querySelector(`[aria-controls="${openActionMenu.id}"]`);
    closeAllOrderActionMenus();
    if (trigger instanceof HTMLElement) trigger.focus();
    return true;
  }
  const datePicker = document.getElementById('order-date-picker');
  if (datePicker && !datePicker.classList.contains('hidden')) {
    closeOrderDatePicker();
    document.getElementById('form-estimated-date')?.focus();
    return true;
  }
  const quoteDatePicker = document.getElementById('quote-date-picker');
  if (quoteDatePicker && !quoteDatePicker.classList.contains('hidden')) {
    closeQuoteDatePicker();
    document.getElementById('quote-est-date-input')?.focus();
    return true;
  }
  const serviceEditModal = document.getElementById('service-edit-modal');
  if (serviceEditModal && !serviceEditModal.classList.contains('hidden')) {
    closeServiceEditModal();
    return true;
  }
  if (adminShop?.closeTopModal()) {
    return true;
  }
  if (adminCms?.closeTopModal()) {
    return true;
  }
  const storeModal = document.getElementById('store-settings-modal');
  if (storeModal && !storeModal.classList.contains('hidden')) {
    closeStoreSettings();
    return true;
  }
  const customerFormModal = document.getElementById('customer-form-modal');
  if (customerFormModal && !customerFormModal.classList.contains('hidden')) {
    closeCustomerCreateForm();
    return true;
  }
  const customerDetailModal = document.getElementById('customer-detail-modal');
  if (customerDetailModal && !customerDetailModal.classList.contains('hidden')) {
    closeCustomerDetailModal();
    return true;
  }
  const cashModal = document.getElementById('cash-modal');
  if (cashModal && !cashModal.classList.contains('hidden')) {
    closeCashModal();
    return true;
  }
  const shipmentModal = document.getElementById('outbound-shipment-modal');
  if (shipmentModal && !shipmentModal.classList.contains('hidden')) {
    closeOutboundShipmentModal();
    return true;
  }
  const wsGateModal = document.getElementById('workstation-gate-modal');
  if (wsGateModal && !wsGateModal.classList.contains('hidden')) {
    closeWorkstationGateModal();
    return true;
  }
  const adminPhotoLightbox = document.getElementById('admin-photo-lightbox');
  if (adminPhotoLightbox && !adminPhotoLightbox.classList.contains('hidden')) {
    closeAdminPhotoLightbox();
    return true;
  }
  const voucherModal = document.getElementById('voucher-modal');
  if (voucherModal && !voucherModal.classList.contains('hidden')) {
    closeVoucherModal();
    return true;
  }
  const staffOrderDetailModal = document.getElementById('staff-order-detail-modal');
  if (staffOrderDetailModal && !staffOrderDetailModal.classList.contains('hidden')) {
    closeStaffOrderDetailModal();
    return true;
  }
  const quoteDetailModal = document.getElementById('quote-detail-modal');
  if (quoteDetailModal && !quoteDetailModal.classList.contains('hidden')) {
    closeQuoteDetailModal();
    return true;
  }
  const qrTagModal = document.getElementById('qr-tag-modal');
  if (qrTagModal && !qrTagModal.classList.contains('hidden')) {
    closeQrTagModal();
    return true;
  }
  if (receiptModal && !receiptModal.classList.contains('hidden')) {
    closeReceiptModal();
    return true;
  }
  if (paymentModal && !paymentModal.classList.contains('hidden')) {
    closePaymentModal();
    return true;
  }
  if (orderFormModal && !orderFormModal.classList.contains('hidden')) {
    closeOrderModal();
    return true;
  }
  return false;
}

function closeCashModal() {
  editingCashTransactionId = null;
  document.getElementById('cash-modal')?.classList.add('hidden');
  restoreTriggerFocus();
}

function closePaymentModal() {
  paymentModal?.classList.add('hidden');
  restoreTriggerFocus();
}

function closeReceiptModal() {
  setReceiptWaFeedback('');
  receiptModal?.classList.add('hidden');
  restoreTriggerFocus();
}

function closeQrTagModal() {
  document.body.classList.remove('mt-printing-qr-tag');
  document.getElementById('qr-tag-modal')?.classList.add('hidden');
  setQrTagFeedback('');
  currentQrTagOrder = null;
  restoreTriggerFocus();
}

function closeOutboundShipmentModal() {
  document.getElementById('outbound-shipment-modal')?.classList.add('hidden');
  restoreTriggerFocus();
}

function getOrderPendingWorkstationSteps(order) {
  const items = order?.order_items || [];
  const pending = [];
  items.forEach((item) => {
    const steps = [...(item.order_item_workstations || [])].sort(
      (a, b) => Number(a.sort_order || 0) - Number(b.sort_order || 0)
    );
    steps.forEach((step) => {
      if (!step.is_done) {
        pending.push({
          stepId: step.id,
          stationName: step.station_name,
          garmentName: item.garment_name || '',
          serviceType: item.service_type || '',
          itemId: item.id,
        });
      }
    });
  });
  return pending;
}

function openWorkstationGateModal(order, pendingSteps) {
  const modal = document.getElementById('workstation-gate-modal');
  if (!modal || !order) return;
  rememberTrigger();
  activeWorkstationGateOrderId = order.id;

  const ticketEl = document.getElementById('ws-gate-modal-ticket');
  if (ticketEl) ticketEl.textContent = `${order.ticket_code} · ${order.customer_name}`;

  const summaryEl = document.getElementById('ws-gate-summary');
  if (summaryEl) {
    summaryEl.textContent = t('wsGate.summary', {
      count: pendingSteps.length,
      code: order.ticket_code,
    });
  }

  const listEl = document.getElementById('ws-gate-pending-list');
  if (listEl) {
    const grouped = new Map();
    pendingSteps.forEach((entry) => {
      const key = entry.itemId || entry.garmentName;
      if (!grouped.has(key)) {
        grouped.set(key, {
          garmentName: entry.garmentName,
          serviceType: entry.serviceType,
          stations: [],
        });
      }
      grouped.get(key).stations.push(entry.stationName);
    });

    listEl.innerHTML = [...grouped.values()]
      .map(
        (group) => `<div class="mt-card-muted p-3 space-y-1.5">
          <div class="flex items-center justify-between gap-2">
            <p class="text-xs font-bold mt-text truncate">${escapeHTML(group.garmentName)}${group.serviceType ? ` <span class="mt-font-normal mt-muted">· ${escapeHTML(group.serviceType)}</span>` : ''}</p>
            <span class="text-xs font-mono-code mt-muted shrink-0">${escapeHTML(t('wsGate.pendingCountBadge', { count: group.stations.length }))}</span>
          </div>
          <div class="flex flex-wrap gap-1.5">
            ${group.stations
              .map((name) => `<span class="mt-ws-chip is-current">${escapeHTML(name)}</span>`)
              .join('')}
          </div>
        </div>`
      )
      .join('');
  }

  const completeAllBtn = document.getElementById('ws-gate-complete-all-btn');
  if (completeAllBtn) {
    completeAllBtn.disabled = false;
    const labelSpan = completeAllBtn.querySelector('[data-i18n="wsGate.completeAllBtn"]');
    if (labelSpan) labelSpan.textContent = t('wsGate.completeAllBtn');
  }

  modal.classList.remove('hidden');
  document.getElementById('ws-gate-complete-all-btn')?.focus();
  if (window.lucide) window.lucide.createIcons();
}

function closeWorkstationGateModal({ restoreFocus = true } = {}) {
  document.getElementById('workstation-gate-modal')?.classList.add('hidden');
  activeWorkstationGateOrderId = null;
  if (restoreFocus) restoreTriggerFocus();
}

function handleWorkstationGateOpenChecklist() {
  const orderId = activeWorkstationGateOrderId;
  if (!orderId) {
    closeWorkstationGateModal();
    return;
  }
  const order = allOrders.find((o) => o.id === orderId);
  closeWorkstationGateModal({ restoreFocus: false });
  if (!order) return;

  if (currentAppPage !== 'orders') {
    if (isStaffRole()) {
      openStaffOrderDetailModal(order);
      return;
    }
    showAppPage('orders');
  }
  expandedWorkstationOrderIds.add(order.id);
  focusedOrderId = order.id;
  renderOrdersList();
  const card = ordersListContainer?.querySelector(`[data-order-card-id="${order.id}"]`);
  card?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  card?.querySelector('[data-ws-step-toggle]')?.focus();
}

async function handleWorkstationGateCompleteAll() {
  const orderId = activeWorkstationGateOrderId;
  const tenantId = getActiveTenantId();
  if (!orderId || !tenantId) return;

  const order = allOrders.find((o) => o.id === orderId);
  if (!order) {
    closeWorkstationGateModal();
    return;
  }

  const pendingSteps = getOrderPendingWorkstationSteps(order);
  const completeAllBtn = document.getElementById('ws-gate-complete-all-btn');
  const openChecklistBtn = document.getElementById('ws-gate-open-checklist-btn');
  const labelSpan = completeAllBtn?.querySelector('[data-i18n="wsGate.completeAllBtn"]');

  if (completeAllBtn) completeAllBtn.disabled = true;
  if (openChecklistBtn) openChecklistBtn.disabled = true;
  if (labelSpan) labelSpan.textContent = t('wsGate.completingBtn');

  try {
    for (const step of pendingSteps) {
      const { error } = await supabase.rpc('update_order_item_workstation', {
        p_tenant_id: tenantId,
        p_step_id: step.stepId,
        p_is_done: true,
        p_assigned_to: null,
        p_clear_assignee: false,
      });
      if (error) throw error;
    }
    closeWorkstationGateModal({ restoreFocus: false });
    await updateOrderStatus(orderId, 'ready', { skipWorkstationGate: true });
  } catch (err) {
    alert(t('wsGate.completeAllFailed', { message: err.message || t('common.genericError') }));
    await fetchOrders();
  } finally {
    if (completeAllBtn) completeAllBtn.disabled = false;
    if (openChecklistBtn) openChecklistBtn.disabled = false;
    if (labelSpan) labelSpan.textContent = t('wsGate.completeAllBtn');
  }
}

function closeCustomerDetailModal() {
  pendingMeasurementOrderRow = null;
  document.getElementById('customer-detail-modal')?.classList.add('hidden');
  const heading = document.getElementById('customer-detail-title');
  if (heading) heading.textContent = t('customers.detailTitle');
  restoreTriggerFocus();
}

function resetOrderFilters() {
  searchQuery = '';
  orderStatusFilter = 'all';
  orderTypeFilter = 'all';
  focusedOrderId = null;
  workloadDateFilter = null;
  if (adminSearchInput) adminSearchInput.value = '';
  const statusSelect = document.getElementById('order-status-filter');
  if (statusSelect) statusSelect.value = 'all';
  const typeSelect = document.getElementById('order-type-filter');
  if (typeSelect) typeSelect.value = 'all';
  renderWorkloadCalendar();
  renderOrdersList();
}

function bindGlobalEvents() {
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeActiveDialogOnEscape();
  });

  document.addEventListener('click', (event) => {
    if (!event.target.closest('.mt-actions-wrap')) {
      closeAllOrderActionMenus();
    }
  });

  document.addEventListener('click', (event) => {
    if (!event.target.closest('[data-mt-lang-toggle]')) return;
    if (activeTenant) return;
    const next = getLocale() === 'en' ? 'id' : 'en';
    setLocale(next, { persist: true, storageKey: LOCALE_STORAGE_KEY });
    applyTranslations(document);
    document.title = t('admin.titleDefault');
    if (authScreen && !authScreen.classList.contains('hidden')) {
      setAuthMode(currentAuthMode);
    }
    if (onboardingScreen && !onboardingScreen.classList.contains('hidden')) {
      if (adminDocHeading) adminDocHeading.textContent = t('admin.docHeadingOnboarding');
    }
  });

  document.querySelectorAll('[data-app-page]').forEach((button) =>
    button.addEventListener('click', () => {
      const page = button.dataset.appPage;
      if (page === 'settings') {
        openStoreSettings();
        return;
      }
      showAppPage(page);
    })
  );

  document.getElementById('report-period')?.addEventListener('change', renderReports);
  bindOrderDatePicker();
  bindQuoteDatePicker();
  document.getElementById('cash-period')?.addEventListener('change', renderCash);
  document.getElementById('cash-search-input')?.addEventListener('input', debounce(renderCashTransactionsList, 150));
  document.getElementById('cash-target-save-btn')?.addEventListener('click', handleSaveCashTarget);
  document.getElementById('cash-target-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleSaveCashTarget();
    }
  });
  document.getElementById('cash-add-btn')?.addEventListener('click', () => openCashModal(null));
  document.getElementById('cash-modal-close')?.addEventListener('click', closeCashModal);
  document.getElementById('cash-modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'cash-modal') closeCashModal();
  });
  document.getElementById('cash-type')?.addEventListener('change', updateCashCategoryOptions);
  document.getElementById('cash-form')?.addEventListener('submit', submitCashForm);
  document.getElementById('sidebar-new-order-btn')?.addEventListener('click', () => openOrderModal(null));
  document.getElementById('mobile-dock-new-order')?.addEventListener('click', () => openOrderModal(null));
  document.getElementById('archive-search-input')?.addEventListener('input', debounce(renderArchiveOrders, 200));
  document.getElementById('archive-orders-list')?.addEventListener('click', async (event) => {
    const warrantyBtn = event.target.closest('[data-warranty-claim]');
    if (warrantyBtn) {
      const order = allOrders.find((item) => item.id === warrantyBtn.dataset.warrantyClaim);
      if (order) openWarrantyClaimFromOrder(order);
      return;
    }
    const deleteBtn = event.target.closest('[data-archive-delete-order]');
    if (deleteBtn) {
      await handleDeleteOrderWithCleanup(deleteBtn.dataset.archiveDeleteOrder, deleteBtn);
      return;
    }
    const button = event.target.closest('[data-edit-order]');
    if (!button) return;
    const order = allOrders.find((item) => item.id === button.dataset.editOrder);
    if (order) openOrderModal(order);
  });

  authTabLogin?.addEventListener('click', () => setAuthMode('login'));
  authTabSignup?.addEventListener('click', () => setAuthMode('signup'));
  authModeTabs?.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const goSignup =
      event.key === 'End' ||
      (event.key === 'ArrowRight' && document.activeElement === authTabLogin) ||
      (event.key === 'ArrowLeft' && document.activeElement === authTabLogin);
    const nextMode = event.key === 'Home' ? 'login' : goSignup ? 'signup' : 'login';
    setAuthMode(nextMode);
    (nextMode === 'signup' ? authTabSignup : authTabLogin)?.focus();
  });
  document.getElementById('back-to-login-btn')?.addEventListener('click', () => setAuthMode('login'));
  document.getElementById('forgot-password-link-btn')?.addEventListener('click', () => {
    const loginEmailVal = document.getElementById('login-email')?.value.trim() || '';
    const forgotEmailEl = document.getElementById('forgot-email');
    if (forgotEmailEl && loginEmailVal && !forgotEmailEl.value.trim()) {
      forgotEmailEl.value = loginEmailVal;
    }
    setAuthMode('forgot');
    forgotEmailEl?.focus();
  });
  document.getElementById('forgot-back-btn')?.addEventListener('click', () => setAuthMode('login'));

  forgotPasswordForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearAuthNotices();
    const emailInput = document.getElementById('forgot-email');
    const submitBtn = document.getElementById('forgot-submit-btn');
    const email = normalizeOptionalEmail(emailInput?.value || '');
    if (!isValidEmailFormat(email)) {
      showAuthError(t('admin.signupEmailRequired'));
      emailInput?.focus();
      return;
    }
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.innerHTML = `<span>${escapeHTML(t('admin.forgotSubmitting'))}</span>`;
    }
    try {
      const { error } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo: getAdminRedirectUrl(),
      });
      if (error) throw error;
      showAuthInfo(t('admin.forgotSentInfo', { email }));
    } catch (err) {
      showAuthError(err.message || t('common.genericError'));
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.innerHTML = `<i data-lucide="mail" class="w-4 h-4" aria-hidden="true"></i><span>${escapeHTML(t('admin.forgotSubmitBtn'))}</span>`;
        if (window.lucide) window.lucide.createIcons();
      }
    }
  });

  recoveryPasswordForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearAuthNotices();
    const passInput = document.getElementById('recovery-password');
    const confirmInput = document.getElementById('recovery-password-confirm');
    const submitBtn = document.getElementById('recovery-submit-btn');
    const password = passInput?.value || '';
    const confirmPassword = confirmInput?.value || '';

    if (password.length < 8) {
      showAuthError(t('admin.signupPasswordMin'));
      passInput?.focus();
      return;
    }
    if (password !== confirmPassword) {
      showAuthError(t('admin.signupPasswordMismatch'));
      confirmInput?.focus();
      return;
    }
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.innerHTML = `<span>${escapeHTML(t('admin.recoverySubmitting'))}</span>`;
    }
    try {
      const { data, error } = await supabase.auth.updateUser({ password });
      if (error) throw error;
      isPasswordRecoveryActive = false;
      recoveryPasswordForm.reset();
      if (window.location.hash && window.location.hash.includes('recovery')) {
        replaceUrlPreservingHistoryState(`${window.location.pathname}${window.location.search}`);
      }
      showAuthInfo(t('admin.recoverySuccess'));
      const {
        data: { session },
      } = await supabase.auth.getSession();
      setTimeout(() => {
        if (session?.user) {
          resolveAuthSession(session);
        } else {
          showAuthScreen('login');
        }
      }, 650);
    } catch (err) {
      showAuthError(t('admin.recoveryFailed', { message: err.message || t('common.genericError') }));
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.innerHTML = `<i data-lucide="key-round" class="w-4 h-4" aria-hidden="true"></i><span>${escapeHTML(t('admin.recoverySubmitBtn'))}</span>`;
        if (window.lucide) window.lucide.createIcons();
      }
    }
  });

  googleSsoBtn?.addEventListener('click', async () => {
    clearAuthNotices();
    const prevLabel = googleSsoLabel?.textContent || t('admin.googleContinue');
    googleSsoBtn.disabled = true;
    if (googleSsoLabel) googleSsoLabel.textContent = t('admin.googleRedirecting');

    try {
      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: getAdminRedirectUrl(),
          queryParams: {
            prompt: 'select_account',
          },
        },
      });
      if (error) throw error;
    } catch (err) {
      showAuthError(err.message || t('admin.googleFailed'));
      googleSsoBtn.disabled = false;
      if (googleSsoLabel) googleSsoLabel.textContent = prevLabel;
    }
  });

  document.getElementById('copy-store-track-url-btn')?.addEventListener('click', async () => {
    const url = getPublicTrackingUrl();
    try {
      await navigator.clipboard.writeText(url);
      const btn = document.getElementById('copy-store-track-url-btn');
      if (btn) {
        btn.textContent = t('common.copied');
        setTimeout(() => {
          btn.textContent = t('common.copy');
        }, 1500);
      }
    } catch (_) {
      alert(t('settings.copyUrlAlert', { url }));
    }
  });

  document.getElementById('copy-store-quote-url-btn')?.addEventListener('click', async () => {
    const url = getPublicQuoteUrl();
    try {
      await navigator.clipboard.writeText(url);
      const btn = document.getElementById('copy-store-quote-url-btn');
      if (btn) {
        btn.textContent = t('common.copied');
        setTimeout(() => {
          btn.textContent = t('common.copy');
        }, 1500);
      }
    } catch (_) {
      alert(t('settings.copyUrlAlert', { url }));
    }
  });

  loginForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAuthNotices();
    const email = document.getElementById('login-email').value.trim();
    const password = document.getElementById('login-password').value;
    const submitBtn = document.getElementById('login-submit-btn');

    submitBtn.disabled = true;
    submitBtn.innerHTML = `<span>${escapeHTML(t('admin.loginVerifying'))}</span>`;

    try {
      const { error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) {
        if (/email not confirmed/i.test(error.message || '')) {
          showVerifyEmailPanel(email);
          return;
        }
        throw error;
      }
    } catch (err) {
      showAuthError(err.message || t('admin.loginFailed'));
    } finally {
      submitBtn.disabled = false;
      submitBtn.innerHTML = `<i data-lucide="log-in" class="w-4 h-4" aria-hidden="true"></i><span>${escapeHTML(t('admin.loginSubmitBtn'))}</span>`;
      if (window.lucide) window.lucide.createIcons();
    }
  });

  signupForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAuthNotices();
    if (!getPendingInviteToken()) {
      showAuthError(t('admin.signupInviteOnly'));
      setAuthMode('login');
      return;
    }
    const email = document.getElementById('signup-email')?.value.trim() || '';
    const password = document.getElementById('signup-password')?.value || '';
    const confirmPassword = document.getElementById('signup-password-confirm')?.value || '';
    const submitBtn = document.getElementById('signup-submit-btn');

    if (!email) return showAuthError(t('admin.signupEmailRequired'));
    if (password.length < 8) return showAuthError(t('admin.signupPasswordMin'));
    if (password !== confirmPassword) return showAuthError(t('admin.signupPasswordMismatch'));

    submitBtn.disabled = true;
    submitBtn.innerHTML = `<span>${escapeHTML(t('admin.signupSubmitting'))}</span>`;

    try {
      const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: {
          emailRedirectTo: getAdminRedirectUrl(),
        },
      });
      if (error) throw error;
      if (data?.session && data?.user?.email_confirmed_at) {
        await resolveAuthSession(data.session);
        return;
      }
      signupForm.reset();
      showVerifyEmailPanel(email);
    } catch (err) {
      showAuthError(err.message || t('admin.signupFailed'));
    } finally {
      submitBtn.disabled = false;
      submitBtn.innerHTML = `<i data-lucide="user-plus" class="w-4 h-4" aria-hidden="true"></i><span>${escapeHTML(t('admin.signupSubmitBtn'))}</span>`;
      if (window.lucide) window.lucide.createIcons();
    }
  });

  document.getElementById('resend-verify-email-btn')?.addEventListener('click', async (event) => {
    const btn = event.currentTarget;
    const targetEmail = pendingVerifyEmail || document.getElementById('login-email')?.value.trim() || '';
    if (!targetEmail) {
      showAuthError(t('admin.verifyResendMissing'));
      return;
    }
    btn.disabled = true;
    try {
      const { error } = await supabase.auth.resend({
        type: 'signup',
        email: targetEmail,
        options: {
          emailRedirectTo: getAdminRedirectUrl(),
        },
      });
      if (error) throw error;
      showAuthInfo(t('admin.verifyResendSuccess', { email: targetEmail }));
    } catch (err) {
      showAuthError(err.message || t('admin.verifyResendFailed'));
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('store-ticket-prefix-input')?.addEventListener('input', (event) => {
    event.target.value = event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  });

  document.getElementById('onboarding-logout-btn')?.addEventListener('click', async () => {
    await supabase.auth.signOut();
    resetTenantState();
    showAuthScreen('login');
  });

  openStoreSettingsBtn?.addEventListener('click', openStoreSettings);
  document.getElementById('close-store-settings-btn')?.addEventListener('click', closeStoreSettings);
  document.getElementById('cancel-store-settings-btn')?.addEventListener('click', closeStoreSettings);
  document.getElementById('store-settings-modal')?.addEventListener('click', (event) => {
    if (event.target.id === 'store-settings-modal') closeStoreSettings();
  });

  document.getElementById('store-logo-input')?.addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await imageFileToDataUrl(file);
      document.getElementById('store-settings-modal').dataset.pendingLogo = dataUrl;
      renderStoreLogoPreview(dataUrl);
    } catch (error) {
      alert(error.message || t('settings.logoReadFailed'));
      event.target.value = '';
    }
  });

  document.getElementById('remove-store-logo-btn')?.addEventListener('click', () => {
    document.getElementById('store-settings-modal').dataset.pendingLogo = '';
    renderStoreLogoPreview('');
  });

  document.querySelectorAll('#store-settings-tabs [data-settings-tab]').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      setStoreSettingsTab(tabBtn.getAttribute('data-settings-tab'));
    });
  });

  document.getElementById('store-settings-tabs')?.addEventListener('keydown', (event) => {
    const tabs = Array.from(document.querySelectorAll('#store-settings-tabs [role="tab"]'));
    const idx = tabs.indexOf(document.activeElement);
    if (idx < 0 || !tabs.length) return;
    let nextIdx = -1;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = tabs.length - 1;
    if (nextIdx >= 0) {
      event.preventDefault();
      const target = tabs[nextIdx];
      target.focus();
      setStoreSettingsTab(target.getAttribute('data-settings-tab'));
    }
  });

  const copyEmbedSnippetWithFeedback = async (textareaId, buttonEl, defaultKey) => {
    const textarea = document.getElementById(textareaId);
    const val = textarea?.value || '';
    if (!val || !buttonEl) return;
    let copied = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(val);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied && textarea) {
      try {
        textarea.focus();
        textarea.select();
        copied = Boolean(document.execCommand && document.execCommand('copy'));
      } catch {
        copied = false;
      }
    }
    if (copied) {
      buttonEl.textContent = t('common.copied');
      clearTimeout(buttonEl._copyResetTimer);
      buttonEl._copyResetTimer = setTimeout(() => {
        buttonEl.textContent = t(defaultKey);
      }, 2000);
    } else if (textarea) {
      textarea.focus();
      textarea.select();
    }
  };

  [
    'store-embed-enabled-input',
    'store-embed-allow-all-input',
    'store-embed-domains-input',
    'store-embed-mode-input',
    'store-embed-theme-input',
    'store-embed-locale-input',
    'embed-snippet-brand-input',
    'embed-snippet-warranty-input',
    'embed-include-resize-toggle',
  ].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    const evt = el.tagName === 'TEXTAREA' || el.type === 'text' ? 'input' : 'change';
    el.addEventListener(evt, () => updateEmbedSettingsLiveUi({ refreshPreview: false }));
  });

  document.getElementById('refresh-embed-preview-btn')?.addEventListener('click', refreshEmbedLivePreview);

  document.getElementById('copy-embed-iframe-btn')?.addEventListener('click', (event) => {
    copyEmbedSnippetWithFeedback(
      'embed-iframe-snippet-output',
      event.currentTarget,
      'settings.embedCopyIframeBtn'
    );
  });

  document.getElementById('copy-embed-resize-btn')?.addEventListener('click', (event) => {
    copyEmbedSnippetWithFeedback(
      'embed-resize-snippet-output',
      event.currentTarget,
      'settings.embedCopyResizeBtn'
    );
  });

  document.getElementById('store-settings-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const modal = document.getElementById('store-settings-modal');
    const ticketPrefix = (document.getElementById('store-ticket-prefix-input')?.value || '').trim().toUpperCase();
    const parsedDomains = parseEmbedAllowedDomainsText(
      document.getElementById('store-embed-domains-input')?.value || ''
    );
    if (!parsedDomains.ok) {
      setStoreSettingsTab('embed');
      updateEmbedSettingsLiveUi({ refreshPreview: false });
      document.getElementById('store-embed-domains-input')?.focus();
      alert(t(parsedDomains.errorKey, { value: parsedDomains.invalidValue }));
      return;
    }
    let websiteSettings = {};
    try {
      websiteSettings = {
        ...(adminCms ? adminCms.collectWebsiteSettingsValues() : {}),
        ...(adminShop ? adminShop.collectShopPaymentSettingsValues() : {}),
      };
    } catch (webErr) {
      setStoreSettingsTab('website');
      alert(webErr.message || t('common.genericError'));
      return;
    }
    const settings = {
      NAME: document.getElementById('store-name-input').value.trim(),
      ADDRESS: document.getElementById('store-address-input').value.trim(),
      ADMIN_PHONE: normalizePhone(document.getElementById('store-phone-input').value),
      NOTIFICATION_EMAIL: normalizeOptionalEmail(document.getElementById('store-notification-email-input')?.value || ''),
      TAGLINE: document.getElementById('store-tagline-input').value.trim(),
      OPENING_HOURS: document.getElementById('store-hours-input').value.trim(),
      LOCALE: document.getElementById('store-locale-input')?.value === 'en' ? 'en' : 'id',
      CURRENCY: (document.getElementById('store-currency-input')?.value || 'IDR').trim().toUpperCase(),
      TIMEZONE: (document.getElementById('store-timezone-input')?.value || 'Asia/Jakarta').trim(),
      TICKET_PREFIX: ticketPrefix,
      DAILY_CAPACITY_MINUTES:
        Number(document.getElementById('daily-capacity-hours').value || 0) * 60 +
        Number(document.getElementById('daily-capacity-minutes').value || 0),
      LOGO: Object.prototype.hasOwnProperty.call(modal.dataset, 'pendingLogo')
        ? modal.dataset.pendingLogo
        : workshopSettings.LOGO,
      EMBED_ENABLED: Boolean(document.getElementById('store-embed-enabled-input')?.checked),
      EMBED_ALLOW_ALL_HTTPS: Boolean(document.getElementById('store-embed-allow-all-input')?.checked),
      EMBED_ALLOWED_DOMAINS: parsedDomains.domains,
      EMBED_DEFAULT_MODE: document.getElementById('store-embed-mode-input')?.value || 'both',
      EMBED_DEFAULT_THEME: document.getElementById('store-embed-theme-input')?.value || 'auto',
      EMBED_DEFAULT_LOCALE: document.getElementById('store-embed-locale-input')?.value || '',
      ...websiteSettings,
    };
    if (!settings.NAME) {
      alert(t('settings.nameRequired'));
      return;
    }
    if (settings.NOTIFICATION_EMAIL && !isValidEmailFormat(settings.NOTIFICATION_EMAIL)) {
      alert(t('settings.notificationEmailInvalid'));
      document.getElementById('store-notification-email-input')?.focus();
      return;
    }
    if (!/^[A-Z0-9]{2,8}$/.test(settings.TICKET_PREFIX)) {
      alert(t('settings.prefixInvalid'));
      document.getElementById('store-ticket-prefix-input')?.focus();
      return;
    }
    const capacityHours = Number(document.getElementById('daily-capacity-hours').value || 0);
    const capacityMins = Number(document.getElementById('daily-capacity-minutes').value || 0);
    if (
      !Number.isInteger(capacityHours) ||
      capacityHours < 0 ||
      capacityHours > 240 ||
      !Number.isInteger(capacityMins) ||
      capacityMins < 0 ||
      capacityMins > 59 ||
      !Number.isInteger(settings.DAILY_CAPACITY_MINUTES) ||
      settings.DAILY_CAPACITY_MINUTES <= 0 ||
      settings.DAILY_CAPACITY_MINUTES > 240 * 60
    ) {
      alert(t('settings.capacityInvalid'));
      return;
    }
    try {
      const tenantId = getActiveTenantId();
      if (!tenantId) throw new Error(t('common.noActiveTenant'));
      const prevLocale = workshopSettings.LOCALE;
      await persistStoreSettings(tenantId, settings);
      if (settings.LOCALE !== prevLocale) {
        try {
          await supabase.rpc('sync_tenant_starter_locale', {
            p_tenant_id: tenantId,
            p_locale: settings.LOCALE,
          });
        } catch (syncErr) {
          console.warn('Gagal menyinkronkan bahasa template awal:', syncErr);
        }
      }
      workshopSettings = await fetchStoreSettings(tenantId);
      if (activeTenant) {
        activeTenant = {
          ...activeTenant,
          name: workshopSettings.NAME,
          address: workshopSettings.ADDRESS,
          admin_phone: workshopSettings.ADMIN_PHONE,
          notification_email: workshopSettings.NOTIFICATION_EMAIL || null,
          tagline: workshopSettings.TAGLINE,
          opening_hours: workshopSettings.OPENING_HOURS,
          logo_data_url: workshopSettings.LOGO || null,
          daily_capacity_minutes: workshopSettings.DAILY_CAPACITY_MINUTES,
          locale: workshopSettings.LOCALE,
          currency: workshopSettings.CURRENCY,
          timezone: workshopSettings.TIMEZONE,
          ticket_prefix: workshopSettings.TICKET_PREFIX,
          embed_enabled: workshopSettings.EMBED_ENABLED,
          embed_allow_all_https: workshopSettings.EMBED_ALLOW_ALL_HTTPS,
          embed_allowed_domains: workshopSettings.EMBED_ALLOWED_DOMAINS,
          embed_default_mode: workshopSettings.EMBED_DEFAULT_MODE,
          embed_default_theme: workshopSettings.EMBED_DEFAULT_THEME,
          embed_default_locale: workshopSettings.EMBED_DEFAULT_LOCALE || null,
          hero_banner_url: workshopSettings.HERO_BANNER_URL || null,
          instagram_url: workshopSettings.INSTAGRAM_URL || null,
          tiktok_url: workshopSettings.TIKTOK_URL || null,
          maps_url: workshopSettings.MAPS_URL || null,
          google_review_url: workshopSettings.GOOGLE_REVIEW_URL || null,
          maps_embed_url: workshopSettings.MAPS_EMBED_URL || null,
          google_rating: workshopSettings.GOOGLE_RATING || null,
          google_review_count: workshopSettings.GOOGLE_REVIEW_COUNT || null,
          google_reviews: workshopSettings.GOOGLE_REVIEWS || [],
        };
      }
      setLocale(workshopSettings.LOCALE);
      setCurrency(workshopSettings.CURRENCY);
      setTimezone(workshopSettings.TIMEZONE);
      if (settings.LOCALE !== prevLocale) {
        await Promise.all([
          fetchMeasurementTemplates(),
          loadWorkstationCatalog(),
        ]);
      }
      applyStoreSettings();
      applyWorkspaceLocalization();
      delete modal.dataset.pendingLogo;
      closeStoreSettings();
      alert(t('settings.savedSuccess'));
    } catch (error) {
      alert(t('settings.saveFailed', { message: error.message || t('settings.saveFailedHint') }));
    }
  });

  document.getElementById('add-service-btn')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const nameInput = document.getElementById('service-name-input');
    const categoryInput = document.getElementById('service-category-input');
    const hoursInput = document.getElementById('service-hours-input');
    const minutesInput = document.getElementById('service-minutes-input');
    const basePriceInput = document.getElementById('service-base-price-input');
    const hours = Number(hoursInput.value || 0);
    const minutes = Number(minutesInput.value || 0);
    const total = hours * 60 + minutes;
    const name = nameInput.value.trim();
    const category = categoryInput?.value === 'custom' ? 'custom' : 'reparasi';
    const rawBasePrice = basePriceInput?.value ?? '';
    const basePrice = rawBasePrice === '' ? 0 : Math.max(0, roundCurrencyAmount(Number(rawBasePrice)));
    if (!name) {
      alert(t('services.nameRequired'));
      nameInput.focus();
      return;
    }
    if (!Number.isInteger(hours) || hours < 0 || !Number.isInteger(minutes) || minutes < 0 || minutes > 59 || total <= 0) {
      alert(t('services.durationInvalid'));
      return;
    }
    button.disabled = true;
    button.textContent = t('common.saving');
    try {
      const tenantId = getActiveTenantId();
      if (!tenantId) throw new Error(t('common.noActiveTenant'));
      await createService(tenantId, name, total, category, basePrice);
      nameInput.value = '';
      if (categoryInput) categoryInput.value = 'reparasi';
      hoursInput.value = '1';
      minutesInput.value = '';
      if (basePriceInput) basePriceInput.value = '';
      await renderServicesList();
      await loadWorkloadServices();
      renderWorkloadCalendar();
    } catch (error) {
      console.error('Gagal menambah layanan:', error);
      alert(t('services.addFailed', { message: error.message || t('services.addFailedHint') }));
    } finally {
      button.disabled = false;
      button.textContent = t('services.addBtn');
    }
  });

  document.getElementById('close-service-edit-btn')?.addEventListener('click', closeServiceEditModal);
  document.getElementById('cancel-service-edit-btn')?.addEventListener('click', closeServiceEditModal);
  document.getElementById('service-edit-modal')?.addEventListener('click', (event) => {
    if (event.target.id === 'service-edit-modal') closeServiceEditModal();
  });
  document.getElementById('service-edit-form')?.addEventListener('submit', handleServiceEditSubmit);

  document.getElementById('services-list')?.addEventListener('click', async (event) => {
    const tenantId = getActiveTenantId();
    if (!tenantId) return;
    const editButton = event.target.closest('[data-edit-service]');
    const disableButton = event.target.closest('[data-disable-service]');
    const activateButton = event.target.closest('[data-activate-service]');
    if (editButton) {
      const id = editButton.dataset.editService;
      const current = (await fetchServices(tenantId)).find((item) => item.id === id);
      if (current) openServiceEditModal(current);
    }
    if (disableButton && confirm(t('services.disableConfirm'))) {
      try {
        await deactivateService(tenantId, disableButton.dataset.disableService);
        await renderServicesList();
        await loadWorkloadServices();
        renderWorkloadCalendar();
      } catch (error) {
        alert(t('services.disableFailed', { message: error.message }));
      }
    }
    if (activateButton) {
      try {
        await activateService(tenantId, activateButton.dataset.activateService);
        await renderServicesList();
        await loadWorkloadServices();
        renderWorkloadCalendar();
      } catch (error) {
        alert(t('services.activateFailed', { message: error.message }));
      }
    }
  });

  logoutBtn?.addEventListener('click', async () => {
    await supabase.auth.signOut();
    resetTenantState();
    showAuthScreen('login');
  });

  bindWorkloadCalendarEvents();

  adminSearchInput?.addEventListener(
    'input',
    debounce((e) => {
      searchQuery = e.target.value.trim().toLowerCase();
      renderOrdersList();
    }, 250)
  );

  document.getElementById('order-type-filter')?.addEventListener('change', (event) => {
    orderTypeFilter = event.target.value || 'all';
    renderOrdersList();
  });
  document.getElementById('order-status-filter')?.addEventListener('change', (event) => {
    orderStatusFilter = event.target.value || 'all';
    renderOrdersList();
  });
  document.getElementById('clear-order-filters')?.addEventListener('click', resetOrderFilters);
  refreshOrdersBtn?.addEventListener('click', () => renderOrdersList());
  bindStage5Events();

  document.getElementById('bottom-nav-customers')?.addEventListener('click', () => showAppPage('customers'));
  document.getElementById('bottom-nav-orders')?.addEventListener('click', () => showAppPage('orders'));
  document.getElementById('customers-search-input')?.addEventListener('input', debounce(renderCustomersList, 200));
  document.getElementById('open-add-customer-from-list-btn')?.addEventListener('click', openCustomerCreateForm);
  document.getElementById('close-customer-form-btn')?.addEventListener('click', closeCustomerCreateForm);
  document.getElementById('cancel-customer-form-btn')?.addEventListener('click', closeCustomerCreateForm);
  document.getElementById('customer-form-modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'customer-form-modal') closeCustomerCreateForm();
  });
  document.getElementById('customer-create-form')?.addEventListener('submit', handleCustomerCreateSubmit);
  customersList?.addEventListener('click', handleCustomerListAction);
  document.getElementById('close-customer-detail-btn')?.addEventListener('click', closeCustomerDetailModal);
  document.getElementById('customer-detail-modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'customer-detail-modal') closeCustomerDetailModal();
  });
  document.getElementById('customer-detail-content')?.addEventListener('click', handleCustomerDetailAction);
  document.getElementById('customer-detail-content')?.addEventListener('change', handleMeasurementFormChange);
  document.getElementById('customer-detail-content')?.addEventListener('submit', handleCustomerEditSubmit);
  document.getElementById('measurement-templates-list')?.addEventListener('click', handleMeasurementTemplateAction);
  document.getElementById('add-measurement-template-btn')?.addEventListener('click', addMeasurementTemplate);

  restoreDraftBtn?.addEventListener('click', () => {
    const draft = loadOrderDraft(getActiveTenantId());
    if (draft && draft.data) {
      openOrderModal(null, draft.data);
      draftBanner?.classList.add('hidden');
    }
  });
  discardDraftBtn?.addEventListener('click', () => {
    clearOrderDraft(getActiveTenantId());
    draftBanner?.classList.add('hidden');
  });

  openNewOrderBtn?.addEventListener('click', () => {
    openOrderModal(null, { estimated_done_date: workloadSelectedDate });
  });
  closeOrderModalBtn?.addEventListener('click', closeOrderModal);
  cancelOrderModalBtn?.addEventListener('click', closeOrderModal);
  orderStepPrevBtn?.addEventListener('click', () => goToOrderFormStep(currentOrderFormStep - 1));
  orderStepNextBtn?.addEventListener('click', () => goToOrderFormStep(currentOrderFormStep + 1));
  orderFormStepper?.addEventListener('click', (e) => {
    const tabBtn = e.target.closest('[data-order-step-tab]');
    if (!tabBtn) return;
    const targetStep = Number(tabBtn.dataset.orderStepTab);
    if (targetStep >= 1 && targetStep <= 3) goToOrderFormStep(targetStep);
  });
  orderFormModal?.addEventListener('click', (e) => {
    if (e.target === orderFormModal) closeOrderModal();
  });

  addItemRowBtn?.addEventListener('click', () => {
    appendItemRow();
    recalculateFormTotals();
    triggerAutoSaveDraft();
  });

  formPaidAmountInput?.addEventListener('input', () => {
    recalculateFormTotals();
    triggerAutoSaveDraft();
  });

  orderCrudForm?.addEventListener('input', () => {
    setOrderStepError('');
    triggerAutoSaveDraft();
  });
  orderCrudForm?.addEventListener('keydown', (e) => {
    if (
      e.key === 'Enter' &&
      currentOrderFormStep < 3 &&
      e.target?.tagName === 'INPUT' &&
      e.target.type !== 'submit' &&
      e.target.type !== 'button'
    ) {
      e.preventDefault();
      goToOrderFormStep(currentOrderFormStep + 1);
    }
  });
  orderCrudForm?.addEventListener('change', (event) => {
    if (event.target.name === 'order_type') {
      syncMailInFormVisibility();
      triggerAutoSaveDraft();
    }
  });

  bindQuoteRequestsEvents();

  const customerPhoneInput = document.getElementById('form-customer-phone');
  customerPhoneInput?.addEventListener(
    'input',
    debounce(() => {
      checkCustomerPhoneInForm();
    }, 450)
  );
  customerPhoneInput?.addEventListener('blur', checkCustomerPhoneInForm);
  orderCrudForm?.addEventListener('submit', handleSaveOrderSubmit);

  closePaymentModalBtn?.addEventListener('click', closePaymentModal);
  paymentModal?.addEventListener('click', (e) => {
    if (e.target === paymentModal) closePaymentModal();
  });
  payFullQuickBtn?.addEventListener('click', () => {
    const total = Number(payFullQuickBtn.dataset.totalAmount || 0);
    document.getElementById('pay-new-paid-input').value = total;
  });
  paymentForm?.addEventListener('submit', handlePaymentSubmit);

  document.getElementById('close-shipment-modal-btn')?.addEventListener('click', closeOutboundShipmentModal);
  document.getElementById('cancel-shipment-modal-btn')?.addEventListener('click', closeOutboundShipmentModal);
  document.getElementById('outbound-shipment-modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'outbound-shipment-modal') closeOutboundShipmentModal();
  });
  document.getElementById('outbound-shipment-form')?.addEventListener('submit', handleOutboundShipmentSubmit);

  document.getElementById('close-qr-tag-modal-btn')?.addEventListener('click', closeQrTagModal);
  document.getElementById('cancel-qr-tag-modal-btn')?.addEventListener('click', closeQrTagModal);
  document.getElementById('qr-tag-modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'qr-tag-modal') closeQrTagModal();
  });
  document.querySelectorAll('[data-qr-format]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const format = btn.getAttribute('data-qr-format') || '58mm';
      setQrTagFormat(format);
      if (currentQrTagOrder) renderQrTagSheet(currentQrTagOrder);
    });
  });
  document.getElementById('print-qr-tag-btn')?.addEventListener('click', () => {
    if (!currentQrTagOrder) return;
    document.body.classList.add('mt-printing-qr-tag');
    window.print();
  });
  document.getElementById('qr-tag-download-png-btn')?.addEventListener('click', handleQrTagDownloadPng);
  document.getElementById('qr-tag-share-wa-btn')?.addEventListener('click', handleQrTagShareWa);
  window.addEventListener('afterprint', () => {
    document.body.classList.remove('mt-printing-qr-tag');
  });

  closeReceiptModalBtn?.addEventListener('click', closeReceiptModal);
  receiptModal?.addEventListener('click', (e) => {
    if (e.target === receiptModal) closeReceiptModal();
  });
  printReceiptBtn?.addEventListener('click', () => {
    document.body.classList.remove('mt-printing-qr-tag');
    window.print();
  });
  copyReceiptWaBtn?.addEventListener('click', handleSendReceiptViaWA);
  closeWaToastBtn?.addEventListener('click', () => waReadyToast?.classList.add('hidden'));
  waToastSendLink?.addEventListener('click', () => {
    waReadyToast?.classList.add('hidden');
  });
}

async function fetchCustomers() {
  const tenantId = getActiveTenantId();
  if (!customersList || !tenantId) return;
  customersList.innerHTML = `<p class="py-5 text-center text-sm mt-muted" role="status">${escapeHTML(t('customers.loading'))}</p>`;
  const { data, error } = await supabase
    .from('customers')
    .select('id, name, phone, email, created_at, updated_at')
    .eq('tenant_id', tenantId)
    .order('name', { ascending: true });
  if (error) {
    customersList.innerHTML = `<div role="alert" class="py-4 text-sm mt-danger-text flex items-center justify-between gap-2">
      <span>${escapeHTML(t('customers.loadFailed', { message: error.message }))}</span>
      <button type="button" data-retry-customers class="mt-btn mt-btn-secondary text-xs">${escapeHTML(t('common.reload'))}</button>
    </div>`;
    customersList.querySelector('[data-retry-customers]')?.addEventListener('click', fetchCustomers);
    return;
  }
  customerRecords = data || [];
  renderCustomersList();
}

function renderCustomersList() {
  if (!customersList) return;
  const rawQuery = (document.getElementById('customers-search-input')?.value || '').trim();
  const query = rawQuery.toLowerCase();
  const phoneCtx = buildPhoneSearchContext(rawQuery);
  const filtered = query
    ? customerRecords.filter((customer) => {
        const textMatches = `${customer.name} ${customer.phone} ${customer.email || ''}`
          .toLowerCase()
          .includes(query);
        const phoneMatches = matchesPhoneSearch(customer.phone, phoneCtx);
        return textMatches || phoneMatches;
      })
    : customerRecords;
  const count = document.getElementById('customers-count');
  if (count) count.textContent = t('customers.count', { count: customerRecords.length });
  if (!filtered.length) {
    customersList.innerHTML = query
      ? `<p class="py-6 text-center text-sm mt-muted">${escapeHTML(t('customers.emptySearch'))}</p>`
      : `<p class="py-6 text-center text-sm mt-muted">${escapeHTML(t('customers.emptyList'))}</p>`;
    return;
  }
  customersList.innerHTML = filtered
    .map(
      (customer) => `
    <div class="py-3 flex items-center gap-2 border-b last:border-0 min-w-0" style="border-color: var(--mt-border);">
      <div class="min-w-0 flex-1 text-left">
        <span class="block mt-customer-name truncate">${escapeHTML(customer.name)}</span>
        <span class="block text-xs mt-muted font-mono-code truncate">${escapeHTML(customer.phone)}</span>
        ${customer.email ? `<span class="block text-xs mt-muted font-mono-code truncate">${escapeHTML(customer.email)}</span>` : ''}
      </div>
      <div class="flex items-center gap-2 shrink-0">
        <button type="button" data-customer-edit="${customer.id}" class="mt-btn-icon mt-btn-secondary" title="${escapeHTML(t('customers.editTitle'))}" aria-label="${escapeHTML(t('customers.editAria', { name: customer.name }))}">
          <i data-lucide="pencil" class="w-4 h-4" aria-hidden="true"></i>
        </button>
        <button type="button" data-customer-order="${customer.id}" class="mt-btn-icon mt-btn-primary" title="${escapeHTML(t('customers.addOrderTitle'))}" aria-label="${escapeHTML(t('customers.addOrderAria', { name: customer.name }))}">
          <i data-lucide="plus" class="w-5 h-5" aria-hidden="true"></i>
        </button>
      </div>
    </div>`
    )
    .join('');
  if (window.lucide) window.lucide.createIcons();
}

async function handleCustomerListAction(event) {
  const editButton = event.target.closest('[data-customer-edit]');
  const orderButton = event.target.closest('[data-customer-order]');
  const id = editButton?.dataset.customerEdit || orderButton?.dataset.customerOrder;
  if (!id) return;
  const customer = customerRecords.find((item) => item.id === id);
  if (!customer) return;
  if (orderButton) {
    showAppPage('orders');
    openOrderModal(null, {
      customer_name: customer.name,
      customer_phone: customer.phone,
      customer_email: customer.email || '',
    });
    return;
  }
  if (editButton) openCustomerEdit(customer);
}

function openCustomerCreateForm() {
  const modal = document.getElementById('customer-form-modal');
  const form = document.getElementById('customer-create-form');
  rememberTrigger();
  form?.reset();
  modal?.classList.remove('hidden');
  document.getElementById('new-customer-name')?.focus();
  if (window.lucide) window.lucide.createIcons();
}

function closeCustomerCreateForm() {
  document.getElementById('customer-form-modal')?.classList.add('hidden');
  restoreTriggerFocus();
}

async function handleCustomerCreateSubmit(event) {
  event.preventDefault();
  const submit = document.getElementById('save-customer-btn');
  const name = document.getElementById('new-customer-name')?.value.trim() || '';
  const phone = normalizePhone(document.getElementById('new-customer-phone')?.value || '');
  const email = normalizeOptionalEmail(document.getElementById('new-customer-email')?.value || '');

  if (!name) return alert(t('customers.nameRequired'));
  if (!phone || phone.length < 10) return alert(t('customers.phoneInvalid'));
  if (email && !isValidEmailFormat(email)) {
    alert(t('customers.emailInvalid'));
    document.getElementById('new-customer-email')?.focus();
    return;
  }

  submit.disabled = true;
  submit.textContent = t('common.saving');
  try {
    const existing = await findCustomerByPhone(phone);
    if (existing) {
      throw new Error(t('customers.duplicatePhone', { name: existing.name }));
    }

    const tenantId = getActiveTenantId();
    if (!tenantId) throw new Error(t('common.noActiveTenant'));

    const { data, error } = await supabase
      .from('customers')
      .insert({ tenant_id: tenantId, name, phone, email: email || null })
      .select('id, name, phone, email, created_at, updated_at')
      .single();
    if (error) throw error;

    if (data) {
      customerRecords = [...customerRecords.filter((item) => item.id !== data.id), data].sort((a, b) =>
        a.name.localeCompare(b.name, getLocale())
      );
    }
    closeCustomerCreateForm();
    await fetchCustomers();
    alert(t('customers.createdSuccess'));
  } catch (error) {
    alert(t('customers.createFailed', { message: error.message || t('common.genericError') }));
  } finally {
    submit.disabled = false;
    submit.textContent = t('customers.saveBtn');
  }
}

let activeCustomerDetail = null;
let activeMeasurementTemplates = [];
let activeMeasurementTemplateFields = [];
let customerMeasurementRecords = [];

async function fetchMeasurementTemplates() {
  const tenantId = getActiveTenantId();
  if (!tenantId) return [];
  const { data: templates, error: templateError } = await supabase
    .from('measurement_templates')
    .select('id, garment_type, description, is_active, created_at')
    .eq('tenant_id', tenantId)
    .order('garment_type', { ascending: true });
  if (templateError) throw templateError;
  const { data: fields, error: fieldError } = await supabase
    .from('measurement_template_fields')
    .select('id, template_id, field_key, field_label, unit, is_required, sort_order, is_active')
    .eq('tenant_id', tenantId)
    .order('sort_order', { ascending: true });
  if (fieldError) throw fieldError;
  activeMeasurementTemplates = templates || [];
  activeMeasurementTemplateFields = fields || [];
  return activeMeasurementTemplates;
}

async function fetchCustomerMeasurements(customerId) {
  const tenantId = getActiveTenantId();
  if (!tenantId) return [];
  const { data, error } = await supabase
    .from('customer_measurements')
    .select('*')
    .eq('tenant_id', tenantId)
    .eq('customer_id', customerId)
    .order('created_at', { ascending: false });
  if (error) throw error;
  customerMeasurementRecords = data || [];
  return customerMeasurementRecords;
}

function openCustomerEdit(customer = activeCustomerDetail) {
  if (!customer) return;
  const modal = document.getElementById('customer-detail-modal');
  if (modal?.classList.contains('hidden')) rememberTrigger();
  activeCustomerDetail = customer;
  const content = document.getElementById('customer-detail-content');
  const heading = document.getElementById('customer-detail-title');
  if (heading) heading.textContent = t('customers.editHeading');
  content.innerHTML = `
    <form id="customer-edit-form" class="space-y-4">
      <div>
        <label for="edit-customer-name" class="block text-xs font-semibold mt-text mb-1">${escapeHTML(t('customers.nameLabelOpt'))}</label>
        <input id="edit-customer-name" type="text" required maxlength="120" value="${escapeHTML(customer.name)}" class="mt-input" />
      </div>
      <div>
        <label for="edit-customer-phone" class="block text-xs font-semibold mt-text mb-1">${escapeHTML(t('customers.phoneLabelWa'))}</label>
        <input id="edit-customer-phone" type="tel" inputmode="tel" required value="${escapeHTML(customer.phone)}" class="mt-input font-mono-code" />
      </div>
      <div>
        <label for="edit-customer-email" class="block text-xs font-semibold mt-text mb-1">${escapeHTML(t('customers.emailLabel'))}</label>
        <input id="edit-customer-email" type="email" maxlength="254" autocomplete="email" placeholder="${escapeHTML(t('customers.emailPlaceholder'))}" value="${escapeHTML(customer.email || '')}" class="mt-input" />
        <p class="mt-1 text-xs mt-muted">${escapeHTML(t('customers.emailHint'))}</p>
      </div>
      <div class="grid grid-cols-1 gap-3 pt-1">
        <button type="button" data-customer-detail-view="measurements" class="mt-card-muted min-h-16 p-3 text-left flex items-center gap-3 hover:border-[var(--mt-accent)]">
          <span class="w-10 h-10 rounded-lg mt-card flex items-center justify-center shrink-0" aria-hidden="true">
            <i data-lucide="ruler" class="w-5 h-5 mt-text"></i>
          </span>
          <span>
            <strong class="block text-sm mt-text">${escapeHTML(t('customers.measurementsBtnTitle'))}</strong>
            <small class="text-xs mt-muted">${escapeHTML(t('customers.measurementsBtnDesc'))}</small>
          </span>
          <i data-lucide="chevron-right" class="w-4 h-4 ml-auto mt-muted" aria-hidden="true"></i>
        </button>
        <button type="button" data-customer-detail-view="orders" class="mt-card-muted min-h-16 p-3 text-left flex items-center gap-3 hover:border-[var(--mt-accent)]">
          <span class="w-10 h-10 rounded-lg mt-card flex items-center justify-center shrink-0" aria-hidden="true">
            <i data-lucide="clipboard-list" class="w-5 h-5 mt-text"></i>
          </span>
          <span>
            <strong class="block text-sm mt-text">${escapeHTML(t('customers.ordersBtnTitle'))}</strong>
            <small class="text-xs mt-muted">${escapeHTML(t('customers.ordersBtnDesc'))}</small>
          </span>
          <i data-lucide="chevron-right" class="w-4 h-4 ml-auto mt-muted" aria-hidden="true"></i>
        </button>
      </div>
      <div class="flex gap-2 pt-2">
        <button type="button" data-customer-detail-close class="mt-btn mt-btn-secondary flex-1">${escapeHTML(t('common.close'))}</button>
        <button type="submit" class="mt-btn mt-btn-primary flex-1">${escapeHTML(t('common.saveChanges'))}</button>
      </div>
    </form>`;
  modal?.classList.remove('hidden');
  document.getElementById('edit-customer-name')?.focus();
  if (window.lucide) window.lucide.createIcons();
}

async function handleCustomerEditSubmit(event) {
  if (event.target.id !== 'customer-edit-form') return;
  event.preventDefault();
  const name = document.getElementById('edit-customer-name')?.value.trim() || '';
  const phone = normalizePhone(document.getElementById('edit-customer-phone')?.value || '');
  const email = normalizeOptionalEmail(document.getElementById('edit-customer-email')?.value || '');
  if (!name) return alert(t('customers.nameRequired'));
  if (!phone || phone.length < 10) return alert(t('customers.phoneInvalidWa'));
  if (email && !isValidEmailFormat(email)) {
    alert(t('customers.emailInvalid'));
    document.getElementById('edit-customer-email')?.focus();
    return;
  }
  const duplicate = customerRecords.find((item) => item.id !== activeCustomerDetail.id && item.phone === phone);
  if (duplicate) return alert(t('customers.duplicatePhoneShort', { name: duplicate.name }));
  const submit = event.target.querySelector('button[type="submit"]');
  if (submit) {
    submit.disabled = true;
    submit.textContent = t('common.saving');
  }
  const tenantId = getActiveTenantId();
  if (!tenantId) return alert(t('common.noActiveTenant'));
  const { data, error } = await supabase
    .from('customers')
    .update({ name, phone, email: email || null, updated_at: new Date().toISOString() })
    .eq('id', activeCustomerDetail.id)
    .eq('tenant_id', tenantId)
    .select('id, name, phone, email, created_at, updated_at')
    .single();
  if (error) {
    if (submit) {
      submit.disabled = false;
      submit.textContent = t('common.saveChanges');
    }
    return alert(t('customers.updateFailed', { message: error.message }));
  }
  activeCustomerDetail = data;
  await fetchCustomers();
  openCustomerEdit(data);
  alert(t('customers.updatedSuccess'));
}

async function handleCustomerDetailAction(event) {
  const viewButton = event.target.closest('[data-customer-detail-view]');
  const backButton = event.target.closest('[data-customer-detail-back]');
  const addButton = event.target.closest('[data-add-customer-measurement]');
  const editButton = event.target.closest('[data-edit-customer-measurement]');
  const deleteButton = event.target.closest('[data-delete-customer-measurement]');
  const closeButton = event.target.closest('[data-customer-detail-close]');
  if (closeButton) return closeCustomerDetailModal();
  if (backButton) {
    if (pendingMeasurementOrderRow) return closeCustomerDetailModal();
    return openCustomerEdit(activeCustomerDetail);
  }
  if (viewButton?.dataset.customerDetailView === 'measurements') return renderCustomerMeasurements();
  if (viewButton?.dataset.customerDetailView === 'orders') return renderCustomerOrderHistory();
  if (addButton) return openCustomerMeasurementForm();
  if (editButton) {
    const record = customerMeasurementRecords.find((item) => item.id === editButton.dataset.editCustomerMeasurement);
    if (record) return openCustomerMeasurementForm(record);
  }
  if (deleteButton) {
    const tenantId = getActiveTenantId();
    if (!tenantId) return;
    const id = deleteButton.dataset.deleteCustomerMeasurement;
    if (!confirm(t('measure.deleteConfirm'))) return;
    const { error } = await supabase
      .from('customer_measurements')
      .delete()
      .eq('id', id)
      .eq('customer_id', activeCustomerDetail.id)
      .eq('tenant_id', tenantId);
    if (error) return alert(t('measure.deleteFailed', { message: error.message }));
    await renderCustomerMeasurements();
  }
  const orderButton = event.target.closest('[data-customer-open-order]');
  if (orderButton) {
    const order = allOrders.find((item) => item.id === orderButton.dataset.customerOpenOrder);
    if (order) {
      closeCustomerDetailModal();
      showAppPage('orders');
      openOrderModal(order);
    }
  }
}

async function renderCustomerMeasurements() {
  const content = document.getElementById('customer-detail-content');
  const modalHeading = document.getElementById('customer-detail-title');
  if (modalHeading) modalHeading.textContent = t('measure.listTitle');
  content.innerHTML = `<p class="py-6 text-center text-sm mt-muted" role="status">${escapeHTML(t('measure.loadingList'))}</p>`;
  try {
    await Promise.all([fetchCustomerMeasurements(activeCustomerDetail.id), fetchMeasurementTemplates()]);
    content.innerHTML = `
      <div class="flex items-center justify-between gap-2">
        <div>
          <h3 class="font-bold mt-text">${escapeHTML(t('measure.listTitle'))}</h3>
          <p class="text-xs mt-muted">${escapeHTML(activeCustomerDetail.name)}</p>
        </div>
        <button type="button" data-customer-detail-back class="mt-btn mt-btn-secondary text-xs">${escapeHTML(t('common.back'))}</button>
      </div>
      <button type="button" data-add-customer-measurement class="mt-btn mt-btn-primary w-full">
        <i data-lucide="plus" class="w-4 h-4" aria-hidden="true"></i>
        <span>${escapeHTML(t('measure.addBtn'))}</span>
      </button>
      <div class="space-y-2.5">
        ${
          customerMeasurementRecords.length
            ? customerMeasurementRecords
                .map((record) => {
                  const values = Object.entries(record.measurement_data || {})
                    .slice(0, 6)
                    .map(([key, value]) => {
                      const field = (record.template_snapshot || []).find((item) => item.field_key === key);
                      const displayUnit = getMeasurementDisplayUnit();
                      const storedUnit = field?.unit || 'cm';
                      const displayValue = convertMeasurementValue(value, storedUnit, displayUnit);
                      return `<span class="inline-block text-xs mt-text mt-card-muted px-2 py-1 mr-1 mb-1 font-mono-code">${escapeHTML(field?.field_label || key)}: ${escapeHTML(String(Number(displayValue.toFixed(2))))} ${displayUnit === 'inch' ? 'in' : 'cm'}</span>`;
                    })
                    .join('');
                  const fabricLabel = getDenimFabricLabel(record.denim_fabric_type);
                  const passportDetails = [
                    record.shrinkage_notes
                      ? `<p class="text-xs mt-muted"><strong class="mt-text">${escapeHTML(t('passport.cardShrinkage'))}:</strong> ${escapeHTML(record.shrinkage_notes)}</p>`
                      : '',
                    record.hem_taper_preference
                      ? `<p class="text-xs mt-muted"><strong class="mt-text">${escapeHTML(t('passport.cardHemTaper'))}:</strong> ${escapeHTML(record.hem_taper_preference)}</p>`
                      : '',
                    record.fit_notes
                      ? `<p class="text-xs mt-muted"><strong class="mt-text">${escapeHTML(t('passport.cardFitNotes'))}:</strong> ${escapeHTML(record.fit_notes)}</p>`
                      : '',
                  ]
                    .filter(Boolean)
                    .join('');
                  return `<article class="mt-card p-3.5 space-y-2">
                    <div class="flex items-start justify-between gap-2">
                      <div class="min-w-0">
                        <div class="flex items-center gap-1.5 flex-wrap">
                          <p class="text-sm font-bold mt-text">${escapeHTML(record.garment_type)}${record.model ? ` · ${escapeHTML(record.model)}` : ''}</p>
                          ${fabricLabel ? `<span class="mt-badge mt-badge-mail_in">${escapeHTML(fabricLabel)}</span>` : ''}
                        </div>
                        <p class="text-xs mt-muted mt-0.5">${escapeHTML(record.description || t('measure.noDesc'))}</p>
                      </div>
                      <div class="flex gap-1.5 shrink-0">
                        <button type="button" data-edit-customer-measurement="${record.id}" class="mt-btn-icon mt-btn-secondary" aria-label="${escapeHTML(t('measure.editAria', { type: record.garment_type }))}">
                          <i data-lucide="pencil" class="w-4 h-4" aria-hidden="true"></i>
                        </button>
                        <button type="button" data-delete-customer-measurement="${record.id}" class="mt-btn-icon mt-btn-danger-ghost" aria-label="${escapeHTML(t('measure.deleteAria', { type: record.garment_type }))}">
                          <i data-lucide="trash-2" class="w-4 h-4" aria-hidden="true"></i>
                        </button>
                      </div>
                    </div>
                    <div>${values || `<span class="text-xs mt-muted">${escapeHTML(t('measure.noValues'))}</span>`}</div>
                    ${passportDetails ? `<div class="pt-2 mt-seam-t space-y-1">${passportDetails}</div>` : ''}
                  </article>`;
                })
                .join('')
            : `<p class="py-6 text-center text-sm mt-muted mt-card-muted">${escapeHTML(t('measure.emptyList'))}</p>`
        }
      </div>`;
    if (window.lucide) window.lucide.createIcons();
  } catch (error) {
    content.innerHTML = `<p class="text-sm mt-danger-text">${escapeHTML(t('measure.loadFailed', { message: error.message || '' }))}</p><button type="button" data-customer-detail-back class="mt-btn mt-btn-secondary mt-3 text-xs">${escapeHTML(t('common.back'))}</button>`;
  }
}

function renderCustomerOrderHistory() {
  const modalHeading = document.getElementById('customer-detail-title');
  if (modalHeading) modalHeading.textContent = t('customers.ordersBtnTitle');
  const content = document.getElementById('customer-detail-content');
  const transactions = allOrders
    .filter((order) => order.customer_id === activeCustomerDetail.id || normalizePhone(order.customer_phone) === activeCustomerDetail.phone)
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  content.innerHTML = `
    <div class="flex items-center justify-between gap-2">
      <div>
        <h3 class="font-bold mt-text">${escapeHTML(t('customers.ordersBtnTitle'))}</h3>
        <p class="text-xs mt-muted">${escapeHTML(t('customers.transactionsCount', { count: transactions.length }))}</p>
      </div>
      <button type="button" data-customer-detail-back class="mt-btn mt-btn-secondary text-xs">${escapeHTML(t('common.back'))}</button>
    </div>
    ${
      transactions.length
        ? `<div class="space-y-2">${transactions
            .map((order) => {
              const meta = getStatusMeta(order.status, null, order.order_type);
              return `<button type="button" data-customer-open-order="${order.id}" class="w-full text-left mt-card p-3.5 hover:border-[var(--mt-accent)]">
                <div class="flex items-center justify-between gap-2">
                  <span class="font-mono-code text-sm font-bold mt-text">${escapeHTML(order.ticket_code)}</span>
                  <span class="${meta.badgeClass}">${escapeHTML(meta.label)}</span>
                </div>
                <div class="flex items-center justify-between gap-2 mt-1.5">
                  <span class="text-xs mt-muted">${escapeHTML(formatDateID(order.created_at))}</span>
                  <span class="text-sm font-mono-code font-semibold mt-text">${escapeHTML(formatCurrency(order.total_amount))}</span>
                </div>
              </button>`;
            })
            .join('')}</div>`
        : `<p class="text-xs mt-muted py-6 text-center mt-card-muted">${escapeHTML(t('customers.noOrderHistory'))}</p>`
    }`;
}

function getActiveTemplateFields(templateId) {
  return activeMeasurementTemplateFields
    .filter((field) => field.template_id === templateId && field.is_active)
    .sort((a, b) => a.sort_order - b.sort_order);
}

function getMeasurementDisplayUnit() {
  return localStorage.getItem('mendtrack-measurement-unit') === 'inch' ? 'inch' : 'cm';
}

function convertMeasurementValue(value, fromUnit, toUnit) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '';
  const from = String(fromUnit || 'cm').toLowerCase();
  const to = String(toUnit || 'cm').toLowerCase();
  if (from === to) return number;
  if (from === 'cm' && to === 'inch') return number / 2.54;
  if ((from === 'inch' || from === 'in' || from === 'inches') && to === 'cm') return number * 2.54;
  return number;
}

function renderMeasurementFields(fields, values = {}) {
  if (!fields.length) {
    return `<p class="text-xs mt-muted mt-card-muted p-3">${escapeHTML(t('measure.noFieldsInTemplate'))}</p>`;
  }
  const displayUnit = getMeasurementDisplayUnit();
  return fields
    .map((field, idx) => {
      const storedValue = values[field.field_key];
      const displayValue =
        storedValue === undefined || storedValue === null || storedValue === ''
          ? ''
          : Number(convertMeasurementValue(storedValue, field.unit || 'cm', displayUnit).toFixed(2));
      const inputId = `measure-field-${idx}-${escapeHTML(field.field_key)}`;
      return `<div>
        <label for="${inputId}" class="block text-xs font-semibold mt-text mb-1">${escapeHTML(field.field_label)}</label>
        <div class="flex items-center gap-2">
          <input id="${inputId}" type="number" inputmode="decimal" step="0.1" data-measurement-value="${escapeHTML(field.field_key)}" data-storage-unit="${escapeHTML(field.unit || 'cm')}" value="${displayValue}" class="mt-input font-mono-code" />
          <span class="text-xs mt-muted min-w-8 font-mono-code">${displayUnit === 'inch' ? 'in' : 'cm'}</span>
        </div>
      </div>`;
    })
    .join('');
}

async function openCustomerMeasurementForm(record = null) {
  const content = document.getElementById('customer-detail-content');
  try {
    await fetchMeasurementTemplates();
    const activeTemplates = activeMeasurementTemplates.filter((item) => item.is_active);
    const initialTemplate =
      activeTemplates.find((item) => item.id === record?.template_id) ||
      activeTemplates.find((item) => item.garment_type === record?.garment_type) ||
      activeTemplates[0];
    if (!initialTemplate) {
      throw new Error(t('measure.noTemplateError'));
    }
    const snapshotFields = record?.template_snapshot?.length ? record.template_snapshot : null;
    const fields = snapshotFields || getActiveTemplateFields(initialTemplate.id);
    content.innerHTML = `
      <div class="flex items-center justify-between gap-2">
        <div>
          <h3 class="font-bold mt-text">${escapeHTML(record ? t('measure.editTitle') : t('measure.addBtn'))}</h3>
          <p class="text-xs mt-muted">${escapeHTML(activeCustomerDetail.name)}</p>
        </div>
        <button type="button" data-customer-detail-back class="mt-btn mt-btn-secondary text-xs">${escapeHTML(t('common.cancel'))}</button>
      </div>
      <form id="customer-measurement-form" class="space-y-3" data-edit-id="${record?.id || ''}">
        <div>
          <label for="measurement-garment-type" class="block text-xs font-semibold mt-text mb-1">${escapeHTML(t('measure.garmentTypeLabel'))}</label>
          <select id="measurement-garment-type" required class="mt-select">
            ${activeTemplates
              .map((item) => `<option value="${item.id}" ${item.id === initialTemplate.id ? 'selected' : ''}>${escapeHTML(item.garment_type)}</option>`)
              .join('')}
          </select>
        </div>
        <div>
          <label for="measurement-model" class="block text-xs font-semibold mt-text mb-1">${escapeHTML(t('measure.modelLabel'))}</label>
          <input id="measurement-model" type="text" maxlength="100" value="${escapeHTML(record?.model || '')}" placeholder="${escapeHTML(t('measure.modelPlaceholder'))}" class="mt-input" />
        </div>
        <div>
          <label for="measurement-description" class="block text-xs font-semibold mt-text mb-1">${escapeHTML(t('measure.descLabel'))}</label>
          <input id="measurement-description" type="text" maxlength="160" value="${escapeHTML(record?.description || '')}" placeholder="${escapeHTML(t('measure.descPlaceholder'))}" class="mt-input" />
        </div>
        <div class="pt-3 mt-seam-t">
          <h4 class="text-sm font-bold mt-text mb-3">${escapeHTML(t('measure.dataHeading'))}</h4>
          <div id="measurement-fields-grid" class="grid grid-cols-1 sm:grid-cols-2 gap-3">${renderMeasurementFields(fields, record?.measurement_data || {})}</div>
        </div>
        <div class="pt-3 mt-seam-t space-y-3">
          <div>
            <h4 class="text-sm font-bold mt-text">${escapeHTML(t('passport.sectionHeading'))}</h4>
            <p class="text-xs mt-muted mt-0.5">${escapeHTML(t('passport.sectionDesc'))}</p>
          </div>
          <div>
            <label for="measurement-fit-notes" class="block text-xs font-semibold mt-text mb-1">${escapeHTML(t('passport.fitNotesLabel'))}</label>
            <textarea id="measurement-fit-notes" rows="2" maxlength="300" placeholder="${escapeHTML(t('passport.fitNotesPlaceholder'))}" class="mt-textarea">${escapeHTML(record?.fit_notes || '')}</textarea>
          </div>
        </div>
        <p id="measurement-form-error" class="hidden text-xs mt-danger-text"></p>
        <div class="flex gap-2">
          <button type="button" data-customer-detail-back class="mt-btn mt-btn-secondary flex-1">${escapeHTML(t('common.cancel'))}</button>
          <button type="submit" class="mt-btn mt-btn-primary flex-1">${escapeHTML(t('measure.saveBtn'))}</button>
        </div>
      </form>`;
    const form = document.getElementById('customer-measurement-form');
    form.dataset.snapshot = JSON.stringify(fields);
    form.addEventListener('submit', saveCustomerMeasurement);
  } catch (error) {
    content.innerHTML = `<p class="text-sm mt-danger-text">${escapeHTML(error.message || t('measure.openFormFailed'))}</p><button type="button" data-customer-detail-back class="mt-btn mt-btn-secondary mt-3 text-xs">${escapeHTML(t('common.back'))}</button>`;
  }
}

function handleMeasurementFormChange(event) {
  if (event.target.id !== 'measurement-garment-type') return;
  const template = activeMeasurementTemplates.find((item) => item.id === event.target.value);
  const grid = document.getElementById('measurement-fields-grid');
  const fields = template ? getActiveTemplateFields(template.id) : [];
  if (grid && template) {
    grid.innerHTML = renderMeasurementFields(fields);
    const form = document.getElementById('customer-measurement-form');
    if (form) {
      form.dataset.snapshot = JSON.stringify(
        fields.map((field) => ({
          field_key: field.field_key,
          field_label: field.field_label,
          unit: field.unit,
          is_required: field.is_required,
          sort_order: field.sort_order,
        }))
      );
    }
  }
}

async function saveCustomerMeasurement(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const template = activeMeasurementTemplates.find(
    (item) => item.id === document.getElementById('measurement-garment-type').value
  );
  if (!template) return alert(t('measure.templateNotFound'));
  const fields = JSON.parse(form.dataset.snapshot || '[]');
  const values = {};
  for (const input of form.querySelectorAll('[data-measurement-value]')) {
    const raw = input.value.trim();
    const field = fields.find((item) => item.field_key === input.dataset.measurementValue);
    if (raw !== '') {
      values[input.dataset.measurementValue] = Number(
        convertMeasurementValue(raw, getMeasurementDisplayUnit(), input.dataset.storageUnit || field?.unit || 'cm').toFixed(2)
      );
    }
  }
  const snapshot = fields.map((field) => ({
    field_key: field.field_key,
    field_label: field.field_label,
    unit: field.unit,
    is_required: false,
    sort_order: field.sort_order,
  }));
  const tenantId = getActiveTenantId();
  if (!tenantId) return alert(t('common.noActiveTenant'));
  const payload = {
    tenant_id: tenantId,
    customer_id: activeCustomerDetail.id,
    template_id: template.id,
    garment_type: template.garment_type,
    model: document.getElementById('measurement-model').value.trim() || null,
    description: document.getElementById('measurement-description').value.trim() || null,
    fit_notes: document.getElementById('measurement-fit-notes')?.value.trim() || null,
    measurement_data: values,
    template_snapshot: snapshot,
    updated_at: new Date().toISOString(),
  };
  const editId = form.dataset.editId;
  const result = editId
    ? await supabase
        .from('customer_measurements')
        .update(payload)
        .eq('id', editId)
        .eq('customer_id', activeCustomerDetail.id)
        .eq('tenant_id', tenantId)
        .select('*')
        .single()
    : await supabase.from('customer_measurements').insert(payload).select('*').single();
  if (result.error) return alert(t('measure.saveFailed', { message: result.error.message }));

  if (pendingMeasurementOrderRow) {
    const targetRow = pendingMeasurementOrderRow;
    const savedRecord = result.data;
    const savedCustomer = activeCustomerDetail;
    const phoneKey = normalizePhone(savedCustomer?.phone || '');
    const passports = savedCustomer?.id ? await fetchCustomerPassports(savedCustomer.id) : [];
    updatePassportAutofillBar(passports, phoneKey);
    closeCustomerDetailModal();
    if (savedRecord && targetRow) {
      const applied = applyPassportToItemRow(savedRecord, targetRow);
      const picker = targetRow.querySelector('[data-saved-measurements-picker]');
      const toggleBtn = targetRow.querySelector('[data-toggle-saved-measurements]');
      picker?.classList.add('hidden');
      toggleBtn?.setAttribute('aria-expanded', 'false');
      if (applied) {
        const feedback = targetRow.querySelector('[data-item-meas-feedback]');
        if (feedback) {
          feedback.textContent = t('passport.pickerSelected', { type: savedRecord.garment_type || '-' });
          feedback.classList.remove('hidden');
        }
        targetRow.querySelector('[data-field="measurement_specs"]')?.focus();
      }
    }
    return;
  }

  await renderCustomerMeasurements();
}

const measurementTemplateEditModes = new Set();

async function renderMeasurementTemplateSettings() {
  const container = document.getElementById('measurement-templates-list');
  if (!container) return;
  container.innerHTML = `<p class="text-xs mt-muted" role="status">${escapeHTML(t('templates.loading'))}</p>`;
  try {
    await fetchMeasurementTemplates();
    const unit = getMeasurementDisplayUnit();
    const header = `<div class="flex flex-wrap items-center justify-between gap-3 mb-3">
      <div>
        <p class="text-xs font-semibold mt-text">${escapeHTML(t('templates.unitLabel'))}</p>
        <p class="text-xs mt-muted">${escapeHTML(t('templates.unitDesc'))}</p>
      </div>
      <div class="inline-flex gap-1.5" role="group" aria-label="${escapeHTML(t('templates.unitLabel'))}">
        <button type="button" data-measurement-unit="cm" aria-pressed="${unit === 'cm'}" class="mt-btn text-xs ${unit === 'cm' ? 'mt-btn-primary' : 'mt-btn-secondary'}">CM</button>
        <button type="button" data-measurement-unit="inch" aria-pressed="${unit === 'inch'}" class="mt-btn text-xs ${unit === 'inch' ? 'mt-btn-primary' : 'mt-btn-secondary'}">INCH</button>
      </div>
    </div>`;

    const cards = activeMeasurementTemplates
      .map((template) => {
        const fields = activeMeasurementTemplateFields
          .filter((field) => field.template_id === template.id && field.is_active)
          .sort((a, b) => a.sort_order - b.sort_order);
        const isEditing = measurementTemplateEditModes.has(template.id);
        return `<section class="measurement-template-card mt-card p-3.5 ${template.is_active ? '' : 'opacity-65'}" data-template-card="${template.id}">
          <div class="flex items-center justify-between gap-2 mb-2.5">
            <div class="min-w-0">
              <p class="text-sm font-bold mt-text">${escapeHTML(template.garment_type)}</p>
              <p class="text-xs mt-muted">${escapeHTML(t('templates.fieldCount', { count: fields.length }))}</p>
            </div>
            ${!template.is_active ? `<span class="mt-badge mt-badge-received">${escapeHTML(t('common.inactive'))}</span>` : ''}
          </div>
          <div class="measurement-template-fields space-y-1.5" data-template-fields="${template.id}">
            ${fields
              .map(
                (field, idx) => `<div class="measurement-template-field flex items-center gap-2 min-h-11 rounded-lg px-1.5" data-field-row="${field.id}" data-template-id="${template.id}">
                  ${
                    isEditing
                      ? `<button type="button" data-field-move-up="${field.id}" data-template-id="${template.id}" ${idx === 0 ? 'disabled' : ''} aria-label="${escapeHTML(t('templates.moveUpAria', { label: field.field_label }))}" title="${escapeHTML(t('templates.moveUpTitle'))}" class="mt-btn-icon mt-btn-secondary shrink-0">
                           <i data-lucide="chevron-up" class="w-4 h-4" aria-hidden="true"></i>
                         </button>
                         <button type="button" data-field-move-down="${field.id}" data-template-id="${template.id}" ${idx === fields.length - 1 ? 'disabled' : ''} aria-label="${escapeHTML(t('templates.moveDownAria', { label: field.field_label }))}" title="${escapeHTML(t('templates.moveDownTitle'))}" class="mt-btn-icon mt-btn-secondary shrink-0">
                           <i data-lucide="chevron-down" class="w-4 h-4" aria-hidden="true"></i>
                         </button>
                         <input type="text" maxlength="100" aria-label="${escapeHTML(t('templates.fieldNameAria', { label: field.field_label }))}" data-field-label-input="${field.id}" value="${escapeHTML(field.field_label)}" class="mt-input min-w-0 flex-1" />
                         <button type="button" data-field-delete="${field.id}" title="${escapeHTML(t('templates.deleteFieldTitle'))}" aria-label="${escapeHTML(t('templates.deleteFieldAria', { label: field.field_label }))}" class="mt-btn-icon mt-btn-danger-ghost shrink-0">
                           <i data-lucide="trash-2" class="w-4 h-4" aria-hidden="true"></i>
                         </button>`
                      : `<span class="measurement-drag-handle mt-muted shrink-0 cursor-grab touch-none p-2" data-drag-handle="${field.id}" title="${escapeHTML(t('templates.dragHint'))}" aria-hidden="true">
                           <i data-lucide="grip-vertical" class="w-4 h-4"></i>
                         </span>
                         <span class="flex-1 text-sm mt-text">${escapeHTML(field.field_label)}</span>`
                  }
                </div>`
              )
              .join('')}
            ${fields.length ? '' : `<p class="text-xs mt-muted py-2">${escapeHTML(t('templates.emptyFields'))}</p>`}
          </div>
          <div class="flex items-center justify-end gap-2 mt-seam-t mt-3 pt-3">
            <button type="button" data-template-edit="${template.id}" aria-label="${escapeHTML(isEditing ? t('templates.finishEditAria') : t('templates.startEditAria'))}" class="mt-btn text-xs ${isEditing ? 'mt-btn-success' : 'mt-btn-secondary'}">
              <i data-lucide="${isEditing ? 'check' : 'pencil'}" class="w-4 h-4" aria-hidden="true"></i>
              <span>${escapeHTML(isEditing ? t('common.done') : t('templates.editOrderBtn'))}</span>
            </button>
            <button type="button" data-field-add="${template.id}" aria-label="${escapeHTML(t('templates.addFieldAria', { type: template.garment_type }))}" class="mt-btn mt-btn-primary text-xs">
              <i data-lucide="plus" class="w-4 h-4" aria-hidden="true"></i>
              <span>${escapeHTML(t('templates.addFieldBtn'))}</span>
            </button>
          </div>
        </section>`;
      })
      .join('');

    container.innerHTML = `${header}${cards}`;
    bindMeasurementTemplateReorder(container);
    if (window.lucide) window.lucide.createIcons();
  } catch (error) {
    container.innerHTML = `<p class="text-xs mt-danger-text">${escapeHTML(t('templates.loadFailed', { message: error.message || '' }))}</p>`;
  }
}

function bindMeasurementTemplateReorder(container) {
  if (container.dataset.reorderBound === 'true') return;
  container.dataset.reorderBound = 'true';
  let holdTimer = null;
  let activeRow = null;
  let pointerStartY = 0;
  let dragActivated = false;

  container.addEventListener('pointerdown', (event) => {
    const handle = event.target.closest('[data-drag-handle]');
    if (!handle || event.button !== 0) return;
    activeRow = handle.closest('[data-field-row]');
    if (!activeRow) return;
    pointerStartY = event.clientY;
    dragActivated = false;
    holdTimer = setTimeout(() => {
      dragActivated = true;
      activeRow.classList.add('is-reordering');
      activeRow.style.opacity = '0.6';
      handle.setPointerCapture?.(event.pointerId);
    }, 350);
  });

  container.addEventListener('pointermove', (event) => {
    if (!activeRow) return;
    if (!dragActivated && Math.abs(event.clientY - pointerStartY) > 8) {
      clearTimeout(holdTimer);
      activeRow = null;
      return;
    }
    if (!dragActivated) return;
    const list = activeRow.parentElement;
    const pointTarget = document.elementFromPoint(event.clientX, event.clientY);
    const target = pointTarget?.closest('[data-field-row]');
    if (!target || target === activeRow || target.parentElement !== list) return;
    const rect = target.getBoundingClientRect();
    if (event.clientY < rect.top + rect.height / 2) list.insertBefore(activeRow, target);
    else list.insertBefore(activeRow, target.nextSibling);
  });

  const finishReorder = async () => {
    clearTimeout(holdTimer);
    if (activeRow && dragActivated) {
      const list = activeRow.parentElement;
      const rows = [...list.querySelectorAll('[data-field-row]')];
      activeRow.classList.remove('is-reordering');
      activeRow.style.opacity = '';
      const tenantId = getActiveTenantId();
      if (!tenantId) return;
      const updates = rows.map((row, index) =>
        supabase
          .from('measurement_template_fields')
          .update({ sort_order: index + 1 })
          .eq('id', row.dataset.fieldRow)
          .eq('tenant_id', tenantId)
      );
      const results = await Promise.all(updates);
      const failed = results.find((result) => result.error);
      if (failed) alert(t('templates.reorderFailed', { message: failed.error.message }));
      await renderMeasurementTemplateSettings();
    }
    activeRow = null;
    dragActivated = false;
  };

  container.addEventListener('pointerup', finishReorder);
  container.addEventListener('pointercancel', finishReorder);
  container.addEventListener('change', async (event) => {
    const input = event.target.closest('[data-field-label-input]');
    if (!input) return;
    const tenantId = getActiveTenantId();
    if (!tenantId) return;
    const label = input.value.trim();
    if (!label) return alert(t('templates.fieldNameRequired'));
    const { error } = await supabase
      .from('measurement_template_fields')
      .update({ field_label: label })
      .eq('id', input.dataset.fieldLabelInput)
      .eq('tenant_id', tenantId);
    if (error) return alert(t('templates.fieldUpdateFailed', { message: error.message }));
    await renderMeasurementTemplateSettings();
  });
}

function makeMeasurementFieldKey(label) {
  return label
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 60);
}

async function addMeasurementTemplate() {
  const tenantId = getActiveTenantId();
  if (!tenantId) return alert(t('common.noActiveTenant'));
  const name = prompt(t('templates.promptNewType'));
  if (name === null) return;
  if (!name.trim()) return alert(t('templates.typeNameRequired'));
  const { error } = await supabase
    .from('measurement_templates')
    .insert({ tenant_id: tenantId, garment_type: name.trim(), description: t('templates.typeDefaultDesc', { name: name.trim() }) });
  if (error) return alert(t('templates.typeAddFailed', { message: error.message }));
  await renderMeasurementTemplateSettings();
}

async function moveMeasurementField(templateId, fieldId, direction) {
  const tenantId = getActiveTenantId();
  if (!tenantId) return;
  const fields = getActiveTemplateFields(templateId);
  const idx = fields.findIndex((f) => f.id === fieldId);
  const swapIdx = idx + direction;
  if (idx === -1 || swapIdx < 0 || swapIdx >= fields.length) return;
  const reordered = [...fields];
  [reordered[idx], reordered[swapIdx]] = [reordered[swapIdx], reordered[idx]];
  const results = await Promise.all(
    reordered.map((field, orderIdx) =>
      supabase
        .from('measurement_template_fields')
        .update({ sort_order: orderIdx + 1 })
        .eq('id', field.id)
        .eq('tenant_id', tenantId)
    )
  );
  const failed = results.find((r) => r.error);
  if (failed) alert(t('templates.moveFailed', { message: failed.error.message }));
  await renderMeasurementTemplateSettings();
}

async function handleMeasurementTemplateAction(event) {
  const tenantId = getActiveTenantId();
  const unitButton = event.target.closest('[data-measurement-unit]');
  const editButton = event.target.closest('[data-template-edit]');
  const addField = event.target.closest('[data-field-add]');
  const deleteField = event.target.closest('[data-field-delete]');
  const moveUp = event.target.closest('[data-field-move-up]');
  const moveDown = event.target.closest('[data-field-move-down]');

  if (moveUp) {
    return moveMeasurementField(moveUp.dataset.templateId, moveUp.dataset.fieldMoveUp, -1);
  }
  if (moveDown) {
    return moveMeasurementField(moveDown.dataset.templateId, moveDown.dataset.fieldMoveDown, 1);
  }
  if (unitButton) {
    localStorage.setItem('mendtrack-measurement-unit', unitButton.dataset.measurementUnit);
    await renderMeasurementTemplateSettings();
    return;
  }
  if (editButton) {
    const id = editButton.dataset.templateEdit;
    if (measurementTemplateEditModes.has(id)) measurementTemplateEditModes.delete(id);
    else measurementTemplateEditModes.add(id);
    await renderMeasurementTemplateSettings();
    return;
  }
  if (deleteField) {
    if (!tenantId) return;
    const field = activeMeasurementTemplateFields.find((item) => item.id === deleteField.dataset.fieldDelete);
    if (!field) return;
    if (!confirm(t('templates.deleteFieldConfirm', { label: field.field_label }))) {
      return;
    }
    const { error } = await supabase
      .from('measurement_template_fields')
      .delete()
      .eq('id', field.id)
      .eq('tenant_id', tenantId);
    if (error) return alert(t('templates.deleteFieldFailed', { message: error.message }));
    await renderMeasurementTemplateSettings();
    return;
  }
  if (addField) {
    if (!tenantId) return;
    const template = activeMeasurementTemplates.find((item) => item.id === addField.dataset.fieldAdd);
    if (!template) return;
    const label = prompt(t('templates.promptNewField', { type: template.garment_type }));
    if (label === null) return;
    if (!label.trim()) return alert(t('templates.fieldNameRequired'));
    const key = makeMeasurementFieldKey(label);
    if (!key) return alert(t('templates.fieldNameInvalid'));
    const maxOrder = Math.max(
      0,
      ...activeMeasurementTemplateFields
        .filter((field) => field.template_id === template.id)
        .map((field) => field.sort_order)
    );
    const { error } = await supabase.from('measurement_template_fields').insert({
      tenant_id: tenantId,
      template_id: template.id,
      field_key: key,
      field_label: label.trim(),
      unit: 'cm',
      is_required: false,
      is_active: true,
      sort_order: maxOrder + 1,
    });
    if (error) return alert(t('templates.fieldAddFailed', { message: error.message }));
    await renderMeasurementTemplateSettings();
  }
}

async function fetchOrders() {
  const tenantId = getActiveTenantId();
  if (!ordersListContainer || !tenantId) return;
  ordersListContainer.innerHTML = `
    <div class="mt-card p-8 text-center text-sm mt-muted" role="status">
      ${escapeHTML(t('orders.loading'))}
    </div>
  `;

  try {
    let rows = [];
    if (isStaffRole()) {
      const { data, error } = await supabase.rpc('get_staff_production_orders', {
        p_tenant_id: tenantId,
      });
      if (error) throw error;
      rows = Array.isArray(data) ? data : [];
    } else {
      const { data, error } = await supabase
        .from('orders')
        .select('*, order_items(*, order_item_workstations(*))')
        .eq('tenant_id', tenantId)
        .order('created_at', { ascending: false });
      if (error) throw error;
      rows = (data || []).map((order) => ({
        ...order,
        order_items: (order.order_items || []).map((it) => ({
          ...it,
          order_item_workstations: [...(it.order_item_workstations || [])].sort(
            (a, b) => Number(a.sort_order || 0) - Number(b.sort_order || 0)
          ),
        })),
      }));
    }

    allOrders = rows;
    if (customerRecords.length && isAdminOrOwnerRole()) renderCustomersList();
    updateDashboardMetrics();
    renderWorkloadCalendar();
    renderOrdersList();
    renderArchiveOrders();
    if (activeStaffOrderDetailId) {
      const modal = document.getElementById('staff-order-detail-modal');
      if (modal && !modal.classList.contains('hidden')) {
        const refreshed = allOrders.find((o) => o.id === activeStaffOrderDetailId);
        if (refreshed) openStaffOrderDetailModal(refreshed, { preserveTrigger: true });
      }
    }
  } catch (err) {
    console.error('Fetch orders failed:', err);
    ordersListContainer.innerHTML = `
      <div role="alert" class="mt-notice-error p-5 text-sm flex flex-wrap items-center justify-between gap-3">
        <span>${escapeHTML(t('orders.loadFailed', { message: err.message }))}</span>
        <button type="button" id="retry-fetch-orders-btn" class="mt-btn mt-btn-secondary text-xs">${escapeHTML(t('common.reload'))}</button>
      </div>
    `;
    document.getElementById('retry-fetch-orders-btn')?.addEventListener('click', fetchOrders);
  }
}

function updateDashboardMetrics() {
  const activeOrders = allOrders.filter((o) => o.status !== 'completed');
  const activeCountEl = document.getElementById('metric-active-count');
  const nearestDeadlineEl = document.getElementById('metric-nearest-deadline');
  const nearestTicketEl = document.getElementById('metric-nearest-ticket');
  const unpaidTotalEl = document.getElementById('metric-unpaid-total');

  if (activeCountEl) activeCountEl.textContent = String(activeOrders.length);

  if (unpaidTotalEl && !isStaffRole()) {
    const totalPiutang = allOrders.reduce((acc, o) => {
      return acc + Math.max(0, Number(o.total_amount || 0) - Number(o.paid_amount || 0));
    }, 0);
    unpaidTotalEl.textContent = formatCurrency(totalPiutang);
  }

  const ongoingWithDeadline = activeOrders
    .filter((o) => o.estimated_done_date && !['ready', 'shipped', 'completed'].includes(o.status))
    .sort((a, b) => new Date(a.estimated_done_date) - new Date(b.estimated_done_date));

  if (ongoingWithDeadline.length > 0) {
    const nearest = ongoingWithDeadline[0];
    const dStatus = getDeadlineStatus(nearest.estimated_done_date);
    if (nearestDeadlineEl) {
      nearestDeadlineEl.textContent = formatDateID(nearest.estimated_done_date);
      nearestDeadlineEl.className = `text-xl sm:text-2xl font-extrabold mt-1 ${
        dStatus.isUrgent ? 'mt-danger-text' : 'mt-text'
      }`;
    }
    if (nearestTicketEl) {
      nearestTicketEl.textContent = `${nearest.ticket_code} · ${dStatus.label}`;
    }
  } else {
    if (nearestDeadlineEl) {
      nearestDeadlineEl.textContent = '-';
      nearestDeadlineEl.className = 'text-xl sm:text-2xl font-extrabold mt-text mt-1';
    }
    if (nearestTicketEl) nearestTicketEl.textContent = t('metrics.noUrgentQueue');
  }
}

function getNextOrderStep(order) {
  const isMailIn = order.order_type === 'mail_in';
  const readyLabel = isMailIn ? t('orders.next.mail_in_in_progress') : t('orders.next.in_progress');
  if (isStaffRole()) {
    const staffProductionMap = {
      awaiting_package: { next: 'in_progress', label: t('orders.next.received') },
      received: { next: 'in_progress', label: t('orders.next.received') },
      queued: { next: 'in_progress', label: t('orders.next.received') },
      in_progress: { next: 'ready', label: readyLabel },
      qc: { next: 'ready', label: readyLabel },
    };
    return staffProductionMap[order.status] || null;
  }
  const completeLabel = isMailIn ? t('orders.next.mail_in_ready') : t('orders.next.ready');
  const universalMap = {
    awaiting_package: { next: 'received', label: t('orders.next.awaiting_package') },
    received: { next: 'in_progress', label: t('orders.next.received') },
    queued: { next: 'in_progress', label: t('orders.next.received') },
    in_progress: { next: 'ready', label: readyLabel },
    qc: { next: 'ready', label: readyLabel },
    ready: { next: 'completed', label: completeLabel },
    shipped: { next: 'completed', label: t('orders.next.shipped') },
  };
  return universalMap[order.status] || null;
}

function renderTrackingPill(label, courier, tracking) {
  if (!courier && !tracking) return '';
  const summary = [courier, tracking].filter(Boolean).join(' · ');
  return `
    <span class="mt-tracking-pill">
      <span class="mt-muted font-semibold shrink-0">${escapeHTML(label)}:</span>
      <span class="font-mono-code font-semibold mt-text truncate">${escapeHTML(summary)}</span>
      ${
        tracking
          ? `<button type="button" data-copy-tracking="${escapeHTML(tracking)}" aria-label="${escapeHTML(t('orders.copyTrackingAria', { tracking }))}" title="${escapeHTML(t('common.copy'))}" class="mt-tracking-copy-btn shrink-0">
              <i data-lucide="copy" class="w-3.5 h-3.5" aria-hidden="true"></i>
            </button>`
          : ''
      }
    </span>
  `;
}

function renderOrdersList() {
  if (!ordersListContainer) return;

  const staff = isStaffRole();
  const rawSearchQuery = adminSearchInput?.value.trim() || '';
  const phoneCtx = !staff ? buildPhoneSearchContext(rawSearchQuery) : null;
  const activePool = allOrders.filter((order) => order.status !== 'completed');
  const filtered = activePool.filter((order) => {
    if (workloadDateFilter && order.estimated_done_date !== workloadDateFilter) return false;
    if (orderTypeFilter !== 'all' && (order.order_type || 'walk_in') !== orderTypeFilter) return false;
    if (orderStatusFilter !== 'all') {
      if (orderStatusFilter.startsWith('ws:')) {
        const stationTarget = orderStatusFilter.slice(3);
        const isInProcessStage = order.status === 'in_progress' || order.status === 'qc';
        if (!isInProcessStage) return false;
        const wsStats = getOrderWorkstationStats(order);
        if (stationTarget === '__done_all__') {
          if (wsStats.total === 0 || wsStats.done < wsStats.total) return false;
        } else {
          if (!wsStats.pendingStationNames.includes(stationTarget)) return false;
        }
      } else {
        const targetStatus = orderStatusFilter.startsWith('status:')
          ? orderStatusFilter.slice(7)
          : orderStatusFilter;
        const normalizedOrderStatus =
          order.status === 'awaiting_package' || order.status === 'queued'
            ? 'received'
            : order.status === 'qc'
              ? 'in_progress'
              : order.status;
        if (normalizedOrderStatus !== targetStatus) return false;
      }
    }
    if (searchQuery) {
      const phoneHay = staff ? '' : order.customer_phone || '';
      const hay = `${order.ticket_code} ${order.customer_name} ${phoneHay} ${order.inbound_courier || ''} ${order.inbound_tracking || ''} ${order.outbound_courier || ''} ${order.outbound_tracking || ''}`.toLowerCase();
      const phoneMatches = matchesPhoneSearch(order.customer_phone, phoneCtx);
      if (!hay.includes(searchQuery) && !phoneMatches) return false;
    }
    return true;
  });

  const filterCount = document.getElementById('order-filter-count');
  if (filterCount) filterCount.textContent = t('orders.shownCount', { count: filtered.length });

  if (filtered.length === 0) {
    if (activePool.length === 0) {
      ordersListContainer.innerHTML = `
        <div class="mt-card p-8 text-center space-y-3">
          <p class="font-bold mt-text text-sm">${escapeHTML(t('orders.emptyActiveTitle'))}</p>
          <p class="text-xs mt-muted">${escapeHTML(t('orders.emptyActiveDesc'))}</p>
          ${
            !staff
              ? `<button type="button" data-empty-new-order class="mt-btn mt-btn-primary text-xs">${escapeHTML(t('orders.addFirstBtn'))}</button>`
              : ''
          }
        </div>
      `;
      ordersListContainer.querySelector('[data-empty-new-order]')?.addEventListener('click', () => openOrderModal(null));
    } else {
      ordersListContainer.innerHTML = `
        <div class="mt-card p-8 text-center space-y-3">
          <p class="font-bold mt-text text-sm">${escapeHTML(t('orders.emptyFilterTitle'))}</p>
          <p class="text-xs mt-muted">${escapeHTML(t('orders.emptyFilterDesc'))}</p>
          <button type="button" data-empty-reset-filter class="mt-btn mt-btn-secondary text-xs">${escapeHTML(t('orders.resetFilter'))}</button>
        </div>
      `;
      ordersListContainer.querySelector('[data-empty-reset-filter]')?.addEventListener('click', resetOrderFilters);
    }
    return;
  }

  ordersListContainer.innerHTML = filtered
    .map((order) => {
      const orderType = order.order_type === 'mail_in' ? 'mail_in' : 'walk_in';
      const isMailIn = orderType === 'mail_in';
      const statusMeta = getStatusMeta(order.status, null, orderType);
      const typeMeta = isMailIn ? getOrderTypeMeta(orderType) : null;
      const items = order.order_items || [];
      const paidAmount = Number(order.paid_amount || 0);
      const remaining = staff ? 0 : Math.max(0, Number(order.total_amount || 0) - paidAmount);
      const deadline = getDeadlineStatus(order.estimated_done_date);
      const isDoneStage = ['ready', 'shipped', 'completed'].includes(order.status);
      const nextStep = getNextOrderStep(order);
      const isFocused = focusedOrderId === order.id;
      const wsStats = getOrderWorkstationStats(order);
      const isWsExpanded = expandedWorkstationOrderIds.has(order.id);

      const itemSummary =
        items.length > 0
          ? items
              .map(
                (it) =>
                  `<span class="inline-flex items-center px-2 py-1 rounded text-xs mt-card-muted">${escapeHTML(
                    it.garment_name
                  )} · <strong class="ml-1">${escapeHTML(it.service_type)}</strong></span>`
              )
              .join(' ')
          : `<span class="text-xs mt-muted">${escapeHTML(t('orders.noItems'))}</span>`;

      const trackingPillsHTML = isMailIn
        ? [
            renderTrackingPill(t('orders.inboundLabel'), order.inbound_courier, order.inbound_tracking),
            renderTrackingPill(t('orders.outboundLabel'), order.outbound_courier, order.outbound_tracking),
          ]
            .filter(Boolean)
            .join('')
        : '';

      const paymentSublineHTML =
        remaining > 0 && paidAmount <= 0
          ? `<p class="text-xs font-mono-code font-semibold mt-danger-text">${escapeHTML(t('orders.unpaidPrefix', { amount: formatCurrency(remaining) }))}</p>`
          : remaining > 0
            ? `<p class="text-xs font-mono-code font-semibold mt-accent">${escapeHTML(t('orders.remainingPrefix', { amount: formatCurrency(remaining) }))}</p>`
            : `<p class="text-xs font-semibold mt-success-text">${escapeHTML(t('paymentStatus.paid'))}</p>`;

      const deadlineHTML =
        deadline.isOverdue && !isDoneStage
          ? `<span class="mt-badge mt-badge-overdue font-mono-code shrink-0"><i data-lucide="alert-circle" class="w-3.5 h-3.5" aria-hidden="true"></i><span>${escapeHTML(deadline.label)} · ${escapeHTML(formatDateID(order.estimated_done_date))}</span></span>`
          : `<div class="text-xs shrink-0 font-mono-code ${
              deadline.isUrgent && !isDoneStage ? 'mt-danger-text font-semibold' : 'mt-muted'
            }">${escapeHTML(t('orders.targetPrefix'))}${escapeHTML(formatDateID(order.estimated_done_date))}</div>`;

      return `
        <article data-order-card-id="${order.id}" class="mt-card p-4 sm:p-5 space-y-3.5 ${isFocused ? 'mt-card-focused' : ''}">
          <div class="flex flex-col sm:flex-row sm:items-start justify-between gap-2.5">
            <div class="min-w-0">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="font-mono-code font-bold text-sm sm:text-base mt-text">${escapeHTML(order.ticket_code)}</span>
                ${typeMeta ? `<span class="${typeMeta.badgeClass}">${escapeHTML(typeMeta.label)}</span>` : ''}
                ${renderWarrantyBadgeHTML(order)}
                <span class="${statusMeta.badgeClass}">
                  <span class="${statusMeta.dotClass}" aria-hidden="true"></span>
                  <span>${escapeHTML(statusMeta.label)}</span>
                </span>
              </div>

              <div class="mt-1.5 mt-customer-row text-xs sm:text-sm mt-muted">
                ${
                  staff
                    ? `<button type="button" data-open-staff-detail="${escapeHTML(order.id)}" class="mt-customer-name hover:underline text-left">${escapeHTML(order.customer_name)}</button>`
                    : `<button type="button" data-edit-order="${escapeHTML(order.id)}" class="mt-customer-name hover:underline text-left">${escapeHTML(order.customer_name)}</button>
                       <span aria-hidden="true">·</span>
                       <a href="${buildWhatsAppLink(
                         order.customer_phone,
                         t('orders.waFollowUp', {
                           customer: order.customer_name,
                           ticket: order.ticket_code,
                           store: workshopSettings.NAME,
                         })
                       )}" target="_blank" rel="noopener noreferrer" class="mt-success-text hover:underline font-mono-code text-xs">
                         +${escapeHTML(order.customer_phone)}
                       </a>`
                }
              </div>
              ${trackingPillsHTML ? `<div class="mt-2 flex flex-wrap gap-2">${trackingPillsHTML}</div>` : ''}
            </div>

            ${
              staff
                ? ''
                : `<div class="sm:text-right shrink-0">
                    <p class="font-mono-code font-bold text-sm sm:text-base mt-text">${escapeHTML(formatCurrency(order.total_amount))}</p>
                    ${paymentSublineHTML}
                  </div>`
            }
          </div>

          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-2.5 mt-seam-t">
            <div class="flex flex-wrap gap-1.5">${itemSummary}</div>
            ${deadlineHTML}
          </div>

          ${isWsExpanded ? renderOrderWorkstationsHTML(order) : ''}

          <div class="pt-3 mt-seam-t flex flex-wrap items-center justify-between gap-2 mt-order-card-actions">
            <div class="flex items-center gap-2 flex-wrap mt-order-card-actions-left">
              ${
                nextStep
                  ? `<button type="button" data-quick-next="${order.id}" data-next-status="${nextStep.next}" class="mt-btn mt-btn-primary text-xs mt-order-workflow-btn">
                      <i data-lucide="arrow-right-circle" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
                      <span>${escapeHTML(nextStep.label)}</span>
                    </button>`
                  : ''
              }
              ${
                wsStats.total > 0
                  ? `<button type="button" data-toggle-ws-checklist="${order.id}" aria-expanded="${isWsExpanded ? 'true' : 'false'}" class="mt-btn mt-btn-secondary text-xs mt-order-subtask-btn">
                      <i data-lucide="workflow" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
                      <span>${escapeHTML(t('workstations.toggleChecklistBtn', { done: wsStats.done, total: wsStats.total }))}</span>
                    </button>`
                  : ''
              }
            </div>

            ${
              staff
                ? `<button type="button" data-open-staff-detail="${order.id}" class="mt-btn mt-btn-secondary text-xs ml-auto mt-order-subtask-btn">
                    <i data-lucide="eye" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
                    <span>${escapeHTML(t('staffOrder.viewDetailBtn'))}</span>
                  </button>`
                : `<div class="mt-actions-wrap">
                    <button
                      type="button"
                      data-toggle-actions="${order.id}"
                      aria-haspopup="menu"
                      aria-expanded="false"
                      aria-controls="order-actions-menu-${order.id}"
                      aria-label="${escapeHTML(t('orders.actionsAria', { code: order.ticket_code }))}"
                      class="mt-btn mt-btn-secondary text-xs mt-order-action-btn"
                    >
                      <span class="mt-order-action-label">${escapeHTML(t('orders.actionsBtn'))}</span>
                      <i data-lucide="chevron-down" class="w-4 h-4 mt-order-action-chevron" aria-hidden="true"></i>
                      <i data-lucide="menu" class="w-4 h-4 mt-order-action-menu-icon" aria-hidden="true"></i>
                    </button>
                    <div id="order-actions-menu-${order.id}" role="menu" class="hidden mt-actions-menu">
                      ${
                        remaining > 0
                          ? `<button type="button" role="menuitem" data-open-payment="${order.id}" class="mt-actions-item mt-actions-item-success">
                              <i data-lucide="wallet" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
                              <span>${escapeHTML(t('orders.settlementBtn'))}</span>
                            </button>`
                          : ''
                      }
                      <button type="button" role="menuitem" data-open-qr-tag="${order.id}" class="mt-actions-item">
                        <i data-lucide="qr-code" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
                        <span>${escapeHTML(t('orders.qrTagBtn'))}</span>
                      </button>
                      <button type="button" role="menuitem" data-open-receipt="${order.id}" class="mt-actions-item">
                        <i data-lucide="receipt-text" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
                        <span>${escapeHTML(t('orders.receiptBtn'))}</span>
                      </button>
                      <button type="button" role="menuitem" data-edit-order="${order.id}" class="mt-actions-item">
                        <i data-lucide="pencil" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
                        <span>${escapeHTML(t('common.edit'))}</span>
                      </button>
                      ${
                        canDeleteOrders()
                          ? `<div class="mt-actions-sep" role="separator"></div>
                             <button type="button" role="menuitem" data-delete-order="${order.id}" class="mt-actions-item mt-actions-item-danger">
                               <i data-lucide="trash-2" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
                               <span>${escapeHTML(t('orders.deleteAction'))}</span>
                             </button>`
                          : ''
                      }
                    </div>
                  </div>`
            }
          </div>
        </article>
      `;
    })
    .join('');

  bindCardActionListeners();
  if (window.lucide) window.lucide.createIcons();
}

function bindCardActionListeners() {
  ordersListContainer.querySelectorAll('[data-toggle-actions]').forEach((btn) => {
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      const menuId = btn.getAttribute('aria-controls');
      const menu = menuId ? document.getElementById(menuId) : null;
      if (!menu) return;
      const willOpen = menu.classList.contains('hidden');
      closeAllOrderActionMenus(willOpen ? menuId : null);
      menu.classList.toggle('hidden', !willOpen);
      btn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    });
  });

  ordersListContainer.querySelectorAll('[data-copy-tracking]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tracking = btn.getAttribute('data-copy-tracking') || '';
      if (!tracking) return;
      try {
        await navigator.clipboard.writeText(tracking);
        btn.innerHTML = '<i data-lucide="check" class="w-3.5 h-3.5 mt-success-text" aria-hidden="true"></i>';
        btn.setAttribute('aria-label', t('orders.trackingCopied'));
        if (window.lucide) window.lucide.createIcons();
        setTimeout(() => {
          btn.innerHTML = '<i data-lucide="copy" class="w-3.5 h-3.5" aria-hidden="true"></i>';
          btn.setAttribute('aria-label', t('orders.copyTrackingAria', { tracking }));
          if (window.lucide) window.lucide.createIcons();
        }, 1600);
      } catch (_) {
        alert(tracking);
      }
    });
  });

  ordersListContainer.querySelectorAll('[data-quick-next]').forEach((btn) => {
    btn.addEventListener('click', () => {
      closeAllOrderActionMenus();
      updateOrderStatus(btn.getAttribute('data-quick-next'), btn.getAttribute('data-next-status'));
    });
  });

  ordersListContainer.querySelectorAll('[data-open-payment]').forEach((btn) => {
    btn.addEventListener('click', () => {
      closeAllOrderActionMenus();
      const order = allOrders.find((o) => o.id === btn.getAttribute('data-open-payment'));
      if (order) openPaymentModal(order);
    });
  });

  ordersListContainer.querySelectorAll('[data-open-qr-tag]').forEach((btn) => {
    btn.addEventListener('click', () => {
      closeAllOrderActionMenus();
      const order = allOrders.find((o) => o.id === btn.getAttribute('data-open-qr-tag'));
      if (order) openQrTagModal(order);
    });
  });

  ordersListContainer.querySelectorAll('[data-open-receipt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      closeAllOrderActionMenus();
      const order = allOrders.find((o) => o.id === btn.getAttribute('data-open-receipt'));
      if (order) openReceiptModal(order);
    });
  });

  ordersListContainer.querySelectorAll('[data-open-staff-detail]').forEach((btn) => {
    btn.addEventListener('click', () => {
      closeAllOrderActionMenus();
      const order = allOrders.find((o) => o.id === btn.getAttribute('data-open-staff-detail'));
      if (order) openStaffOrderDetailModal(order);
    });
  });

  ordersListContainer.querySelectorAll('[data-toggle-ws-checklist]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const orderId = btn.getAttribute('data-toggle-ws-checklist');
      if (!orderId) return;
      if (expandedWorkstationOrderIds.has(orderId)) expandedWorkstationOrderIds.delete(orderId);
      else expandedWorkstationOrderIds.add(orderId);
      renderOrdersList();
    });
  });

  ordersListContainer.querySelectorAll('[data-ws-step-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const stepId = btn.getAttribute('data-ws-step-toggle');
      const nextDone = btn.getAttribute('data-next-done') === 'true';
      handleWorkstationStepUpdate(stepId, { is_done: nextDone }, btn);
    });
  });

  ordersListContainer.querySelectorAll('[data-edit-order]').forEach((btn) => {
    btn.addEventListener('click', () => {
      closeAllOrderActionMenus();
      const order = allOrders.find((o) => o.id === btn.getAttribute('data-edit-order'));
      if (order) openOrderModal(order);
    });
  });

  ordersListContainer.querySelectorAll('[data-delete-order]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      closeAllOrderActionMenus();
      const orderId = btn.getAttribute('data-delete-order');
      await handleDeleteOrderWithCleanup(orderId, btn);
    });
  });
}

async function handleDeleteOrderWithCleanup(orderId, triggerBtn = null) {
  if (!canDeleteOrders() || !orderId) return;
  const order = allOrders.find((o) => o.id === orderId);
  if (!order) return;
  const confirmed = confirm(
    t('orders.deleteConfirm', { code: order.ticket_code, customer: order.customer_name })
  );
  if (!confirmed) return;

  if (triggerBtn) triggerBtn.disabled = true;
  try {
    const photoPaths = (order.order_items || [])
      .flatMap((it) => [
        it.before_photo_path,
        it.after_photo_path,
        extractStoragePath(it.before_photo_url),
        extractStoragePath(it.after_photo_url),
      ])
      .filter(Boolean);

    await deleteOrderAndRelatedRecords(orderId);

    if (photoPaths.length > 0) {
      try {
        await supabase.storage.from(SUPABASE_CONFIG.STORAGE_BUCKET).remove(photoPaths);
      } catch (storageErr) {
        console.warn('Foto order gagal dibersihkan dari storage:', storageErr);
      }
    }

    await fetchOrders();
    if (isAdminOrOwnerRole()) {
      await renderCash();
    }
    if (isOwnerRole()) {
      await renderReports();
    }
  } catch (err) {
    alert(t('orders.deleteFailed', { message: err.message || t('common.genericError') }));
  } finally {
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

async function deleteOrderAndRelatedRecords(orderId) {
  if (!canDeleteOrders()) throw new Error(t('rbac.ownerOnly'));
  const tenantId = getActiveTenantId();
  if (!tenantId) throw new Error(t('common.noActiveTenant'));
  const { error: rpcError } = await supabase.rpc('delete_order_cascade', {
    p_tenant_id: tenantId,
    p_order_id: orderId,
  });
  if (!rpcError) return;
  throw rpcError;
}

function extractStoragePath(photoUrl) {
  if (!photoUrl || typeof photoUrl !== 'string') return null;
  const marker = `/storage/v1/object/public/${SUPABASE_CONFIG.STORAGE_BUCKET}/`;
  const idx = photoUrl.indexOf(marker);
  if (idx === -1) return null;
  return decodeURIComponent(photoUrl.slice(idx + marker.length).split('?')[0]);
}

function openOutboundShipmentModal(order) {
  const modal = document.getElementById('outbound-shipment-modal');
  if (!modal || !order) return;
  rememberTrigger();
  document.getElementById('shipment-order-id').value = order.id;
  document.getElementById('shipment-modal-ticket').textContent = `${order.ticket_code} · ${order.customer_name}`;
  document.getElementById('shipment-outbound-courier').value = order.outbound_courier || '';
  document.getElementById('shipment-outbound-tracking').value = order.outbound_tracking || '';

  const remaining = roundCurrencyAmount(
    Math.max(0, Number(order.total_amount || 0) - Number(order.paid_amount || 0))
  );
  const unpaidWarn = document.getElementById('shipment-unpaid-warning');
  if (unpaidWarn) {
    if (remaining > 0) {
      unpaidWarn.textContent = t('shipment.unpaidWarning', { remaining: formatCurrency(remaining) });
      unpaidWarn.classList.remove('hidden');
    } else {
      unpaidWarn.textContent = '';
      unpaidWarn.classList.add('hidden');
    }
  }
  modal.classList.remove('hidden');
  document.getElementById('shipment-outbound-courier')?.focus();
  if (window.lucide) window.lucide.createIcons();
}

async function handleOutboundShipmentSubmit(event) {
  event.preventDefault();
  const orderId = document.getElementById('shipment-order-id')?.value.trim();
  const courier = document.getElementById('shipment-outbound-courier')?.value.trim() || null;
  const tracking = document.getElementById('shipment-outbound-tracking')?.value.trim() || null;
  const submitBtn = document.getElementById('save-shipment-btn');
  if (!orderId) return;

  const targetOrder = allOrders.find((o) => o.id === orderId);
  if (targetOrder) {
    const remaining = roundCurrencyAmount(
      Math.max(0, Number(targetOrder.total_amount || 0) - Number(targetOrder.paid_amount || 0))
    );
    if (remaining > 0) {
      alert(
        t('orders.unpaidCompleteAlert', {
          code: targetOrder.ticket_code,
          remaining: formatCurrency(remaining),
        })
      );
      return;
    }
  }

  if (submitBtn) submitBtn.disabled = true;
  try {
    const tenantId = getActiveTenantId();
    if (!tenantId) throw new Error(t('common.noActiveTenant'));
    const { error } = await supabase
      .from('orders')
      .update({
        status: 'completed',
        outbound_courier: courier,
        outbound_tracking: tracking,
      })
      .eq('id', orderId)
      .eq('tenant_id', tenantId);
    if (error) throw error;
    closeOutboundShipmentModal();
    await fetchOrders();
    const updatedOrder = allOrders.find((o) => o.id === orderId);
    if (updatedOrder) {
      showWhatsAppStatusToast(updatedOrder, 'shipped');
      triggerOrderStatusEmail(updatedOrder, 'order_completed');
    }
  } catch (err) {
    alert(t('shipment.saveFailed', { message: err.message || t('common.genericError') }));
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

function getQrTagFormat() {
  try {
    const saved = localStorage.getItem(QR_TAG_FORMAT_KEY);
    if (['58mm', '80mm', 'a6'].includes(saved)) return saved;
  } catch (_) {}
  return '58mm';
}

function setQrTagFormat(format) {
  const valid = ['58mm', '80mm', 'a6'].includes(format) ? format : '58mm';
  try {
    localStorage.setItem(QR_TAG_FORMAT_KEY, valid);
  } catch (_) {}
  document.querySelectorAll('[data-qr-format]').forEach((btn) => {
    const active = btn.getAttribute('data-qr-format') === valid;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

function renderQrTagSheet(order) {
  const sheet = document.getElementById('qr-tag-sheet');
  if (!sheet || !order) return;
  const format = getQrTagFormat();
  sheet.setAttribute('data-print-format', format);

  const orderType = order.order_type === 'mail_in' ? 'mail_in' : 'walk_in';
  const typeMeta = getOrderTypeMeta(orderType);
  const items = order.order_items || [];
  const visibleItems = items.slice(0, 3);
  const extraCount = Math.max(0, items.length - visibleItems.length);
  const deepLinkUrl = `${window.location.origin}/admin?ticket=${encodeURIComponent(order.ticket_code)}`;
  const qrSvg = renderQrSvg(deepLinkUrl, {
    ariaLabel: `${t('qrTag.modalTitle')} ${order.ticket_code}`,
  });

  const itemsListHTML = visibleItems
    .map(
      (it) =>
        `<li><strong>${escapeHTML(it.garment_name)}</strong> (${escapeHTML(it.service_type)})</li>`
    )
    .join('');

  sheet.innerHTML = `
    <div class="mt-qr-tag-head">
      <div class="min-w-0">
        <p class="mt-qr-tag-store">${escapeHTML(workshopSettings.NAME)}</p>
        <p class="mt-qr-tag-code">${escapeHTML(order.ticket_code)}</p>
      </div>
      <span class="mt-qr-tag-type">${escapeHTML(typeMeta.label)}</span>
    </div>
    <div class="mt-qr-tag-body">
      <div class="mt-qr-tag-meta">
        <p class="mt-qr-tag-customer">${escapeHTML(order.customer_name)}</p>
        ${order.customer_phone ? `<p class="font-mono-code mt-qr-tag-phone">+${escapeHTML(order.customer_phone)}</p>` : ''}
        <p class="mt-qr-tag-due">
          <span class="mt-qr-tag-due-label">${escapeHTML(t('qrTag.targetLabel'))}:</span>
          <strong class="font-mono-code">${escapeHTML(formatDateID(order.estimated_done_date))}</strong>
        </p>
        ${
          itemsListHTML
            ? `<ul class="mt-qr-tag-items">${itemsListHTML}${
                extraCount > 0 ? `<li>${escapeHTML(t('qrTag.moreItems', { count: extraCount }))}</li>` : ''
              }</ul>`
            : ''
        }
      </div>
      <div class="mt-qr-tag-qr-wrap">
        <div class="mt-qr-tag-qr-box">${qrSvg}</div>
        <p class="mt-qr-tag-caption">${escapeHTML(t('qrTag.scanHint'))}</p>
      </div>
    </div>
  `;
}

function setQrTagFeedback(message = '', tone = 'ok') {
  const el = document.getElementById('qr-tag-feedback');
  if (!el) return;
  if (!message) {
    el.textContent = '';
    el.className = 'hidden p-3 text-xs font-medium no-print';
    return;
  }
  const cls =
    tone === 'error' ? 'mt-notice-error' : tone === 'warn' ? 'mt-notice-warn' : 'mt-notice-ok';
  el.textContent = message;
  el.className = `${cls} p-3 text-xs font-medium no-print`;
}

function buildQrTagCardPayload(order) {
  const orderType = order.order_type === 'mail_in' ? 'mail_in' : 'walk_in';
  const typeMeta = getOrderTypeMeta(orderType);
  const items = order.order_items || [];
  const visibleItems = items.slice(0, 3);
  const extraCount = Math.max(0, items.length - visibleItems.length);
  const itemLines = visibleItems.map((it) => `• ${it.garment_name} (${it.service_type})`);
  if (extraCount > 0) {
    itemLines.push(t('qrTag.moreItems', { count: extraCount }));
  }
  const trackingUrl = getPublicTrackingUrl();
  const deepLinkUrl = `${window.location.origin}/admin?ticket=${encodeURIComponent(order.ticket_code)}`;
  return {
    workshopName: workshopSettings.NAME || 'BRKH Denim',
    workshopLogo: workshopSettings.LOGO || '',
    badgeText: t('qrTag.cardBadge'),
    orderTypeLabel: typeMeta.label,
    ticketCode: order.ticket_code || '',
    warrantyBadge: order.is_warranty ? t('warranty.badge') : '',
    customerLabel: t('qrTag.cardCustomerLabel'),
    customerName: order.customer_name || '-',
    targetLabel: t('qrTag.targetLabel'),
    targetDate: formatDateID(order.estimated_done_date),
    itemLines,
    hintText: t('qrTag.cardHint'),
    portalUrl: trackingUrl.replace(/^https?:\/\//, ''),
    trackingUrl,
    qrUrl: deepLinkUrl,
  };
}

async function handleQrTagDownloadPng() {
  if (!currentQrTagOrder) return;
  const btn = document.getElementById('qr-tag-download-png-btn');
  if (btn) btn.disabled = true;
  try {
    const fileName = await downloadQrTagCardPng(buildQrTagCardPayload(currentQrTagOrder));
    setQrTagFeedback(t('qrTag.pngDownloaded', { file: fileName }), 'ok');
  } catch (err) {
    setQrTagFeedback(err.message || t('common.genericError'), 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function handleQrTagShareWa() {
  if (!currentQrTagOrder || isStaffRole()) return;
  const phone = normalizePhone(currentQrTagOrder.customer_phone || '');
  if (!phone) {
    setQrTagFeedback(t('qrTag.phoneMissingWarn'), 'warn');
    return;
  }
  const waBtn = document.getElementById('qr-tag-share-wa-btn');
  if (waBtn) waBtn.disabled = true;

  const p = buildQrTagCardPayload(currentQrTagOrder);
  const msg = t('qrTag.waShareMessage', {
    customer: p.customerName,
    store: p.workshopName,
    ticket: p.ticketCode,
    targetDate: p.targetDate,
    trackingUrl: p.trackingUrl,
  });

  try {
    const { blob, file, fileName } = await renderQrTagCardPngBlob(p);
    const isMobilePointer =
      (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) ||
      /Android|iPhone|iPad/i.test(navigator.userAgent || '');

    if (
      isMobilePointer &&
      file &&
      typeof navigator.share === 'function' &&
      typeof navigator.canShare === 'function' &&
      navigator.canShare({ files: [file] })
    ) {
      try {
        await navigator.share({
          title: `${p.workshopName} ${p.ticketCode}`,
          text: msg,
          files: [file],
        });
        setQrTagFeedback(t('qrTag.waSharedNative'), 'ok');
        return;
      } catch (shareErr) {
        if (shareErr?.name === 'AbortError') return;
      }
    }

    let copiedPng = false;
    if (
      navigator.clipboard &&
      typeof navigator.clipboard.write === 'function' &&
      typeof window.ClipboardItem === 'function'
    ) {
      try {
        await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': blob })]);
        copiedPng = true;
      } catch (_) {
        copiedPng = false;
      }
    }

    if (!copiedPng) {
      await downloadQrTagCardPng(p);
      setQrTagFeedback(t('qrTag.waDownloadedPngHint', { file: fileName }), 'ok');
    } else {
      setQrTagFeedback(t('qrTag.waCopiedPngHint'), 'ok');
    }

    const waUrl = buildWhatsAppLink(phone, msg);
    const opened = window.open(waUrl, '_blank', 'noopener,noreferrer');
    if (!opened) {
      window.location.href = waUrl;
    }
  } catch (_) {
    window.location.href = buildWhatsAppLink(phone, msg);
  } finally {
    if (waBtn) waBtn.disabled = false;
  }
}

function openQrTagModal(order) {
  const modal = document.getElementById('qr-tag-modal');
  if (!modal || !order) return;
  rememberTrigger();
  currentQrTagOrder = order;
  setQrTagFeedback('');
  setQrTagFormat(getQrTagFormat());
  renderQrTagSheet(order);
  const waBtn = document.getElementById('qr-tag-share-wa-btn');
  if (waBtn) {
    waBtn.classList.toggle('hidden', isStaffRole());
  }
  modal.classList.remove('hidden');
  document.getElementById('print-qr-tag-btn')?.focus();
  if (window.lucide) window.lucide.createIcons();
}

async function updateOrderStatus(orderId, newStatus, { skipWorkstationGate = false } = {}) {
  try {
    const targetOrder = allOrders.find((o) => o.id === orderId);
    if (!targetOrder) return;
    const tenantId = getActiveTenantId();
    if (!tenantId) throw new Error(t('common.noActiveTenant'));

    if (!skipWorkstationGate && newStatus === 'ready') {
      const pendingSteps = getOrderPendingWorkstationSteps(targetOrder);
      if (pendingSteps.length > 0) {
        openWorkstationGateModal(targetOrder, pendingSteps);
        return;
      }
    }

    if (isStaffRole()) {
      const { error } = await supabase.rpc('advance_order_production_status', {
        p_tenant_id: tenantId,
        p_order_id: orderId,
        p_next_status: newStatus,
      });
      if (error) throw error;
      if (newStatus === 'ready') {
        // Zero-PII: silent fire-and-forget server-side notification without returning customer email to staff.
        dispatchTransactionalEmail({
          tenant_id: tenantId,
          event_type: 'order_ready',
          order_id: orderId,
        });
      }
      await fetchOrders();
      return;
    }

    if (newStatus === 'completed') {
      const remaining = roundCurrencyAmount(
        Math.max(0, Number(targetOrder.total_amount || 0) - Number(targetOrder.paid_amount || 0))
      );
      if (remaining > 0) {
        alert(
          t('orders.unpaidCompleteAlert', {
            code: targetOrder.ticket_code,
            remaining: formatCurrency(remaining),
          })
        );
        return;
      }
      if (targetOrder.order_type === 'mail_in') {
        openOutboundShipmentModal(targetOrder);
        return;
      }
    }

    const previousStatus = targetOrder.status;
    // Marking an order completed never auto-settles unpaid balance.
    const { error } = await supabase
      .from('orders')
      .update({ status: newStatus })
      .eq('id', orderId)
      .eq('tenant_id', tenantId);
    if (error) throw error;
    await fetchOrders();
    const updatedOrder = allOrders.find((o) => o.id === orderId);
    if (!updatedOrder) return;
    if (updatedOrder.order_type === 'mail_in' && previousStatus === 'awaiting_package' && newStatus === 'received') {
      showWhatsAppStatusToast(updatedOrder, 'mail_in_received');
    } else if (newStatus === 'ready') {
      showWhatsAppStatusToast(updatedOrder, updatedOrder.order_type === 'mail_in' ? 'mail_in_ready' : 'ready');
      triggerOrderStatusEmail(updatedOrder, 'order_ready');
    } else if (newStatus === 'completed') {
      triggerOrderStatusEmail(updatedOrder, 'order_completed');
    }
  } catch (err) {
    alert(t('orders.statusUpdateFailed', { message: err.message }));
  }
}

function resolveOrderRecipientEmail(order) {
  if (!order) return '';
  const direct = normalizeOptionalEmail(order.customer_email);
  if (isValidEmailFormat(direct)) return direct;
  const matched = customerRecords.find(
    (c) => (order.customer_id && c.id === order.customer_id) || (order.customer_phone && c.phone === order.customer_phone)
  );
  const fallback = normalizeOptionalEmail(matched?.email);
  return isValidEmailFormat(fallback) ? fallback : '';
}

function setWaToastEmailStatus(state, email = '') {
  const el = document.getElementById('wa-toast-email-status');
  if (!el) return;
  if (!state) {
    el.className = 'hidden mt-toast-email-status';
    el.textContent = '';
    return;
  }
  if (state === 'sending') {
    el.className = 'mt-toast-email-status';
    el.textContent = t('email.toastSending', { email });
  } else if (state === 'sent') {
    el.className = 'mt-toast-email-status is-sent';
    el.textContent = t('email.toastSent', { email });
  } else if (state === 'skipped') {
    el.className = 'mt-toast-email-status is-skipped';
    el.textContent = t('email.toastSkipped');
  } else {
    el.className = 'mt-toast-email-status is-failed';
    el.textContent = t('email.toastFailed');
  }
}

async function triggerOrderStatusEmail(order, eventType) {
  const tenantId = getActiveTenantId();
  if (!tenantId || !order || isStaffRole()) return;
  const recipientEmail = resolveOrderRecipientEmail(order);
  if (!recipientEmail) {
    setWaToastEmailStatus(null);
    return;
  }
  setWaToastEmailStatus('sending', recipientEmail);
  const res = await dispatchTransactionalEmail({
    tenant_id: tenantId,
    event_type: eventType,
    order_id: order.id,
  });
  if (res?.status === 'sent') {
    setWaToastEmailStatus('sent', res.recipient_email || recipientEmail);
  } else if (res?.status === 'skipped') {
    setWaToastEmailStatus('skipped', recipientEmail);
  } else {
    setWaToastEmailStatus('failed', recipientEmail);
  }
}

function showWhatsAppStatusToast(order, mode = 'ready') {
  if (!waReadyToast || !waToastSendLink) return;
  setWaToastEmailStatus(null);

  const remaining = Math.max(0, Number(order.total_amount) - Number(order.paid_amount));
  const trackingUrl = getPublicTrackingUrl();
  const toastTitleEl = waReadyToast.querySelector('[data-i18n="wa.toastTitle"], #wa-toast-title');

  let title = t('wa.toastTitle');
  let desc = t('wa.toastDesc', { customer: order.customer_name, ticket: order.ticket_code });
  let message = '';

  const reviewUrl =
    workshopSettings.GOOGLE_REVIEW_URL ||
    workshopSettings.MAPS_URL ||
    'https://share.google/qkyIM2FzEHHHE0ifW';
  const reviewLine = reviewUrl ? `${t('wa.reviewInviteLine', { reviewUrl })}\n\n` : '';

  const buildReadyPaymentInfoLine = () => {
    const qrisUrl = String(workshopSettings.SHOP_QRIS_IMAGE_URL || '').trim();
    const banks = Array.isArray(workshopSettings.SHOP_BANK_ACCOUNTS)
      ? workshopSettings.SHOP_BANK_ACCOUNTS.filter((b) => b && (b.bank_name || b.account_number))
      : [];
    const payNote = String(workshopSettings.SHOP_PAYMENT_NOTE || '').trim();
    if (!qrisUrl && !banks.length && !payNote) return '';
    const lines = [];
    if (banks.length) {
      lines.push(t('wa.readyPaymentHeader'));
      banks.forEach((b) => {
        const holder = b.account_holder ? ` (a.n. ${b.account_holder})` : '';
        lines.push(`• ${[b.bank_name, b.account_number].filter(Boolean).join(': ')}${holder}`);
      });
    } else {
      lines.push(t('wa.readyPaymentQrisOnly'));
    }
    if (payNote) {
      lines.push(`${t('wa.readyPaymentNotePrefix')} ${payNote}`);
    }
    return `${lines.join('\n')}\n\n`;
  };
  const paymentInfoLine = buildReadyPaymentInfoLine();

  if (mode === 'mail_in_received') {
    title = t('wa.mailInReceivedTitle');
    desc = t('wa.mailInReceivedDesc', { customer: order.customer_name, ticket: order.ticket_code });
    const inboundVal = [order.inbound_courier, order.inbound_tracking].filter(Boolean).join(' - ');
    const inboundLine = inboundVal ? `${t('wa.mailInLineInbound', { value: inboundVal })}\n` : '';
    message = t('wa.mailInReceivedMessage', {
      customer: order.customer_name,
      store: workshopSettings.NAME,
      ticket: order.ticket_code,
      inboundLine,
      targetDate: formatDateID(order.estimated_done_date),
      trackingUrl,
    });
  } else if (mode === 'mail_in_ready') {
    title = t('wa.mailInReadyTitle');
    desc = t('wa.mailInReadyDesc', { customer: order.customer_name, ticket: order.ticket_code });
    const billingLine =
      remaining > 0
        ? t('wa.mailInReadyBillingUnpaid', { remaining: formatCurrency(remaining) })
        : t('wa.readyBillingPaid');
    message = t('wa.mailInReadyMessage', {
      customer: order.customer_name,
      store: workshopSettings.NAME,
      ticket: order.ticket_code,
      billingLine,
      trackingUrl,
      paymentInfoLine,
      reviewLine,
    });
  } else if (mode === 'shipped') {
    title = t('wa.mailInShippedTitle');
    desc = t('wa.mailInShippedDesc', { customer: order.customer_name, ticket: order.ticket_code });
    const outboundVal = [order.outbound_courier, order.outbound_tracking].filter(Boolean).join(' - ');
    const outboundLine = outboundVal ? `${t('wa.mailInLineOutbound', { value: outboundVal })}\n\n` : '';
    message = t('wa.mailInShippedMessage', {
      customer: order.customer_name,
      store: workshopSettings.NAME,
      ticket: order.ticket_code,
      outboundLine,
      trackingUrl,
    });
  } else if (mode === 'completed') {
    title = t('wa.completedTitle');
    desc = t('wa.completedDesc', { customer: order.customer_name, ticket: order.ticket_code });
    message = t('wa.completedMessage', {
      customer: order.customer_name,
      store: workshopSettings.NAME,
      ticket: order.ticket_code,
      trackingUrl,
    });
  } else {
    const billingLine =
      remaining > 0
        ? t('wa.readyBillingUnpaid', { remaining: formatCurrency(remaining) })
        : t('wa.readyBillingPaid');
    message = t('wa.readyMessage', {
      customer: order.customer_name,
      store: workshopSettings.NAME,
      ticket: order.ticket_code,
      billingLine,
      trackingUrl,
      paymentInfoLine,
      address: workshopSettings.ADDRESS,
      hours: workshopSettings.OPENING_HOURS,
      reviewLine,
    });
  }

  if (toastTitleEl) toastTitleEl.textContent = title;
  waToastDesc.textContent = desc;
  waToastSendLink.href = buildWhatsAppLink(order.customer_phone, message);
  waReadyToast.classList.remove('hidden');
  if (window.lucide) window.lucide.createIcons();
}

function showWhatsAppReadyToast(order) {
  showWhatsAppStatusToast(order, order?.order_type === 'mail_in' ? 'mail_in_ready' : 'ready');
}

let lockedOrderTicketCode = '';

function showEstimatedDateError(message) {
  const input = document.getElementById('form-estimated-date');
  const errEl = document.getElementById('estimated-date-error');
  if (input) {
    input.classList.add('mt-input-error');
    input.setAttribute('aria-invalid', 'true');
  }
  if (errEl) {
    errEl.textContent = message;
    errEl.classList.remove('hidden');
  }
}

function clearEstimatedDateError() {
  const input = document.getElementById('form-estimated-date');
  const errEl = document.getElementById('estimated-date-error');
  if (input) {
    input.classList.remove('mt-input-error');
    input.removeAttribute('aria-invalid');
  }
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }
}

function getSelectedFormOrderType() {
  const checked = orderCrudForm?.querySelector('input[name="order_type"]:checked');
  return checked?.value === 'mail_in' ? 'mail_in' : 'walk_in';
}

function setFormOrderType(orderType = 'walk_in', isEdit = false) {
  const val = orderType === 'mail_in' ? 'mail_in' : 'walk_in';
  const radio = orderCrudForm?.querySelector(`input[name="order_type"][value="${val}"]`);
  if (radio) radio.checked = true;
  syncMailInFormVisibility(isEdit);
}

function syncMailInFormVisibility() {
  const isMailIn = getSelectedFormOrderType() === 'mail_in';
  document.getElementById('mail-in-logistics-fields')?.classList.toggle('hidden', !isMailIn);
}

function formatPassportSpecSummary(passport) {
  if (!passport) return { pairs: [], notesExtra: [] };
  const displayUnit = getMeasurementDisplayUnit();
  const unitSuffix = displayUnit === 'inch' ? 'in' : 'cm';
  const sanitizeVal = (val) => String(val || '').replace(/,/g, ';').trim();
  const pairs = [];

  for (const [key, rawVal] of Object.entries(passport.measurement_data || {})) {
    const field = (passport.template_snapshot || []).find((item) => item.field_key === key);
    const label = sanitizeVal(field?.field_label || key);
    const converted = convertMeasurementValue(rawVal, field?.unit || 'cm', displayUnit);
    if (converted !== '' && Number.isFinite(converted)) {
      pairs.push(`${label}: ${Number(converted.toFixed(2))} ${unitSuffix}`);
    }
  }
  const fabricLabel = getDenimFabricLabel(passport.denim_fabric_type);
  if (fabricLabel) {
    pairs.push(`${t('passport.cardFabric')}: ${sanitizeVal(fabricLabel)}`);
  }
  if (passport.hem_taper_preference) {
    pairs.push(`${t('passport.cardHemTaper')}: ${sanitizeVal(passport.hem_taper_preference)}`);
  }

  const notesExtra = [];
  if (passport.shrinkage_notes) {
    notesExtra.push(`${t('passport.cardShrinkage')}: ${passport.shrinkage_notes.trim()}`);
  }
  if (passport.fit_notes) {
    notesExtra.push(`${t('passport.cardFitNotes')}: ${passport.fit_notes.trim()}`);
  }
  return { pairs, notesExtra };
}

function getSavedMeasurementsButtonText() {
  return matchedCustomerPassports.length > 0
    ? t('passport.useSavedBtnCount', { count: matchedCustomerPassports.length })
    : t('passport.useSavedBtn');
}

function refreshSavedMeasurementControls() {
  if (!formItemsContainer) return;
  const labelText = getSavedMeasurementsButtonText();
  formItemsContainer.querySelectorAll('[data-saved-meas-btn-label]').forEach((el) => {
    el.textContent = labelText;
  });
  formItemsContainer.querySelectorAll('.item-row').forEach((row) => {
    const picker = row.querySelector('[data-saved-measurements-picker]');
    if (picker && !picker.classList.contains('hidden')) {
      renderSavedMeasurementPicker(row);
    }
  });
}

function renderSavedMeasurementPicker(rowEl) {
  const picker = rowEl?.querySelector('[data-saved-measurements-picker]');
  if (!picker) return;
  const phoneVal = normalizePhone(document.getElementById('form-customer-phone')?.value || '');
  const headerHTML = `
    <div class="flex items-center justify-between gap-2 pb-2 mt-seam-b">
      <span class="text-xs font-bold mt-text">${escapeHTML(t('passport.pickerTitle'))}</span>
      <button type="button" data-close-meas-picker class="mt-btn mt-btn-ghost text-xs">
        ${escapeHTML(t('common.close'))}
      </button>
    </div>
  `;

  if (!phoneVal || phoneVal.length < 10) {
    picker.innerHTML = `${headerHTML}<p class="text-xs mt-muted py-1">${escapeHTML(t('passport.pickerNeedPhone'))}</p>`;
    return;
  }

  if (!matchedCustomerPassports.length) {
    picker.innerHTML = `${headerHTML}
      <div class="space-y-2 py-1">
        <p class="text-xs mt-muted">${escapeHTML(t('passport.pickerEmpty'))}</p>
        <button type="button" data-add-saved-measurement class="mt-btn mt-btn-secondary text-xs">
          <i data-lucide="plus" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
          <span>${escapeHTML(t('measure.addBtn'))}</span>
        </button>
      </div>`;
    if (window.lucide) window.lucide.createIcons();
    return;
  }

  const optionsHTML = matchedCustomerPassports
    .map((record) => {
      const fabricLabel = getDenimFabricLabel(record.denim_fabric_type);
      const { pairs } = formatPassportSpecSummary(record);
      const previewText = pairs.length ? pairs.join(' · ') : t('passport.autofillEmpty');
      const dateStr = record.updated_at || record.created_at;
      const dateLabel = dateStr ? formatDateID(String(dateStr).slice(0, 10)) : '';
      return `
        <button type="button" data-pick-passport-id="${escapeHTML(record.id)}" class="mt-saved-meas-option">
          <div class="flex items-center justify-between gap-2 w-full flex-wrap">
            <div class="flex items-center gap-1.5 flex-wrap">
              <strong class="text-xs mt-text">${escapeHTML(record.garment_type || '-')}</strong>
              ${fabricLabel ? `<span class="mt-badge mt-badge-mailin">${escapeHTML(fabricLabel)}</span>` : ''}
            </div>
            ${dateLabel ? `<span class="text-xs font-mono-code mt-muted">${escapeHTML(dateLabel)}</span>` : ''}
          </div>
          <span class="text-xs mt-muted font-mono-code">${escapeHTML(previewText)}</span>
        </button>
      `;
    })
    .join('');

  picker.innerHTML = `${headerHTML}<div class="space-y-2">${optionsHTML}</div>`;
}

function applyPassportToItemRow(passport, rowEl) {
  if (!passport || !rowEl) return false;
  const { pairs, notesExtra } = formatPassportSpecSummary(passport);
  if (!pairs.length && !notesExtra.length) {
    alert(t('passport.autofillEmpty'));
    return false;
  }

  const targetInput = rowEl.querySelector('[data-field="measurement_specs"]');
  if (targetInput && pairs.length) {
    if (targetInput.value.trim() && !confirm(t('passport.autofillConfirmOverwrite'))) {
      return false;
    }
    targetInput.value = pairs.join(', ');
  }

  const notesEl = document.getElementById('form-notes');
  if (notesEl && notesExtra.length) {
    const currentNotes = notesEl.value.trim();
    const toAppend = notesExtra.filter((line) => !currentNotes.includes(line));
    if (toAppend.length) {
      notesEl.value = currentNotes ? `${currentNotes}\n${toAppend.join(' | ')}` : toAppend.join(' | ');
    }
  }

  triggerAutoSaveDraft();
  return true;
}

async function openAddMeasurementFromOrderForm(rowEl) {
  const phoneInput = document.getElementById('form-customer-phone');
  const nameInput = document.getElementById('form-customer-name');
  const normalizedPhone = normalizePhone(phoneInput?.value || '');
  if (!normalizedPhone || normalizedPhone.length < 10) {
    alert(t('passport.addNeedPhone'));
    phoneInput?.focus();
    return;
  }

  const tenantId = getActiveTenantId();
  if (!tenantId) return alert(t('common.noActiveTenant'));

  try {
    let customer = await findCustomerByPhone(normalizedPhone);
    if (!customer) {
      const customerName = nameInput?.value.trim() || '';
      if (!customerName) {
        alert(t('passport.addNeedName'));
        nameInput?.focus();
        return;
      }
      const { data: created, error } = await supabase
        .from('customers')
        .insert({ tenant_id: tenantId, name: customerName, phone: normalizedPhone })
        .select('id, name, phone, created_at, updated_at')
        .single();
      if (error) throw error;
      customer = created;
      if (customer) {
        customerRecords = [...customerRecords.filter((item) => item.id !== customer.id), customer].sort((a, b) =>
          a.name.localeCompare(b.name, getLocale())
        );
        const status = document.getElementById('customer-lookup-status');
        if (status) {
          status.textContent = t('orderForm.lookupFound', { name: customer.name });
          status.className = 'mt-1 text-xs mt-accent font-medium';
        }
      }
    }

    if (!customer) return;
    activeCustomerDetail = customer;
    pendingMeasurementOrderRow = rowEl;
    const modal = document.getElementById('customer-detail-modal');
    if (modal?.classList.contains('hidden')) rememberTrigger();
    const heading = document.getElementById('customer-detail-title');
    if (heading) heading.textContent = t('measure.addBtn');
    modal?.classList.remove('hidden');
    await openCustomerMeasurementForm(null);
    if (window.lucide) window.lucide.createIcons();
  } catch (error) {
    pendingMeasurementOrderRow = null;
    alert(t('measure.openFormFailed') + (error?.message ? `: ${error.message}` : ''));
  }
}

function updatePassportAutofillBar(passportsOrSingle, phoneKey = '') {
  const list = Array.isArray(passportsOrSingle)
    ? passportsOrSingle.filter(Boolean)
    : passportsOrSingle
      ? [passportsOrSingle]
      : [];
  matchedCustomerPassports = list;
  matchedCustomerPhoneKey = phoneKey || '';
  refreshSavedMeasurementControls();
}

async function fetchCustomerPassports(customerId) {
  const tenantId = getActiveTenantId();
  if (!tenantId || !customerId) return [];
  const { data, error } = await supabase
    .from('customer_measurements')
    .select('*')
    .eq('tenant_id', tenantId)
    .eq('customer_id', customerId)
    .order('updated_at', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(30);
  if (error) {
    console.warn('Gagal memuat Denim Fit Passport pelanggan:', error);
    return [];
  }
  return data || [];
}

function isOrderFormWarranty() {
  return document.getElementById('form-is-warranty')?.value === '1';
}

function setOrderFormWarranty(flag) {
  const el = document.getElementById('form-is-warranty');
  if (el) el.value = flag ? '1' : '0';
}

function generateWarrantyTicketCode(sourceTicketCode) {
  const fallbackPrefix = activeTenant?.ticket_prefix || workshopSettings.TICKET_PREFIX;
  const baseCode =
    String(sourceTicketCode || '')
      .trim()
      .toUpperCase()
      .replace(/-WR\d*$/i, '') || generateTicketCode(allOrders.length + 1, fallbackPrefix);
  const existingCodes = new Set(
    allOrders.map((ord) => String(ord.ticket_code || '').trim().toUpperCase()).filter(Boolean)
  );
  const firstCandidate = `${baseCode}-WR`;
  if (!existingCodes.has(firstCandidate)) return firstCandidate;
  let suffix = 2;
  while (existingCodes.has(`${baseCode}-WR${suffix}`)) {
    suffix += 1;
  }
  return `${baseCode}-WR${suffix}`;
}

function syncOrderWarrantyUI() {
  const isWarranty = isOrderFormWarranty();
  const banner = document.getElementById('form-warranty-banner');
  const desc = document.getElementById('form-warranty-banner-desc');
  if (banner && desc) {
    banner.classList.toggle('hidden', !isWarranty);
    if (isWarranty) {
      desc.textContent = activeOrderWarrantySourceTicket
        ? t('warranty.bannerFromTicket', { ticket: activeOrderWarrantySourceTicket })
        : t('warranty.bannerGeneric');
    }
  }

  const voucherWrap = document.getElementById('form-voucher-discount-wrap');
  const voucherCodeInput = document.getElementById('form-voucher-code');
  const applyVoucherBtn = document.getElementById('apply-voucher-btn');
  const clearVoucherBtn = document.getElementById('clear-voucher-btn');
  const manualDiscountInput = document.getElementById('form-manual-discount');

  if (voucherWrap) voucherWrap.classList.toggle('hidden', isWarranty);
  if (isWarranty) {
    activeAppliedVoucher = null;
    if (voucherCodeInput) {
      voucherCodeInput.value = '';
      voucherCodeInput.disabled = true;
    }
    if (applyVoucherBtn) applyVoucherBtn.disabled = true;
    if (clearVoucherBtn) clearVoucherBtn.classList.add('hidden');
    if (manualDiscountInput) {
      manualDiscountInput.value = '';
      manualDiscountInput.disabled = true;
    }
    setOrderVoucherFeedback('');
  } else {
    if (manualDiscountInput) manualDiscountInput.disabled = false;
    if (applyVoucherBtn) applyVoucherBtn.disabled = false;
    syncOrderVoucherControls();
  }

  recalculateFormTotals();
}

function setOrderVoucherFeedback(text = '', tone = 'muted') {
  const el = document.getElementById('form-voucher-feedback');
  if (!el) return;
  if (!text) {
    el.textContent = '';
    el.className = 'hidden text-xs font-medium';
    return;
  }
  const toneClass =
    tone === 'error' ? 'mt-danger-text' : tone === 'success' ? 'mt-success-text' : 'mt-muted';
  el.textContent = text;
  el.className = `text-xs font-medium ${toneClass}`;
}

function syncOrderVoucherControls() {
  const codeInput = document.getElementById('form-voucher-code');
  const applyBtn = document.getElementById('apply-voucher-btn');
  const clearBtn = document.getElementById('clear-voucher-btn');
  if (!codeInput || !applyBtn || !clearBtn) return;

  if (activeAppliedVoucher?.isExistingLocked) {
    codeInput.value = activeAppliedVoucher.code;
    codeInput.readOnly = true;
    codeInput.disabled = true;
    applyBtn.classList.add('hidden');
    clearBtn.classList.add('hidden');
    setOrderVoucherFeedback(t('orderForm.voucherLockedEdit', { code: activeAppliedVoucher.code }), 'success');
    return;
  }

  codeInput.readOnly = false;
  codeInput.disabled = false;
  applyBtn.classList.remove('hidden');

  if (activeAppliedVoucher) {
    codeInput.value = activeAppliedVoucher.code;
    clearBtn.classList.remove('hidden');
    let msg =
      activeAppliedVoucher.discount_type === 'percent'
        ? t('orderForm.voucherAppliedPercent', {
            code: activeAppliedVoucher.code,
            value: Number(activeAppliedVoucher.discount_value || 0),
          })
        : t('orderForm.voucherAppliedFixed', {
            code: activeAppliedVoucher.code,
            value: formatCurrency(Number(activeAppliedVoucher.discount_value || 0)),
          });
    if (activeAppliedVoucher.customer_name) {
      const formName = (document.getElementById('form-customer-name')?.value || '').trim().toLocaleLowerCase();
      const formPhone = normalizePhone(document.getElementById('form-customer-phone')?.value || '');
      const vName = String(activeAppliedVoucher.customer_name || '').trim().toLocaleLowerCase();
      const vPhone = normalizePhone(activeAppliedVoucher.customer_phone || '');
      const isDifferentRecipient =
        (vPhone && formPhone && vPhone !== formPhone) ||
        (!vPhone && formName && vName && vName !== formName) ||
        (!formPhone && !formName);
      if (isDifferentRecipient) {
        msg += t('orderForm.voucherTransferNote', { customer: activeAppliedVoucher.customer_name });
      }
    }
    setOrderVoucherFeedback(msg, 'success');
  } else {
    clearBtn.classList.add('hidden');
  }
}

async function handleApplyOrderVoucher() {
  if (isOrderFormWarranty()) return;
  const tenantId = getActiveTenantId();
  const codeInput = document.getElementById('form-voucher-code');
  const applyBtn = document.getElementById('apply-voucher-btn');
  if (!tenantId || !codeInput) return;

  const cleanCode = codeInput.value.trim().toUpperCase();
  if (!cleanCode) {
    setOrderVoucherFeedback(t('orderForm.voucherEnterFirst'), 'error');
    return;
  }

  if (applyBtn) applyBtn.disabled = true;
  try {
    const { data: voucher, error } = await supabase
      .from('vouchers')
      .select('id, code, discount_type, discount_value, status, expires_at, customer_name, customer_phone')
      .eq('tenant_id', tenantId)
      .eq('code', cleanCode)
      .maybeSingle();

    if (error) throw error;
    if (!voucher) {
      activeAppliedVoucher = null;
      syncOrderVoucherControls();
      setOrderVoucherFeedback(t('orderForm.voucherNotFound'), 'error');
      recalculateFormTotals();
      return;
    }

    if (voucher.status === 'used') {
      activeAppliedVoucher = null;
      syncOrderVoucherControls();
      setOrderVoucherFeedback(t('orderForm.voucherAlreadyUsed'), 'error');
      recalculateFormTotals();
      return;
    }

    const todayKey = toLocalDateKey(new Date());
    if (voucher.status === 'expired' || (voucher.expires_at && String(voucher.expires_at) < todayKey)) {
      activeAppliedVoucher = null;
      syncOrderVoucherControls();
      setOrderVoucherFeedback(t('orderForm.voucherExpired'), 'error');
      recalculateFormTotals();
      return;
    }

    if (voucher.status !== 'active') {
      activeAppliedVoucher = null;
      syncOrderVoucherControls();
      setOrderVoucherFeedback(t('orderForm.voucherInactive'), 'error');
      recalculateFormTotals();
      return;
    }

    activeAppliedVoucher = {
      id: voucher.id,
      code: voucher.code,
      discount_type: voucher.discount_type,
      discount_value: Number(voucher.discount_value || 0),
      customer_name: voucher.customer_name || '',
      customer_phone: voucher.customer_phone || '',
      isExistingLocked: false,
    };
    syncOrderVoucherControls();
    recalculateFormTotals();
  } catch (err) {
    setOrderVoucherFeedback(err.message || t('common.genericError'), 'error');
  } finally {
    if (applyBtn) applyBtn.disabled = false;
  }
}

function handleClearOrderVoucher() {
  activeAppliedVoucher = null;
  const codeInput = document.getElementById('form-voucher-code');
  if (codeInput) codeInput.value = '';
  setOrderVoucherFeedback('');
  syncOrderVoucherControls();
  recalculateFormTotals();
}

function openWarrantyClaimFromOrder(sourceOrder) {
  if (!sourceOrder || !isAdminOrOwnerRole()) return;
  const sourceItems = (sourceOrder.order_items || []).map((it) => ({
    garment_name: it.garment_name || '',
    service_type: it.service_type || '',
    measurement_specs: it.measurement_specs || {},
    price: 0,
  }));

  const draft = {
    ticket_code: generateWarrantyTicketCode(sourceOrder.ticket_code),
    customer_name: sourceOrder.customer_name || '',
    customer_phone: sourceOrder.customer_phone || '',
    customer_email: resolveOrderRecipientEmail(sourceOrder) || '',
    order_type: sourceOrder.order_type || 'walk_in',
    notes: t('warranty.defaultNote', { ticket: sourceOrder.ticket_code || '' }),
    paid_amount: 0,
    is_warranty: true,
    warranty_source_order_id: sourceOrder.id,
    warranty_source_ticket: sourceOrder.ticket_code || '',
    items: sourceItems,
  };
  openOrderModal(null, draft);
}

async function openOrderModal(existingOrder = null, draftOverride = null) {
  if (!isAdminOrOwnerRole()) return;
  if (!orderFormModal) return;
  const tenantId = getActiveTenantId();
  if (!tenantId) return;
  rememberTrigger();
  try {
    activeServiceCatalog = (await fetchServices(tenantId)).filter((service) => service.is_active);
  } catch (error) {
    console.warn('Katalog layanan gagal dimuat:', error);
    activeServiceCatalog = [];
  }

  const isEdit = Boolean(existingOrder);
  const isWarrantyDraft = Boolean(draftOverride?.is_warranty);
  document.getElementById('order-modal-title').textContent = isEdit
    ? t('orderForm.editTitle', { code: existingOrder.ticket_code })
    : isWarrantyDraft
      ? t('warranty.modalTitle')
      : t('orderForm.newTitle');
  document.getElementById('form-order-id').value = isEdit ? existingOrder.id : '';

  activeAppliedVoucher = null;
  activeOrderWarrantySourceTicket = '';
  setOrderVoucherFeedback('');

  const warrantySourceInput = document.getElementById('form-warranty-source-order-id');
  const voucherCodeInput = document.getElementById('form-voucher-code');
  const manualDiscountInput = document.getElementById('form-manual-discount');

  setOrderFormWarranty(false);
  if (warrantySourceInput) warrantySourceInput.value = '';
  if (voucherCodeInput) voucherCodeInput.value = '';
  if (manualDiscountInput) manualDiscountInput.value = '';

  formItemsContainer.innerHTML = '';
  clearEstimatedDateError();
  updatePassportAutofillBar(null);

  const ticketPrefix = activeTenant?.ticket_prefix || workshopSettings.TICKET_PREFIX;
  const ticketInput = document.getElementById('form-ticket-code');
  const inboundCourierEl = document.getElementById('form-inbound-courier');
  const inboundTrackingEl = document.getElementById('form-inbound-tracking');
  const outboundCourierEl = document.getElementById('form-outbound-courier');
  const outboundTrackingEl = document.getElementById('form-outbound-tracking');

  const customerEmailEl = document.getElementById('form-customer-email');

  if (draftOverride) {
    lockedOrderTicketCode =
      draftOverride.ticket_code || generateTicketCode(allOrders.length + 1, ticketPrefix);
    ticketInput.value = lockedOrderTicketCode;
    document.getElementById('form-customer-name').value = draftOverride.customer_name || '';
    document.getElementById('form-customer-phone').value = draftOverride.customer_phone || '';
    if (customerEmailEl) customerEmailEl.value = draftOverride.customer_email || '';
    document.getElementById('form-estimated-date').value = draftOverride.estimated_done_date || '';
    document.getElementById('form-notes').value = draftOverride.notes || '';
    document.getElementById('form-paid-amount').value = formatOptionalNumericValue(draftOverride.paid_amount);
    setOrderFormWarranty(Boolean(draftOverride.is_warranty));
    if (warrantySourceInput) warrantySourceInput.value = draftOverride.warranty_source_order_id || '';
    activeOrderWarrantySourceTicket = draftOverride.warranty_source_ticket || '';
    if (manualDiscountInput) manualDiscountInput.value = draftOverride.is_warranty ? '' : formatOptionalNumericValue(draftOverride.manual_discount);
    setFormOrderType(draftOverride.order_type || 'walk_in', false);
    if (inboundCourierEl) inboundCourierEl.value = draftOverride.inbound_courier || '';
    if (inboundTrackingEl) inboundTrackingEl.value = draftOverride.inbound_tracking || '';
    if (outboundCourierEl) outboundCourierEl.value = draftOverride.outbound_courier || '';
    if (outboundTrackingEl) outboundTrackingEl.value = draftOverride.outbound_tracking || '';

    const items = draftOverride.items || [];
    if (items.length > 0) items.forEach((it) => appendItemRow(it));
    else appendItemRow();
  } else if (isEdit) {
    lockedOrderTicketCode = existingOrder.ticket_code || '';
    ticketInput.value = lockedOrderTicketCode;
    document.getElementById('form-customer-name').value = existingOrder.customer_name;
    document.getElementById('form-customer-phone').value = existingOrder.customer_phone;
    if (customerEmailEl) customerEmailEl.value = existingOrder.customer_email || '';
    document.getElementById('form-estimated-date').value = existingOrder.estimated_done_date || '';
    document.getElementById('form-notes').value = existingOrder.notes || '';
    document.getElementById('form-paid-amount').value = formatOptionalNumericValue(existingOrder.paid_amount);
    setOrderFormWarranty(Boolean(existingOrder.is_warranty));
    if (warrantySourceInput) warrantySourceInput.value = existingOrder.warranty_source_order_id || '';
    if (existingOrder.warranty_source_order_id) {
      const srcOrd = allOrders.find((o) => o.id === existingOrder.warranty_source_order_id);
      activeOrderWarrantySourceTicket = srcOrd?.ticket_code || '';
    }
    setFormOrderType(existingOrder.order_type || 'walk_in', true);
    if (inboundCourierEl) inboundCourierEl.value = existingOrder.inbound_courier || '';
    if (inboundTrackingEl) inboundTrackingEl.value = existingOrder.inbound_tracking || '';
    if (outboundCourierEl) outboundCourierEl.value = existingOrder.outbound_courier || '';
    if (outboundTrackingEl) outboundTrackingEl.value = existingOrder.outbound_tracking || '';

    const items = existingOrder.order_items || [];
    const existingSubtotal = items.reduce((s, it) => s + Number(it.price || 0), 0);
    const existingTotalDiscount = Math.max(0, Number(existingOrder.discount_amount || 0));
    if (existingOrder.voucher_code) {
      try {
        const { data: redeemedVoucher } = await supabase
          .from('vouchers')
          .select('id, code, discount_type, discount_value')
          .eq('tenant_id', tenantId)
          .eq('code', String(existingOrder.voucher_code).trim().toUpperCase())
          .maybeSingle();
        if (redeemedVoucher) {
          activeAppliedVoucher = {
            id: redeemedVoucher.id,
            code: redeemedVoucher.code,
            discount_type: redeemedVoucher.discount_type,
            discount_value: Number(redeemedVoucher.discount_value || 0),
            isExistingLocked: true,
          };
          const vDisc =
            redeemedVoucher.discount_type === 'percent'
              ? roundCurrencyAmount((existingSubtotal * Number(redeemedVoucher.discount_value || 0)) / 100)
              : roundCurrencyAmount(Number(redeemedVoucher.discount_value || 0));
          const remManual = Math.max(0, roundCurrencyAmount(existingTotalDiscount - vDisc));
          if (manualDiscountInput) manualDiscountInput.value = formatOptionalNumericValue(remManual);
        } else if (manualDiscountInput) {
          manualDiscountInput.value = formatOptionalNumericValue(existingTotalDiscount);
        }
      } catch (_) {
        if (manualDiscountInput) manualDiscountInput.value = formatOptionalNumericValue(existingTotalDiscount);
      }
    } else if (manualDiscountInput) {
      manualDiscountInput.value = formatOptionalNumericValue(existingTotalDiscount);
    }

    const signedUrlMap = await signGarmentPhotoPaths(
      items.flatMap((it) => [it.before_photo_path, it.after_photo_path]).filter(Boolean)
    );
    if (items.length > 0) items.forEach((it) => appendItemRow(it, signedUrlMap));
    else appendItemRow();
  } else {
    lockedOrderTicketCode = generateTicketCode(allOrders.length + 1, ticketPrefix);
    ticketInput.value = lockedOrderTicketCode;
    document.getElementById('form-customer-name').value = '';
    document.getElementById('form-customer-phone').value = '';
    if (customerEmailEl) customerEmailEl.value = '';
    document.getElementById('form-estimated-date').value = '';
    document.getElementById('form-notes').value = '';
    document.getElementById('form-paid-amount').value = '';
    setFormOrderType('walk_in', false);
    if (inboundCourierEl) inboundCourierEl.value = '';
    if (inboundTrackingEl) inboundTrackingEl.value = '';
    if (outboundCourierEl) outboundCourierEl.value = '';
    if (outboundTrackingEl) outboundTrackingEl.value = '';
    appendItemRow();
  }
  ticketInput.readOnly = true;
  ticketInput.disabled = true;

  syncOrderVoucherControls();
  syncCurrencyInputs(orderFormModal);
  syncOrderWarrantyUI();
  setOrderFormStep(1, { focus: false });
  const customerLookupStatus = document.getElementById('customer-lookup-status');
  if (customerLookupStatus) {
    customerLookupStatus.textContent = t('orderForm.lookupPrompt');
    customerLookupStatus.className = 'mt-1 text-xs mt-muted';
  }
  orderFormModal.classList.remove('hidden');
  document.getElementById('form-customer-name')?.focus();
  if (window.lucide) window.lucide.createIcons();

  if (document.getElementById('form-customer-phone')?.value.trim()) {
    checkCustomerPhoneInForm();
  }
}

function setOrderStepError(message) {
  if (!orderStepErrorEl) return;
  if (!message) {
    orderStepErrorEl.textContent = '';
    orderStepErrorEl.classList.add('hidden');
    return;
  }
  orderStepErrorEl.textContent = message;
  orderStepErrorEl.classList.remove('hidden');
}

function validateOrderFormStep(step) {
  if (step === 1) {
    const estimatedDateInput = document.getElementById('form-estimated-date');
    const estimatedDate = estimatedDateInput?.value.trim() || '';
    if (!estimatedDate || !parseLocalDateKey(estimatedDate)) {
      showEstimatedDateError(t('orderForm.deadlineRequired'));
      setOrderStepError(t('orderForm.deadlineRequired'));
      estimatedDateInput?.scrollIntoView({ block: 'center' });
      estimatedDateInput?.focus();
      return false;
    }
    clearEstimatedDateError();

    const nameInput = document.getElementById('form-customer-name');
    if (!nameInput?.value.trim()) {
      setOrderStepError(t('customers.nameRequired'));
      nameInput?.focus();
      return false;
    }

    const phoneInput = document.getElementById('form-customer-phone');
    const normalizedPhone = normalizePhone(phoneInput?.value || '');
    if (!normalizedPhone || normalizedPhone.length < 10) {
      setOrderStepError(t('orderForm.phoneInvalid'));
      phoneInput?.focus();
      return false;
    }

    const emailInput = document.getElementById('form-customer-email');
    const customerEmail = normalizeOptionalEmail(emailInput?.value || '');
    if (customerEmail && !isValidEmailFormat(customerEmail)) {
      setOrderStepError(t('customers.emailInvalid'));
      emailInput?.focus();
      return false;
    }
  } else if (step === 2) {
    const itemRows = Array.from(formItemsContainer?.querySelectorAll('.item-row') || []);
    if (!itemRows.length) {
      setOrderStepError(t('orderForm.minOneItem'));
      addItemRowBtn?.focus();
      return false;
    }
    for (const row of itemRows) {
      const garmentInput = row.querySelector('[data-field="garment_name"]');
      const serviceInput = row.querySelector('[data-field="service_type"]');
      const priceInput = row.querySelector('[data-field="price"]');
      if (!garmentInput?.value.trim()) {
        setOrderStepError(t('orderForm.garmentRequired'));
        garmentInput?.focus();
        return false;
      }
      if (!serviceInput?.value.trim()) {
        setOrderStepError(t('orderForm.serviceRequired'));
        serviceInput?.focus();
        return false;
      }
      const price = roundCurrencyAmount(Number(priceInput?.value || 0));
      if (!Number.isFinite(price) || price < 0) {
        setOrderStepError(t('orderForm.priceInvalid'));
        priceInput?.focus();
        return false;
      }
    }
  } else if (step === 3) {
    const paidInput = document.getElementById('form-paid-amount');
    const paidAmount = roundCurrencyAmount(Number(paidInput?.value || 0));
    if (!Number.isFinite(paidAmount) || paidAmount < 0) {
      setOrderStepError(t('orderForm.dpInvalid'));
      paidInput?.focus();
      return false;
    }
  }

  setOrderStepError('');
  return true;
}

function setOrderFormStep(step, { focus = true } = {}) {
  const nextStep = Math.min(3, Math.max(1, Number(step) || 1));
  currentOrderFormStep = nextStep;
  closeOrderDatePicker();
  setOrderStepError('');

  orderCrudForm?.querySelectorAll('[data-order-step]').forEach((section) => {
    const sectionStep = Number(section.dataset.orderStep);
    section.classList.toggle('hidden', sectionStep !== nextStep);
  });

  orderFormStepper?.querySelectorAll('[data-order-step-tab]').forEach((btn) => {
    const tabStep = Number(btn.dataset.orderStepTab);
    const isActive = tabStep === nextStep;
    const isComplete = tabStep < nextStep;
    btn.classList.toggle('is-active', isActive);
    btn.classList.toggle('is-complete', isComplete);
    if (isActive) btn.setAttribute('aria-current', 'step');
    else btn.removeAttribute('aria-current');

    const numEl = btn.querySelector('.mt-order-step-num');
    if (numEl) numEl.textContent = isComplete ? '✓' : String(tabStep);

    const labelText = btn.querySelector('.mt-order-step-label')?.textContent?.trim() || '';
    if (isComplete && labelText) {
      btn.setAttribute('aria-label', `${tabStep}. ${labelText} (${t('orderForm.stepDoneSuffix')})`);
    } else {
      btn.removeAttribute('aria-label');
    }
  });

  orderStepPrevBtn?.classList.toggle('hidden', nextStep === 1);
  orderStepNextBtn?.classList.toggle('hidden', nextStep === 3);
  saveOrderSubmitBtn?.classList.toggle('hidden', nextStep !== 3);

  if (nextStep === 3) {
    recalculateFormTotals();
  }

  if (orderFormModal) orderFormModal.scrollTop = 0;

  if (focus) {
    if (nextStep === 1) {
      document.getElementById('form-customer-name')?.focus();
    } else if (nextStep === 2) {
      const garmentInputs = Array.from(formItemsContainer?.querySelectorAll('[data-field="garment_name"]') || []);
      const firstEmpty = garmentInputs.find((el) => !el.value.trim());
      (firstEmpty || garmentInputs[0] || addItemRowBtn)?.focus();
    } else if (nextStep === 3) {
      const voucherWrap = document.getElementById('form-voucher-discount-wrap');
      const voucherInput = document.getElementById('form-voucher-code');
      if (voucherWrap && !voucherWrap.classList.contains('hidden') && voucherInput && !voucherInput.disabled) {
        voucherInput.focus();
      } else {
        formPaidAmountInput?.focus();
      }
    }
  }
}

function goToOrderFormStep(targetStep) {
  const clamped = Math.min(3, Math.max(1, Number(targetStep) || 1));
  if (clamped === currentOrderFormStep) return;
  if (clamped < currentOrderFormStep) {
    setOrderFormStep(clamped);
    return;
  }
  for (let s = currentOrderFormStep; s < clamped; s += 1) {
    if (!validateOrderFormStep(s)) {
      if (s !== currentOrderFormStep) {
        setOrderFormStep(s, { focus: false });
        validateOrderFormStep(s);
      }
      return;
    }
  }
  setOrderFormStep(clamped);
}

async function signGarmentPhotoPaths(paths) {
  const uniquePaths = Array.from(new Set((paths || []).filter((p) => typeof p === 'string' && p.length > 0)));
  if (!uniquePaths.length) return {};
  try {
    const { data, error } = await supabase.storage
      .from(SUPABASE_CONFIG.STORAGE_BUCKET)
      .createSignedUrls(uniquePaths, 1800);
    if (error || !Array.isArray(data)) return {};
    const map = {};
    data.forEach((entry) => {
      if (entry.path && entry.signedUrl) map[entry.path] = entry.signedUrl;
    });
    return map;
  } catch (err) {
    console.warn('Gagal membuat tautan pratinjau foto:', err);
    return {};
  }
}

function closeOrderModal() {
  closeOrderDatePicker();
  orderFormModal?.classList.add('hidden');
  restoreTriggerFocus();
}

function appendItemRow(itemData = {}, signedUrlMap = {}) {
  const rowIndex = formItemsContainer.children.length;
  const uid = ++itemRowCounter;
  const specsObj = itemData.measurement_specs || {};
  const specsString = Object.entries(specsObj)
    .map(([k, v]) => `${k}: ${v}`)
    .join(', ');

  // Sync service picker to active catalog while preserving archived/legacy labels on historical edits.
  const serviceOptionsHTML = buildCatalogServiceSelectOptionsHTML(itemData.service_type || '');

  const beforePath = itemData.before_photo_path || '';
  const afterPath = itemData.after_photo_path || '';
  const beforePreviewUrl = beforePath ? signedUrlMap[beforePath] || '' : '';
  const afterPreviewUrl = afterPath ? signedUrlMap[afterPath] || '' : '';

  const currencyMeta = getCurrencyMeta();
  const card = document.createElement('div');
  card.className = 'item-row mt-card-muted p-4 space-y-3 relative';
  card.dataset.itemId = itemData.id || '';
  card.dataset.existingBeforePath = beforePath;
  card.dataset.existingAfterPath = afterPath;

  card.innerHTML = `
    <div class="flex items-center justify-between gap-2">
      <span class="text-xs font-mono-code font-bold mt-accent item-row-label">${escapeHTML(t('common.itemLabel', { number: rowIndex + 1 }))}</span>
      <button type="button" class="remove-item-btn mt-btn mt-btn-danger-ghost text-xs">
        ${escapeHTML(t('orderForm.removeItemBtn'))}
      </button>
    </div>

    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
      <div>
        <label for="item-garment-${uid}" class="block text-xs font-semibold mt-text mb-1">${escapeHTML(t('orderForm.garmentLabel'))}</label>
        <input id="item-garment-${uid}" type="text" required data-field="garment_name" value="${escapeHTML(itemData.garment_name || '')}" placeholder="${escapeHTML(t('orderForm.garmentPlaceholder'))}" class="mt-input" />
      </div>

      <div>
        <label for="item-service-${uid}" class="block text-xs font-semibold mt-text mb-1">${escapeHTML(t('orderForm.serviceLabel'))}</label>
        <select id="item-service-${uid}" required data-field="service_type" class="mt-select">${serviceOptionsHTML}</select>
      </div>
    </div>

    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
      <div>
        <label for="item-specs-${uid}" class="block text-xs font-semibold mt-text mb-1">${escapeHTML(t('orderForm.specsLabel'))}</label>
        <input id="item-specs-${uid}" type="text" data-field="measurement_specs" value="${escapeHTML(specsString)}" placeholder="${escapeHTML(t('orderForm.specsPlaceholder'))}" class="mt-input text-xs" />
        <div class="mt-2 flex items-center gap-2">
          <button
            type="button"
            data-toggle-saved-measurements
            aria-expanded="false"
            aria-controls="item-saved-meas-picker-${uid}"
            class="mt-saved-meas-trigger min-w-0"
          >
            <i data-lucide="ruler" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
            <span data-saved-meas-btn-label class="truncate">${escapeHTML(getSavedMeasurementsButtonText())}</span>
          </button>
          <button
            type="button"
            data-add-saved-measurement
            aria-label="${escapeHTML(t('passport.addNewAria'))}"
            title="${escapeHTML(t('passport.addNewTitle'))}"
            class="mt-btn-icon mt-btn-secondary shrink-0"
          >
            <i data-lucide="plus" class="w-4 h-4" aria-hidden="true"></i>
          </button>
        </div>
        <p data-item-meas-feedback role="status" aria-live="polite" class="hidden mt-1.5 text-xs font-semibold mt-success-text"></p>
      </div>

      <div>
        <label for="item-price-${uid}" class="block text-xs font-semibold mt-text mb-1">${escapeHTML(t('orderForm.itemPricePrefix'))}<span data-currency-label>${escapeHTML(currencyMeta.shortLabel)}</span>) *</label>
        <input id="item-price-${uid}" type="number" data-currency-input="nonneg" inputmode="${currencyMeta.decimals > 0 ? 'decimal' : 'numeric'}" min="0" step="${escapeHTML(currencyMeta.step)}" data-field="price" value="${formatOptionalNumericValue(itemData.price)}" placeholder="0" class="item-price-input mt-input font-mono-code text-right font-semibold" />
      </div>

      <div
        id="item-saved-meas-picker-${uid}"
        data-saved-measurements-picker
        role="region"
        aria-label="${escapeHTML(t('passport.pickerAria'))}"
        class="hidden col-span-full mt-saved-meas-picker space-y-2"
      ></div>
    </div>

    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
      <div>
        <label for="item-before-${uid}" class="block text-xs font-semibold mt-text mb-1">
          ${escapeHTML(t('orderForm.photoBefore'))} ${beforePath ? `<span class="mt-success-text">${escapeHTML(t('orderForm.photoSaved'))}</span>` : ''}
        </label>
        ${
          beforePreviewUrl
            ? `<a href="${escapeHTML(beforePreviewUrl)}" target="_blank" rel="noopener noreferrer" class="existing-photo-preview block mb-2">
                <img src="${escapeHTML(beforePreviewUrl)}" width="112" height="80" onerror="this.src='/assets/placeholder-garment.svg'" alt="${escapeHTML(t('orderForm.photoBeforeAlt'))}" class="w-28 h-20 object-cover rounded-lg border" style="border-color: var(--mt-border);" />
                <span class="text-xs mt-muted">${escapeHTML(t('orderForm.photoSavedHint'))}</span>
              </a>`
            : beforePath
              ? `<p class="text-xs mt-muted mb-2">${escapeHTML(t('orderForm.photoSavedHint'))}</p>`
              : ''
        }
        <input id="item-before-${uid}" type="file" accept="image/*" data-file="before" class="w-full text-xs mt-muted" />
      </div>
      <div>
        <label for="item-after-${uid}" class="block text-xs font-semibold mt-text mb-1">
          ${escapeHTML(t('orderForm.photoAfter'))} ${afterPath ? `<span class="mt-success-text">${escapeHTML(t('orderForm.photoSaved'))}</span>` : ''}
        </label>
        ${
          afterPreviewUrl
            ? `<a href="${escapeHTML(afterPreviewUrl)}" target="_blank" rel="noopener noreferrer" class="existing-photo-preview block mb-2">
                <img src="${escapeHTML(afterPreviewUrl)}" width="112" height="80" onerror="this.src='/assets/placeholder-garment.svg'" alt="${escapeHTML(t('orderForm.photoAfterAlt'))}" class="w-28 h-20 object-cover rounded-lg border" style="border-color: var(--mt-border);" />
                <span class="text-xs mt-muted">${escapeHTML(t('orderForm.photoSavedHint'))}</span>
              </a>`
            : afterPath
              ? `<p class="text-xs mt-muted mb-2">${escapeHTML(t('orderForm.photoSavedHint'))}</p>`
              : ''
        }
        <input id="item-after-${uid}" type="file" accept="image/*" data-file="after" class="w-full text-xs mt-muted" />
      </div>
    </div>
  `;

  card.querySelector('.remove-item-btn').addEventListener('click', () => {
    if (formItemsContainer.children.length <= 1) {
      alert(t('orderForm.minOneItem'));
      return;
    }
    card.remove();
    renumberItemLabels();
    recalculateFormTotals();
    triggerAutoSaveDraft();
  });

  const priceInputEl = card.querySelector('.item-price-input');
  const serviceInputEl = card.querySelector('[data-field="service_type"]');

  const maybeAutofillOrderItemPrice = () => {
    if (!priceInputEl || !serviceInputEl) return;
    const matched = findActiveServiceByName(serviceInputEl.value);
    if (!matched || Number(matched.base_price || 0) <= 0) return;
    const currentRaw = priceInputEl.value.trim();
    const currentNum = Number(currentRaw || 0);
    const lastAuto = priceInputEl.dataset.lastAutoPrice;
    const canAutofill =
      currentRaw === '' || currentNum === 0 || (lastAuto !== undefined && String(currentNum) === lastAuto);
    if (canAutofill) {
      const nextPrice = roundCurrencyAmount(Number(matched.base_price));
      priceInputEl.value = String(nextPrice);
      priceInputEl.dataset.lastAutoPrice = String(nextPrice);
      recalculateFormTotals();
      triggerAutoSaveDraft();
    }
  };

  serviceInputEl?.addEventListener('change', maybeAutofillOrderItemPrice);
  serviceInputEl?.addEventListener('input', maybeAutofillOrderItemPrice);

  priceInputEl.addEventListener('input', () => {
    if (
      priceInputEl.dataset.lastAutoPrice !== undefined &&
      String(Number(priceInputEl.value || 0)) !== priceInputEl.dataset.lastAutoPrice
    ) {
      delete priceInputEl.dataset.lastAutoPrice;
    }
    recalculateFormTotals();
    triggerAutoSaveDraft();
  });

  const toggleMeasBtn = card.querySelector('[data-toggle-saved-measurements]');
  const measPicker = card.querySelector('[data-saved-measurements-picker]');
  const measFeedback = card.querySelector('[data-item-meas-feedback]');

  toggleMeasBtn?.addEventListener('click', async () => {
    if (!measPicker) return;
    const willOpen = measPicker.classList.contains('hidden');
    formItemsContainer.querySelectorAll('[data-saved-measurements-picker]').forEach((el) => {
      if (el !== measPicker) el.classList.add('hidden');
    });
    formItemsContainer.querySelectorAll('[data-toggle-saved-measurements]').forEach((btn) => {
      if (btn !== toggleMeasBtn) btn.setAttribute('aria-expanded', 'false');
    });
    if (!willOpen) {
      measPicker.classList.add('hidden');
      toggleMeasBtn.setAttribute('aria-expanded', 'false');
      return;
    }
    const normalizedPhone = normalizePhone(document.getElementById('form-customer-phone')?.value || '');
    if (normalizedPhone.length >= 10 && normalizedPhone !== matchedCustomerPhoneKey) {
      await checkCustomerPhoneInForm();
    }
    renderSavedMeasurementPicker(card);
    measPicker.classList.remove('hidden');
    toggleMeasBtn.setAttribute('aria-expanded', 'true');
  });

  card.querySelector('[data-add-saved-measurement]')?.addEventListener('click', () => {
    openAddMeasurementFromOrderForm(card);
  });

  measPicker?.addEventListener('click', (event) => {
    if (event.target.closest('[data-add-saved-measurement]')) {
      openAddMeasurementFromOrderForm(card);
      return;
    }
    if (event.target.closest('[data-close-meas-picker]')) {
      measPicker.classList.add('hidden');
      toggleMeasBtn?.setAttribute('aria-expanded', 'false');
      return;
    }
    const optionBtn = event.target.closest('[data-pick-passport-id]');
    if (!optionBtn) return;
    const pickedId = optionBtn.getAttribute('data-pick-passport-id');
    const picked = matchedCustomerPassports.find((entry) => entry.id === pickedId);
    if (!picked) return;
    const applied = applyPassportToItemRow(picked, card);
    if (!applied) return;
    measPicker.classList.add('hidden');
    toggleMeasBtn?.setAttribute('aria-expanded', 'false');
    if (measFeedback) {
      measFeedback.textContent = t('passport.pickerSelected', { type: picked.garment_type || '-' });
      measFeedback.classList.remove('hidden');
    }
    card.querySelector('[data-field="measurement_specs"]')?.focus();
  });

  formItemsContainer.appendChild(card);
  if (window.lucide) window.lucide.createIcons();
}

function renumberItemLabels() {
  formItemsContainer.querySelectorAll('.item-row-label').forEach((el, idx) => {
    el.textContent = t('common.itemLabel', { number: idx + 1 });
  });
}

function computeOrderFormPricing() {
  let subtotal = 0;
  formItemsContainer.querySelectorAll('.item-price-input').forEach((inp) => {
    subtotal += Math.max(0, Number(inp.value || 0));
  });
  subtotal = roundCurrencyAmount(subtotal);

  if (isOrderFormWarranty()) {
    return { subtotal, voucherDiscount: 0, manualDiscount: 0, totalDiscount: 0, netTotal: subtotal };
  }

  let voucherDiscount = 0;
  if (activeAppliedVoucher) {
    if (activeAppliedVoucher.discount_type === 'percent') {
      voucherDiscount = roundCurrencyAmount((subtotal * Number(activeAppliedVoucher.discount_value || 0)) / 100);
    } else {
      voucherDiscount = roundCurrencyAmount(Number(activeAppliedVoucher.discount_value || 0));
    }
  }
  const manualDiscount = roundCurrencyAmount(
    Math.max(0, Number(document.getElementById('form-manual-discount')?.value || 0))
  );
  const totalDiscount = Math.min(subtotal, roundCurrencyAmount(voucherDiscount + manualDiscount));
  const netTotal = Math.max(0, roundCurrencyAmount(subtotal - totalDiscount));
  return { subtotal, voucherDiscount, manualDiscount, totalDiscount, netTotal };
}

function recalculateFormTotals() {
  const { subtotal, totalDiscount, netTotal } = computeOrderFormPricing();
  const paid = Math.max(0, Number(formPaidAmountInput?.value || 0));
  const remaining = Math.max(0, roundCurrencyAmount(netTotal - paid));
  const isWarranty = isOrderFormWarranty();

  const subtotalRow = document.getElementById('form-subtotal-row');
  const discountRow = document.getElementById('form-discount-row');
  const subtotalPreview = document.getElementById('form-subtotal-preview');
  const discountLabel = document.getElementById('form-discount-label');
  const discountPreview = document.getElementById('form-discount-preview');
  const zeroHint = document.getElementById('form-warranty-zero-hint');

  const showBreakdown = totalDiscount > 0;
  subtotalRow?.classList.toggle('hidden', !showBreakdown);
  discountRow?.classList.toggle('hidden', !showBreakdown);
  if (subtotalPreview) subtotalPreview.textContent = formatCurrency(subtotal);
  if (discountLabel) {
    discountLabel.textContent = activeAppliedVoucher?.code
      ? t('orderForm.discountLabelWithCode', { code: activeAppliedVoucher.code })
      : t('orderForm.discountLabel');
  }
  if (discountPreview) discountPreview.textContent = `-${formatCurrency(totalDiscount)}`;

  if (zeroHint) {
    zeroHint.classList.toggle('hidden', !(isWarranty && netTotal === 0));
  }

  document.getElementById('form-total-preview').textContent = formatCurrency(netTotal);
  document.getElementById('form-remaining-preview').textContent = formatCurrency(remaining);
}

function parseMeasurementSpecs(rawStr) {
  const result = {};
  if (!rawStr || !rawStr.trim()) return result;

  rawStr.split(',').forEach((pair) => {
    const idx = pair.indexOf(':');
    if (idx > -1) {
      const key = pair.slice(0, idx).trim();
      const val = pair.slice(idx + 1).trim();
      if (key && val) result[key] = val;
    } else if (pair.trim()) {
      result[t('orderForm.specNoteKey')] = pair.trim();
    }
  });
  return result;
}

async function uploadGarmentPhoto(file, orderId, typeLabel) {
  const tenantId = getActiveTenantId();
  if (!tenantId) throw new Error(t('common.noActiveTenant'));
  const compressedBlob = await compressImage(file, 1080, 0.8);

  try {
    const { data: quotaCheck, error: quotaErr } = await supabase.rpc('check_tenant_storage_quota', {
      p_tenant_id: tenantId,
      p_incoming_bytes: compressedBlob.size,
    });
    if (!quotaErr && quotaCheck && quotaCheck.allowed === false) {
      throw new Error(formatQuotaError(quotaCheck.reason));
    }
  } catch (err) {
    const msg = String(err?.message || '');
    if (
      msg.includes('SUBSCRIPTION_EXPIRED') ||
      msg.includes('PLAN_LIMIT_STORAGE_BYTES') ||
      msg === t('quota.subscriptionExpired') ||
      msg.startsWith(t('quota.storageLimitReached', { max: '' }).slice(0, 12))
    ) {
      throw err;
    }
  }

  const filePath = `${tenantId}/${orderId}/${typeLabel}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.jpg`;

  const { error: uploadError } = await supabase.storage
    .from(SUPABASE_CONFIG.STORAGE_BUCKET)
    .upload(filePath, compressedBlob, {
      contentType: 'image/jpeg',
      upsert: true,
    });

  if (uploadError) {
    const friendly = formatQuotaError(uploadError.message);
    if (friendly !== (uploadError.message || '')) {
      throw new Error(friendly);
    }
    throw uploadError;
  }

  return filePath;
}

let customerLookupRequest = 0;

async function findCustomerByPhone(phone) {
  const tenantId = getActiveTenantId();
  const normalized = normalizePhone(phone);
  if (!normalized || !tenantId) return null;
  const { data, error } = await supabase
    .from('customers')
    .select('id, name, phone, email')
    .eq('tenant_id', tenantId)
    .eq('phone', normalized)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

async function checkCustomerPhoneInForm() {
  const phoneInput = document.getElementById('form-customer-phone');
  const status = document.getElementById('customer-lookup-status');
  if (!phoneInput || !status) return;

  const normalized = normalizePhone(phoneInput.value);
  const requestId = ++customerLookupRequest;
  if (!normalized || normalized.length < 10) {
    status.textContent = t('orderForm.lookupMinDigits');
    status.className = 'mt-1 text-xs mt-muted';
    updatePassportAutofillBar(null);
    return;
  }

  status.textContent = t('orderForm.lookupChecking');
  status.className = 'mt-1 text-xs mt-muted';
  try {
    const customer = await findCustomerByPhone(normalized);
    if (requestId !== customerLookupRequest) return;
    if (customer) {
      status.textContent = t('orderForm.lookupFound', { name: customer.name });
      status.className = 'mt-1 text-xs mt-accent font-medium';
      const emailInput = document.getElementById('form-customer-email');
      if (emailInput && !emailInput.value.trim() && customer.email) {
        emailInput.value = customer.email;
      }
      const passports = await fetchCustomerPassports(customer.id);
      if (requestId !== customerLookupRequest) return;
      updatePassportAutofillBar(passports, normalized);
    } else {
      status.textContent = t('orderForm.lookupNew');
      status.className = 'mt-1 text-xs mt-success-text font-medium';
      updatePassportAutofillBar([], normalized);
    }
  } catch (error) {
    if (requestId !== customerLookupRequest) return;
    status.textContent = t('orderForm.lookupFailed', { message: error.message || t('orderForm.retryShort') });
    status.className = 'mt-1 text-xs mt-danger-text';
    updatePassportAutofillBar(null);
  }
}

async function handleSaveOrderSubmit(e) {
  e.preventDefault();
  if (!validateOrderFormStep(1)) {
    setOrderFormStep(1, { focus: false });
    validateOrderFormStep(1);
    return;
  }
  if (!validateOrderFormStep(2)) {
    setOrderFormStep(2, { focus: false });
    validateOrderFormStep(2);
    return;
  }
  if (!validateOrderFormStep(3)) {
    setOrderFormStep(3, { focus: false });
    validateOrderFormStep(3);
    return;
  }
  const estimatedDateInput = document.getElementById('form-estimated-date');
  const estimatedDate = estimatedDateInput?.value.trim() || '';
  clearEstimatedDateError();

  const submitBtn = document.getElementById('save-order-submit-btn');
  submitBtn.disabled = true;
  submitBtn.innerHTML = `<span>${escapeHTML(t('common.saving'))}</span>`;
  try {
    const existingOrderId = document.getElementById('form-order-id').value.trim();
    const existingOrderRecord = existingOrderId ? allOrders.find((o) => o.id === existingOrderId) : null;
    const ticketCode = (
      existingOrderRecord?.ticket_code ||
      lockedOrderTicketCode ||
      document.getElementById('form-ticket-code').value
    )
      .trim()
      .toUpperCase();
    const customerName = document.getElementById('form-customer-name').value.trim();
    const customerPhone = normalizePhone(document.getElementById('form-customer-phone').value);
    const customerEmail = normalizeOptionalEmail(document.getElementById('form-customer-email')?.value || '');
    const notes = document.getElementById('form-notes').value.trim();
    const paidAmount = roundCurrencyAmount(Number(document.getElementById('form-paid-amount').value || 0));
    const orderType = getSelectedFormOrderType();
    const inboundCourier = orderType === 'mail_in' ? document.getElementById('form-inbound-courier')?.value.trim() || null : null;
    const inboundTracking = orderType === 'mail_in' ? document.getElementById('form-inbound-tracking')?.value.trim() || null : null;
    const outboundCourier = orderType === 'mail_in' ? document.getElementById('form-outbound-courier')?.value || null : null;
    const outboundTracking = orderType === 'mail_in' ? document.getElementById('form-outbound-tracking')?.value.trim() || null : null;
    const initialStatus = 'received';

    if (!ticketCode) throw new Error(t('orderForm.ticketRequired'));
    if (!estimatedDate || !parseLocalDateKey(estimatedDate)) throw new Error(t('orderForm.deadlineRequired'));
    if (!customerName) throw new Error(t('customers.nameRequired'));
    if (!customerPhone || customerPhone.length < 10) throw new Error(t('orderForm.phoneInvalid'));
    if (customerEmail && !isValidEmailFormat(customerEmail)) throw new Error(t('customers.emailInvalid'));
    if (!Number.isFinite(paidAmount) || paidAmount < 0) throw new Error(t('orderForm.dpInvalid'));

    await findCustomerByPhone(customerPhone);

    const itemRows = Array.from(formItemsContainer.querySelectorAll('.item-row'));
    if (!itemRows.length) throw new Error(t('orderForm.minOneItem'));

    const orderId = existingOrderId || crypto.randomUUID();

    // Photos upload before the DB RPC so existing order rows stay intact if storage fails.
    const itemsPayload = [];
    for (const row of itemRows) {
      const garmentName = row.querySelector('[data-field="garment_name"]').value.trim();
      const serviceType = row.querySelector('[data-field="service_type"]').value.trim();
      const specsRaw = row.querySelector('[data-field="measurement_specs"]').value;
      const price = roundCurrencyAmount(Number(row.querySelector('[data-field="price"]').value || 0));
      if (!garmentName) throw new Error(t('orderForm.garmentRequired'));
      if (!serviceType) throw new Error(t('orderForm.serviceRequired'));
      if (!Number.isFinite(price) || price < 0) throw new Error(t('orderForm.priceInvalid'));

      let beforePath = row.dataset.existingBeforePath || null;
      let afterPath = row.dataset.existingAfterPath || null;
      const beforeFile = row.querySelector('[data-file="before"]').files[0];
      const afterFile = row.querySelector('[data-file="after"]').files[0];
      if (beforeFile) beforePath = await uploadGarmentPhoto(beforeFile, orderId, 'before');
      if (afterFile) afterPath = await uploadGarmentPhoto(afterFile, orderId, 'after');

      itemsPayload.push({
        item_id: row.dataset.itemId || null,
        garment_name: garmentName,
        service_type: serviceType,
        measurement_specs: parseMeasurementSpecs(specsRaw),
        price,
        before_photo_path: beforePath,
        after_photo_path: afterPath,
      });
    }

    const tenantId = getActiveTenantId();
    if (!tenantId) throw new Error(t('common.noActiveTenant'));

    const { data: savedOrderId, error: saveError } = await supabase.rpc('save_order_with_items', {
      p_tenant_id: tenantId,
      p_order_id: orderId,
      p_ticket_code: ticketCode,
      p_customer_name: customerName,
      p_customer_phone: customerPhone,
      p_estimated_done_date: estimatedDate,
      p_notes: notes,
      p_paid_amount: paidAmount,
      p_items: itemsPayload,
      p_order_type: orderType,
      p_inbound_courier: inboundCourier,
      p_inbound_tracking: inboundTracking,
      p_outbound_courier: outboundCourier,
      p_outbound_tracking: outboundTracking,
      p_initial_status: existingOrderId ? null : initialStatus,
    });
    if (saveError) throw saveError;
    if (!savedOrderId) throw new Error(t('orderForm.noIdReturned'));

    const isWarranty = isOrderFormWarranty();
    const warrantySourceOrderId =
      isWarranty && document.getElementById('form-warranty-source-order-id')?.value.trim()
        ? document.getElementById('form-warranty-source-order-id').value.trim()
        : null;
    const manualDiscount = isWarranty
      ? 0
      : roundCurrencyAmount(
          Math.max(0, Number(document.getElementById('form-manual-discount')?.value || 0))
        );
    const voucherCodeToApply = isWarranty ? null : activeAppliedVoucher?.code || null;

    let appliedSummary = null;
    if (voucherCodeToApply || manualDiscount > 0 || isWarranty || existingOrderId) {
      const { data: voucherSummary, error: voucherErr } = await supabase.rpc('apply_order_voucher_and_discount', {
        p_tenant_id: tenantId,
        p_order_id: savedOrderId,
        p_voucher_code: voucherCodeToApply,
        p_manual_discount: manualDiscount,
        p_is_warranty: isWarranty,
        p_warranty_source_order_id: warrantySourceOrderId,
      });
      if (voucherErr) {
        const msg = String(voucherErr.message || '');
        if (msg.includes('VOUCHER_NOT_FOUND')) throw new Error(t('orderForm.voucherNotFound'));
        if (msg.includes('VOUCHER_ALREADY_USED')) throw new Error(t('orderForm.voucherAlreadyUsed'));
        if (msg.includes('VOUCHER_EXPIRED')) throw new Error(t('orderForm.voucherExpired'));
        if (msg.includes('VOUCHER_INACTIVE')) throw new Error(t('orderForm.voucherInactive'));
        throw voucherErr;
      }
      appliedSummary = voucherSummary;
    }

    // Persist optional customer email on order & customer profile via owner/admin RLS without changing RPC signature.
    if (customerEmail || existingOrderId) {
      await supabase
        .from('orders')
        .update({ customer_email: customerEmail || null })
        .eq('id', savedOrderId)
        .eq('tenant_id', tenantId);
    }
    if (customerEmail) {
      await supabase
        .from('customers')
        .update({ email: customerEmail, updated_at: new Date().toISOString() })
        .eq('tenant_id', tenantId)
        .eq('phone', customerPhone);
    }

    clearOrderDraft(tenantId);
    draftBanner?.classList.add('hidden');
    closeOrderModal();
    await fetchOrders();

    if (!existingOrderId) {
      const itemsSubtotal = itemsPayload.reduce((sum, item) => sum + Number(item.price || 0), 0);
      const finalDiscount = Number(appliedSummary?.discount_amount || 0);
      const totalAmount =
        appliedSummary && appliedSummary.total_amount !== undefined
          ? Number(appliedSummary.total_amount)
          : Math.max(0, itemsSubtotal - finalDiscount);
      const savedOrder =
        allOrders.find((o) => o.id === savedOrderId) || {
          id: savedOrderId,
          ticket_code: ticketCode,
          customer_name: customerName,
          customer_phone: customerPhone,
          customer_email: customerEmail || null,
          order_type: orderType,
          inbound_courier: inboundCourier || null,
          inbound_tracking: inboundTracking || null,
          outbound_courier: outboundCourier || null,
          outbound_tracking: outboundTracking || null,
          estimated_done_date: estimatedDate,
          received_at: new Date().toISOString(),
          total_amount: totalAmount,
          paid_amount: paidAmount,
          discount_amount: finalDiscount,
          voucher_code: appliedSummary?.voucher_code || null,
          is_warranty: isWarranty,
          payment_status:
            totalAmount <= 0 || paidAmount >= totalAmount
              ? 'paid'
              : paidAmount > 0
                ? 'dp'
                : 'unpaid',
          order_items: itemsPayload,
        };
      const waReceiptUrl = buildReceiptWhatsAppUrl(savedOrder);
      if (waReceiptUrl) {
        window.location.href = waReceiptUrl;
      } else {
        openReceiptModal(savedOrder, { justCreated: true });
      }
    }
  } catch (err) {
    alert(t('orderForm.saveFailed', { message: formatQuotaError(err?.message) }));
  } finally {
    submitBtn.disabled = false;
    submitBtn.innerHTML = `<i data-lucide="check" class="w-4 h-4" aria-hidden="true"></i><span>${escapeHTML(t('orderForm.saveBtn'))}</span>`;
    if (window.lucide) window.lucide.createIcons();
  }
}

const triggerAutoSaveDraft = debounce(() => {
  // Never overwrite the new-order draft while editing an existing order.
  const existingId = document.getElementById('form-order-id')?.value;
  if (existingId) return;

  const items = Array.from(formItemsContainer.querySelectorAll('.item-row')).map((row) => ({
    garment_name: row.querySelector('[data-field="garment_name"]')?.value || '',
    service_type: row.querySelector('[data-field="service_type"]')?.value || '',
    measurement_specs: parseMeasurementSpecs(row.querySelector('[data-field="measurement_specs"]')?.value || ''),
    price: Number(row.querySelector('[data-field="price"]')?.value || 0),
  }));

  const tenantId = getActiveTenantId();
  if (!tenantId) return;

  saveOrderDraft(
    {
      ticket_code: lockedOrderTicketCode || document.getElementById('form-ticket-code')?.value || '',
      customer_name: document.getElementById('form-customer-name')?.value || '',
      customer_phone: document.getElementById('form-customer-phone')?.value || '',
      customer_email: document.getElementById('form-customer-email')?.value || '',
      estimated_done_date: document.getElementById('form-estimated-date')?.value || '',
      notes: document.getElementById('form-notes')?.value || '',
      paid_amount: Number(document.getElementById('form-paid-amount')?.value || 0),
      manual_discount: isOrderFormWarranty() ? 0 : Number(document.getElementById('form-manual-discount')?.value || 0),
      is_warranty: isOrderFormWarranty(),
      warranty_source_order_id: document.getElementById('form-warranty-source-order-id')?.value || '',
      warranty_source_ticket: activeOrderWarrantySourceTicket || '',
      order_type: getSelectedFormOrderType(),
      inbound_courier: document.getElementById('form-inbound-courier')?.value || '',
      inbound_tracking: document.getElementById('form-inbound-tracking')?.value || '',
      outbound_courier: document.getElementById('form-outbound-courier')?.value || '',
      outbound_tracking: document.getElementById('form-outbound-tracking')?.value || '',
      items,
    },
    tenantId
  );
}, 500);

function checkSavedDraftBanner() {
  const tenantId = getActiveTenantId();
  const draft = loadOrderDraft(tenantId);
  if (draft && draft.data && (draft.data.customer_name || draft.data.items?.length)) {
    if (draftSavedTime) {
      draftSavedTime.textContent = t('draft.savedDetail', {
        name: draft.data.customer_name || draft.data.ticket_code,
        time: formatDateID(draft.savedAt, true),
      });
    }
    draftBanner?.classList.remove('hidden');
  } else {
    draftBanner?.classList.add('hidden');
  }
}

function openPaymentModal(order) {
  if (!paymentModal) return;
  rememberTrigger();
  const total = Number(order.total_amount || 0);
  const currentPaid = Number(order.paid_amount || 0);
  const remaining = roundCurrencyAmount(Math.max(0, total - currentPaid));

  document.getElementById('pay-order-id').value = order.id;
  document.getElementById('pay-modal-ticket').textContent = `${order.ticket_code} | ${order.customer_name}`;
  document.getElementById('pay-total-display').textContent = formatCurrency(total);
  document.getElementById('pay-current-display').textContent = formatCurrency(currentPaid);
  document.getElementById('pay-remaining-display').textContent = formatCurrency(remaining);

  syncCurrencyInputs(paymentModal);
  const paidInput = document.getElementById('pay-new-paid-input');
  paidInput.value = formatOptionalNumericValue(remaining);
  payFullQuickBtn.dataset.totalAmount = String(remaining);

  paymentModal.classList.remove('hidden');
  paidInput.focus();
  if (window.lucide) window.lucide.createIcons();
}

async function handlePaymentSubmit(e) {
  e.preventDefault();
  const orderId = document.getElementById('pay-order-id').value;
  const newPaidAmount = roundCurrencyAmount(Number(document.getElementById('pay-new-paid-input').value || 0));
  const payMethod = paymentForm.querySelector('input[name="pay_method"]:checked')?.value || 'Tunai';
  const targetOrder = allOrders.find((o) => o.id === orderId);
  if (!targetOrder) return;
  const remaining = roundCurrencyAmount(
    Math.max(0, Number(targetOrder.total_amount || 0) - Number(targetOrder.paid_amount || 0))
  );
  if (!Number.isFinite(newPaidAmount) || newPaidAmount <= 0 || Math.abs(newPaidAmount - remaining) > 0.0001) {
    alert(t('payment.exactAmountError', { amount: formatCurrency(remaining) }));
    return;
  }

  const submitBtn = paymentForm.querySelector('[type="submit"]');
  if (submitBtn) submitBtn.disabled = true;
  try {
    const tenantId = getActiveTenantId();
    if (!tenantId) throw new Error(t('common.noActiveTenant'));
    const idempotencyKey = `settlement:${orderId}:${crypto.randomUUID()}`;
    const { error } = await supabase.rpc('record_order_payment_v3', {
      p_tenant_id: tenantId,
      p_order_id: orderId,
      p_amount: remaining,
      p_payment_type: 'pelunasan',
      p_pay_method: payMethod,
      p_note: 'Pelunasan dari daftar order',
      p_idempotency_key: idempotencyKey,
    });
    if (error) throw error;
    closePaymentModal();
    await fetchOrders();
  } catch (err) {
    alert(t('payment.saveFailed', { message: err.message }));
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

// Manual cash entries only; order payments post through record_order_payment_v3 RPC.
let editingCashTransactionId = null;
let currentCashRows = [];

function updateCashCategoryOptions() {
  const type = document.getElementById('cash-type')?.value || 'income';
  const select = document.getElementById('cash-category');
  if (select) {
    const currentValue = select.value;
    const options = getCashCategories(type);
    select.innerHTML = options.map(([v, l]) => `<option value="${v}">${escapeHTML(l)}</option>`).join('');
    if (options.some(([v]) => v === currentValue)) {
      select.value = currentValue;
    }
  }
}

function cashPeriodStart(period) {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (period === 'week') start.setDate(start.getDate() - 6);
  if (period === 'month') start.setDate(1);
  return period === 'all' ? null : start;
}

let lastCashTotalBalance = 0;

function updateCashBalanceTargetNote() {
  const noteEl = document.getElementById('cash-balance-target-note');
  if (!noteEl) return;
  const targetVal = Math.max(0, Number(workshopSettings.CASH_BALANCE_TARGET || 0));
  if (targetVal <= 0) {
    noteEl.classList.add('hidden');
    noteEl.textContent = '';
    return;
  }
  const pct = Math.max(0, (lastCashTotalBalance / targetVal) * 100);
  const pctStr = new Intl.NumberFormat(getIntlLocale(), { maximumFractionDigits: 1 }).format(pct);
  noteEl.textContent = t('cash.targetProgressInline', {
    target: formatCurrency(targetVal),
    pct: pctStr,
  });
  noteEl.classList.remove('hidden');
}

async function handleSaveCashTarget() {
  const input = document.getElementById('cash-target-input');
  const btn = document.getElementById('cash-target-save-btn');
  const feedbackEl = document.getElementById('cash-target-feedback');
  const tenantId = getActiveTenantId();
  if (!input || !btn || !tenantId) return;

  const parsed = Math.max(0, Math.round(Number(input.value || 0)));
  btn.disabled = true;
  const labelSpan = btn.querySelector('span');
  if (labelSpan) labelSpan.textContent = t('cash.targetSavingBtn');
  if (feedbackEl) {
    feedbackEl.classList.add('hidden');
    feedbackEl.textContent = '';
  }

  try {
    const saved = await persistCashBalanceTarget(tenantId, parsed);
    workshopSettings.CASH_BALANCE_TARGET = saved;
    input.value = saved > 0 ? String(saved) : '';
    updateCashBalanceTargetNote();
    if (feedbackEl) {
      feedbackEl.textContent = t('cash.targetSaved');
      feedbackEl.className = 'text-xs mt-1 mt-success-text font-medium';
    }
  } catch (err) {
    if (feedbackEl) {
      feedbackEl.textContent = t('cash.targetSaveFailed', { message: err?.message || t('common.genericError') });
      feedbackEl.className = 'text-xs mt-1 mt-danger-text font-medium';
    }
  } finally {
    btn.disabled = false;
    if (labelSpan) labelSpan.textContent = t('cash.targetSaveBtn');
  }
}

function renderCashTransactionsList() {
  const target = document.getElementById('cash-transactions');
  const tenantId = getActiveTenantId();
  if (!target || !tenantId) return;

  const rawQuery = String(document.getElementById('cash-search-input')?.value || '').trim();
  const q = rawQuery.toLocaleLowerCase();

  const decorated = currentCashRows.map((x) => {
    const linkedOrder = x.order_id ? allOrders.find((o) => o.id === x.order_id) : null;
    const customerName = String(linkedOrder?.customer_name || '').trim();
    let label = x.description || getCashCategoryLabel(x.category);
    if (customerName && !label.toLocaleLowerCase().includes(customerName.toLocaleLowerCase())) {
      label = `${label} - ${customerName}`;
    }
    const categoryLabel = getCashCategoryLabel(x.category);
    const methodLabel = getPaymentMethodLabel(x.payment_method || 'Tunai');
    const sourceLabel =
      x.source_type === 'shop_order'
        ? t('cash.sourceShop')
        : x.order_id
          ? t('cash.sourceOrder')
          : t('cash.sourceManual');
    const dateLabel = formatDateID(x.occurred_at, true);
    const searchHaystack = `${label} ${categoryLabel} ${methodLabel} ${sourceLabel} ${dateLabel} ${x.amount || ''}`.toLocaleLowerCase();
    return { x, label, categoryLabel, methodLabel, sourceLabel, dateLabel, searchHaystack };
  });

  const filtered = q ? decorated.filter((item) => item.searchHaystack.includes(q)) : decorated;
  const allowCashDelete = canDeleteCash();
  const allowCashEdit = isAdminOrOwnerRole();

  target.innerHTML = filtered.length
    ? filtered
        .map(({ x, label, categoryLabel, methodLabel, sourceLabel, dateLabel }) => {
          const isManualRow = x.source_type === 'manual' && !x.order_id;
          const canEditRow = allowCashEdit && isManualRow;
          const canDeleteRow = allowCashDelete && isManualRow;
          return `<div class="flex items-center justify-between gap-3 py-3 border-b last:border-0" style="border-color: var(--mt-border);">
            <div class="min-w-0">
              <p class="text-sm font-semibold mt-text">${escapeHTML(label)}</p>
              <p class="text-xs mt-muted">${escapeHTML(dateLabel)} · ${escapeHTML(categoryLabel)} · ${escapeHTML(methodLabel)} · ${escapeHTML(sourceLabel)}</p>
            </div>
            <div class="mt-cash-row-right">
              <b class="text-sm font-mono-code whitespace-nowrap ${x.transaction_type === 'income' ? 'mt-success-text' : 'mt-danger-text'}">${x.transaction_type === 'income' ? '+' : '-'}${escapeHTML(formatCurrency(x.amount))}</b>
              ${
                canEditRow
                  ? `<button type="button" data-edit-cash="${escapeHTML(x.id)}" title="${escapeHTML(t('cash.editBtn'))}" aria-label="${escapeHTML(t('cash.editAria', { desc: label }))}" class="mt-btn-icon mt-btn-secondary">
                      <i data-lucide="pencil" class="w-4 h-4" aria-hidden="true"></i>
                    </button>`
                  : ''
              }
              ${
                canDeleteRow
                  ? `<button type="button" data-delete-cash="${escapeHTML(x.id)}" data-delete-cash-desc="${escapeHTML(label)}" data-delete-cash-amount="${escapeHTML(formatCurrency(x.amount))}" title="${escapeHTML(t('cash.deleteBtn'))}" aria-label="${escapeHTML(t('cash.deleteAria', { desc: label }))}" class="mt-btn-icon mt-btn-danger-ghost">
                      <i data-lucide="trash-2" class="w-4 h-4" aria-hidden="true"></i>
                    </button>`
                  : ''
              }
            </div>
          </div>`;
        })
        .join('')
    : `<p class="text-sm mt-muted py-5 text-center">${escapeHTML(
        q ? t('cash.noSearchMatches', { query: rawQuery }) : t('reports.noTransactions')
      )}</p>`;

  target.querySelectorAll('[data-edit-cash]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const txId = btn.getAttribute('data-edit-cash');
      const tx = currentCashRows.find((row) => row.id === txId);
      if (tx) openCashModal(tx);
    });
  });

  target.querySelectorAll('[data-delete-cash]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const txId = btn.getAttribute('data-delete-cash');
      const desc = btn.getAttribute('data-delete-cash-desc') || '';
      const amountLabel = btn.getAttribute('data-delete-cash-amount') || '';
      if (!txId || !confirm(t('cash.deleteConfirm', { desc, amount: amountLabel }))) return;
      btn.disabled = true;
      try {
        const { error: delErr } = await supabase.rpc('delete_manual_cash_transaction', {
          p_tenant_id: tenantId,
          p_transaction_id: txId,
        });
        if (delErr) throw delErr;
        await renderCash();
      } catch (err) {
        alert(t('cash.deleteFailed', { message: err.message || t('common.genericError') }));
        btn.disabled = false;
      }
    });
  });

  if (window.lucide) window.lucide.createIcons();
}

async function renderCash() {
  const target = document.getElementById('cash-transactions');
  const tenantId = getActiveTenantId();
  if (!target || !tenantId) return;
  const targetInput = document.getElementById('cash-target-input');
  if (targetInput && document.activeElement !== targetInput) {
    const savedTarget = Math.max(0, Number(workshopSettings.CASH_BALANCE_TARGET || 0));
    targetInput.value = savedTarget > 0 ? String(savedTarget) : '';
  }
  target.innerHTML = `<p class="text-sm mt-muted" role="status">${escapeHTML(t('cash.loading'))}</p>`;
  try {
    const period = document.getElementById('cash-period')?.value || 'week';
    let query = supabase
      .from('cash_transactions')
      .select('*')
      .eq('tenant_id', tenantId)
      .order('occurred_at', { ascending: false });
    const start = cashPeriodStart(period);
    if (start) query = query.gte('occurred_at', start.toISOString());
    const { data, error } = await query;
    if (error) throw error;
    const rows = data || [];
    currentCashRows = rows;
    const { data: allRows, error: allError } = await supabase
      .from('cash_transactions')
      .select('transaction_type,amount')
      .eq('tenant_id', tenantId);
    if (allError) throw allError;

    const periodIncome = rows
      .filter((x) => x.transaction_type === 'income')
      .reduce((a, x) => a + Number(x.amount || 0), 0);
    const periodExpense = rows
      .filter((x) => x.transaction_type === 'expense')
      .reduce((a, x) => a + Number(x.amount || 0), 0);
    const balance = (allRows || []).reduce(
      (a, x) => a + (x.transaction_type === 'income' ? 1 : -1) * Number(x.amount || 0),
      0
    );
    lastCashTotalBalance = balance;

    document.getElementById('cash-income').textContent = formatCurrency(periodIncome);
    document.getElementById('cash-expense').textContent = formatCurrency(periodExpense);
    document.getElementById('cash-balance').textContent = formatCurrency(balance);
    updateCashBalanceTargetNote();
    renderCashTransactionsList();
  } catch (err) {
    target.innerHTML = `<div role="alert" class="text-sm mt-danger-text flex items-center justify-between gap-2">
      <span>${escapeHTML(t('cash.loadFailed', { message: err.message || '' }))}</span>
      <button type="button" data-retry-cash class="mt-btn mt-btn-secondary text-xs">${escapeHTML(t('common.reload'))}</button>
    </div>`;
    target.querySelector('[data-retry-cash]')?.addEventListener('click', renderCash);
  }
}

function openCashModal(tx = null) {
  rememberTrigger();
  const isEditing = Boolean(tx && tx.id);
  editingCashTransactionId = isEditing ? tx.id : null;

  const titleEl = document.getElementById('cash-modal-title');
  if (titleEl) titleEl.textContent = isEditing ? t('cash.editModalTitle') : t('cash.modalTitle');
  const submitEl = document.getElementById('cash-submit-btn');
  if (submitEl) submitEl.textContent = isEditing ? t('cash.editSaveBtn') : t('cash.saveBtn');

  document.getElementById('cash-form')?.reset();
  const typeEl = document.getElementById('cash-type');
  if (typeEl) typeEl.value = isEditing && tx.transaction_type === 'expense' ? 'expense' : 'income';
  updateCashCategoryOptions();

  if (isEditing) {
    const catEl = document.getElementById('cash-category');
    if (catEl && tx.category) catEl.value = tx.category;
    const amountEl = document.getElementById('cash-amount');
    if (amountEl) amountEl.value = Number(tx.amount || 0) || '';
    const methodEl = document.getElementById('cash-method');
    if (methodEl && tx.payment_method) methodEl.value = tx.payment_method;
    const descEl = document.getElementById('cash-description');
    if (descEl) descEl.value = tx.description || '';
  }

  const modal = document.getElementById('cash-modal');
  if (modal) syncCurrencyInputs(modal);
  modal?.classList.remove('hidden');
  document.getElementById('cash-amount')?.focus();
}

async function submitCashForm(e) {
  e.preventDefault();
  const btn = e.submitter || document.getElementById('cash-submit-btn');
  if (btn) btn.disabled = true;
  try {
    const tenantId = getActiveTenantId();
    if (!tenantId) throw new Error(t('common.noActiveTenant'));
    const commonArgs = {
      p_tenant_id: tenantId,
      p_transaction_type: document.getElementById('cash-type').value,
      p_category: document.getElementById('cash-category').value,
      p_amount: roundCurrencyAmount(Number(document.getElementById('cash-amount').value)),
      p_payment_method: document.getElementById('cash-method').value,
      p_description: document.getElementById('cash-description').value.trim() || null,
    };
    const { error } = editingCashTransactionId
      ? await supabase.rpc('update_manual_cash_transaction', {
          ...commonArgs,
          p_transaction_id: editingCashTransactionId,
        })
      : await supabase.rpc('add_manual_cash_transaction', {
          ...commonArgs,
          p_occurred_at: new Date().toISOString(),
        });
    if (error) throw error;
    closeCashModal();
    await renderCash();
  } catch (err) {
    alert(t('cash.saveFailed', { message: err.message }));
  } finally {
    if (btn) btn.disabled = false;
  }
}

function setReceiptWaFeedback(message = '', tone = 'ok') {
  const wrap = document.getElementById('receipt-wa-feedback-wrap');
  const el = document.getElementById('receipt-wa-feedback');
  if (!wrap || !el) return;
  if (!message) {
    el.textContent = '';
    el.className = 'p-3 text-xs font-medium';
    wrap.classList.add('hidden');
    return;
  }
  const cls =
    tone === 'error' ? 'mt-notice-error' : tone === 'warn' ? 'mt-notice-warn' : 'mt-notice-ok';
  el.textContent = message;
  el.className = `${cls} p-3 text-xs font-medium`;
  wrap.classList.remove('hidden');
}

function openReceiptModal(order, { justCreated = false } = {}) {
  if (!receiptModal || !receiptContent) return;
  rememberTrigger();
  currentReceiptOrder = order;
  setReceiptWaFeedback(justCreated ? t('receipt.justSavedHint') : '', 'ok');

  const items = order.order_items || [];
  const total = Number(order.total_amount || 0);
  const discountAmount = Math.max(0, Number(order.discount_amount || 0));
  const itemsSubtotal = items.reduce((sum, item) => sum + Number(item.price || 0), 0);
  const displaySubtotal = itemsSubtotal > 0 ? itemsSubtotal : total + discountAmount;
  const paid = Number(order.paid_amount || 0);
  const remaining = Math.max(0, total - paid);
  const payMeta = getPaymentStatusMeta(order.payment_status);
  const discountLabelText = order.voucher_code
    ? t('receipt.discountWithCode', { code: order.voucher_code })
    : t('receipt.discount');

  const itemsRowsHTML = items
    .map(
      (it, idx) => `
      <div class="flex justify-between items-start gap-2 py-2 mt-seam-b">
        <div>
          <p class="font-semibold mt-text">${idx + 1}. ${escapeHTML(it.garment_name)}</p>
          <p class="text-xs mt-muted">${escapeHTML(it.service_type)}</p>
        </div>
        <span class="font-mono-code text-xs font-semibold mt-text shrink-0">${escapeHTML(formatCurrency(it.price))}</span>
      </div>
    `
    )
    .join('');

  receiptContent.innerHTML = `
    <div class="text-center pb-3 mt-seam-b">
      ${workshopSettings.LOGO ? `<img src="${workshopSettings.LOGO}" width="56" height="56" alt="${escapeHTML(t('common.logoAlt', { name: workshopSettings.NAME }))}" class="w-14 h-14 object-contain mx-auto mb-2">` : ''}
      <h3 class="font-bold text-base mt-text">${escapeHTML(workshopSettings.NAME)}</h3>
      <p class="text-xs mt-muted">${escapeHTML(workshopSettings.TAGLINE)}</p>
      <p class="text-xs mt-muted">${escapeHTML(workshopSettings.ADDRESS)}</p>
      <p class="text-xs mt-muted">${escapeHTML(workshopSettings.OPENING_HOURS)}</p>
    </div>

    <div class="grid grid-cols-2 gap-y-1.5 text-xs">
      <span class="mt-muted">${escapeHTML(t('receipt.ticketNo'))}</span>
      <span class="font-mono-code font-bold text-right mt-text">${escapeHTML(order.ticket_code)}</span>

      <span class="mt-muted">${escapeHTML(t('receipt.customer'))}</span>
      <span class="mt-customer-name-compact text-right">${escapeHTML(order.customer_name)}</span>

      ${
        order.order_type === 'mail_in'
          ? `<span class="mt-muted">${escapeHTML(t('receipt.orderType'))}</span>
             <span class="font-semibold text-right mt-text">${escapeHTML(t('orderType.mail_in'))}</span>`
          : ''
      }
      ${
        order.order_type === 'mail_in' && (order.inbound_courier || order.inbound_tracking)
          ? `<span class="mt-muted">${escapeHTML(t('receipt.inboundInfo'))}</span>
             <span class="font-mono-code text-right mt-text">${escapeHTML([order.inbound_courier, order.inbound_tracking].filter(Boolean).join(' - '))}</span>`
          : ''
      }
      ${
        order.order_type === 'mail_in' && (order.outbound_courier || order.outbound_tracking)
          ? `<span class="mt-muted">${escapeHTML(t('receipt.outboundInfo'))}</span>
             <span class="font-mono-code text-right mt-text">${escapeHTML([order.outbound_courier, order.outbound_tracking].filter(Boolean).join(' - '))}</span>`
          : ''
      }

      ${
        order.is_warranty
          ? `<span class="mt-muted">${escapeHTML(t('receipt.warrantyRow'))}</span>
             <span class="text-right"><span class="mt-badge mt-badge-warranty">${escapeHTML(t('warranty.badge'))}</span></span>`
          : ''
      }
      <span class="mt-muted">${escapeHTML(t('receipt.receivedDate'))}</span>
      <span class="text-right mt-text">${escapeHTML(formatDateID(order.created_at))}</span>

      <span class="mt-muted">${escapeHTML(t('receipt.targetDone'))}</span>
      <span class="font-semibold text-right mt-text">${escapeHTML(formatDateID(order.estimated_done_date))}</span>
    </div>

    <div class="pt-3 mt-seam-t">
      <p class="text-xs font-bold mt-text mb-1">${escapeHTML(t('receipt.serviceDetails'))}</p>
      ${itemsRowsHTML}
    </div>

    <div class="space-y-1.5 text-xs pt-1">
      ${
        discountAmount > 0
          ? `<div class="flex justify-between">
               <span class="mt-muted">${escapeHTML(t('receipt.subtotal'))}</span>
               <span class="font-mono-code font-semibold mt-text">${escapeHTML(formatCurrency(displaySubtotal))}</span>
             </div>
             <div class="flex justify-between mt-discount-row font-semibold">
               <span>${escapeHTML(discountLabelText)}</span>
               <span class="font-mono-code">-${escapeHTML(formatCurrency(discountAmount))}</span>
             </div>`
          : ''
      }
      <div class="flex justify-between">
        <span class="mt-muted">${escapeHTML(t('receipt.totalBill'))}</span>
        <span class="font-mono-code font-bold mt-text">${escapeHTML(formatCurrency(total))}</span>
      </div>
      <div class="flex justify-between">
        <span class="mt-muted">${escapeHTML(t('receipt.paid'))}</span>
        <span class="font-mono-code mt-success-text font-semibold">${escapeHTML(formatCurrency(paid))}</span>
      </div>
      <div class="flex justify-between text-sm pt-2 mt-seam-t">
        <span class="font-bold mt-text">${escapeHTML(t('receipt.remaining'))}</span>
        <span class="font-mono-code font-bold mt-accent">${escapeHTML(formatCurrency(remaining))}</span>
      </div>
      <div class="pt-2 text-center">
        <span class="${payMeta.badgeClass}">${escapeHTML(t('receipt.statusBadge', { status: payMeta.label }))}</span>
      </div>
    </div>

    <p class="text-xs text-center mt-muted pt-3 mt-seam-t">
      ${escapeHTML(t('receipt.trackNote'))}<br />
      <span class="font-mono-code mt-text">${escapeHTML(getPublicTrackingUrl())}</span>
    </p>
    <p class="mt-4 pt-2 mt-seam-t text-center text-xs mt-muted">${escapeHTML(t('common.byMendTrack'))}</p>
  `;

  receiptModal.classList.remove('hidden');
  (justCreated ? copyReceiptWaBtn : closeReceiptModalBtn)?.focus();
  if (window.lucide) window.lucide.createIcons();
}

function buildReceiptWhatsAppUrl(order) {
  if (!order) return '';
  const phone = normalizePhone(order.customer_phone || '');
  if (!phone) return '';

  const items = order.order_items || [];
  const total = Number(order.total_amount || 0);
  const paid = Number(order.paid_amount || 0);
  const remaining = Math.max(0, total - paid);
  const trackingUrl = getPublicTrackingUrl();

  const itemLines = items
    .map((it, idx) => `${idx + 1}. ${it.garment_name} (${it.service_type}) - ${formatCurrency(it.price)}`)
    .join('\n');

  const discountAmount = Math.max(0, Number(order.discount_amount || 0));
  const itemsSubtotal = items.reduce((sum, it) => sum + Number(it.price || 0), 0);
  const discountDetails = discountAmount > 0 || order.voucher_code
    ? `${t('wa.discountLine', {
        subtotal: formatCurrency(itemsSubtotal > 0 ? itemsSubtotal : total + discountAmount),
        codePart: order.voucher_code ? ` (${order.voucher_code})` : '',
        discount: formatCurrency(discountAmount),
      })}\n`
    : '';

  let receiptText = t('wa.receiptMessage', {
    store: workshopSettings.NAME,
    ticket: order.ticket_code,
    customer: order.customer_name,
    targetDate: formatDateID(order.estimated_done_date),
    items: itemLines,
    discountDetails,
    total: formatCurrency(total),
    paid: formatCurrency(paid),
    remaining: formatCurrency(remaining),
    trackingUrl,
    address: workshopSettings.ADDRESS,
    hours: workshopSettings.OPENING_HOURS,
  });

  const extraLines = [];
  if (order.is_warranty) extraLines.push(t('wa.warrantyLine'));
  if (order.order_type === 'mail_in') {
    extraLines.push(t('wa.mailInLineType'));
    const inboundVal = [order.inbound_courier, order.inbound_tracking].filter(Boolean).join(' - ');
    const outboundVal = [order.outbound_courier, order.outbound_tracking].filter(Boolean).join(' - ');
    if (inboundVal) extraLines.push(t('wa.mailInLineInbound', { value: inboundVal }));
    if (outboundVal) extraLines.push(t('wa.mailInLineOutbound', { value: outboundVal }));
    if (!order.inbound_tracking && workshopSettings.ADDRESS) {
      extraLines.push(t('wa.mailInSendAddressHint', { address: workshopSettings.ADDRESS }));
    }
  }
  if (extraLines.length) {
    receiptText = `${receiptText}\n\n${extraLines.join('\n')}`;
  }

  return buildWhatsAppLink(phone, receiptText);
}

function handleSendReceiptViaWA() {
  if (!currentReceiptOrder) return;
  const waUrl = buildReceiptWhatsAppUrl(currentReceiptOrder);
  if (!waUrl) {
    setReceiptWaFeedback(t('receipt.phoneMissingWarn'), 'warn');
    return;
  }
  window.location.href = waUrl;
}

// Stage 4: Hybrid Pricing Lookup & Admin Quote Requests Queue / Builder
function findActiveServiceByName(rawName) {
  const target = String(rawName || '').trim().toLocaleLowerCase();
  if (!target) return null;
  return (
    activeServiceCatalog.find(
      (svc) => String(svc.name || '').trim().toLocaleLowerCase() === target
    ) || null
  );
}

function updateQuotesSidebarBadge() {
  const badge = document.getElementById('sidebar-quotes-badge');
  if (!badge) return;
  const pendingCount = allQuoteRequests.filter(
    (q) => q.status === 'new' || q.status === 'revision_requested'
  ).length;
  badge.textContent = String(pendingCount);
  badge.classList.toggle('hidden', pendingCount <= 0);
}

async function fetchQuoteRequests(options = {}) {
  const tenantId = getActiveTenantId();
  if (!tenantId) return;
  const listEl = document.getElementById('quotes-list-container');
  if (!options.silent && listEl && currentAppPage === 'quotes') {
    listEl.innerHTML = `<p class="text-sm mt-muted" role="status">${escapeHTML(t('quotes.loading'))}</p>`;
  }

  try {
    const { data, error } = await supabase
      .from('quote_requests')
      .select(
        'id, tenant_id, quote_code, approval_token, status, customer_name, customer_phone, customer_email, order_type, garment_name, requested_service, customer_notes, intake_photo_path, damage_pins, quoted_items, quoted_total, estimated_days, estimated_done_date, workshop_notes, customer_decision_note, quoted_at, decided_at, converted_order_id, created_at, updated_at, intake_source, claim_type, partner_brand_name, partner_order_ref'
      )
      .eq('tenant_id', tenantId)
      .order('created_at', { ascending: false });

    if (error) throw error;
    allQuoteRequests = data || [];
    updateQuotesSidebarBadge();
    if (currentAppPage === 'quotes') {
      renderQuoteRequestsList();
    }
  } catch (err) {
    console.error('Gagal memuat permintaan quote:', err);
    if (!options.silent && listEl && currentAppPage === 'quotes') {
      listEl.innerHTML = `<div class="mt-notice-error p-4 text-sm">${escapeHTML(
        t('quotes.loadFailed', { message: err.message || '' })
      )}</div>`;
    }
  }
}

function renderQuoteRequestsList() {
  const listEl = document.getElementById('quotes-list-container');
  if (!listEl) return;

  const phoneCtx = buildPhoneSearchContext(quoteSearchQuery);
  const filtered = allQuoteRequests.filter((q) => {
    if (quoteStatusFilter !== 'all' && q.status !== quoteStatusFilter) return false;
    if (quoteSearchQuery) {
      const hay = [
        q.quote_code,
        q.customer_name,
        q.customer_phone,
        q.garment_name,
        q.requested_service,
        q.partner_brand_name,
        q.partner_order_ref,
      ]
        .join(' ')
        .toLowerCase();
      const phoneMatches = matchesPhoneSearch(q.customer_phone, phoneCtx);
      if (!hay.includes(quoteSearchQuery) && !phoneMatches) return false;
    }
    return true;
  });

  if (!filtered.length) {
    listEl.innerHTML = `<div class="mt-card p-8 text-center text-sm mt-muted">${escapeHTML(t('quotes.empty'))}</div>`;
    return;
  }

  listEl.innerHTML = filtered
    .map((q) => {
      const statusMeta = getQuoteStatusMeta(q.status);
      const isMailIn = q.order_type === 'mail_in';
      const isEmbedSource = q.intake_source === 'embed';
      const isWarrantyClaim = q.claim_type === 'warranty_claim';
      const typeMeta = getOrderTypeMeta(q.order_type);
      const pinCount = Array.isArray(q.damage_pins) ? q.damage_pins.length : 0;
      const totalNum = Number(q.quoted_total || 0);
      const isFreeWarrantyQuoted = isWarrantyClaim && totalNum === 0 && ['quoted', 'approved'].includes(q.status);
      const convertedOrder = q.converted_order_id
        ? allOrders.find((o) => o.id === q.converted_order_id)
        : null;
      const actionLabel =
        q.status === 'new' || q.status === 'revision_requested'
          ? t('quotes.reviewBtn')
          : t('quotes.viewBtn');
      const partnerParts = [
        q.partner_brand_name ? `${t('quotes.partnerBrandLabel')}: ${q.partner_brand_name}` : '',
        q.partner_order_ref ? `${t('quotes.partnerOrderRefLabel')}: ${q.partner_order_ref}` : '',
      ].filter(Boolean);

      return `<article class="mt-card p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div class="min-w-0 space-y-1">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="font-mono-code font-bold text-sm mt-text">${escapeHTML(q.quote_code)}</span>
            <span class="${statusMeta.badgeClass}">
              <span class="${statusMeta.dotClass}" aria-hidden="true"></span>
              <span>${escapeHTML(statusMeta.label)}</span>
            </span>
            ${isMailIn ? `<span class="${typeMeta.badgeClass}">${escapeHTML(typeMeta.label)}</span>` : ''}
            ${isEmbedSource ? `<span class="mt-badge mt-badge-embed">${escapeHTML(t('quotes.sourceEmbedBadge'))}</span>` : ''}
            ${isWarrantyClaim ? `<span class="mt-badge mt-badge-warranty">${escapeHTML(t('quotes.claimWarrantyBadge'))}</span>` : ''}
            ${
              convertedOrder
                ? `<span class="font-mono-code text-xs font-semibold mt-success-text">${escapeHTML(convertedOrder.ticket_code)}</span>`
                : ''
            }
          </div>
          <p class="text-sm font-semibold mt-text">${escapeHTML(q.customer_name)} <span class="font-mono-code text-xs mt-muted font-medium">+${escapeHTML(q.customer_phone)}</span></p>
          ${
            partnerParts.length
              ? `<p class="text-xs mt-text font-medium">${escapeHTML(partnerParts.join(' · '))}</p>`
              : ''
          }
          <p class="text-xs mt-muted">
            <strong class="mt-text">${escapeHTML(q.garment_name)}</strong>
            ${q.requested_service ? ` · ${escapeHTML(q.requested_service)}` : ''}
            · ${escapeHTML(t('quotes.pinCount', { count: pinCount }))}
            · ${escapeHTML(formatDateID(q.created_at, true))}
          </p>
          ${
            q.status === 'revision_requested' && q.customer_decision_note
              ? `<p class="text-xs mt-accent font-medium pt-0.5">${escapeHTML(t('quotes.revisionAlertTitle'))}: "${escapeHTML(q.customer_decision_note)}"</p>`
              : ''
          }
        </div>
        <div class="mt-quote-card-side shrink-0">
          <p class="font-mono-code text-sm font-bold ${totalNum > 0 || isFreeWarrantyQuoted ? 'mt-text' : 'mt-muted'}">
            ${escapeHTML(
              totalNum > 0
                ? formatCurrency(totalNum)
                : isFreeWarrantyQuoted
                  ? t('quotes.warrantyFreeLabel')
                  : t('quotes.noTotalYet')
            )}
          </p>
          <button type="button" data-open-quote="${q.id}" class="mt-btn ${q.status === 'new' || q.status === 'revision_requested' ? 'mt-btn-primary' : 'mt-btn-secondary'} text-xs">
            <span>${escapeHTML(actionLabel)}</span>
          </button>
        </div>
      </article>`;
    })
    .join('');

  if (window.lucide) window.lucide.createIcons();
}

function openAdminPhotoLightbox(url, titleText = '') {
  const modal = document.getElementById('admin-photo-lightbox');
  const img = document.getElementById('admin-photo-lightbox-img');
  const titleEl = document.getElementById('admin-photo-lightbox-title');
  if (!modal || !img || !url) return;
  rememberTrigger();
  img.src = url;
  if (titleEl && titleText) titleEl.textContent = titleText;
  modal.classList.remove('hidden');
  document.getElementById('close-admin-photo-lightbox')?.focus();
}

function closeAdminPhotoLightbox() {
  const modal = document.getElementById('admin-photo-lightbox');
  const img = document.getElementById('admin-photo-lightbox-img');
  modal?.classList.add('hidden');
  if (img) img.src = '';
  restoreTriggerFocus();
}

function recalculateQuoteBuilderTotal() {
  const container = document.getElementById('quote-builder-items');
  const totalEl = document.getElementById('quote-builder-total');
  if (!container || !totalEl) return 0;
  let total = 0;
  container.querySelectorAll('[data-qfield="price"]').forEach((input) => {
    const val = Number(input.value || 0);
    if (Number.isFinite(val) && val > 0) total += val;
  });
  total = roundCurrencyAmount(total);
  totalEl.textContent = formatCurrency(total);
  return total;
}

function appendQuoteBuilderItemRow(itemData = {}, readonlyMode = false) {
  const container = document.getElementById('quote-builder-items');
  if (!container) return;
  const uid = ++quoteItemRowCounter;
  const currencyMeta = getCurrencyMeta();

  const serviceOptionsHTML = buildCatalogServiceSelectOptionsHTML(itemData.service_type || '');

  const row = document.createElement('div');
  row.className = 'quote-item-row mt-card-muted p-3 space-y-2.5';
  row.innerHTML = `
    <div class="flex items-center justify-between gap-2">
      <span class="text-xs font-mono-code font-bold mt-accent quote-item-label">${escapeHTML(t('common.itemLabel', { number: container.children.length + 1 }))}</span>
      ${
        readonlyMode
          ? ''
          : `<button type="button" data-remove-quote-item class="mt-btn mt-btn-danger-ghost text-xs">${escapeHTML(t('quotes.removeItemBtn'))}</button>`
      }
    </div>
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
      <div>
        <label for="q-garment-${uid}" class="block text-xs font-semibold mt-text mb-1">${escapeHTML(t('orderForm.garmentLabel'))}</label>
        <input id="q-garment-${uid}" type="text" required data-qfield="garment_name" value="${escapeHTML(itemData.garment_name || '')}" ${readonlyMode ? 'readonly disabled' : ''} class="mt-input text-xs" />
      </div>
      <div>
        <label for="q-service-${uid}" class="block text-xs font-semibold mt-text mb-1">${escapeHTML(t('orderForm.serviceLabel'))}</label>
        <select id="q-service-${uid}" required data-qfield="service_type" ${readonlyMode ? 'disabled' : ''} class="mt-select text-xs">${serviceOptionsHTML}</select>
      </div>
    </div>
    <div>
      <label for="q-price-${uid}" class="block text-xs font-semibold mt-text mb-1">${escapeHTML(t('orderForm.itemPricePrefix'))}<span data-currency-label>${escapeHTML(currencyMeta.shortLabel)}</span>) *</label>
      <input id="q-price-${uid}" type="number" data-currency-input="nonneg" inputmode="${currencyMeta.decimals > 0 ? 'decimal' : 'numeric'}" min="0" step="${escapeHTML(currencyMeta.step)}" data-qfield="price" value="${formatOptionalNumericValue(itemData.price)}" placeholder="0" ${readonlyMode ? 'readonly disabled' : ''} class="mt-input font-mono-code text-right font-semibold text-xs" />
    </div>
  `;

  if (!readonlyMode) {
    const svcInput = row.querySelector('[data-qfield="service_type"]');
    const priceInput = row.querySelector('[data-qfield="price"]');
    const maybeAutofillQuotePrice = () => {
      const matched = findActiveServiceByName(svcInput.value);
      if (!matched || Number(matched.base_price || 0) <= 0) return;
      const curRaw = priceInput.value.trim();
      const curNum = Number(curRaw || 0);
      const lastAuto = priceInput.dataset.lastAutoPrice;
      if (curRaw === '' || curNum === 0 || (lastAuto !== undefined && String(curNum) === lastAuto)) {
        const nextPrice = roundCurrencyAmount(Number(matched.base_price));
        priceInput.value = String(nextPrice);
        priceInput.dataset.lastAutoPrice = String(nextPrice);
        recalculateQuoteBuilderTotal();
      }
    };
    svcInput?.addEventListener('change', maybeAutofillQuotePrice);
    svcInput?.addEventListener('input', maybeAutofillQuotePrice);
    priceInput?.addEventListener('input', () => {
      if (
        priceInput.dataset.lastAutoPrice !== undefined &&
        String(Number(priceInput.value || 0)) !== priceInput.dataset.lastAutoPrice
      ) {
        delete priceInput.dataset.lastAutoPrice;
      }
      recalculateQuoteBuilderTotal();
    });
    row.querySelector('[data-remove-quote-item]')?.addEventListener('click', () => {
      if (container.children.length <= 1) {
        alert(t('quotes.minOneItem'));
        return;
      }
      row.remove();
      container.querySelectorAll('.quote-item-label').forEach((el, idx) => {
        el.textContent = t('common.itemLabel', { number: idx + 1 });
      });
      recalculateQuoteBuilderTotal();
    });
  }

  container.appendChild(row);
  recalculateQuoteBuilderTotal();
}

function renderPublishedQuoteBox(quote) {
  const box = document.getElementById('quote-published-link-box');
  const urlInput = document.getElementById('quote-approval-url-input');
  const waLink = document.getElementById('quote-send-wa-link');
  if (!box || !urlInput || !waLink) return;

  const canShowLink = quote && ['quoted', 'revision_requested', 'approved'].includes(quote.status);
  box.classList.toggle('hidden', !canShowLink);
  if (!canShowLink) return;

  const approvalUrl = getQuoteApprovalUrl(quote.approval_token);
  urlInput.value = approvalUrl;

  const items = Array.isArray(quote.quoted_items) ? quote.quoted_items : [];
  const itemsText = items
    .map((it, idx) => `${idx + 1}. ${it.garment_name} (${it.service_type}) - ${formatCurrency(it.price)}`)
    .join('\n');
  let durationLine = '';
  if (quote.estimated_done_date) {
    durationLine = t('quotes.waDurationDate', { date: formatDateID(quote.estimated_done_date) });
  } else if (quote.estimated_days) {
    durationLine = t('quotes.waDurationDays', { days: quote.estimated_days });
  }

  const msg = t('quotes.waMessage', {
    customer: quote.customer_name,
    store: workshopSettings.NAME,
    code: quote.quote_code,
    garment: quote.garment_name,
    items: itemsText,
    total: formatCurrency(quote.quoted_total || 0),
    durationLine,
    url: approvalUrl,
  });
  waLink.href = buildWhatsAppLink(quote.customer_phone, msg);

  const emailRow = document.getElementById('quote-email-status-row');
  if (emailRow) {
    const customerEmail = normalizeOptionalEmail(quote.customer_email);
    if (!customerEmail) {
      emailRow.innerHTML = `<p class="text-xs mt-muted">${escapeHTML(t('quotes.emailNoAddress'))}</p>`;
    } else {
      const latestLog =
        activeQuoteEmailState && activeQuoteEmailState.quoteId === quote.id
          ? activeQuoteEmailState
          : findLatestEmailLog('quote', quote.id, 'quote_published', customerEmail);
      const badgeHtml = latestLog?.status ? renderEmailStatusBadgeHtml(latestLog.status) : '';
      const canResend = quote.status === 'quoted' && latestLog?.status !== 'sending';
      emailRow.innerHTML = `
        <div class="flex flex-wrap items-center gap-2 min-w-0">
          ${badgeHtml}
          <span class="font-mono-code text-xs mt-muted truncate">${escapeHTML(customerEmail)}</span>
        </div>
        ${
          quote.status === 'quoted'
            ? `<button type="button" id="quote-resend-email-btn" ${canResend ? '' : 'disabled'} class="mt-btn mt-btn-secondary mt-quote-email-resend-btn text-xs shrink-0">
                <i data-lucide="mail" class="w-4 h-4" aria-hidden="true"></i>
                <span>${escapeHTML(latestLog?.status === 'sending' ? t('email.resendingBtn') : t('email.resendBtn'))}</span>
              </button>`
            : ''
        }
      `;
      const resendBtn = document.getElementById('quote-resend-email-btn');
      resendBtn?.addEventListener('click', () => handleResendQuoteEmail(quote));
      if (window.lucide) window.lucide.createIcons();
    }
  }
}

async function handleResendQuoteEmail(quote) {
  const tenantId = getActiveTenantId();
  if (!tenantId || !quote || quote.status !== 'quoted') return;
  const email = normalizeOptionalEmail(quote.customer_email);
  if (!email) return;
  activeQuoteEmailState = { quoteId: quote.id, status: 'sending', email };
  renderPublishedQuoteBox(quote);
  const res = await dispatchTransactionalEmail({
    tenant_id: tenantId,
    event_type: 'quote_published',
    quote_id: quote.id,
  });
  activeQuoteEmailState = {
    quoteId: quote.id,
    status: res?.status || 'failed',
    email: res?.recipient_email || email,
  };
  renderPublishedQuoteBox(quote);
  if (isAdminOrOwnerRole()) {
    fetchRecentEmailLogs({ render: currentAppPage === 'team' });
  }
  if (res?.status === 'sent') {
    alert(t('email.resendSentToast', { email: res.recipient_email || email }));
  } else if (res?.status === 'skipped') {
    alert(t('email.resendSkippedToast'));
  } else {
    alert(t('email.resendFailedToast'));
  }
}

async function openQuoteDetailModal(quote) {
  const modal = document.getElementById('quote-detail-modal');
  const tenantId = getActiveTenantId();
  if (!modal || !quote || !tenantId) return;
  rememberTrigger();
  activeQuoteDetail = quote;

  try {
    activeServiceCatalog = (await fetchServices(tenantId)).filter((s) => s.is_active);
  } catch {
    // Keep last loaded catalog if refresh fails.
  }

  const statusMeta = getQuoteStatusMeta(quote.status);
  const typeMeta = getOrderTypeMeta(quote.order_type);
  const isApproved = quote.status === 'approved';

  document.getElementById('quote-detail-subtitle').textContent = `${quote.quote_code} · ${formatDateID(quote.created_at, true)}`;

  const decisionAlert = document.getElementById('quote-detail-decision-alert');
  if (decisionAlert) {
    if (quote.status === 'revision_requested') {
      decisionAlert.className = 'mt-notice-warn p-3.5 text-xs space-y-1';
      decisionAlert.innerHTML = `<p class="font-bold">${escapeHTML(t('quotes.revisionAlertTitle'))}</p>${
        quote.customer_decision_note ? `<p>${escapeHTML(quote.customer_decision_note)}</p>` : ''
      }`;
    } else if (quote.status === 'rejected') {
      decisionAlert.className = 'mt-notice-error p-3.5 text-xs space-y-1';
      decisionAlert.innerHTML = `<p class="font-bold">${escapeHTML(t('quotes.rejectedAlertTitle'))}</p>${
        quote.customer_decision_note ? `<p>${escapeHTML(quote.customer_decision_note)}</p>` : ''
      }`;
    } else {
      decisionAlert.className = 'hidden';
      decisionAlert.innerHTML = '';
    }
  }

  const isEmbedSource = quote.intake_source === 'embed';
  const isWarrantyClaim = quote.claim_type === 'warranty_claim';

  const metaEl = document.getElementById('quote-detail-meta');
  if (metaEl) {
    metaEl.innerHTML = `
      <div class="flex items-center gap-2 flex-wrap">
        <span class="${statusMeta.badgeClass}">
          <span class="${statusMeta.dotClass}" aria-hidden="true"></span>
          <span>${escapeHTML(statusMeta.label)}</span>
        </span>
        <span class="${typeMeta.badgeClass}">${escapeHTML(typeMeta.label)}</span>
        ${isEmbedSource ? `<span class="mt-badge mt-badge-embed">${escapeHTML(t('quotes.sourceEmbedBadge'))}</span>` : ''}
        ${isWarrantyClaim ? `<span class="mt-badge mt-badge-warranty">${escapeHTML(t('quotes.claimWarrantyBadge'))}</span>` : ''}
      </div>
      <p class="font-bold mt-text">${escapeHTML(quote.customer_name)}</p>
      <p class="font-mono-code text-xs mt-muted">+${escapeHTML(quote.customer_phone)}</p>
      <p class="text-xs mt-muted">${escapeHTML(t('quotes.customerEmailLabel'))}: <span class="${quote.customer_email ? 'font-mono-code mt-text' : 'mt-muted'}">${escapeHTML(quote.customer_email || t('quotes.customerEmailEmpty'))}</span></p>
      ${
        quote.partner_brand_name
          ? `<p class="text-xs mt-muted">${escapeHTML(t('quotes.partnerBrandLabel'))}: <strong class="mt-text">${escapeHTML(quote.partner_brand_name)}</strong></p>`
          : ''
      }
      ${
        quote.partner_order_ref
          ? `<p class="text-xs mt-muted">${escapeHTML(t('quotes.partnerOrderRefLabel'))}: <span class="font-mono-code font-semibold mt-text">${escapeHTML(quote.partner_order_ref)}</span></p>`
          : ''
      }
      <p class="text-sm mt-text pt-1"><strong>${escapeHTML(quote.garment_name)}</strong></p>
      ${
        quote.requested_service
          ? `<p class="text-xs mt-muted">${escapeHTML(t('quotes.requestedService'))}: <strong class="mt-text">${escapeHTML(quote.requested_service)}</strong></p>`
          : ''
      }
      ${
        quote.customer_notes
          ? `<p class="text-xs mt-muted">${escapeHTML(t('quotes.customerNotes'))}: <span class="mt-text">${escapeHTML(quote.customer_notes)}</span></p>`
          : ''
      }
    `;
  }

  const warrantyZeroHint = document.getElementById('quote-warranty-zero-hint');
  if (warrantyZeroHint) {
    warrantyZeroHint.classList.toggle('hidden', !isWarrantyClaim);
  }

  // Converted order banner
  const convertedBanner = document.getElementById('quote-converted-banner');
  if (convertedBanner) {
    if (isApproved && quote.converted_order_id) {
      let ord = allOrders.find((o) => o.id === quote.converted_order_id);
      if (!ord) {
        await fetchOrders();
        ord = allOrders.find((o) => o.id === quote.converted_order_id);
      }
      const ticketLabel = ord?.ticket_code || '';
      convertedBanner.classList.remove('hidden');
      convertedBanner.innerHTML = `
        <p class="text-sm font-bold">${escapeHTML(t('quotes.convertedHeading'))}</p>
        <p class="text-xs">${escapeHTML(t('quotes.convertedDesc'))}</p>
        ${
          ord
            ? `<button type="button" id="open-converted-order-btn" class="mt-btn mt-btn-primary text-xs">
                <i data-lucide="external-link" class="w-4 h-4" aria-hidden="true"></i>
                <span>${escapeHTML(t('quotes.openOrderBtn', { ticket: ticketLabel }))}</span>
              </button>`
            : ''
        }
      `;
      document.getElementById('open-converted-order-btn')?.addEventListener('click', () => {
        closeQuoteDetailModal();
        if (ord) focusOrderFromExternalLink(ord);
      });
    } else {
      convertedBanner.classList.add('hidden');
      convertedBanner.innerHTML = '';
    }
  }

  activeQuoteEmailState = null;
  renderPublishedQuoteBox(quote);
  if (quote.customer_email && isAdminOrOwnerRole()) {
    fetchRecentEmailLogs({ render: false }).then(() => {
      if (activeQuoteDetail?.id === quote.id) renderPublishedQuoteBox(activeQuoteDetail);
    });
  }

  // Populate Quote Builder items
  const itemsWrap = document.getElementById('quote-builder-items');
  if (itemsWrap) itemsWrap.innerHTML = '';
  const existingItems = Array.isArray(quote.quoted_items) && quote.quoted_items.length > 0
    ? quote.quoted_items
    : [
        {
          garment_name: quote.garment_name,
          service_type: quote.requested_service || '',
          price: (() => {
            if (isWarrantyClaim) return 0;
            const matched = findActiveServiceByName(quote.requested_service || '');
            return matched && Number(matched.base_price || 0) > 0 ? Number(matched.base_price) : 0;
          })(),
        },
      ];
  existingItems.forEach((it) => appendQuoteBuilderItemRow(it, isApproved));

  const estDaysInput = document.getElementById('quote-est-days-input');
  const estDateInput = document.getElementById('quote-est-date-input');
  const notesInput = document.getElementById('quote-workshop-notes-input');
  const addItemBtn = document.getElementById('add-quote-item-btn');
  const actionsWrap = document.getElementById('quote-builder-actions');
  const publishBtn = document.getElementById('publish-quote-btn');

  if (estDaysInput) {
    estDaysInput.value = quote.estimated_days ? String(quote.estimated_days) : '';
    estDaysInput.disabled = isApproved;
  }
  if (estDateInput) {
    estDateInput.value = quote.estimated_done_date || '';
    estDateInput.disabled = isApproved;
    estDateInput.classList.toggle('cursor-pointer', !isApproved);
  }
  closeQuoteDatePicker();
  if (notesInput) {
    notesInput.value = quote.workshop_notes || '';
    notesInput.disabled = isApproved;
  }
  addItemBtn?.classList.toggle('hidden', isApproved);
  actionsWrap?.classList.toggle('hidden', isApproved);
  if (publishBtn) {
    const labelSpan = publishBtn.querySelector('span');
    if (labelSpan) {
      labelSpan.textContent =
        quote.status === 'quoted' || quote.status === 'revision_requested'
          ? t('quotes.republishBtn')
          : t('quotes.publishBtn');
    }
  }

  // Signed photo + pin canvas
  const pinCanvasEl = document.getElementById('quote-detail-pin-canvas');
  if (pinCanvasEl) {
    pinCanvasEl.innerHTML = `<p class="text-xs mt-muted" role="status">${escapeHTML(t('quotes.loading'))}</p>`;
  }

  syncCurrencyInputs(modal);
  modal.classList.remove('hidden');
  document.getElementById('close-quote-detail-btn')?.focus();
  if (window.lucide) window.lucide.createIcons();

  if (pinCanvasEl) {
    const signedMap = quote.intake_photo_path ? await signGarmentPhotoPaths([quote.intake_photo_path]) : {};
    const signedUrl = quote.intake_photo_path ? signedMap[quote.intake_photo_path] || '' : '';
    if (signedUrl) {
      activeQuotePinCanvas = createPinCanvas(pinCanvasEl, {
        mode: 'readonly',
        imageUrl: signedUrl,
        imageAlt: quote.garment_name,
        pins: Array.isArray(quote.damage_pins) ? quote.damage_pins : [],
        onZoom: (url) => openAdminPhotoLightbox(url, `${quote.quote_code} · ${quote.garment_name}`),
      });
    } else {
      pinCanvasEl.innerHTML = `<p class="text-xs mt-muted mt-card-muted p-4">${escapeHTML(t('quotes.photoUnavailable'))}</p>`;
    }
  }
}

function focusOrderFromExternalLink(order) {
  if (!order) return;
  focusedOrderId = order.id;
  if (order.status === 'completed') {
    showAppPage('archive');
  } else {
    showAppPage('orders');
    renderOrdersList();
  }
  setTimeout(() => {
    const el = document.querySelector(
      `[data-order-card-id="${order.id}"], [data-archive-order-id="${order.id}"]`
    );
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, 120);
}

function closeQuoteDetailModal() {
  closeQuoteDatePicker();
  document.getElementById('quote-detail-modal')?.classList.add('hidden');
  activeQuoteDetail = null;
  activeQuotePinCanvas = null;
  restoreTriggerFocus();
}

async function handlePublishQuoteSubmit(event) {
  event.preventDefault();
  const tenantId = getActiveTenantId();
  if (!tenantId || !activeQuoteDetail || activeQuoteDetail.status === 'approved') return;

  const container = document.getElementById('quote-builder-items');
  const rows = Array.from(container?.querySelectorAll('.quote-item-row') || []);
  if (!rows.length) {
    alert(t('quotes.minOneItem'));
    return;
  }

  const quotedItems = [];
  for (const row of rows) {
    const garmentName = row.querySelector('[data-qfield="garment_name"]')?.value.trim() || '';
    const serviceType = row.querySelector('[data-qfield="service_type"]')?.value.trim() || '';
    const price = Math.max(0, roundCurrencyAmount(Number(row.querySelector('[data-qfield="price"]')?.value || 0)));
    if (!garmentName || !serviceType) return;
    quotedItems.push({
      garment_name: garmentName,
      service_type: serviceType,
      price,
      measurement_specs: {},
    });
  }

  const quotedTotal = roundCurrencyAmount(quotedItems.reduce((sum, it) => sum + it.price, 0));
  const estDaysRaw = document.getElementById('quote-est-days-input')?.value.trim() || '';
  const estimatedDays = estDaysRaw ? Math.max(1, parseInt(estDaysRaw, 10)) : null;
  const estimatedDoneDate = document.getElementById('quote-est-date-input')?.value || null;
  const workshopNotes = document.getElementById('quote-workshop-notes-input')?.value.trim() || null;

  const publishBtn = document.getElementById('publish-quote-btn');
  if (publishBtn) {
    publishBtn.disabled = true;
    const span = publishBtn.querySelector('span');
    if (span) span.textContent = t('quotes.publishingBtn');
  }

  try {
    const { data: updated, error } = await supabase
      .from('quote_requests')
      .update({
        quoted_items: quotedItems,
        quoted_total: quotedTotal,
        estimated_days: Number.isInteger(estimatedDays) ? estimatedDays : null,
        estimated_done_date: estimatedDoneDate,
        workshop_notes: workshopNotes,
        status: 'quoted',
        quoted_at: new Date().toISOString(),
      })
      .eq('id', activeQuoteDetail.id)
      .eq('tenant_id', tenantId)
      .select()
      .single();

    if (error) throw error;
    activeQuoteDetail = updated;
    const idx = allQuoteRequests.findIndex((q) => q.id === updated.id);
    if (idx >= 0) allQuoteRequests[idx] = updated;
    updateQuotesSidebarBadge();
    renderQuoteRequestsList();
    if (normalizeOptionalEmail(updated.customer_email)) {
      activeQuoteEmailState = { quoteId: updated.id, status: 'sending', email: updated.customer_email };
      renderPublishedQuoteBox(updated);
      dispatchTransactionalEmail({
        tenant_id: tenantId,
        event_type: 'quote_published',
        quote_id: updated.id,
      }).then((emailRes) => {
        activeQuoteEmailState = {
          quoteId: updated.id,
          status: emailRes?.status || 'failed',
          email: emailRes?.recipient_email || updated.customer_email,
        };
        if (activeQuoteDetail?.id === updated.id) {
          renderPublishedQuoteBox(activeQuoteDetail);
        }
      });
    } else {
      activeQuoteEmailState = null;
      renderPublishedQuoteBox(updated);
    }
    alert(t('quotes.publishedToast'));
  } catch (err) {
    alert(err.message || t('common.genericError'));
  } finally {
    if (publishBtn) {
      publishBtn.disabled = false;
      const span = publishBtn.querySelector('span');
      if (span) span.textContent = t('quotes.republishBtn');
    }
  }
}

async function handleRejectQuoteClick() {
  const tenantId = getActiveTenantId();
  if (!tenantId || !activeQuoteDetail || activeQuoteDetail.status === 'approved') return;
  if (!confirm(t('quotes.rejectConfirm'))) return;

  try {
    const { data: updated, error } = await supabase
      .from('quote_requests')
      .update({
        status: 'rejected',
        decided_at: new Date().toISOString(),
      })
      .eq('id', activeQuoteDetail.id)
      .eq('tenant_id', tenantId)
      .select()
      .single();

    if (error) throw error;
    const idx = allQuoteRequests.findIndex((q) => q.id === updated.id);
    if (idx >= 0) allQuoteRequests[idx] = updated;
    updateQuotesSidebarBadge();
    renderQuoteRequestsList();
    closeQuoteDetailModal();
    alert(t('quotes.rejectedToast'));
  } catch (err) {
    alert(err.message || t('common.genericError'));
  }
}

function bindQuoteRequestsEvents() {
  document.getElementById('quotes-filter-pills')?.addEventListener('click', (event) => {
    const pill = event.target.closest('[data-quote-status-filter]');
    if (!pill) return;
    quoteStatusFilter = pill.getAttribute('data-quote-status-filter') || 'all';
    document.querySelectorAll('[data-quote-status-filter]').forEach((btn) => {
      const active = btn === pill;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    renderQuoteRequestsList();
  });

  document.getElementById('quotes-search-input')?.addEventListener(
    'input',
    debounce((event) => {
      quoteSearchQuery = event.target.value.trim().toLowerCase();
      renderQuoteRequestsList();
    }, 200)
  );

  document.getElementById('refresh-quotes-btn')?.addEventListener('click', () => {
    fetchQuoteRequests();
  });

  document.getElementById('quotes-list-container')?.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-open-quote]');
    if (!btn) return;
    const q = allQuoteRequests.find((item) => item.id === btn.getAttribute('data-open-quote'));
    if (q) openQuoteDetailModal(q);
  });

  document.getElementById('close-quote-detail-btn')?.addEventListener('click', closeQuoteDetailModal);
  document.getElementById('quote-detail-modal')?.addEventListener('click', (event) => {
    if (event.target.id === 'quote-detail-modal') closeQuoteDetailModal();
  });

  document.getElementById('add-quote-item-btn')?.addEventListener('click', () => {
    appendQuoteBuilderItemRow(
      { garment_name: activeQuoteDetail?.garment_name || '', service_type: '', price: 0 },
      false
    );
  });

  document.getElementById('quote-builder-form')?.addEventListener('submit', handlePublishQuoteSubmit);
  document.getElementById('reject-quote-btn')?.addEventListener('click', handleRejectQuoteClick);

  document.getElementById('copy-quote-approval-url-btn')?.addEventListener('click', async () => {
    const url = document.getElementById('quote-approval-url-input')?.value || '';
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      const btn = document.getElementById('copy-quote-approval-url-btn');
      if (btn) {
        btn.textContent = t('common.copied');
        setTimeout(() => {
          btn.textContent = t('quotes.copyLinkBtn');
        }, 1500);
      }
    } catch {
      alert(url);
    }
  });

  document.getElementById('close-admin-photo-lightbox')?.addEventListener('click', closeAdminPhotoLightbox);
  document.getElementById('admin-photo-lightbox')?.addEventListener('click', (event) => {
    if (event.target.id === 'admin-photo-lightbox') closeAdminPhotoLightbox();
  });
}

// Stage 5: Workstation Queue, Staff Production Detail, and Team / RBAC Management.

async function loadWorkstationCatalog() {
  const tenantId = getActiveTenantId();
  if (!tenantId) {
    workshopWorkstations = [];
    tenantStaffLabels = [];
    populateWorkstationFilterSelect();
    return;
  }
  try {
    const [stations, labelsRes] = await Promise.all([
      fetchWorkstations(tenantId),
      supabase.rpc('get_tenant_staff_labels', { p_tenant_id: tenantId }),
    ]);
    workshopWorkstations = stations || [];
    tenantStaffLabels = !labelsRes.error && Array.isArray(labelsRes.data) ? labelsRes.data : [];
  } catch (err) {
    console.warn('Gagal memuat katalog stasiun/tim:', err);
    workshopWorkstations = [];
    tenantStaffLabels = [];
  }
  populateWorkstationFilterSelect();
}

function populateWorkstationFilterSelect() {
  const select = document.getElementById('order-status-filter');
  if (!select) return;
  const activeNames = workshopWorkstations.filter((w) => w.is_active).map((w) => w.name);
  const previous = orderStatusFilter || 'all';
  const options = [
    `<option value="all">${escapeHTML(t('orders.statusAll'))}</option>`,
    `<option value="status:received">${escapeHTML(t('status.received'))}</option>`,
    `<option value="status:in_progress">${escapeHTML(t('status.in_progress'))}</option>`,
    ...activeNames.map(
      (name) =>
        `<option value="ws:${escapeHTML(name)}">${escapeHTML(t('workstations.filterSubPrefix', { name }))}</option>`
    ),
    ...(activeNames.length
      ? [`<option value="ws:__done_all__">${escapeHTML(t('workstations.filterDoneAll'))}</option>`]
      : []),
    `<option value="status:ready">${escapeHTML(t('workstations.readyCombined'))}</option>`,
  ];
  select.innerHTML = options.join('');
  if ([...select.options].some((opt) => opt.value === previous)) {
    select.value = previous;
  } else {
    orderStatusFilter = 'all';
    select.value = 'all';
  }
}

function getStaffDisplayName(userId) {
  if (!userId) return '';
  const match = tenantStaffLabels.find((m) => m.user_id === userId);
  return match?.display_name || '';
}

function getOrderWorkstationStats(order) {
  const items = order?.order_items || [];
  let total = 0;
  let done = 0;
  let currentStation = '';
  const pendingStationNames = new Set();

  items.forEach((item) => {
    const steps = [...(item.order_item_workstations || [])].sort(
      (a, b) => Number(a.sort_order || 0) - Number(b.sort_order || 0)
    );
    let foundFirstPending = false;
    steps.forEach((step) => {
      total += 1;
      if (step.is_done) {
        done += 1;
      } else if (!foundFirstPending) {
        foundFirstPending = true;
        if (!currentStation) currentStation = step.station_name;
        pendingStationNames.add(step.station_name);
      }
    });
  });

  return {
    total,
    done,
    currentStation,
    pendingStationNames: [...pendingStationNames],
  };
}

function renderItemWorkstationStepsHTML(item) {
  const steps = [...(item.order_item_workstations || [])].sort(
    (a, b) => Number(a.sort_order || 0) - Number(b.sort_order || 0)
  );
  if (!steps.length) {
    return `<p class="text-xs mt-muted">${escapeHTML(t('workstations.noSteps'))}</p>`;
  }

  const doneCount = steps.filter((s) => s.is_done).length;
  const firstPendingIdx = steps.findIndex((s) => !s.is_done);

  return `
    <div class="mt-ws-item-block" aria-label="${escapeHTML(t('workstations.checklistAria', { item: item.garment_name || '' }))}">
      <div class="mt-ws-item-head">
        <p class="text-xs font-bold mt-text">${escapeHTML(item.garment_name || '')} <span class="mt-font-normal mt-muted">· ${escapeHTML(item.service_type || '')}</span></p>
        <span class="text-xs font-mono-code mt-muted">${escapeHTML(t('workstations.progressCount', { done: doneCount, total: steps.length }))}</span>
      </div>
      <div class="mt-ws-pill-row" aria-hidden="true">
        ${steps
          .map(
            (step, idx) =>
              `<span class="mt-ws-chip ${step.is_done ? 'is-done' : idx === firstPendingIdx ? 'is-current' : ''}">${
                step.is_done ? '✓ ' : ''
              }${escapeHTML(step.station_name)}</span>`
          )
          .join('')}
      </div>
      <div class="mt-ws-step-list">
        ${steps
          .map((step) => {
            const completedName = getStaffDisplayName(step.completed_by);
            const subline = step.is_done && completedName
              ? t('workstations.doneBy', { name: completedName })
              : '';

            return `<div class="mt-ws-step-row">
              <button type="button" data-ws-step-toggle="${escapeHTML(step.id)}" data-next-done="${step.is_done ? 'false' : 'true'}" aria-pressed="${step.is_done ? 'true' : 'false'}" class="mt-ws-step-toggle ${step.is_done ? 'is-done' : ''}">
                <span class="mt-ws-step-box" aria-hidden="true">${step.is_done ? '✓' : ''}</span>
                <span class="min-w-0">
                  <span class="mt-ws-step-name block">${escapeHTML(step.station_name)}</span>
                  ${subline ? `<span class="block text-xs mt-font-normal mt-muted">${escapeHTML(subline)}</span>` : ''}
                </span>
              </button>
            </div>`;
          })
          .join('')}
      </div>
    </div>
  `;
}

function renderOrderWorkstationsHTML(order) {
  const items = order?.order_items || [];
  if (!items.length) return '';
  return `<div class="mt-ws-queue-box">${items.map((item) => renderItemWorkstationStepsHTML(item)).join('')}</div>`;
}

async function handleWorkstationStepUpdate(stepId, patch, controlEl = null) {
  const tenantId = getActiveTenantId();
  if (!tenantId || !stepId) return;
  if (controlEl) controlEl.disabled = true;
  try {
    const { data: updatedStep, error } = await supabase.rpc('update_order_item_workstation', {
      p_tenant_id: tenantId,
      p_step_id: stepId,
      p_is_done: typeof patch.is_done === 'boolean' ? patch.is_done : null,
      p_assigned_to: patch.assigned_to || null,
      p_clear_assignee: Boolean(patch.clear_assignee),
    });
    if (error) throw error;

    // Sync local order state in-place for snappy UI feedback without full list flicker.
    allOrders.forEach((order) => {
      (order.order_items || []).forEach((item) => {
        (item.order_item_workstations || []).forEach((step, idx, arr) => {
          if (step.id === stepId && updatedStep) {
            arr[idx] = { ...step, ...updatedStep };
          }
        });
      });
    });

    renderOrdersList();
    if (activeStaffOrderDetailId) {
      const modal = document.getElementById('staff-order-detail-modal');
      if (modal && !modal.classList.contains('hidden')) {
        const order = allOrders.find((o) => o.id === activeStaffOrderDetailId);
        if (order) openStaffOrderDetailModal(order, { preserveTrigger: true });
      }
    }
  } catch (err) {
    alert(t('workstations.stepUpdateFailed', { message: err.message || t('common.genericError') }));
    if (controlEl) controlEl.disabled = false;
  }
}

async function loadWorkstationsPage() {
  const container = document.getElementById('workstations-list');
  if (!container) return;
  container.innerHTML = `<p class="text-xs mt-muted" role="status">${escapeHTML(t('workstations.loading'))}</p>`;
  try {
    await loadWorkstationCatalog();
    renderWorkstationsManagementList();
  } catch (err) {
    container.innerHTML = `<div role="alert" class="mt-notice-error p-3.5 text-xs flex flex-wrap items-center justify-between gap-2">
      <span>${escapeHTML(t('workstations.loadFailed', { message: err.message || '' }))}</span>
      <button type="button" data-retry-workstations class="mt-btn mt-btn-secondary text-xs">${escapeHTML(t('common.reload'))}</button>
    </div>`;
    container.querySelector('[data-retry-workstations]')?.addEventListener('click', loadWorkstationsPage);
  }
}

function renderWorkstationsManagementList() {
  const container = document.getElementById('workstations-list');
  if (!container) return;
  if (!workshopWorkstations.length) {
    container.innerHTML = `<p class="text-xs mt-muted">${escapeHTML(t('workstations.empty'))}</p>`;
    return;
  }

  container.innerHTML = workshopWorkstations
    .map((station, idx) => {
      const isFirst = idx === 0;
      const isLast = idx === workshopWorkstations.length - 1;
      return `<div class="mt-card p-3 flex flex-wrap items-center justify-between gap-2 mt-ws-row ${station.is_active ? '' : 'opacity-65'}">
        <div class="min-w-0 flex items-center gap-2.5">
          <span class="font-mono-code text-xs font-bold mt-muted w-6 text-center">${idx + 1}.</span>
          <div class="min-w-0">
            <p class="text-sm font-semibold mt-text">${escapeHTML(station.name)}</p>
            <p class="text-xs mt-muted">${escapeHTML(station.is_active ? t('common.active') : t('common.inactive'))}</p>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-1.5 shrink-0 mt-ws-row-actions">
          <button type="button" data-ws-move-up="${escapeHTML(station.id)}" ${isFirst ? 'disabled' : ''} aria-label="${escapeHTML(t('workstations.moveUpAria', { name: station.name }))}" class="mt-btn-icon mt-btn-secondary mt-ws-icon-btn">
            <i data-lucide="chevron-up" class="w-4 h-4" aria-hidden="true"></i>
          </button>
          <button type="button" data-ws-move-down="${escapeHTML(station.id)}" ${isLast ? 'disabled' : ''} aria-label="${escapeHTML(t('workstations.moveDownAria', { name: station.name }))}" class="mt-btn-icon mt-btn-secondary mt-ws-icon-btn">
            <i data-lucide="chevron-down" class="w-4 h-4" aria-hidden="true"></i>
          </button>
          <button type="button" data-ws-rename="${escapeHTML(station.id)}" class="mt-btn mt-btn-secondary text-xs mt-ws-text-btn">${escapeHTML(t('workstations.renameBtn'))}</button>
          ${
            station.is_active
              ? `<button type="button" data-ws-toggle-active="${escapeHTML(station.id)}" data-target-active="false" class="mt-btn mt-btn-secondary text-xs mt-ws-text-btn">${escapeHTML(t('common.deactivate'))}</button>`
              : `<button type="button" data-ws-toggle-active="${escapeHTML(station.id)}" data-target-active="true" class="mt-btn mt-btn-success text-xs mt-ws-text-btn">${escapeHTML(t('common.activate'))}</button>`
          }
          <button type="button" data-ws-delete="${escapeHTML(station.id)}" aria-label="${escapeHTML(t('workstations.deleteAria', { name: station.name }))}" class="mt-btn-icon mt-btn-danger-ghost mt-ws-icon-btn" title="${escapeHTML(t('workstations.deleteBtn'))}">
            <i data-lucide="trash-2" class="w-4 h-4" aria-hidden="true"></i>
          </button>
        </div>
      </div>`;
    })
    .join('');

  if (window.lucide) window.lucide.createIcons();
}

async function handleAddWorkstationSubmit(event) {
  event.preventDefault();
  const input = document.getElementById('workstation-name-input');
  const btn = document.getElementById('add-workstation-btn');
  const name = (input?.value || '').trim();
  if (!name) {
    alert(t('workstations.nameRequired'));
    input?.focus();
    return;
  }
  const tenantId = getActiveTenantId();
  if (!tenantId) return;

  if (btn) {
    btn.disabled = true;
    btn.textContent = t('workstations.addingBtn');
  }
  try {
    const nextOrder =
      workshopWorkstations.reduce((max, s) => Math.max(max, Number(s.sort_order || 0)), 0) + 1;
    await createWorkstation(tenantId, name, nextOrder);
    if (input) input.value = '';
    await loadWorkstationsPage();
  } catch (err) {
    alert(t('workstations.addFailed', { message: formatQuotaError(err?.message) || t('common.genericError') }));
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = t('workstations.addBtn');
    }
  }
}

async function handleWorkstationsListClick(event) {
  const tenantId = getActiveTenantId();
  if (!tenantId) return;
  const listEl = document.getElementById('workstations-list');

  const renameBtn = event.target.closest('[data-ws-rename]');
  if (renameBtn) {
    const id = renameBtn.getAttribute('data-ws-rename');
    const station = workshopWorkstations.find((s) => s.id === id);
    if (!station) return;
    const nextName = prompt(t('workstations.renamePrompt'), station.name);
    if (nextName === null) return;
    const trimmed = nextName.trim();
    if (!trimmed) {
      alert(t('workstations.nameRequired'));
      return;
    }
    try {
      await updateWorkstation(tenantId, id, { name: trimmed });
      await loadWorkstationsPage();
      listEl?.querySelector(`[data-ws-rename="${id}"]`)?.focus();
    } catch (err) {
      alert(t('workstations.updateFailed', { message: formatQuotaError(err?.message) || t('common.genericError') }));
    }
    return;
  }

  const toggleBtn = event.target.closest('[data-ws-toggle-active]');
  if (toggleBtn) {
    const id = toggleBtn.getAttribute('data-ws-toggle-active');
    const targetActive = toggleBtn.getAttribute('data-target-active') === 'true';
    toggleBtn.disabled = true;
    try {
      await updateWorkstation(tenantId, id, { is_active: targetActive });
      await loadWorkstationsPage();
      listEl?.querySelector(`[data-ws-toggle-active="${id}"]`)?.focus();
    } catch (err) {
      alert(t('workstations.updateFailed', { message: formatQuotaError(err?.message) || t('common.genericError') }));
      toggleBtn.disabled = false;
    }
    return;
  }

  const deleteBtn = event.target.closest('[data-ws-delete]');
  if (deleteBtn) {
    const id = deleteBtn.getAttribute('data-ws-delete');
    const station = workshopWorkstations.find((s) => s.id === id);
    if (!station) return;
    if (!confirm(t('workstations.deleteConfirm', { name: station.name }))) return;
    deleteBtn.disabled = true;
    try {
      await deleteWorkstation(tenantId, id);
      await loadWorkstationsPage();
      document.getElementById('workstation-name-input')?.focus();
    } catch (err) {
      alert(t('workstations.deleteFailed', { message: formatQuotaError(err?.message) || t('common.genericError') }));
      deleteBtn.disabled = false;
    }
    return;
  }

  const upBtn = event.target.closest('[data-ws-move-up]');
  const downBtn = event.target.closest('[data-ws-move-down]');
  const targetId = upBtn?.getAttribute('data-ws-move-up') || downBtn?.getAttribute('data-ws-move-down');
  if (!targetId) return;

  const idx = workshopWorkstations.findIndex((s) => s.id === targetId);
  const swapIdx = upBtn ? idx - 1 : idx + 1;
  if (idx < 0 || swapIdx < 0 || swapIdx >= workshopWorkstations.length) return;

  const reordered = [...workshopWorkstations];
  const [moved] = reordered.splice(idx, 1);
  reordered.splice(swapIdx, 0, moved);

  try {
    await Promise.all(
      reordered.map((station, i) => updateWorkstation(tenantId, station.id, { sort_order: i + 1 }))
    );
    await loadWorkstationsPage();
    const preferredSelector = upBtn
      ? `[data-ws-move-up="${targetId}"]`
      : `[data-ws-move-down="${targetId}"]`;
    const fallbackSelector = upBtn
      ? `[data-ws-move-down="${targetId}"]`
      : `[data-ws-move-up="${targetId}"]`;
    const nextFocus = listEl?.querySelector(preferredSelector);
    if (nextFocus && !nextFocus.disabled) {
      nextFocus.focus();
    } else {
      listEl?.querySelector(fallbackSelector)?.focus();
    }
  } catch (err) {
    alert(t('workstations.updateFailed', { message: err.message || t('common.genericError') }));
  }
}

async function openStaffOrderDetailModal(order, { preserveTrigger = false } = {}) {
  const modal = document.getElementById('staff-order-detail-modal');
  const subtitle = document.getElementById('staff-order-detail-subtitle');
  const body = document.getElementById('staff-order-detail-body');
  if (!modal || !body || !order) return;

  if (!preserveTrigger) rememberTrigger();
  activeStaffOrderDetailId = order.id;

  const orderType = order.order_type === 'mail_in' ? 'mail_in' : 'walk_in';
  const statusMeta = getStatusMeta(order.status, null, orderType);
  const typeMeta = orderType === 'mail_in' ? getOrderTypeMeta(orderType) : null;
  const items = order.order_items || [];

  if (subtitle) {
    subtitle.textContent = `${order.ticket_code} · ${order.customer_name}`;
  }

  const photoPaths = items
    .flatMap((it) => [it.before_photo_path, it.after_photo_path])
    .filter(Boolean);

  if (photoPaths.length && !preserveTrigger) {
    body.innerHTML = `<p class="text-xs mt-muted py-6 text-center" role="status">${escapeHTML(t('orders.loading'))}</p>`;
    modal.classList.remove('hidden');
    document.getElementById('close-staff-order-detail-btn')?.focus();
  }

  const signedMap = photoPaths.length ? await signGarmentPhotoPaths(photoPaths) : {};
  if (activeStaffOrderDetailId !== order.id) return;

  const itemsHTML = items
    .map((it, idx) => {
      const specsEntries = Object.entries(it.measurement_specs || {}).filter(
        ([, val]) => val !== null && val !== undefined && String(val).trim() !== ''
      );
      const specsHTML = specsEntries.length
        ? `<div class="flex flex-wrap gap-1.5">${specsEntries
            .map(
              ([k, v]) =>
                `<span class="mt-badge mt-badge-walk_in font-mono-code">${escapeHTML(k)}: ${escapeHTML(String(v))}</span>`
            )
            .join('')}</div>`
        : `<p class="text-xs mt-muted">${escapeHTML(t('staffOrder.noMeasurements'))}</p>`;

      const beforeUrl = it.before_photo_path ? signedMap[it.before_photo_path] : '';
      const afterUrl = it.after_photo_path ? signedMap[it.after_photo_path] : '';
      const photosHTML =
        beforeUrl || afterUrl
          ? `<div class="mt-staff-photo-grid">
              ${
                beforeUrl
                  ? `<button type="button" data-staff-lightbox-url="${escapeHTML(beforeUrl)}" data-staff-lightbox-title="${escapeHTML(
                      `${it.garment_name} - ${t('staffOrder.beforePhoto')}`
                    )}" aria-label="${escapeHTML(t('staffOrder.openPhotoAria', { label: t('staffOrder.beforePhoto') }))}" class="mt-staff-photo-btn">
                      <img src="${escapeHTML(beforeUrl)}" width="240" height="132" alt="${escapeHTML(t('staffOrder.beforePhoto'))}" class="mt-staff-photo-img" />
                      <span class="text-xs font-semibold mt-text">${escapeHTML(t('staffOrder.beforePhoto'))}</span>
                    </button>`
                  : ''
              }
              ${
                afterUrl
                  ? `<button type="button" data-staff-lightbox-url="${escapeHTML(afterUrl)}" data-staff-lightbox-title="${escapeHTML(
                      `${it.garment_name} - ${t('staffOrder.afterPhoto')}`
                    )}" aria-label="${escapeHTML(t('staffOrder.openPhotoAria', { label: t('staffOrder.afterPhoto') }))}" class="mt-staff-photo-btn">
                      <img src="${escapeHTML(afterUrl)}" width="240" height="132" alt="${escapeHTML(t('staffOrder.afterPhoto'))}" class="mt-staff-photo-img" />
                      <span class="text-xs font-semibold mt-text">${escapeHTML(t('staffOrder.afterPhoto'))}</span>
                    </button>`
                  : ''
              }
            </div>`
          : `<p class="text-xs mt-muted">${escapeHTML(t('staffOrder.noPhotos'))}</p>`;

      return `<section class="mt-card p-4 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="text-sm font-bold mt-text">${idx + 1}. ${escapeHTML(it.garment_name)}</h3>
          <span class="mt-badge mt-badge-walk_in">${escapeHTML(it.service_type)}</span>
        </div>
        <div class="space-y-1.5">
          <p class="text-xs font-semibold mt-muted">${escapeHTML(t('staffOrder.measurementsHeading'))}</p>
          ${specsHTML}
        </div>
        <div class="space-y-1.5">
          <p class="text-xs font-semibold mt-muted">${escapeHTML(t('staffOrder.photosHeading'))}</p>
          ${photosHTML}
        </div>
        ${
          (it.order_item_workstations || []).length > 0
            ? `<div class="space-y-1.5">
                <p class="text-xs font-semibold mt-muted">${escapeHTML(t('staffOrder.workstationsHeading'))}</p>
                ${renderItemWorkstationStepsHTML(it)}
              </div>`
            : ''
        }
      </section>`;
    })
    .join('');

  body.innerHTML = `
    <div class="flex flex-wrap items-center justify-between gap-2 pb-3 mt-seam-b">
      <div class="flex flex-wrap items-center gap-2">
        ${typeMeta ? `<span class="${typeMeta.badgeClass}">${escapeHTML(typeMeta.label)}</span>` : ''}
        ${renderWarrantyBadgeHTML(order)}
        <span class="${statusMeta.badgeClass}">
          <span class="${statusMeta.dotClass}" aria-hidden="true"></span>
          <span>${escapeHTML(statusMeta.label)}</span>
        </span>
      </div>
      <span class="text-xs font-mono-code mt-muted">${escapeHTML(t('orders.targetPrefix'))}${escapeHTML(formatDateID(order.estimated_done_date))}</span>
    </div>
    <section class="mt-card-muted p-3.5 space-y-1">
      <h3 class="text-xs font-bold mt-text">${escapeHTML(t('staffOrder.notesHeading'))}</h3>
      <p class="text-xs mt-muted leading-relaxed">${escapeHTML(order.notes || t('staffOrder.noNotes'))}</p>
    </section>
    <div class="space-y-3">
      ${itemsHTML}
    </div>
  `;

  body.querySelectorAll('[data-staff-lightbox-url]').forEach((btn) => {
    btn.addEventListener('click', () => {
      openAdminPhotoLightbox(
        btn.getAttribute('data-staff-lightbox-url'),
        btn.getAttribute('data-staff-lightbox-title') || ''
      );
    });
  });

  body.querySelectorAll('[data-ws-step-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const stepId = btn.getAttribute('data-ws-step-toggle');
      const nextDone = btn.getAttribute('data-next-done') === 'true';
      handleWorkstationStepUpdate(stepId, { is_done: nextDone }, btn);
    });
  });

  modal.classList.remove('hidden');
  if (!preserveTrigger) document.getElementById('close-staff-order-detail-btn')?.focus();
  if (window.lucide) window.lucide.createIcons();
}

function closeStaffOrderDetailModal() {
  activeStaffOrderDetailId = null;
  document.getElementById('staff-order-detail-modal')?.classList.add('hidden');
  restoreTriggerFocus();
}

function getInviteAcceptUrl(token) {
  const path = window.location.pathname.endsWith('.html') ? '/admin.html' : '/admin';
  return `${window.location.origin}${path}?invite=${encodeURIComponent(token || '')}`;
}

async function loadTeamPage() {
  const tenantId = getActiveTenantId();
  const membersList = document.getElementById('team-members-list');
  const invList = document.getElementById('team-invitations-list');
  if (!tenantId || !membersList || !invList) return;

  membersList.innerHTML = `<p class="text-xs mt-muted" role="status">${escapeHTML(t('team.membersLoading'))}</p>`;
  invList.innerHTML = `<p class="text-xs mt-muted" role="status">${escapeHTML(t('team.membersLoading'))}</p>`;

  try {
    const [teamResult] = await Promise.all([
      supabase.rpc('get_tenant_team_data', {
        p_tenant_id: tenantId,
      }),
      fetchRecentEmailLogs({ render: true }),
    ]);
    const { data, error } = teamResult;
    if (error) throw error;
    teamDataCache = {
      caller_role: data?.caller_role || getActiveRole(),
      members: Array.isArray(data?.members) ? data.members : [],
      invitations: Array.isArray(data?.invitations) ? data.invitations : [],
    };
    renderTeamPage();
    renderEmailLogsList();
  } catch (err) {
    const errHTML = `<div role="alert" class="mt-notice-error p-3.5 text-xs flex flex-wrap items-center justify-between gap-2">
      <span>${escapeHTML(t('team.loadFailed', { message: err.message || '' }))}</span>
      <button type="button" data-retry-team class="mt-btn mt-btn-secondary text-xs">${escapeHTML(t('common.reload'))}</button>
    </div>`;
    membersList.innerHTML = errHTML;
    invList.innerHTML = errHTML;
    membersList.querySelector('[data-retry-team]')?.addEventListener('click', loadTeamPage);
    invList.querySelector('[data-retry-team]')?.addEventListener('click', loadTeamPage);
  }
}

function renderTeamPage() {
  const owner = isOwnerRole();
  const roleSelect = document.getElementById('team-invite-role');
  const descEl = document.getElementById('team-invite-desc');
  if (roleSelect) {
    const adminOption = roleSelect.querySelector('option[value="admin"]');
    if (adminOption) {
      adminOption.hidden = !owner;
      adminOption.disabled = !owner;
    }
    if (!owner) roleSelect.value = 'staff';
  }
  if (descEl) {
    descEl.textContent = owner ? t('team.inviteDesc') : t('team.inviteDescAdmin');
  }

  const invList = document.getElementById('team-invitations-list');
  if (invList) {
    const invitations = teamDataCache.invitations || [];
    if (!invitations.length) {
      invList.innerHTML = `<p class="text-xs mt-muted">${escapeHTML(t('team.pendingEmpty'))}</p>`;
    } else {
      invList.innerHTML = invitations
        .map((inv) => {
          const roleMeta = getRoleMeta(inv.role);
          const stMeta = getInvitationStatusMeta(inv.status);
          const isPending = inv.status === 'pending';
          const inviteUrl = getInviteAcceptUrl(inv.token);
          const waText = t('team.waInviteMessage', {
            store: workshopSettings.NAME,
            role: roleMeta.label,
            email: inv.email,
            expires: formatDateID(inv.expires_at),
            url: inviteUrl,
          });
          const waUrl = `https://wa.me/?text=${encodeURIComponent(waText)}`;
          const latestEmailLog = findLatestEmailLog('invitation', inv.id, 'team_invite', inv.email);
          const emailBadgeHtml = latestEmailLog?.status ? renderEmailStatusBadgeHtml(latestEmailLog.status) : '';
          return `<article class="mt-team-invite-row">
            <div class="min-w-0 space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-mono-code text-xs font-bold mt-text mt-tracking-code">${escapeHTML(inv.email)}</span>
                <span class="${roleMeta.badgeClass}">${escapeHTML(roleMeta.label)}</span>
                <span class="${stMeta.badgeClass}">${escapeHTML(stMeta.label)}</span>
                ${emailBadgeHtml}
              </div>
              <p class="text-xs mt-muted">${escapeHTML(t('team.expiresAt', { date: formatDateID(inv.expires_at, true) }))}</p>
            </div>
            ${
              isPending
                ? `<div class="mt-team-invite-actions">
                    <button type="button" data-resend-invite-id="${escapeHTML(inv.id)}" data-resend-invite-email="${escapeHTML(inv.email)}" class="mt-btn mt-btn-secondary text-xs">
                      <i data-lucide="mail" class="w-4 h-4" aria-hidden="true"></i>
                      <span>${escapeHTML(t('email.resendBtn'))}</span>
                    </button>
                    <button type="button" data-copy-invite-url="${escapeHTML(inviteUrl)}" class="mt-btn mt-btn-secondary text-xs">${escapeHTML(t('team.copyLinkBtn'))}</button>
                    <a href="${escapeHTML(waUrl)}" target="_blank" rel="noopener noreferrer" class="mt-btn mt-btn-success text-xs">
                      <i data-lucide="message-circle" class="w-4 h-4" aria-hidden="true"></i>
                      <span>${escapeHTML(t('team.shareWaBtn'))}</span>
                    </a>
                    <button type="button" data-revoke-invite="${escapeHTML(inv.id)}" data-revoke-email="${escapeHTML(inv.email)}" class="mt-btn mt-btn-danger-ghost text-xs">${escapeHTML(t('team.revokeBtn'))}</button>
                  </div>`
                : ''
            }
          </article>`;
        })
        .join('');
    }
  }

  const membersList = document.getElementById('team-members-list');
  if (membersList) {
    const members = teamDataCache.members || [];
    const activeOwnerCount = members.filter((m) => m.role === 'owner' && m.is_active).length;

    if (!members.length) {
      membersList.innerHTML = `<p class="text-xs mt-muted">${escapeHTML(t('team.membersEmpty'))}</p>`;
    } else {
      membersList.innerHTML = members
        .map((m) => {
          const roleMeta = getRoleMeta(m.role);
          const isSelf = activeSessionUser?.id && m.user_id === activeSessionUser.id;
          const isLastActiveOwner = m.role === 'owner' && m.is_active && activeOwnerCount <= 1;
          const lockTitle = isLastActiveOwner ? t('team.lastOwnerTitle') : '';

          const controlsHTML = owner
            ? `<div class="flex flex-wrap items-center gap-2 shrink-0">
                <select data-member-role-select="${escapeHTML(m.id)}" ${isLastActiveOwner ? 'disabled' : ''} title="${escapeHTML(lockTitle)}" aria-label="${escapeHTML(t('team.roleSelectAria', { name: m.display_name || m.email }))}" class="mt-select mt-team-role-select text-xs">
                  <option value="owner"${m.role === 'owner' ? ' selected' : ''}>${escapeHTML(t('role.owner'))}</option>
                  <option value="admin"${m.role === 'admin' ? ' selected' : ''}>${escapeHTML(t('role.admin'))}</option>
                  <option value="staff"${m.role === 'staff' ? ' selected' : ''}>${escapeHTML(t('role.staff'))}</option>
                </select>
                ${
                  m.is_active
                    ? `<button type="button" data-member-toggle-active="${escapeHTML(m.id)}" data-member-name="${escapeHTML(m.display_name || m.email)}" data-next-active="false" ${isLastActiveOwner ? 'disabled' : ''} title="${escapeHTML(lockTitle)}" class="mt-btn mt-btn-danger-ghost text-xs">${escapeHTML(t('team.deactivateBtn'))}</button>`
                    : `<button type="button" data-member-toggle-active="${escapeHTML(m.id)}" data-member-name="${escapeHTML(m.display_name || m.email)}" data-next-active="true" class="mt-btn mt-btn-success text-xs">${escapeHTML(t('team.activateBtn'))}</button>`
                }
              </div>`
            : `<span class="mt-badge ${m.is_active ? 'mt-badge-paid' : 'mt-badge-completed'}">${escapeHTML(
                m.is_active ? t('team.statusActive') : t('team.statusInactive')
              )}</span>`;

          return `<article class="mt-team-member-row ${m.is_active ? '' : 'is-inactive'}">
            <div class="min-w-0 space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="text-sm font-bold mt-text">${escapeHTML(m.display_name || m.email || 'Member')}</span>
                <span class="${roleMeta.badgeClass}">${escapeHTML(roleMeta.label)}</span>
                ${isSelf ? `<span class="mt-badge mt-badge-walk_in">${escapeHTML(t('team.youBadge'))}</span>` : ''}
                ${!m.is_active ? `<span class="mt-badge mt-badge-completed">${escapeHTML(t('team.statusInactive'))}</span>` : ''}
              </div>
              <p class="font-mono-code text-xs mt-muted mt-tracking-code">${escapeHTML(m.email || '')}</p>
            </div>
            ${controlsHTML}
          </article>`;
        })
        .join('');
    }
  }

  if (window.lucide) window.lucide.createIcons();
}

async function handleTeamInviteSubmit(event) {
  event.preventDefault();
  const tenantId = getActiveTenantId();
  const emailInput = document.getElementById('team-invite-email');
  const roleSelect = document.getElementById('team-invite-role');
  const expiresSelect = document.getElementById('team-invite-expires');
  const submitBtn = document.getElementById('team-invite-submit-btn');
  const feedbackEl = document.getElementById('team-invite-feedback');
  if (!tenantId || !emailInput) return;

  const email = emailInput.value.trim().toLowerCase();
  const role = isOwnerRole() ? roleSelect?.value || 'staff' : 'staff';
  const expiresDays = Number(expiresSelect?.value || 7);

  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    if (feedbackEl) {
      feedbackEl.setAttribute('role', 'alert');
      feedbackEl.className = 'p-3 text-xs mt-notice-error';
      feedbackEl.textContent = t('team.emailInvalid');
    }
    emailInput.focus();
    return;
  }

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = t('team.invitingBtn');
  }
  if (feedbackEl) feedbackEl.classList.add('hidden');

  try {
    const { data: createdInvite, error } = await supabase.rpc('create_tenant_invitation', {
      p_tenant_id: tenantId,
      p_email: email,
      p_role: role,
      p_expires_days: expiresDays,
    });
    if (error) throw error;
    emailInput.value = '';
    if (feedbackEl) {
      feedbackEl.setAttribute('role', 'status');
      feedbackEl.className = 'p-3 text-xs mt-notice-ok font-semibold';
      feedbackEl.textContent = t('team.inviteCreated', { email });
    }
    const invitationId = createdInvite?.id || null;
    if (invitationId) {
      const emailRes = await dispatchTransactionalEmail({
        tenant_id: tenantId,
        event_type: 'team_invite',
        invitation_id: invitationId,
      });
      if (feedbackEl) {
        const suffix =
          emailRes?.status === 'sent'
            ? t('email.inviteSentSuffix')
            : emailRes?.status === 'skipped'
              ? t('email.inviteSkippedSuffix')
              : t('email.inviteFailedSuffix');
        feedbackEl.textContent = `${t('team.inviteCreated', { email })}${suffix}`;
      }
    }
    await loadTeamPage();
  } catch (err) {
    if (feedbackEl) {
      feedbackEl.setAttribute('role', 'alert');
      feedbackEl.className = 'p-3 text-xs mt-notice-error';
      feedbackEl.textContent = t('team.inviteFailed', { message: formatQuotaError(err?.message) || t('common.genericError') });
    }
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = `<i data-lucide="user-plus" class="w-4 h-4" aria-hidden="true"></i><span>${escapeHTML(t('team.inviteSubmitBtn'))}</span>`;
      if (window.lucide) window.lucide.createIcons();
    }
  }
}

async function handleTeamInvitationsClick(event) {
  const resendBtn = event.target.closest('[data-resend-invite-id]');
  if (resendBtn) {
    const invId = resendBtn.getAttribute('data-resend-invite-id');
    const email = resendBtn.getAttribute('data-resend-invite-email') || '';
    const tenantId = getActiveTenantId();
    const feedbackEl = document.getElementById('team-invite-feedback');
    if (!invId || !tenantId) return;
    resendBtn.disabled = true;
    const spanEl = resendBtn.querySelector('span');
    if (spanEl) spanEl.textContent = t('email.resendingBtn');
    const res = await dispatchTransactionalEmail({
      tenant_id: tenantId,
      event_type: 'team_invite',
      invitation_id: invId,
    });
    if (feedbackEl) {
      if (res?.status === 'sent') {
        feedbackEl.setAttribute('role', 'status');
        feedbackEl.className = 'p-3 text-xs mt-notice-ok font-semibold';
        feedbackEl.textContent = t('email.resendSentToast', { email: res.recipient_email || email });
      } else if (res?.status === 'skipped') {
        feedbackEl.setAttribute('role', 'status');
        feedbackEl.className = 'p-3 text-xs mt-notice-warn font-semibold';
        feedbackEl.textContent = t('email.resendSkippedToast');
      } else {
        feedbackEl.setAttribute('role', 'alert');
        feedbackEl.className = 'p-3 text-xs mt-notice-error font-semibold';
        feedbackEl.textContent = t('email.resendFailedToast');
      }
    }
    await loadTeamPage();
    const refreshedBtn = Array.from(document.querySelectorAll('[data-resend-invite-id]')).find(
      (el) => el.getAttribute('data-resend-invite-id') === invId
    );
    refreshedBtn?.focus();
    return;
  }

  const copyBtn = event.target.closest('[data-copy-invite-url]');
  if (copyBtn) {
    const url = copyBtn.getAttribute('data-copy-invite-url') || '';
    try {
      await navigator.clipboard.writeText(url);
      copyBtn.textContent = t('common.copied');
      setTimeout(() => {
        copyBtn.textContent = t('team.copyLinkBtn');
      }, 1500);
    } catch (_) {
      alert(t('team.copyInviteAlert', { url }));
    }
    return;
  }

  const revokeBtn = event.target.closest('[data-revoke-invite]');
  if (revokeBtn) {
    const invId = revokeBtn.getAttribute('data-revoke-invite');
    const email = revokeBtn.getAttribute('data-revoke-email') || '';
    const tenantId = getActiveTenantId();
    if (!tenantId || !invId || !confirm(t('team.revokeConfirm', { email }))) return;
    revokeBtn.disabled = true;
    try {
      const { error } = await supabase.rpc('revoke_tenant_invitation', {
        p_tenant_id: tenantId,
        p_invitation_id: invId,
      });
      if (error) throw error;
      await loadTeamPage();
    } catch (err) {
      alert(t('team.revokeFailed', { message: err.message || t('common.genericError') }));
      revokeBtn.disabled = false;
    }
  }
}

async function handleTeamMembersChange(event) {
  const select = event.target.closest('[data-member-role-select]');
  if (!select) return;
  const memberId = select.getAttribute('data-member-role-select');
  const nextRole = select.value;
  const tenantId = getActiveTenantId();
  if (!tenantId || !memberId) return;

  select.disabled = true;
  try {
    const { error } = await supabase.rpc('update_tenant_member', {
      p_tenant_id: tenantId,
      p_member_id: memberId,
      p_role: nextRole,
    });
    if (error) throw error;
    await loadTeamPage();
    await loadWorkstationCatalog();
  } catch (err) {
    alert(t('team.updateFailed', { message: formatQuotaError(err?.message) || t('common.genericError') }));
    await loadTeamPage();
  }
}

async function handleTeamMembersClick(event) {
  const btn = event.target.closest('[data-member-toggle-active]');
  if (!btn) return;
  const memberId = btn.getAttribute('data-member-toggle-active');
  const memberName = btn.getAttribute('data-member-name') || '';
  const nextActive = btn.getAttribute('data-next-active') === 'true';
  const tenantId = getActiveTenantId();
  if (!tenantId || !memberId) return;

  if (!nextActive && !confirm(t('team.deactivateConfirm', { name: memberName }))) return;

  btn.disabled = true;
  try {
    const { error } = await supabase.rpc('update_tenant_member', {
      p_tenant_id: tenantId,
      p_member_id: memberId,
      p_is_active: nextActive,
    });
    if (error) throw error;
    await loadTeamPage();
    await loadWorkstationCatalog();
  } catch (err) {
    alert(t('team.updateFailed', { message: formatQuotaError(err?.message) || t('common.genericError') }));
    btn.disabled = false;
  }
}

function bindStage5Events() {
  ['sidebar-workspace-select', 'mobile-workspace-select'].forEach((id) => {
    document.getElementById(id)?.addEventListener('change', (event) => {
      switchActiveWorkspace(event.target.value);
    });
  });

  document.getElementById('workspace-invite-dismiss-btn')?.addEventListener('click', () => {
    clearPendingInviteToken(true);
    pendingInviteNotice = null;
    renderWorkspaceInviteBanners();
  });

  document.getElementById('workspace-invite-ok-dismiss-btn')?.addEventListener('click', () => {
    pendingInviteNotice = null;
    renderWorkspaceInviteBanners();
  });

  document.getElementById('workspace-invite-switch-btn')?.addEventListener('click', async () => {
    // Keep PENDING_ADMIN_INVITE_KEY in sessionStorage so the invited user can immediately sign in.
    await supabase.auth.signOut();
    resetTenantState({ clearMemberships: true });
    showAuthScreen('login');
  });

  document.getElementById('add-workstation-form')?.addEventListener('submit', handleAddWorkstationSubmit);
  document.getElementById('workstations-list')?.addEventListener('click', handleWorkstationsListClick);

  document.getElementById('close-ws-gate-modal-btn')?.addEventListener('click', () => closeWorkstationGateModal());
  document.getElementById('workstation-gate-modal')?.addEventListener('click', (event) => {
    if (event.target.id === 'workstation-gate-modal') closeWorkstationGateModal();
  });
  document.getElementById('ws-gate-open-checklist-btn')?.addEventListener('click', handleWorkstationGateOpenChecklist);
  document.getElementById('ws-gate-complete-all-btn')?.addEventListener('click', handleWorkstationGateCompleteAll);

  document.getElementById('team-invite-form')?.addEventListener('submit', handleTeamInviteSubmit);
  document.getElementById('team-invitations-list')?.addEventListener('click', handleTeamInvitationsClick);
  document.getElementById('team-members-list')?.addEventListener('change', handleTeamMembersChange);
  document.getElementById('team-members-list')?.addEventListener('click', handleTeamMembersClick);
  document.getElementById('refresh-email-logs-btn')?.addEventListener('click', () => {
    fetchRecentEmailLogs({ render: true });
  });

  document.getElementById('close-staff-order-detail-btn')?.addEventListener('click', closeStaffOrderDetailModal);
  document.getElementById('staff-order-detail-modal')?.addEventListener('click', (event) => {
    if (event.target.id === 'staff-order-detail-modal') closeStaffOrderDetailModal();
  });

  // Order Form: Voucher validation & Manual discount listeners
  document.getElementById('apply-voucher-btn')?.addEventListener('click', handleApplyOrderVoucher);
  document.getElementById('clear-voucher-btn')?.addEventListener('click', handleClearOrderVoucher);
  document.getElementById('form-voucher-code')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      handleApplyOrderVoucher();
    }
  });
  document.getElementById('form-manual-discount')?.addEventListener('input', () => {
    recalculateFormTotals();
    triggerAutoSaveDraft();
  });

  // Branded Voucher Modal listeners
  document.getElementById('close-voucher-modal-btn')?.addEventListener('click', closeVoucherModal);
  document.getElementById('cancel-voucher-modal-btn')?.addEventListener('click', closeVoucherModal);
  document.getElementById('voucher-modal')?.addEventListener('click', (event) => {
    if (event.target.id === 'voucher-modal') closeVoucherModal();
  });
  document.getElementById('voucher-regenerate-code-btn')?.addEventListener('click', () => {
    const codeEl = document.getElementById('voucher-code-input');
    if (codeEl) {
      codeEl.value = generateVoucherCode();
      renderVoucherVisualCard();
    }
  });
  document.getElementById('voucher-type-select')?.addEventListener('change', () => {
    syncVoucherTypeUI();
    renderVoucherVisualCard();
  });
  ['voucher-customer-name', 'voucher-customer-email', 'voucher-code-input', 'voucher-value-input', 'voucher-expires-input', 'voucher-notes-input'].forEach(
    (id) => {
      document.getElementById(id)?.addEventListener('input', renderVoucherVisualCard);
    }
  );
  document.getElementById('voucher-form')?.addEventListener('submit', handleSaveVoucherSubmit);
  document.getElementById('voucher-download-png-btn')?.addEventListener('click', handleVoucherDownloadPng);
  document.getElementById('voucher-print-btn')?.addEventListener('click', handleVoucherPrint);
  document.getElementById('voucher-share-wa-btn')?.addEventListener('click', handleVoucherShareWa);
  document.getElementById('voucher-send-email-btn')?.addEventListener('click', handleVoucherSendEmail);

  // Paused Team listeners
  document.getElementById('paused-team-refresh-btn')?.addEventListener('click', async () => {
    const btn = document.getElementById('paused-team-refresh-btn');
    if (btn) btn.disabled = true;
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      await resolveAuthSession(session);
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  document.getElementById('paused-team-logout-btn')?.addEventListener('click', async () => {
    currentPausedMembership = null;
    await supabase.auth.signOut();
  });
}

// Branded Voucher Builder Modal (Reports -> Top 5 Loyal Customers)
function generateVoucherCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  for (let i = 0; i < 4; i += 1) {
    suffix += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return `LOYAL-${suffix}`;
}

function setVoucherFeedback(message = '', tone = 'ok') {
  const el = document.getElementById('voucher-feedback-banner');
  if (!el) return;
  if (!message) {
    el.textContent = '';
    el.className = 'hidden p-3 text-xs font-medium no-print';
    return;
  }
  const cls =
    tone === 'error' ? 'mt-notice-error' : tone === 'warn' ? 'mt-notice-warn' : 'mt-notice-ok';
  el.textContent = message;
  el.className = `${cls} p-3 text-xs font-medium no-print`;
}

function syncVoucherTypeUI() {
  const typeEl = document.getElementById('voucher-type-select');
  const labelEl = document.getElementById('voucher-value-label');
  const valEl = document.getElementById('voucher-value-input');
  if (!typeEl || !labelEl || !valEl) return;
  const isPercent = typeEl.value === 'percent';
  const currencyMeta = getCurrencyMeta();
  if (isPercent) {
    labelEl.textContent = t('voucher.valueLabelPercent');
    valEl.min = '1';
    valEl.max = '100';
    valEl.step = '1';
    if (Number(valEl.value || 0) > 100 || Number(valEl.value || 0) <= 0) {
      valEl.value = '10';
    }
  } else {
    labelEl.textContent = `${t('voucher.valueLabelFixedPrefix')}${currencyMeta.shortLabel})`;
    valEl.min = String(currencyMeta.minPositive);
    valEl.removeAttribute('max');
    valEl.step = String(currencyMeta.step);
    if (Number(valEl.value || 0) <= 100) {
      valEl.value = currencyMeta.decimals === 0 ? '25000' : '10';
    }
  }
}

function getVoucherFormDraftData() {
  const customerId = document.getElementById('voucher-customer-id')?.value.trim() || null;
  const customerName = document.getElementById('voucher-customer-name')?.value.trim() || '';
  const customerPhone = document.getElementById('voucher-customer-phone')?.value.trim() || '';
  const customerEmail = normalizeOptionalEmail(document.getElementById('voucher-customer-email')?.value || '');
  const code = (document.getElementById('voucher-code-input')?.value || '').trim().toUpperCase();
  const discountType = document.getElementById('voucher-type-select')?.value === 'fixed' ? 'fixed' : 'percent';
  const rawVal = Number(document.getElementById('voucher-value-input')?.value || 0);
  const discountValue = discountType === 'percent' ? rawVal : roundCurrencyAmount(rawVal);
  const expiresAt = document.getElementById('voucher-expires-input')?.value.trim() || null;
  const notes = document.getElementById('voucher-notes-input')?.value.trim() || '';
  return {
    customer_id: customerId,
    customer_name: customerName,
    customer_phone: customerPhone,
    customer_email: customerEmail || null,
    code,
    discount_type: discountType,
    discount_value: discountValue,
    expires_at: expiresAt,
    notes,
  };
}

function getFormattedVoucherDiscount(discountType, discountValue, withSuffix = true) {
  const safeVal = Number.isFinite(Number(discountValue)) && Number(discountValue) > 0 ? Number(discountValue) : 0;
  if (discountType === 'percent') {
    return withSuffix ? `${safeVal}% ${t('voucher.cardOffSuffix')}` : `${safeVal}%`;
  }
  return formatCurrency(safeVal);
}

function buildVoucherCardPayload() {
  const data = getVoucherFormDraftData();
  const displayName = data.customer_name || t('voucher.cardDefaultCustomer');
  const expiryLabel = data.expires_at
    ? t('voucher.cardValidUntil', { date: formatDateID(data.expires_at) })
    : t('voucher.cardNoExpiry');
  const trackingUrl = getPublicTrackingUrl();
  return {
    workshopName: workshopSettings.NAME || 'BRKH Denim',
    workshopLogo: workshopSettings.LOGO || '',
    badgeText: t('voucher.cardBadge'),
    discountLabel: getFormattedVoucherDiscount(data.discount_type, data.discount_value, true),
    discountShort: getFormattedVoucherDiscount(data.discount_type, data.discount_value, false),
    voucherCode: data.code || 'LOYAL-XXXX',
    forLabel: t('voucher.cardForLabel'),
    customerName: displayName,
    codeLabel: t('voucher.cardCodeLabel'),
    expiryLabel,
    noteText: data.notes,
    portalUrl: trackingUrl.replace(/^https?:\/\//, ''),
    trackingUrl,
  };
}

function renderVoucherVisualCard() {
  const cardEl = document.getElementById('voucher-visual-card');
  if (!cardEl) return;
  const p = buildVoucherCardPayload();
  const logoHTML = p.workshopLogo
    ? `<img src="${escapeHTML(p.workshopLogo)}" width="36" height="36" alt="${escapeHTML(t('common.logoAlt', { name: p.workshopName }))}" class="mt-voucher-card-logo" />`
    : `<span class="mt-voucher-card-monogram" aria-hidden="true">${escapeHTML(p.workshopName.slice(0, 2).toUpperCase())}</span>`;

  cardEl.innerHTML = `
    <div class="mt-voucher-card-head">
      <div class="mt-voucher-card-brand">
        ${logoHTML}
        <div class="min-w-0">
          <p class="font-bold text-sm truncate">${escapeHTML(p.workshopName)}</p>
          <p class="mt-voucher-card-badge">${escapeHTML(p.badgeText)}</p>
        </div>
      </div>
    </div>
    <div class="mt-voucher-card-body">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="min-w-0">
          <p class="mt-voucher-discount-val">${escapeHTML(p.discountLabel)}</p>
          <p class="mt-voucher-eyebrow mt-2">${escapeHTML(p.forLabel)}</p>
          <p class="mt-voucher-customer truncate">${escapeHTML(p.customerName)}</p>
          ${p.noteText ? `<p class="mt-voucher-note">${escapeHTML(p.noteText)}</p>` : ''}
        </div>
        <div class="text-left sm:text-right shrink-0">
          <p class="mt-voucher-eyebrow mb-1">${escapeHTML(p.codeLabel)}</p>
          <span class="mt-voucher-code-pill">${escapeHTML(p.voucherCode)}</span>
        </div>
      </div>
    </div>
    <div class="mt-voucher-card-foot">
      <span class="mt-voucher-foot-expiry">${escapeHTML(p.expiryLabel)}</span>
      <span class="font-mono-code">${escapeHTML(p.portalUrl)}</span>
    </div>
  `;
}

function setVoucherFieldsLocked(locked) {
  const fieldIds = [
    'voucher-customer-name',
    'voucher-code-input',
    'voucher-regenerate-code-btn',
    'voucher-type-select',
    'voucher-value-input',
    'voucher-expires-input',
    'voucher-notes-input',
  ];
  fieldIds.forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.disabled = Boolean(locked);
  });
}

function updateVoucherShareControls() {
  const isSaved = Boolean(currentVoucherModalRecord?.id);
  const waBtn = document.getElementById('voucher-share-wa-btn');
  const emailBtn = document.getElementById('voucher-send-email-btn');
  const hint = document.getElementById('voucher-save-first-hint');
  if (waBtn) waBtn.disabled = !isSaved;
  if (emailBtn) emailBtn.disabled = !isSaved;
  hint?.classList.toggle('hidden', isSaved);
}

function getEffectiveVoucherStatus(voucher) {
  if (!voucher) return 'revoked';
  const raw = String(voucher.status || 'active').toLowerCase();
  if (raw === 'active' && voucher.expires_at && String(voucher.expires_at) < toLocalDateKey(new Date())) {
    return 'expired';
  }
  return raw;
}

function findActiveVoucherForCustomer(vouchersList, customer = {}) {
  const list = Array.isArray(vouchersList) ? vouchersList : [];
  const targetId = String(customer.customer_id || '').trim();
  const targetPhone = normalizePhone(customer.customer_phone || '');
  const targetName = String(customer.customer_name || '').trim().toLocaleLowerCase();

  return (
    list.find((v) => {
      if (getEffectiveVoucherStatus(v) !== 'active') return false;
      const vId = String(v.customer_id || '').trim();
      const vPhone = normalizePhone(v.customer_phone || '');
      const vName = String(v.customer_name || '').trim().toLocaleLowerCase();
      if (targetId && vId && targetId === vId) return true;
      if (targetPhone.length >= 10 && vPhone.length >= 10 && targetPhone === vPhone) return true;
      if (targetName && vName && targetName === vName) return true;
      return false;
    }) || null
  );
}

async function fetchWorkshopVouchers() {
  const tenantId = getActiveTenantId();
  if (!tenantId || !isAdminOrOwnerRole()) return [];
  const { data, error } = await supabase
    .from('vouchers')
    .select('*')
    .eq('tenant_id', tenantId)
    .order('created_at', { ascending: false })
    .limit(100);
  if (error) throw error;
  workshopVouchersCache = data || [];
  return workshopVouchersCache;
}

function renderWorkshopVouchersRowsHTML() {
  const list = Array.isArray(workshopVouchersCache) ? workshopVouchersCache : [];
  if (!list.length) {
    return `<p class="text-sm mt-muted">${escapeHTML(t('voucher.listEmpty'))}</p>`;
  }

  const filtered = list.filter((v) => {
    const eff = getEffectiveVoucherStatus(v);
    if (voucherListFilter === 'active') return eff === 'active';
    if (voucherListFilter === 'used') return eff === 'used';
    if (voucherListFilter === 'inactive') return eff === 'expired' || eff === 'revoked';
    return true;
  });

  if (!filtered.length) {
    return `<p class="text-sm mt-muted">${escapeHTML(t('voucher.listEmptyFilter'))}</p>`;
  }

  const orderById = new Map(allOrders.map((o) => [o.id, o]));
  const canDelete = isOwnerRole();

  return filtered
    .map((v) => {
      const eff = getEffectiveVoucherStatus(v);
      const badgeClass = `mt-badge mt-badge-voucher-${eff}`;
      const statusLabel = t(`voucher.status.${eff}`);
      const discountLabel = getFormattedVoucherDiscount(v.discount_type, v.discount_value, false);
      const expiryText = v.expires_at
        ? t('voucher.cardValidUntil', { date: formatDateID(v.expires_at) })
        : t('voucher.cardNoExpiry');
      const usedOrder = v.used_order_id ? orderById.get(v.used_order_id) : null;
      const usedTicketHTML = usedOrder?.ticket_code
        ? `<span class="mt-badge mt-badge-walk_in font-mono-code">${escapeHTML(
            t('voucher.usedOnTicket', { ticket: usedOrder.ticket_code })
          )}</span>`
        : '';
      const emailBadgeHTML =
        v.email_status === 'sent'
          ? `<span class="mt-email-badge is-sent">${escapeHTML(t('email.badgeSent'))}</span>`
          : v.email_status === 'failed'
            ? `<span class="mt-email-badge is-failed">${escapeHTML(t('email.badgeFailed'))}</span>`
            : '';

      return `<div class="mt-voucher-list-row">
        <div class="min-w-0 space-y-1">
          <div class="flex flex-wrap items-center gap-2">
            <span class="font-mono-code font-bold text-sm mt-text">${escapeHTML(v.code)}</span>
            <span class="${badgeClass}">${escapeHTML(statusLabel)}</span>
            <span class="font-mono-code text-xs font-bold mt-accent">${escapeHTML(discountLabel)}</span>
            ${usedTicketHTML}
            ${emailBadgeHTML}
          </div>
          <p class="text-xs mt-muted">
            <strong class="mt-customer-name-compact">${escapeHTML(v.customer_name || t('voucher.cardDefaultCustomer'))}</strong>
            <span aria-hidden="true"> · </span>
            <span>${escapeHTML(expiryText)}</span>
          </p>
        </div>
        <div class="flex flex-wrap items-center gap-2 shrink-0">
          <button type="button" data-copy-voucher-code="${escapeHTML(v.code)}" class="mt-btn mt-btn-secondary text-xs">
            <i data-lucide="copy" class="w-4 h-4" aria-hidden="true"></i>
            <span>${escapeHTML(t('voucher.copyCodeBtn'))}</span>
          </button>
          <button type="button" data-open-saved-voucher="${escapeHTML(v.id)}" class="mt-btn mt-btn-secondary text-xs">
            <i data-lucide="ticket" class="w-4 h-4" aria-hidden="true"></i>
            <span>${escapeHTML(t('voucher.openCardBtn'))}</span>
          </button>
          ${
            eff === 'active'
              ? `<button type="button" data-revoke-voucher="${escapeHTML(v.id)}" class="mt-btn mt-btn-danger-ghost text-xs">
                  <span>${escapeHTML(t('voucher.revokeBtn'))}</span>
                </button>`
              : ''
          }
          ${
            canDelete
              ? `<button type="button" data-delete-voucher="${escapeHTML(v.id)}" class="mt-btn mt-btn-danger-ghost text-xs">
                  <i data-lucide="trash-2" class="w-4 h-4" aria-hidden="true"></i>
                  <span>${escapeHTML(t('common.delete'))}</span>
                </button>`
              : ''
          }
        </div>
      </div>`;
    })
    .join('');
}

function bindReportsVouchersEvents(rootEl) {
  if (!rootEl) return;
  const refreshBtn = rootEl.querySelector('#reports-refresh-vouchers-btn');
  refreshBtn?.addEventListener('click', () => renderReports());

  rootEl.querySelectorAll('[data-voucher-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      voucherListFilter = btn.getAttribute('data-voucher-filter') || 'all';
      rootEl.querySelectorAll('[data-voucher-filter]').forEach((b) => {
        const active = b.getAttribute('data-voucher-filter') === voucherListFilter;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', String(active));
      });
      const listEl = rootEl.querySelector('#reports-vouchers-list');
      if (listEl) {
        listEl.innerHTML = renderWorkshopVouchersRowsHTML();
        bindReportsVouchersRowActions(listEl);
        if (window.lucide) window.lucide.createIcons();
      }
    });
  });

  const listEl = rootEl.querySelector('#reports-vouchers-list');
  if (listEl) bindReportsVouchersRowActions(listEl);
}

function bindReportsVouchersRowActions(listEl) {
  listEl.querySelectorAll('[data-copy-voucher-code]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const code = btn.getAttribute('data-copy-voucher-code') || '';
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code);
        const span = btn.querySelector('span');
        if (span) {
          span.textContent = t('voucher.codeCopied');
          setTimeout(() => {
            span.textContent = t('voucher.copyCodeBtn');
          }, 1500);
        }
      } catch (_) {}
    });
  });

  listEl.querySelectorAll('[data-open-saved-voucher]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-open-saved-voucher');
      const voucher = workshopVouchersCache.find((v) => v.id === id);
      if (voucher) openVoucherModal({}, { existingVoucher: voucher });
    });
  });

  listEl.querySelectorAll('[data-revoke-voucher]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-revoke-voucher');
      const voucher = workshopVouchersCache.find((v) => v.id === id);
      const tenantId = getActiveTenantId();
      if (!voucher || !tenantId) return;
      if (!confirm(t('voucher.revokeConfirm', { code: voucher.code }))) return;
      btn.disabled = true;
      try {
        const { error } = await supabase
          .from('vouchers')
          .update({ status: 'revoked', updated_at: new Date().toISOString() })
          .eq('id', voucher.id)
          .eq('tenant_id', tenantId);
        if (error) throw error;
        await renderReports();
      } catch (err) {
        alert(t('voucher.revokeFailed', { message: err.message || t('common.genericError') }));
        btn.disabled = false;
      }
    });
  });

  listEl.querySelectorAll('[data-delete-voucher]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-delete-voucher');
      const voucher = workshopVouchersCache.find((v) => v.id === id);
      const tenantId = getActiveTenantId();
      if (!voucher || !tenantId || !isOwnerRole()) return;
      if (!confirm(t('voucher.deleteConfirm', { code: voucher.code }))) return;
      btn.disabled = true;
      try {
        const { error } = await supabase
          .from('vouchers')
          .delete()
          .eq('id', voucher.id)
          .eq('tenant_id', tenantId);
        if (error) throw error;
        await renderReports();
      } catch (err) {
        alert(t('voucher.deleteFailed', { message: err.message || t('common.genericError') }));
        btn.disabled = false;
      }
    });
  });
}

function populateVoucherModalFromRecord(voucher) {
  document.getElementById('voucher-customer-id').value = voucher.customer_id || '';
  document.getElementById('voucher-customer-phone').value = voucher.customer_phone || '';
  document.getElementById('voucher-customer-name').value = voucher.customer_name || '';
  document.getElementById('voucher-customer-email').value = voucher.customer_email || '';
  document.getElementById('voucher-code-input').value = voucher.code || '';
  document.getElementById('voucher-type-select').value = voucher.discount_type === 'fixed' ? 'fixed' : 'percent';
  syncVoucherTypeUI();
  document.getElementById('voucher-value-input').value = String(Number(voucher.discount_value || 0));
  document.getElementById('voucher-expires-input').value = voucher.expires_at || '';
  document.getElementById('voucher-notes-input').value = voucher.notes || '';
}

async function openVoucherModal(customer = {}, { existingVoucher = null } = {}) {
  if (!isAdminOrOwnerRole()) return;
  const modal = document.getElementById('voucher-modal');
  if (!modal) return;
  rememberTrigger();
  currentVoucherModalRecord = null;
  setVoucherFeedback('');

  const titleEl = document.getElementById('voucher-modal-title');
  const saveBtn = document.getElementById('save-voucher-btn');

  if (existingVoucher) {
    currentVoucherModalRecord = existingVoucher;
    if (titleEl) titleEl.textContent = t('voucher.modalViewTitle');
    populateVoucherModalFromRecord(existingVoucher);
    setVoucherFieldsLocked(true);
    if (saveBtn) saveBtn.classList.add('hidden');
    updateVoucherShareControls();
    renderVoucherVisualCard();
    modal.classList.remove('hidden');
    document.getElementById('voucher-download-png-btn')?.focus();
    if (window.lucide) window.lucide.createIcons();
    return;
  }

  // Enforce max 1 active voucher per customer before opening create mode.
  let activeMatch = findActiveVoucherForCustomer(workshopVouchersCache, customer);
  try {
    const freshVouchers = await fetchWorkshopVouchers();
    activeMatch = findActiveVoucherForCustomer(freshVouchers, customer);
  } catch (_) {}

  if (activeMatch) {
    currentVoucherModalRecord = activeMatch;
    if (titleEl) titleEl.textContent = t('voucher.modalViewTitle');
    populateVoucherModalFromRecord(activeMatch);
    setVoucherFieldsLocked(true);
    if (saveBtn) saveBtn.classList.add('hidden');
    updateVoucherShareControls();
    renderVoucherVisualCard();
    const expiryLabel = activeMatch.expires_at
      ? t('voucher.cardValidUntil', { date: formatDateID(activeMatch.expires_at) })
      : t('voucher.cardNoExpiry');
    setVoucherFeedback(
      t('voucher.activeExistsNotice', {
        customer: activeMatch.customer_name || customer.customer_name || t('voucher.cardDefaultCustomer'),
        code: activeMatch.code,
        discount: getFormattedVoucherDiscount(activeMatch.discount_type, activeMatch.discount_value, false),
        expiry: expiryLabel,
      }),
      'warn'
    );
    modal.classList.remove('hidden');
    document.getElementById('voucher-download-png-btn')?.focus();
    if (window.lucide) window.lucide.createIcons();
    return;
  }

  if (titleEl) titleEl.textContent = t('voucher.modalTitle');
  const defaultExpiry = new Date();
  defaultExpiry.setDate(defaultExpiry.getDate() + 30);

  document.getElementById('voucher-customer-id').value = customer.customer_id || '';
  document.getElementById('voucher-customer-phone').value = customer.customer_phone || '';
  document.getElementById('voucher-customer-name').value = customer.customer_name || '';
  document.getElementById('voucher-customer-email').value = customer.customer_email || '';
  document.getElementById('voucher-code-input').value = generateVoucherCode();
  document.getElementById('voucher-type-select').value = 'percent';
  document.getElementById('voucher-value-input').value = '10';
  document.getElementById('voucher-expires-input').value = toLocalDateKey(defaultExpiry);
  document.getElementById('voucher-notes-input').value = '';

  if (saveBtn) {
    saveBtn.disabled = false;
    saveBtn.classList.remove('hidden');
  }
  setVoucherFieldsLocked(false);
  syncVoucherTypeUI();
  updateVoucherShareControls();
  renderVoucherVisualCard();
  modal.classList.remove('hidden');
  document.getElementById('voucher-code-input')?.focus();
  if (window.lucide) window.lucide.createIcons();
}

function closeVoucherModal() {
  document.getElementById('voucher-modal')?.classList.add('hidden');
  document.body.classList.remove('mt-printing-voucher-card');
  currentVoucherModalRecord = null;
  restoreTriggerFocus();
}

async function handleSaveVoucherSubmit(event) {
  event.preventDefault();
  const tenantId = getActiveTenantId();
  if (!tenantId || !isAdminOrOwnerRole()) return;

  const data = getVoucherFormDraftData();
  if (!/^[A-Z0-9][A-Z0-9_-]{2,31}$/.test(data.code)) {
    setVoucherFeedback(t('voucher.invalidCode'), 'error');
    return;
  }
  if (
    !Number.isFinite(data.discount_value) ||
    data.discount_value <= 0 ||
    (data.discount_type === 'percent' && data.discount_value > 100)
  ) {
    setVoucherFeedback(t('voucher.invalidValue'), 'error');
    return;
  }
  if (data.customer_email && !isValidEmailFormat(data.customer_email)) {
    setVoucherFeedback(t('customers.emailInvalid'), 'error');
    return;
  }

  const saveBtn = document.getElementById('save-voucher-btn');
  if (saveBtn) saveBtn.disabled = true;
  setVoucherFeedback('');

  try {
    const freshVouchers = await fetchWorkshopVouchers();
    const existingActive = findActiveVoucherForCustomer(freshVouchers, data);
    if (existingActive) {
      currentVoucherModalRecord = existingActive;
      const titleEl = document.getElementById('voucher-modal-title');
      if (titleEl) titleEl.textContent = t('voucher.modalViewTitle');
      populateVoucherModalFromRecord(existingActive);
      setVoucherFieldsLocked(true);
      updateVoucherShareControls();
      renderVoucherVisualCard();
      const expiryLabel = existingActive.expires_at
        ? t('voucher.cardValidUntil', { date: formatDateID(existingActive.expires_at) })
        : t('voucher.cardNoExpiry');
      setVoucherFeedback(
        t('voucher.activeExistsNotice', {
          customer: existingActive.customer_name || data.customer_name || t('voucher.cardDefaultCustomer'),
          code: existingActive.code,
          discount: getFormattedVoucherDiscount(existingActive.discount_type, existingActive.discount_value, false),
          expiry: expiryLabel,
        }),
        'warn'
      );
      if (saveBtn) saveBtn.classList.add('hidden');
      return;
    }

    const { data: inserted, error } = await supabase
      .from('vouchers')
      .insert({
        tenant_id: tenantId,
        code: data.code,
        discount_type: data.discount_type,
        discount_value: data.discount_value,
        expires_at: data.expires_at,
        customer_id: data.customer_id || null,
        customer_name: data.customer_name || null,
        customer_phone: data.customer_phone || null,
        customer_email: data.customer_email || null,
        notes: data.notes || null,
        created_by: activeSessionUser?.id || null,
      })
      .select('*')
      .single();

    if (error) {
      if (error.code === '23505' || String(error.message || '').toLowerCase().includes('duplicate')) {
        setVoucherFeedback(t('voucher.duplicateCode'), 'error');
        if (saveBtn) saveBtn.disabled = false;
        return;
      }
      throw error;
    }

    currentVoucherModalRecord = inserted;
    workshopVouchersCache = [inserted, ...workshopVouchersCache.filter((v) => v.id !== inserted.id)];
    setVoucherFieldsLocked(true);
    renderVoucherVisualCard();
    updateVoucherShareControls();
    setVoucherFeedback(t('voucher.savedBanner', { code: inserted.code }), 'ok');
    if (saveBtn) saveBtn.classList.add('hidden');
    if (currentAppPage === 'reports') {
      renderReports();
    }
  } catch (err) {
    setVoucherFeedback(t('voucher.saveFailed', { message: formatQuotaError(err?.message) || t('common.genericError') }), 'error');
    if (saveBtn) saveBtn.disabled = false;
  }
}

async function handleVoucherDownloadPng() {
  const btn = document.getElementById('voucher-download-png-btn');
  if (btn) btn.disabled = true;
  try {
    await downloadVoucherCardPng(buildVoucherCardPayload());
  } catch (err) {
    setVoucherFeedback(err.message || t('common.genericError'), 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function handleVoucherPrint() {
  document.body.classList.add('mt-printing-voucher-card');
  const cleanup = () => {
    document.body.classList.remove('mt-printing-voucher-card');
    window.removeEventListener('afterprint', cleanup);
  };
  window.addEventListener('afterprint', cleanup);
  setTimeout(cleanup, 4000);
  window.print();
}

async function handleVoucherShareWa() {
  if (!currentVoucherModalRecord) return;
  const data = getVoucherFormDraftData();
  const phone = normalizePhone(data.customer_phone || currentVoucherModalRecord.customer_phone || '');
  if (!phone) {
    setVoucherFeedback(t('voucher.phoneMissingWarn'), 'warn');
    return;
  }
  const waBtn = document.getElementById('voucher-share-wa-btn');
  if (waBtn) waBtn.disabled = true;

  const p = buildVoucherCardPayload();
  const msg = t('voucher.waShareMessage', {
    customer: p.customerName,
    store: p.workshopName,
    discount: p.discountShort,
    code: currentVoucherModalRecord.code,
    expiry: p.expiryLabel,
  });

  try {
    const { blob, file, fileName } = await renderVoucherCardPngBlob(p);
    const isMobilePointer =
      (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) ||
      /Android|iPhone|iPad/i.test(navigator.userAgent || '');

    if (
      isMobilePointer &&
      file &&
      typeof navigator.share === 'function' &&
      typeof navigator.canShare === 'function' &&
      navigator.canShare({ files: [file] })
    ) {
      try {
        await navigator.share({
          title: p.workshopName,
          text: msg,
          files: [file],
        });
        setVoucherFeedback(t('voucher.waSharedNative'), 'ok');
        return;
      } catch (shareErr) {
        if (shareErr?.name === 'AbortError') return;
      }
    }

    let copiedPng = false;
    if (
      navigator.clipboard &&
      typeof navigator.clipboard.write === 'function' &&
      typeof window.ClipboardItem === 'function'
    ) {
      try {
        await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': blob })]);
        copiedPng = true;
      } catch (_) {
        copiedPng = false;
      }
    }

    if (!copiedPng) {
      await downloadVoucherCardPng(p);
      setVoucherFeedback(t('voucher.waDownloadedPngHint', { file: fileName }), 'ok');
    } else {
      setVoucherFeedback(t('voucher.waCopiedPngHint'), 'ok');
    }

    const waUrl = buildWhatsAppLink(phone, msg);
    const opened = window.open(waUrl, '_blank', 'noopener,noreferrer');
    if (!opened) {
      window.location.href = waUrl;
    }
  } catch (_) {
    window.location.href = buildWhatsAppLink(phone, msg);
  } finally {
    if (waBtn) waBtn.disabled = false;
  }
}

async function handleVoucherSendEmail() {
  if (!currentVoucherModalRecord?.id) return;
  const tenantId = getActiveTenantId();
  if (!tenantId) return;

  const email = normalizeOptionalEmail(
    document.getElementById('voucher-customer-email')?.value || currentVoucherModalRecord.customer_email || ''
  );
  if (!email) {
    setVoucherFeedback(t('voucher.emailMissingWarn'), 'warn');
    document.getElementById('voucher-customer-email')?.focus();
    return;
  }
  if (!isValidEmailFormat(email)) {
    setVoucherFeedback(t('customers.emailInvalid'), 'error');
    return;
  }

  const emailBtn = document.getElementById('voucher-send-email-btn');
  if (emailBtn) emailBtn.disabled = true;
  setVoucherFeedback(t('voucher.sendingEmail'), 'warn');

  try {
    if (email !== normalizeOptionalEmail(currentVoucherModalRecord.customer_email || '')) {
      await supabase
        .from('vouchers')
        .update({ customer_email: email, updated_at: new Date().toISOString() })
        .eq('id', currentVoucherModalRecord.id)
        .eq('tenant_id', tenantId);
      currentVoucherModalRecord.customer_email = email;
    }

    let voucherPngBase64 = '';
    try {
      const rendered = await renderVoucherCardPngBase64(buildVoucherCardPayload());
      voucherPngBase64 = rendered.base64 || '';
    } catch (_) {
      voucherPngBase64 = '';
    }

    const res = await dispatchTransactionalEmail({
      tenant_id: tenantId,
      event_type: 'voucher_issued',
      voucher_id: currentVoucherModalRecord.id,
      voucher_png_base64: voucherPngBase64 || undefined,
    });

    if (res?.status === 'sent') {
      const sentKey = res.has_attachment ? 'voucher.emailSent' : 'voucher.emailSentTextOnly';
      setVoucherFeedback(t(sentKey, { email: res.recipient_email || email }), 'ok');
      if (currentAppPage === 'reports') renderReports();
    } else if (res?.status === 'skipped') {
      setVoucherFeedback(t('voucher.emailSkipped'), 'warn');
    } else {
      setVoucherFeedback(t('voucher.emailFailed'), 'error');
    }
  } catch (_) {
    setVoucherFeedback(t('voucher.emailFailed'), 'error');
  } finally {
    if (emailBtn) emailBtn.disabled = false;
  }
}

// Billing, fair-use quotas, and paused team state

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
  if (value >= 1024) {
    return `${Math.round(value / 1024)} KB`;
  }
  return `${Math.round(value)} B`;
}

function formatQuotaError(rawMessage) {
  const msg = String(rawMessage || '');
  const upper = msg.toUpperCase();
  if (upper.includes('SUBSCRIPTION_EXPIRED')) {
    return t('quota.subscriptionExpired');
  }
  if (upper.includes('PLAN_LIMIT_TEAM_MEMBERS')) {
    return t('quota.teamLimitReached', { max: 50 });
  }
  if (upper.includes('PLAN_LIMIT_STORAGE_BYTES')) {
    return t('quota.storageLimitReached', { max: formatBytesReadable(53687091200) });
  }
  if (upper.includes('PLAN_LIMIT_ORDERS_MONTHLY')) {
    return t('quota.ordersLimitReached');
  }
  return msg;
}

function renderPausedTeamCopy() {
  if (!currentPausedMembership) return;
  const emailEl = document.getElementById('paused-team-email');
  const descEl = document.getElementById('paused-team-desc');
  if (emailEl) emailEl.textContent = currentPausedMembership.email || activeSessionUser?.email || '';
  if (descEl) {
    const roleLabel = getRoleMeta(currentPausedMembership.role || 'staff').label;
    descEl.textContent = t('pausedTeam.desc', {
      workshop: currentPausedMembership.tenant_name || 'Workshop',
      role: roleLabel,
    });
  }
}

function showPausedTeamScreen(membership, email) {
  currentPausedMembership = { ...(membership || {}), email: email || '' };
  authLoadingScreen?.classList.add('hidden');
  authScreen?.classList.add('hidden');
  onboardingScreen?.classList.add('hidden');
  adminWorkspace?.classList.add('hidden');
  document.getElementById('paused-team-screen')?.classList.remove('hidden');
  renderPausedTeamCopy();
  if (window.lucide) window.lucide.createIcons();
}
