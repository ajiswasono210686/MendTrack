import { SITE_CONFIG } from './config.js';
import {
  detectPreferredLocale,
  getLocale,
  setLocale,
  applyTranslations,
  t,
  LOCALE_STORAGE_KEY,
} from './i18n.js';

const PAGE_META_KEYS = {
  landing: { title: 'landing.title', desc: 'landing.metaDescription' },
  terms: { title: 'terms.pageTitle', desc: 'terms.metaDescription' },
  privacy: { title: 'privacy.pageTitle', desc: 'privacy.metaDescription' },
  contact: { title: 'contact.pageTitle', desc: 'contact.metaDescription' },
};

let activeBillingCycle = 'monthly';

function isLocalHtmlMode() {
  const isLocalHost =
    window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost';
  return isLocalHost && window.location.pathname.endsWith('.html');
}

function normalizeLocalPublicLinks() {
  if (!isLocalHtmlMode()) return;
  const routeMap = {
    '/': '/index.html',
    '/admin': '/admin.html',
    '/terms': '/terms.html',
    '/privacy': '/privacy.html',
    '/contact': '/contact.html',
  };
  document.querySelectorAll('a[href]').forEach((anchor) => {
    const rawHref = anchor.getAttribute('href') || '';
    if (!rawHref.startsWith('/') || rawHref.startsWith('//')) return;
    const match = rawHref.match(/^(\/[a-z-]*)(\?[^#]*)?(#.*)?$/i);
    if (!match) return;
    const basePath = match[1] || '/';
    const query = match[2] || '';
    const hash = match[3] || '';
    if (routeMap[basePath]) {
      anchor.setAttribute('href', `${routeMap[basePath]}${query}${hash}`);
    }
  });
}

function hydrateSiteConfigFields() {
  const loc = getLocale();
  const email = String(SITE_CONFIG.SUPPORT_EMAIL || '').trim();
  const operator = String(SITE_CONFIG.OPERATOR_NAME || 'MendTrack').trim();
  const waDigits = String(SITE_CONFIG.SUPPORT_WHATSAPP || '').replace(/\D+/g, '');
  const effectiveDate =
    loc === 'en' ? SITE_CONFIG.POLICY_EFFECTIVE_DATE_EN : SITE_CONFIG.POLICY_EFFECTIVE_DATE_ID;
  const locationLabel =
    loc === 'en' ? SITE_CONFIG.LOCATION_LABEL_EN : SITE_CONFIG.LOCATION_LABEL_ID;

  document.querySelectorAll('[data-i18n-operator]').forEach((el) => {
    const key = el.getAttribute('data-i18n-operator');
    if (key) el.textContent = t(key, { operator });
  });

  document.querySelectorAll('[data-site-operator]').forEach((el) => {
    el.textContent = operator;
  });

  document.querySelectorAll('[data-site-effective-date]').forEach((el) => {
    el.textContent = effectiveDate;
  });

  document.querySelectorAll('[data-site-location]').forEach((el) => {
    el.textContent = locationLabel;
  });

  document.querySelectorAll('[data-site-email]').forEach((el) => {
    el.textContent = email;
  });

  document.querySelectorAll('[data-site-email-link]').forEach((el) => {
    if (!email) return;
    el.setAttribute('href', `mailto:${email}`);
    if (el.hasAttribute('data-site-email-text')) {
      el.textContent = email;
    }
  });

  document.querySelectorAll('[data-site-whatsapp-block]').forEach((block) => {
    if (waDigits.length >= 8) {
      block.classList.remove('hidden');
      const link = block.querySelector('[data-site-whatsapp-link]');
      if (link) {
        link.setAttribute('href', `https://wa.me/${waDigits}`);
      }
      const label = block.querySelector('[data-site-whatsapp-number]');
      if (label) {
        label.textContent = `+${waDigits}`;
      }
    } else {
      block.classList.add('hidden');
    }
  });
}

function syncPricingDisplay() {
  const isYearly = activeBillingCycle === 'yearly';
  const amountEl = document.getElementById('pricing-amount-usd');
  const periodEl = document.getElementById('pricing-period-label');
  const noteEl = document.getElementById('pricing-cycle-note');
  const idrEl = document.getElementById('pricing-idr-note');
  const monthlyBtn = document.getElementById('billing-cycle-monthly');
  const yearlyBtn = document.getElementById('billing-cycle-yearly');

  if (amountEl) amountEl.textContent = isYearly ? '$90' : '$9';
  if (periodEl) {
    periodEl.textContent = isYearly ? t('pricing.periodYearly') : t('pricing.periodMonthly');
  }
  if (noteEl) {
    noteEl.textContent = isYearly ? t('pricing.yearlySaveNote') : t('pricing.monthlyNote');
  }
  if (idrEl) {
    idrEl.textContent = isYearly ? t('pricing.idrYearly') : t('pricing.idrMonthly');
  }
  if (monthlyBtn) monthlyBtn.setAttribute('aria-pressed', String(!isYearly));
  if (yearlyBtn) yearlyBtn.setAttribute('aria-pressed', String(isYearly));
}

function syncPublicPage() {
  applyTranslations(document);
  hydrateSiteConfigFields();
  syncPricingDisplay();

  const pageKey = document.body?.dataset?.pageKey || 'landing';
  const metaKeys = PAGE_META_KEYS[pageKey] || PAGE_META_KEYS.landing;
  if (metaKeys) {
    document.title = t(metaKeys.title);
    const metaDesc = document.querySelector('meta[name="description"]');
    if (metaDesc) metaDesc.setAttribute('content', t(metaKeys.desc));
  }

  const slugErr = document.getElementById('slug-jump-error');
  if (slugErr && !slugErr.classList.contains('hidden')) {
    slugErr.textContent = t('landing.slugInvalid');
  }

  if (window.lucide) window.lucide.createIcons();
}

function bindSlugLookupForm() {
  const form = document.getElementById('slug-jump-form');
  const input = document.getElementById('workshop-slug-input');
  const errEl = document.getElementById('slug-jump-error');
  if (!form || !input) return;

  const slugRegex = /^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$/;

  input.addEventListener('input', () => {
    if (errEl) {
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const cleaned = String(input.value || '')
      .trim()
      .toLowerCase()
      .replace(/^\/?t\//, '')
      .replace(/^\/+|\/+$/g, '');

    if (!slugRegex.test(cleaned)) {
      if (errEl) {
        errEl.textContent = t('landing.slugInvalid');
        errEl.classList.remove('hidden');
      }
      input.focus();
      return;
    }

    window.location.href = isLocalHtmlMode()
      ? `/track.html?store=${encodeURIComponent(cleaned)}`
      : `/t/${encodeURIComponent(cleaned)}`;
  });
}

function bindWorkflowPreviewTabs() {
  const tablist = document.getElementById('workflow-preview-tablist');
  if (!tablist) return;
  const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
  if (!tabs.length) return;

  const activateTab = (targetTab, shouldFocus = false) => {
    const targetPanelId = targetTab.getAttribute('aria-controls');
    tabs.forEach((tab) => {
      const isSelected = tab === targetTab;
      tab.setAttribute('aria-selected', String(isSelected));
      tab.tabIndex = isSelected ? 0 : -1;
      const panelId = tab.getAttribute('aria-controls');
      const panel = panelId ? document.getElementById(panelId) : null;
      if (panel) panel.hidden = !isSelected;
    });
    if (shouldFocus) targetTab.focus();
    if (targetPanelId && window.lucide) window.lucide.createIcons();
  };

  tabs.forEach((tab) => {
    tab.addEventListener('click', () => activateTab(tab, false));
  });

  tablist.addEventListener('keydown', (event) => {
    const currentIndex = tabs.indexOf(document.activeElement);
    if (currentIndex === -1) return;
    let nextIndex = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (currentIndex + 1) % tabs.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = tabs.length - 1;
    }
    if (nextIndex !== null) {
      event.preventDefault();
      activateTab(tabs[nextIndex], true);
    }
  });
}

function bindPricingToggle() {
  const monthlyBtn = document.getElementById('billing-cycle-monthly');
  const yearlyBtn = document.getElementById('billing-cycle-yearly');
  if (!monthlyBtn || !yearlyBtn) return;

  monthlyBtn.addEventListener('click', () => {
    activeBillingCycle = 'monthly';
    syncPricingDisplay();
  });

  yearlyBtn.addEventListener('click', () => {
    activeBillingCycle = 'yearly';
    syncPricingDisplay();
  });
}

function bindContactCopyEmail() {
  const copyBtn = document.getElementById('copy-support-email-btn');
  const feedbackEl = document.getElementById('copy-support-email-feedback');
  if (!copyBtn) return;

  copyBtn.addEventListener('click', async () => {
    const email = String(SITE_CONFIG.SUPPORT_EMAIL || '').trim();
    if (!email) return;
    try {
      await navigator.clipboard.writeText(email);
      if (feedbackEl) {
        feedbackEl.textContent = t('contact.emailCopiedFeedback');
        feedbackEl.classList.remove('hidden');
      }
    } catch (_) {
      if (feedbackEl) {
        feedbackEl.textContent = t('contact.emailCopyError');
        feedbackEl.classList.remove('hidden');
      }
    }
  });
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const hadController = Boolean(navigator.serviceWorker.controller);
  let swReloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || swReloading) return;
    swReloading = true;
    window.location.reload();
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js', { updateViaCache: 'none' })
      .then((reg) => reg.update())
      .catch(console.warn);
  });
}

document.addEventListener('DOMContentLoaded', () => {
  registerServiceWorker();
  normalizeLocalPublicLinks();
  setLocale(detectPreferredLocale());
  syncPublicPage();

  document.addEventListener('click', (event) => {
    if (!event.target.closest('[data-mt-lang-toggle]')) return;
    const next = getLocale() === 'en' ? 'id' : 'en';
    setLocale(next, { persist: true, storageKey: LOCALE_STORAGE_KEY });
    syncPublicPage();
  });

  bindSlugLookupForm();
  bindWorkflowPreviewTabs();
  bindPricingToggle();
  bindContactCopyEmail();
});
