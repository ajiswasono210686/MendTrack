import { SUPABASE_CONFIG } from './config.js';
import {
  formatCurrency,
  formatDateID,
  buildWhatsAppLink,
  escapeHTML,
  normalizePhone,
  compressImage,
} from './utils.js';
import { DEFAULT_STORE_SETTINGS, mapTenantToSettings, applyStoreIdentity } from './store-settings.js';
import {
  t,
  getLocale,
  setLocale,
  setCurrency,
  setTimezone,
  applyTranslations,
  getOrderSteps,
  getStatusMeta,
  getOrderTypeMeta,
  getPaymentStatusMeta,
} from './i18n.js';
import { createPinCanvas } from './pin-canvas.js';

const SLUG_REGEX = /^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$/;
const VALID_MODES = new Set(['both', 'intake', 'track']);
const VALID_THEMES = new Set(['auto', 'light', 'dark']);

let activeSlug = '';
let resolvedMode = 'both';
let resolvedTheme = 'auto';
let activeTab = 'intake';
let storeProfile = { ...DEFAULT_STORE_SETTINGS };
let storeServices = [];
let visualQuoteEnabled = true;
let embedEnabled = false;
let currentSearchedPhone = '';
let lastTicketList = [];
let lastDetailPayload = null;
let lastSuccessPayload = null;
let intakeCompressedBlob = null;
let intakePreviewUrl = '';
let pinCanvas = null;
let lastPhotoTrigger = null;
let resizeTimer = null;
let lastSentHeight = 0;

function getQueryParams() {
  try {
    return new URLSearchParams(window.location.search);
  } catch {
    return new URLSearchParams();
  }
}

function resolveSlugFromUrl() {
  const path = window.location.pathname || '/';
  const match = /^\/embed\/([^/]+)\/?$/i.exec(path);
  if (match && match[1]) {
    const clean = decodeURIComponent(match[1]).trim().toLowerCase();
    return SLUG_REGEX.test(clean) ? clean : '';
  }
  const params = getQueryParams();
  const qs = String(params.get('slug') || '').trim().toLowerCase();
  return SLUG_REGEX.test(qs) ? qs : '';
}

function isSameOriginAdminPreview() {
  try {
    if (window.parent === window) return false;
    return window.parent.location.origin === window.location.origin;
  } catch {
    return false;
  }
}

function applyEmbedTheme(themePref) {
  const pref = VALID_THEMES.has(themePref) ? themePref : 'auto';
  resolvedTheme = pref;
  let actual = 'light';
  if (pref === 'dark') {
    actual = 'dark';
  } else if (pref === 'light') {
    actual = 'light';
  } else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
    actual = 'dark';
  }
  document.documentElement.setAttribute('data-theme', actual);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', actual === 'dark' ? '#101623' : '#F5F2EB');
  }
}

function scheduleHeightPost(force = false) {
  if (window.parent === window) return;
  if (resizeTimer) clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    const shell = document.getElementById('embed-shell');
    const rawHeight = shell
      ? Math.ceil(shell.getBoundingClientRect().height + 16)
      : Math.ceil(document.documentElement.scrollHeight);
    const height = Math.max(320, Math.min(3200, rawHeight));
    if (!force && Math.abs(height - lastSentHeight) < 4) return;
    lastSentHeight = height;
    try {
      window.parent.postMessage(
        {
          type: 'mendtrack:embed:resize',
          slug: activeSlug,
          height,
        },
        '*'
      );
    } catch {
      // Ignore postMessage restriction errors in isolated sandboxes.
    }
  }, 60);
}

function initAutoResizeObservers() {
  const shell = document.getElementById('embed-shell');
  if (!shell) return;
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => scheduleHeightPost(false));
    ro.observe(shell);
  }
  if (typeof MutationObserver === 'function') {
    const mo = new MutationObserver(() => scheduleHeightPost(false));
    mo.observe(shell, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  }
  window.addEventListener('resize', () => scheduleHeightPost(false));
  window.addEventListener('load', () => scheduleHeightPost(true));
}

function updateLangButtons() {
  const loc = getLocale();
  const idSpan = document.getElementById('embed-lang-id');
  const enSpan = document.getElementById('embed-lang-en');
  const btn = document.getElementById('embed-lang-toggle');
  if (idSpan) idSpan.classList.toggle('is-active', loc === 'id');
  if (enSpan) enSpan.classList.toggle('is-active', loc === 'en');
  if (btn) {
    btn.setAttribute(
      'aria-label',
      loc === 'en' ? 'Current language: English. Switch to Bahasa Indonesia' : 'Bahasa saat ini: Indonesia. Ganti ke English'
    );
  }
}

function setSectionVisibility(id, visible) {
  const el = document.getElementById(id);
  if (el) el.classList.toggle('hidden', !visible);
}

async function postPublicTracker(payload) {
  const url = `${SUPABASE_CONFIG.URL}/functions/v1/public-tracker`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: SUPABASE_CONFIG.ANON_KEY,
      Authorization: `Bearer ${SUPABASE_CONFIG.ANON_KEY}`,
    },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || data.message || `HTTP ${res.status}`);
  }
  return data;
}

function getSelectedClaimType() {
  const checked = document.querySelector('input[name="embed_claim_type"]:checked');
  return checked && checked.value === 'warranty_claim' ? 'warranty_claim' : 'repair';
}

function getSelectedOrderType() {
  const checked = document.querySelector('input[name="embed_order_type"]:checked');
  return checked && checked.value === 'walk_in' ? 'walk_in' : 'mail_in';
}

function syncBrandFieldsVisibility() {
  const isWarranty = getSelectedClaimType() === 'warranty_claim';
  const brandInput = document.getElementById('embed-partner-brand');
  const hasPrefilledBrand = Boolean(brandInput && brandInput.value.trim());
  setSectionVisibility('embed-brand-fields', isWarranty || hasPrefilledBrand);
  scheduleHeightPost(false);
}

function renderServiceOptions() {
  const select = document.getElementById('embed-service');
  if (!select) return;
  const currentVal = select.value;
  const options = [
    `<option value="">${escapeHTML(t('intake.serviceUnsure'))}</option>`,
    ...storeServices.map((svc) => {
      const basePrice = Number(svc.base_price || 0);
      const suffix = basePrice > 0 ? ` (${t('services.startingFrom', { price: formatCurrency(basePrice) })})` : '';
      return `<option value="${escapeHTML(svc.name)}">${escapeHTML(svc.name)}${escapeHTML(suffix)}</option>`;
    }),
  ];
  select.innerHTML = options.join('');
  if (currentVal) select.value = currentVal;
}

function initPinCanvas() {
  const mount = document.getElementById('embed-pin-canvas');
  if (!mount) return;
  pinCanvas = createPinCanvas(mount, {
    mode: 'edit',
    maxPins: 10,
    onChange: () => scheduleHeightPost(false),
  });
}

function showIntakeError(message) {
  const box = document.getElementById('embed-intake-error');
  if (!box) return;
  if (!message) {
    box.classList.add('hidden');
    box.textContent = '';
  } else {
    box.textContent = message;
    box.classList.remove('hidden');
  }
  scheduleHeightPost(false);
}

function renderIntakeSuccess() {
  const card = document.getElementById('embed-intake-success');
  if (!card || !lastSuccessPayload) return;
  const isWarranty = lastSuccessPayload.claimType === 'warranty_claim';
  const waHref = storeProfile.ADMIN_PHONE
    ? buildWhatsAppLink(
        storeProfile.ADMIN_PHONE,
        t('intake.successWaText', {
          store: storeProfile.NAME,
          customer: lastSuccessPayload.customerName || '',
          code: lastSuccessPayload.quoteCode,
        })
      )
    : '';

  card.innerHTML = `
    <div class="w-12 h-12 rounded-lg mt-card-muted flex items-center justify-center mx-auto">
      <i data-lucide="check-circle-2" class="w-6 h-6 mt-accent" aria-hidden="true"></i>
    </div>
    <div class="space-y-1.5">
      <h2 class="text-base sm:text-lg font-extrabold mt-text">${escapeHTML(t('embed.successTitle'))}</h2>
      <p class="text-xs mt-muted">${escapeHTML(t('intake.successCodeLabel'))}</p>
      <p class="inline-block px-4 py-2 rounded-lg mt-card-muted font-mono-code text-base font-bold mt-text">
        ${escapeHTML(lastSuccessPayload.quoteCode)}
      </p>
    </div>
    <p class="text-xs sm:text-sm mt-muted max-w-md mx-auto leading-relaxed">
      ${escapeHTML(isWarranty ? t('embed.successWarrantyNote') : t('intake.successDesc'))}
    </p>
    <div class="flex flex-wrap items-center justify-center gap-2.5 pt-1">
      ${
        waHref
          ? `<a href="${escapeHTML(waHref)}" target="_blank" rel="noopener noreferrer" class="mt-btn mt-btn-success text-xs">
              <i data-lucide="message-circle" class="w-4 h-4" aria-hidden="true"></i>
              <span>${escapeHTML(t('intake.successWaBtn'))}</span>
            </a>`
          : ''
      }
      <button type="button" id="embed-submit-another-btn" class="mt-btn mt-btn-secondary text-xs">
        ${escapeHTML(t('embed.successAnotherBtn'))}
      </button>
    </div>
  `;

  const anotherBtn = document.getElementById('embed-submit-another-btn');
  if (anotherBtn) {
    anotherBtn.addEventListener('click', () => {
      resetIntakeForm();
      setSectionVisibility('embed-intake-success', false);
      setSectionVisibility('embed-intake-form-card', true);
      scheduleHeightPost(true);
    });
  }
  if (window.lucide) window.lucide.createIcons();
  scheduleHeightPost(true);
}

function resetIntakeForm() {
  const form = document.getElementById('embed-intake-form');
  if (form) form.reset();
  intakeCompressedBlob = null;
  if (intakePreviewUrl) {
    URL.revokeObjectURL(intakePreviewUrl);
    intakePreviewUrl = '';
  }
  const photoStatus = document.getElementById('embed-photo-status');
  if (photoStatus) photoStatus.textContent = t('intake.photoHint');
  const photoBtnLabel = document.getElementById('embed-photo-btn-label');
  if (photoBtnLabel) photoBtnLabel.textContent = t('intake.photoChooseBtn');
  if (pinCanvas) pinCanvas.clear();
  applyPrefillParams();
  showIntakeError('');
}

function applyPrefillParams() {
  const params = getQueryParams();
  const brand = String(params.get('brand') || '').trim().slice(0, 100);
  const claim = String(params.get('claim') || '').trim().toLowerCase();

  const brandInput = document.getElementById('embed-partner-brand');
  if (brandInput && brand) {
    brandInput.value = brand;
  }

  const warrantyRadio = document.querySelector('input[name="embed_claim_type"][value="warranty_claim"]');
  const repairRadio = document.querySelector('input[name="embed_claim_type"][value="repair"]');
  if (claim === 'warranty' || claim === 'warranty_claim') {
    if (warrantyRadio) warrantyRadio.checked = true;
  } else if (repairRadio) {
    repairRadio.checked = true;
  }

  syncBrandFieldsVisibility();
}

async function handlePhotoSelected(event) {
  const file = event.target && event.target.files && event.target.files[0];
  if (!file) return;
  showIntakeError('');
  if (!/^image\/(?:jpeg|png|webp)$/i.test(file.type)) {
    showIntakeError(t('intake.photoInvalidType'));
    event.target.value = '';
    return;
  }

  const photoStatus = document.getElementById('embed-photo-status');
  if (photoStatus) photoStatus.textContent = t('intake.photoCompressing');

  try {
    const compressed = await compressImage(file, 1400, 0.82);
    if (compressed.size > 5 * 1024 * 1024) {
      showIntakeError(t('intake.photoTooLarge'));
      if (photoStatus) photoStatus.textContent = t('intake.photoHint');
      event.target.value = '';
      return;
    }
    intakeCompressedBlob = compressed;
    if (intakePreviewUrl) URL.revokeObjectURL(intakePreviewUrl);
    intakePreviewUrl = URL.createObjectURL(compressed);
    if (pinCanvas) {
      pinCanvas.setImage(intakePreviewUrl, t('tracker.photoModalImgAlt'));
    }
    const kb = Math.max(1, Math.round(compressed.size / 1024));
    if (photoStatus) photoStatus.textContent = `${kb} KB`;
    const btnLabel = document.getElementById('embed-photo-btn-label');
    if (btnLabel) btnLabel.textContent = t('intake.photoChangeBtn');
    scheduleHeightPost(true);
  } catch {
    showIntakeError(t('intake.submitFailed'));
    if (photoStatus) photoStatus.textContent = t('intake.photoHint');
  }
}

async function handleIntakeSubmit(event) {
  event.preventDefault();
  showIntakeError('');

  const name = String(document.getElementById('embed-name')?.value || '').trim();
  const phoneRaw = String(document.getElementById('embed-phone')?.value || '').trim();
  const phone = normalizePhone(phoneRaw);
  const email = String(document.getElementById('embed-email')?.value || '').trim().toLowerCase();
  const garment = String(document.getElementById('embed-garment')?.value || '').trim();
  const service = String(document.getElementById('embed-service')?.value || '').trim();
  const notes = String(document.getElementById('embed-notes')?.value || '').trim();
  const claimType = getSelectedClaimType();
  const orderType = getSelectedOrderType();
  const partnerBrand = String(document.getElementById('embed-partner-brand')?.value || '').trim();
  const partnerRef = String(document.getElementById('embed-partner-order-ref')?.value || '').trim();
  const honeypot = String(document.getElementById('embed-website-hp')?.value || '').trim();

  if (!name) {
    showIntakeError(t('intake.nameRequired'));
    document.getElementById('embed-name')?.focus();
    return;
  }
  if (phone.length < 10) {
    showIntakeError(t('tracker.invalidPhoneMsg'));
    document.getElementById('embed-phone')?.focus();
    return;
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    showIntakeError(t('intake.emailInvalid'));
    document.getElementById('embed-email')?.focus();
    return;
  }
  if (!garment) {
    showIntakeError(t('intake.garmentRequired'));
    document.getElementById('embed-garment')?.focus();
    return;
  }
  if (!intakeCompressedBlob) {
    showIntakeError(t('intake.photoRequired'));
    return;
  }

  const pins = pinCanvas ? pinCanvas.getPins() : [];
  if (!pins.length) {
    showIntakeError(t('intake.pinsRequired'));
    return;
  }
  if (pins.some((p) => !String(p.note || '').trim())) {
    showIntakeError(t('intake.pinNoteMissing'));
    return;
  }

  const submitBtn = document.getElementById('embed-submit-btn');
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.setAttribute('aria-busy', 'true');
  }

  try {
    const fd = new FormData();
    fd.append('slug', activeSlug);
    fd.append('website', honeypot);
    fd.append('intake_source', 'embed');
    fd.append('claim_type', claimType);
    if (partnerBrand) fd.append('partner_brand_name', partnerBrand);
    if (partnerRef) fd.append('partner_order_ref', partnerRef);
    fd.append('customer_name', name);
    fd.append('customer_phone', phone);
    if (email) fd.append('customer_email', email);
    fd.append('order_type', orderType);
    fd.append('garment_name', garment);
    if (service) fd.append('requested_service', service);
    if (notes) fd.append('customer_notes', notes);
    fd.append('damage_pins', JSON.stringify(pins));
    const ext = intakeCompressedBlob.type === 'image/png' ? 'png' : intakeCompressedBlob.type === 'image/webp' ? 'webp' : 'jpg';
    fd.append('photo', intakeCompressedBlob, `embed_intake.${ext}`);

    const res = await fetch(`${SUPABASE_CONFIG.URL}/functions/v1/public-quote`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_CONFIG.ANON_KEY,
        Authorization: `Bearer ${SUPABASE_CONFIG.ANON_KEY}`,
      },
      body: fd,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      if (data.mode === 'embed_disabled') {
        showIntakeError(t('embed.errDisabled'));
      } else if (data.mode === 'subscription_expired') {
        visualQuoteEnabled = false;
        updateIntakeAvailabilityUi();
      } else if (data.mode === 'rate_limited') {
        showIntakeError(t('intake.rateLimited'));
      } else {
        showIntakeError(data.error || t('intake.submitFailed'));
      }
      return;
    }

    lastSuccessPayload = {
      quoteCode: data.quote_code,
      garmentName: garment,
      customerName: name,
      claimType,
    };
    setSectionVisibility('embed-intake-form-card', false);
    setSectionVisibility('embed-intake-success', true);
    renderIntakeSuccess();
  } catch {
    showIntakeError(t('intake.submitFailed'));
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.removeAttribute('aria-busy');
    }
  }
}

function updateIntakeAvailabilityUi() {
  if (!visualQuoteEnabled) {
    setSectionVisibility('embed-expired-card', true);
    setSectionVisibility('embed-intake-form-card', false);
    setSectionVisibility('embed-intake-success', false);
    const waBtn = document.getElementById('embed-expired-wa-btn');
    if (waBtn && storeProfile.ADMIN_PHONE) {
      waBtn.href = buildWhatsAppLink(storeProfile.ADMIN_PHONE, storeProfile.NAME);
      waBtn.classList.remove('hidden');
    }
  } else {
    setSectionVisibility('embed-expired-card', false);
    setSectionVisibility('embed-intake-form-card', !lastSuccessPayload);
    setSectionVisibility('embed-intake-success', Boolean(lastSuccessPayload));
  }
  scheduleHeightPost(true);
}

function renderTicketList() {
  const container = document.getElementById('embed-ticket-list');
  if (!container) return;
  if (!lastTicketList.length) {
    container.classList.add('hidden');
    return;
  }

  container.innerHTML = lastTicketList
    .map((tk) => {
      const statusMeta = getStatusMeta(tk.status, tk.order_type);
      const typeMeta = getOrderTypeMeta(tk.order_type);
      const warrantyBadge = tk.is_warranty
        ? `<span class="mt-badge mt-badge-warranty">${escapeHTML(t('warranty.badge'))}</span>`
        : '';
      const mailInBadge =
        tk.order_type === 'mail_in'
          ? `<span class="${escapeHTML(typeMeta.badgeClass)}">${escapeHTML(typeMeta.shortLabel || typeMeta.label)}</span>`
          : '';
      return `
        <button type="button" data-embed-ticket="${escapeHTML(tk.ticket_code)}" class="mt-card mt-embed-ticket-row w-full p-4 text-left flex items-center justify-between gap-3">
          <div class="min-w-0 space-y-1">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="font-mono-code text-sm font-bold mt-text">${escapeHTML(tk.ticket_code)}</span>
              ${warrantyBadge}
              ${mailInBadge}
            </div>
            <p class="text-xs mt-muted">
              ${escapeHTML(t('common.itemCount', { count: tk.item_count || 0 }))}
              ${tk.estimated_done_date ? ` · ${escapeHTML(t('tracker.ticketEstMeta'))} ${escapeHTML(formatDateID(tk.estimated_done_date))}` : ''}
            </p>
          </div>
          <span class="${escapeHTML(statusMeta.badgeClass)} shrink-0">
            <span class="${escapeHTML(statusMeta.dotClass)}" aria-hidden="true"></span>
            <span>${escapeHTML(statusMeta.label)}</span>
          </span>
        </button>
      `;
    })
    .join('');

  container.querySelectorAll('[data-embed-ticket]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const code = btn.getAttribute('data-embed-ticket');
      if (code) loadOrderDetail(code);
    });
  });

  container.classList.remove('hidden');
  scheduleHeightPost(true);
}

function openPhotoModal(url, caption, triggerEl) {
  const modal = document.getElementById('embed-photo-modal');
  const img = document.getElementById('embed-photo-modal-img');
  const cap = document.getElementById('embed-photo-modal-caption');
  if (!modal || !img) return;
  lastPhotoTrigger = triggerEl || null;
  img.src = url;
  img.alt = caption || t('tracker.photoModalDefault');
  if (cap) cap.textContent = caption || t('tracker.photoModalDefault');
  modal.classList.remove('hidden');
  document.getElementById('close-embed-photo-modal')?.focus();
}

function closePhotoModal() {
  const modal = document.getElementById('embed-photo-modal');
  if (!modal || modal.classList.contains('hidden')) return;
  modal.classList.add('hidden');
  const img = document.getElementById('embed-photo-modal-img');
  if (img) img.src = '';
  if (lastPhotoTrigger && typeof lastPhotoTrigger.focus === 'function') {
    lastPhotoTrigger.focus();
  }
}

function renderOrderDetail() {
  const container = document.getElementById('embed-ticket-detail');
  if (!container || !lastDetailPayload || !lastDetailPayload.order) return;

  const { order, items = [] } = lastDetailPayload;
  const statusMeta = getStatusMeta(order.status, order.order_type);
  const payMeta = getPaymentStatusMeta(order.payment_status);
  const steps = getOrderSteps(order.order_type);
  const currentStepIdx = Math.max(
    0,
    steps.findIndex((s) => s.key === order.status)
  );

  const itemsSubtotal = items.reduce((sum, it) => sum + Number(it.price || 0), 0);
  const discountAmt = Math.max(0, Number(order.discount_amount || 0));
  const totalAmt = Math.max(0, Number(order.total_amount || 0));
  const paidAmt = Math.max(0, Number(order.paid_amount || 0));
  const remainingAmt = Math.max(0, totalAmt - paidAmt);

  const stepperHtml = steps
    .map((st, idx) => {
      const done = idx <= currentStepIdx;
      return `
        <li class="flex items-center gap-2 text-xs ${done ? 'mt-text font-semibold' : 'mt-muted'}">
          <span class="w-5 h-5 rounded-full flex items-center justify-center font-mono-code text-xs shrink-0 ${
            done ? 'mt-step-done' : 'mt-step-idle'
          }">${idx + 1}</span>
          <span>${escapeHTML(st.shortLabel || st.label)}</span>
        </li>
      `;
    })
    .join('');

  const itemsHtml = items
    .map((it) => {
      const photos = [];
      if (it.before_photo_url) {
        photos.push(
          `<button type="button" data-photo-url="${escapeHTML(it.before_photo_url)}" data-photo-cap="${escapeHTML(
            t('tracker.beforeTitle', { name: it.garment_name })
          )}" class="mt-btn mt-btn-secondary text-xs">${escapeHTML(t('tracker.beforeBadge'))}</button>`
        );
      }
      if (it.after_photo_url) {
        photos.push(
          `<button type="button" data-photo-url="${escapeHTML(it.after_photo_url)}" data-photo-cap="${escapeHTML(
            t('tracker.afterTitle', { name: it.garment_name })
          )}" class="mt-btn mt-btn-secondary text-xs">${escapeHTML(t('tracker.afterBadge'))}</button>`
        );
      }
      return `
        <div class="pt-2.5 mt-seam-t flex flex-col gap-1.5">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <p class="text-xs sm:text-sm font-semibold mt-text">${escapeHTML(it.garment_name)}</p>
              <p class="text-xs mt-muted">${escapeHTML(it.service_type)}</p>
            </div>
            <span class="font-mono-code text-xs sm:text-sm font-semibold mt-text shrink-0">${escapeHTML(formatCurrency(it.price || 0))}</span>
          </div>
          ${photos.length ? `<div class="flex flex-wrap gap-2">${photos.join('')}</div>` : ''}
        </div>
      `;
    })
    .join('');

  const mailInHtml =
    order.order_type === 'mail_in' && (order.inbound_tracking || order.outbound_tracking)
      ? `
        <div class="mt-card-muted p-3 space-y-2 text-xs">
          ${
            order.inbound_tracking
              ? `<div class="flex items-center justify-between gap-2 flex-wrap">
                  <span class="mt-muted">${escapeHTML(t('tracker.inboundTracking'))}: <strong>${escapeHTML(order.inbound_courier || '-')}</strong></span>
                  <span class="font-mono-code font-semibold mt-text">${escapeHTML(order.inbound_tracking)}</span>
                </div>`
              : ''
          }
          ${
            order.outbound_tracking
              ? `<div class="flex items-center justify-between gap-2 flex-wrap">
                  <span class="mt-muted">${escapeHTML(t('tracker.outboundTracking'))}: <strong>${escapeHTML(order.outbound_courier || '-')}</strong></span>
                  <span class="font-mono-code font-semibold mt-text">${escapeHTML(order.outbound_tracking)}</span>
                </div>`
              : ''
          }
        </div>
      `
      : '';

  const waHref = storeProfile.ADMIN_PHONE
    ? buildWhatsAppLink(
        storeProfile.ADMIN_PHONE,
        t('tracker.waInquiryMessage', {
          store: storeProfile.NAME,
          customer: order.customer_name || '',
          ticket: order.ticket_code,
        })
      )
    : '';

  container.innerHTML = `
    <div class="mt-card p-4 sm:p-5 space-y-4">
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div class="space-y-1">
          ${
            lastTicketList.length > 1
              ? `<button type="button" id="embed-back-list-btn" class="mt-btn mt-btn-secondary text-xs mb-1">
                  <i data-lucide="arrow-left" class="w-4 h-4" aria-hidden="true"></i>
                  <span>${escapeHTML(t('embed.trackBackList'))}</span>
                </button>`
              : ''
          }
          <div class="flex flex-wrap items-center gap-1.5">
            <h3 class="font-mono-code text-base font-extrabold mt-text">${escapeHTML(order.ticket_code)}</h3>
            ${order.is_warranty ? `<span class="mt-badge mt-badge-warranty">${escapeHTML(t('warranty.badge'))}</span>` : ''}
          </div>
          <p class="text-xs mt-muted">${escapeHTML(order.customer_name || '')}${
            order.estimated_done_date ? ` · ${escapeHTML(t('tracker.ticketEstMeta'))} ${escapeHTML(formatDateID(order.estimated_done_date))}` : ''
          }</p>
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="${escapeHTML(statusMeta.badgeClass)}">
            <span class="${escapeHTML(statusMeta.dotClass)}" aria-hidden="true"></span>
            <span>${escapeHTML(statusMeta.label)}</span>
          </span>
          <span class="${escapeHTML(payMeta.badgeClass)}">${escapeHTML(payMeta.label)}</span>
        </div>
      </div>

      <ol class="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2 mt-seam-t">${stepperHtml}</ol>

      ${mailInHtml}

      <div class="space-y-2">
        ${itemsHtml}
      </div>

      <div class="pt-3 mt-seam-t space-y-1 text-xs sm:text-sm">
        ${
          discountAmt > 0
            ? `<div class="flex justify-between mt-muted">
                <span>${escapeHTML(t('tracker.subtotalCost'))}</span>
                <span class="font-mono-code">${escapeHTML(formatCurrency(itemsSubtotal))}</span>
              </div>
              <div class="flex justify-between mt-muted">
                <span>${escapeHTML(
                  order.voucher_code
                    ? t('tracker.discountCostWithCode', { code: order.voucher_code })
                    : t('tracker.discountCost')
                )}</span>
                <span class="font-mono-code">-${escapeHTML(formatCurrency(discountAmt))}</span>
              </div>`
            : ''
        }
        <div class="flex justify-between font-bold mt-text">
          <span>${escapeHTML(t('tracker.totalServiceCost'))}</span>
          <span class="font-mono-code">${escapeHTML(formatCurrency(totalAmt))}</span>
        </div>
        ${
          remainingAmt > 0
            ? `<div class="flex justify-between font-semibold mt-accent">
                <span>${escapeHTML(t('tracker.remainingBalance'))}</span>
                <span class="font-mono-code">${escapeHTML(formatCurrency(remainingAmt))}</span>
              </div>`
            : ''
        }
      </div>

      ${
        waHref
          ? `<div class="pt-1">
              <a href="${escapeHTML(waHref)}" target="_blank" rel="noopener noreferrer" class="mt-btn mt-btn-success w-full sm:w-auto text-xs">
                <i data-lucide="message-circle" class="w-4 h-4" aria-hidden="true"></i>
                <span>${escapeHTML(t('tracker.contactAdminWa'))}</span>
              </a>
            </div>`
          : ''
      }
    </div>
  `;

  document.getElementById('embed-back-list-btn')?.addEventListener('click', () => {
    lastDetailPayload = null;
    setSectionVisibility('embed-ticket-detail', false);
    renderTicketList();
  });

  container.querySelectorAll('[data-photo-url]').forEach((btn) => {
    btn.addEventListener('click', () => {
      openPhotoModal(btn.getAttribute('data-photo-url') || '', btn.getAttribute('data-photo-cap') || '', btn);
    });
  });

  setSectionVisibility('embed-ticket-list', false);
  container.classList.remove('hidden');
  if (window.lucide) window.lucide.createIcons();
  scheduleHeightPost(true);
}

async function loadOrderDetail(ticketCode) {
  setSectionVisibility('embed-track-empty', false);
  setSectionVisibility('embed-track-loading', true);
  try {
    const res = await postPublicTracker({
      action: 'detail',
      slug: activeSlug,
      phone: currentSearchedPhone,
      ticket_code: ticketCode,
    });
    if (!res.found) {
      showTrackEmpty(t('tracker.emptyTitleDefault'), t('tracker.emptyMessageDefault'));
      return;
    }
    lastDetailPayload = res;
    renderOrderDetail();
  } catch {
    showTrackEmpty(t('tracker.loadFailedTitle'), t('tracker.loadFailedMsg'));
  } finally {
    setSectionVisibility('embed-track-loading', false);
  }
}

function showTrackEmpty(title, msg) {
  const titleEl = document.getElementById('embed-track-empty-title');
  const msgEl = document.getElementById('embed-track-empty-msg');
  if (titleEl) titleEl.textContent = title;
  if (msgEl) msgEl.textContent = msg;
  setSectionVisibility('embed-ticket-list', false);
  setSectionVisibility('embed-ticket-detail', false);
  setSectionVisibility('embed-track-empty', true);
  scheduleHeightPost(true);
}

async function handleTrackSubmit(event) {
  event.preventDefault();
  const input = document.getElementById('embed-track-input');
  const phone = normalizePhone(input ? input.value : '');
  if (phone.length < 10) {
    showTrackEmpty(t('tracker.invalidPhoneTitle'), t('tracker.invalidPhoneMsg'));
    return;
  }

  currentSearchedPhone = phone;
  lastTicketList = [];
  lastDetailPayload = null;
  setSectionVisibility('embed-track-empty', false);
  setSectionVisibility('embed-ticket-list', false);
  setSectionVisibility('embed-ticket-detail', false);
  setSectionVisibility('embed-track-loading', true);

  try {
    const res = await postPublicTracker({
      action: 'lookup',
      slug: activeSlug,
      phone,
    });
    if (!res.found || !Array.isArray(res.tickets) || res.tickets.length === 0) {
      showTrackEmpty(t('tracker.emptyTitleDefault'), t('tracker.emptyMessageDefault'));
      return;
    }
    lastTicketList = res.tickets;
    if (res.tickets.length === 1) {
      await loadOrderDetail(res.tickets[0].ticket_code);
    } else {
      renderTicketList();
    }
  } catch {
    showTrackEmpty(t('tracker.loadFailedTitle'), t('tracker.loadFailedMsg'));
  } finally {
    setSectionVisibility('embed-track-loading', false);
  }
}

function setActiveTab(tab) {
  activeTab = tab === 'track' ? 'track' : 'intake';
  const intakeBtn = document.getElementById('embed-tab-intake');
  const trackBtn = document.getElementById('embed-tab-track');
  if (intakeBtn) {
    intakeBtn.classList.toggle('is-active', activeTab === 'intake');
    intakeBtn.setAttribute('aria-selected', String(activeTab === 'intake'));
  }
  if (trackBtn) {
    trackBtn.classList.toggle('is-active', activeTab === 'track');
    trackBtn.setAttribute('aria-selected', String(activeTab === 'track'));
  }
  setSectionVisibility('embed-intake-panel', activeTab === 'intake');
  setSectionVisibility('embed-track-panel', activeTab === 'track');
  scheduleHeightPost(true);
}

function syncPanelTabSemantics(useTabs) {
  const intakePanel = document.getElementById('embed-intake-panel');
  const trackPanel = document.getElementById('embed-track-panel');
  if (useTabs) {
    intakePanel?.setAttribute('role', 'tabpanel');
    intakePanel?.setAttribute('aria-labelledby', 'embed-tab-intake');
    trackPanel?.setAttribute('role', 'tabpanel');
    trackPanel?.setAttribute('aria-labelledby', 'embed-tab-track');
  } else {
    intakePanel?.removeAttribute('role');
    intakePanel?.removeAttribute('aria-labelledby');
    trackPanel?.removeAttribute('role');
    trackPanel?.removeAttribute('aria-labelledby');
  }
}

function renderModeLayout() {
  if (resolvedMode === 'both') {
    setSectionVisibility('embed-tabs-wrap', true);
    syncPanelTabSemantics(true);
    setActiveTab(visualQuoteEnabled ? 'intake' : 'track');
  } else if (resolvedMode === 'track') {
    setSectionVisibility('embed-tabs-wrap', false);
    syncPanelTabSemantics(false);
    setActiveTab('track');
  } else {
    setSectionVisibility('embed-tabs-wrap', false);
    syncPanelTabSemantics(false);
    setActiveTab('intake');
  }
  updateIntakeAvailabilityUi();
}

function bindEvents() {
  document.getElementById('embed-lang-toggle')?.addEventListener('click', () => {
    const next = getLocale() === 'en' ? 'id' : 'en';
    setLocale(next, { persist: false });
    applyTranslations(document);
    updateLangButtons();
    renderServiceOptions();
    if (storeProfile.NAME) {
      document.title = t('embed.pageTitleStore', { name: storeProfile.NAME });
    }
    if (lastSuccessPayload) renderIntakeSuccess();
    if (lastDetailPayload) renderOrderDetail();
    else if (lastTicketList.length) renderTicketList();
    scheduleHeightPost(false);
  });

  document.getElementById('embed-tab-intake')?.addEventListener('click', () => setActiveTab('intake'));
  document.getElementById('embed-tab-track')?.addEventListener('click', () => setActiveTab('track'));
  document.getElementById('embed-tabs-bar')?.addEventListener('keydown', (e) => {
    const tabs = Array.from(document.querySelectorAll('#embed-tabs-bar [role="tab"]'));
    const idx = tabs.indexOf(document.activeElement);
    if (idx < 0 || !tabs.length) return;
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabs.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      const target = tabs[nextIdx];
      target.focus();
      setActiveTab(target.getAttribute('data-embed-tab'));
    }
  });

  document.querySelectorAll('input[name="embed_claim_type"]').forEach((radio) => {
    radio.addEventListener('change', syncBrandFieldsVisibility);
  });

  document.getElementById('embed-photo-input')?.addEventListener('change', handlePhotoSelected);
  document.getElementById('embed-intake-form')?.addEventListener('submit', handleIntakeSubmit);
  document.getElementById('embed-track-form')?.addEventListener('submit', handleTrackSubmit);

  document.getElementById('close-embed-photo-modal')?.addEventListener('click', closePhotoModal);
  document.getElementById('embed-photo-modal')?.addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closePhotoModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePhotoModal();
  });

  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onSystemThemeChange = () => {
      if (resolvedTheme === 'auto') applyEmbedTheme('auto');
    };
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onSystemThemeChange);
    }
  }
}

async function bootstrap() {
  bindEvents();
  initPinCanvas();
  initAutoResizeObservers();

  activeSlug = resolveSlugFromUrl();
  const params = getQueryParams();
  const paramMode = String(params.get('mode') || '').trim().toLowerCase();
  const paramTheme = String(params.get('theme') || '').trim().toLowerCase();
  const paramLang = String(params.get('lang') || '').trim().toLowerCase();

  if (paramLang === 'id' || paramLang === 'en') {
    setLocale(paramLang, { persist: false });
  }
  applyTranslations(document);
  updateLangButtons();

  if (!activeSlug) {
    setSectionVisibility('embed-loading', false);
    setSectionVisibility('embed-not-found', true);
    if (window.lucide) window.lucide.createIcons();
    scheduleHeightPost(true);
    return;
  }

  try {
    const profileRes = await postPublicTracker({ action: 'profile', slug: activeSlug });
    if (!profileRes.found || !profileRes.store) {
      setSectionVisibility('embed-loading', false);
      setSectionVisibility('embed-not-found', true);
      if (window.lucide) window.lucide.createIcons();
      scheduleHeightPost(true);
      return;
    }

    const rawStore = profileRes.store;
    storeProfile = mapTenantToSettings(rawStore);
    storeServices = Array.isArray(profileRes.services) ? profileRes.services : [];
    visualQuoteEnabled = rawStore.visual_quote_enabled !== false;
    embedEnabled = Boolean(rawStore.embed_enabled);

    const defaultLocale = rawStore.embed_default_locale || rawStore.locale || 'id';
    const finalLocale = paramLang === 'id' || paramLang === 'en' ? paramLang : defaultLocale;
    setLocale(finalLocale, { persist: false });
    setCurrency(storeProfile.CURRENCY);
    setTimezone(storeProfile.TIMEZONE);

    const finalTheme = VALID_THEMES.has(paramTheme)
      ? paramTheme
      : VALID_THEMES.has(rawStore.embed_default_theme)
        ? rawStore.embed_default_theme
        : 'auto';
    applyEmbedTheme(finalTheme);

    resolvedMode = VALID_MODES.has(paramMode)
      ? paramMode
      : VALID_MODES.has(rawStore.embed_default_mode)
        ? rawStore.embed_default_mode
        : 'both';

    applyStoreIdentity(document, storeProfile);
    applyTranslations(document);
    updateLangButtons();
    document.title = t('embed.pageTitleStore', { name: storeProfile.NAME });

    const footerStore = document.getElementById('embed-footer-store');
    if (footerStore) {
      const parts = [storeProfile.NAME, storeProfile.OPENING_HOURS].filter(Boolean);
      footerStore.textContent = parts.join(' · ');
    }

    const fullPortalLink = document.getElementById('embed-full-portal-link');
    if (fullPortalLink) {
      fullPortalLink.href = `${window.location.origin}/t/${encodeURIComponent(activeSlug)}`;
      fullPortalLink.classList.remove('hidden');
    }

    setSectionVisibility('embed-loading', false);

    if (!embedEnabled) {
      setSectionVisibility('embed-disabled', true);
      if (isSameOriginAdminPreview()) {
        setSectionVisibility('embed-disabled-admin-hint', true);
      }
      if (window.lucide) window.lucide.createIcons();
      scheduleHeightPost(true);
      return;
    }

    renderServiceOptions();
    applyPrefillParams();
    renderModeLayout();
    if (window.lucide) window.lucide.createIcons();
    scheduleHeightPost(true);
  } catch {
    setSectionVisibility('embed-loading', false);
    setSectionVisibility('embed-not-found', true);
    if (window.lucide) window.lucide.createIcons();
    scheduleHeightPost(true);
  }
}

bootstrap();
