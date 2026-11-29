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
  guide: { title: 'guide.pageTitle', desc: 'guide.metaDescription' },
};

const GUIDE_CHECKLIST_STORAGE_KEY = 'mendtrack-guide-checklist-v1';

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
    '/guide': '/guide.html',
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
  syncGuideChecklistUI();
  syncGuideFilterUI();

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

function readGuideChecklistState() {
  try {
    const raw = window.localStorage.getItem(GUIDE_CHECKLIST_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function writeGuideChecklistState(state) {
  try {
    window.localStorage.setItem(GUIDE_CHECKLIST_STORAGE_KEY, JSON.stringify(state));
  } catch (_) {
    // Ignore storage errors in private browsing mode.
  }
}

function syncGuideChecklistUI() {
  const checkboxes = Array.from(document.querySelectorAll('[data-guide-check]'));
  if (!checkboxes.length) return;

  let doneCount = 0;
  checkboxes.forEach((box) => {
    const isChecked = Boolean(box.checked);
    if (isChecked) doneCount += 1;
    const row = box.closest('[data-check-row]');
    if (row) row.classList.toggle('is-checked', isChecked);
  });

  const total = checkboxes.length;
  const pct = total > 0 ? Math.round((doneCount / total) * 100) : 0;

  const counterEl = document.getElementById('guide-checklist-counter');
  if (counterEl) {
    counterEl.textContent = t('guide.checklistCounter', { done: doneCount, total });
  }

  const progressWrap = document.getElementById('guide-checklist-progressbar');
  if (progressWrap) {
    progressWrap.setAttribute('aria-valuemax', String(total));
    progressWrap.setAttribute('aria-valuenow', String(doneCount));
  }

  const barEl = document.getElementById('guide-checklist-progress-bar');
  if (barEl) {
    barEl.style.width = `${pct}%`;
  }

  const resetBtn = document.getElementById('guide-checklist-reset-btn');
  if (resetBtn) {
    resetBtn.disabled = doneCount === 0;
  }

  const statusEl = document.getElementById('guide-checklist-status');
  if (statusEl) {
    if (doneCount === total && total > 0) {
      statusEl.textContent = t('guide.checklistCompleteMsg');
      statusEl.classList.remove('hidden');
    } else {
      statusEl.textContent = '';
      statusEl.classList.add('hidden');
    }
  }
}

function bindGuideChecklist() {
  const checkboxes = Array.from(document.querySelectorAll('[data-guide-check]'));
  if (!checkboxes.length) return;

  const saved = readGuideChecklistState();
  checkboxes.forEach((box) => {
    const key = box.getAttribute('data-guide-check');
    if (key && saved[key] === true) {
      box.checked = true;
    }
    box.addEventListener('change', () => {
      const nextState = readGuideChecklistState();
      if (key) nextState[key] = Boolean(box.checked);
      writeGuideChecklistState(nextState);
      syncGuideChecklistUI();
    });
  });

  const resetBtn = document.getElementById('guide-checklist-reset-btn');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      checkboxes.forEach((box) => {
        box.checked = false;
      });
      writeGuideChecklistState({});
      syncGuideChecklistUI();
    });
  }

  syncGuideChecklistUI();
}

function syncGuideFilterUI() {
  const input = document.getElementById('guide-module-filter');
  const modules = Array.from(document.querySelectorAll('[data-guide-module]'));
  if (!input || !modules.length) return;

  const query = String(input.value || '').trim().toLowerCase();
  const tokens = query ? query.split(/\s+/).filter(Boolean) : [];
  let visibleCount = 0;

  const groupVisible = {};
  modules.forEach((mod) => {
    const haystack = `${mod.textContent || ''} ${mod.getAttribute('data-guide-keywords') || ''}`.toLowerCase();
    const matched = !tokens.length || tokens.every((tok) => haystack.includes(tok));
    mod.classList.toggle('hidden', !matched);
    if (matched) {
      visibleCount += 1;
      const grp = mod.getAttribute('data-guide-group');
      if (grp) groupVisible[grp] = true;
    }
  });

  document.querySelectorAll('[data-guide-group-header]').forEach((hdr) => {
    const grp = hdr.getAttribute('data-guide-group-header');
    hdr.classList.toggle('hidden', !groupVisible[grp]);
  });

  const clearBtn = document.getElementById('guide-filter-clear-btn');
  if (clearBtn) {
    clearBtn.classList.toggle('hidden', !query);
  }

  const emptyEl = document.getElementById('guide-filter-empty');
  if (emptyEl) {
    emptyEl.classList.toggle('hidden', visibleCount > 0);
  }

  const countEl = document.getElementById('guide-filter-count');
  if (countEl) {
    countEl.textContent = query
      ? t('guide.filterResultCount', { visible: visibleCount, total: modules.length })
      : t('guide.filterAllCount', { total: modules.length });
  }
}

function bindGuideFilter() {
  const input = document.getElementById('guide-module-filter');
  if (!input) return;

  const clearFilter = (shouldFocus = true) => {
    input.value = '';
    syncGuideFilterUI();
    if (shouldFocus) input.focus();
  };

  input.addEventListener('input', () => syncGuideFilterUI());

  const clearBtn = document.getElementById('guide-filter-clear-btn');
  if (clearBtn) {
    clearBtn.addEventListener('click', () => clearFilter(true));
  }

  const emptyResetBtn = document.getElementById('guide-filter-empty-reset');
  if (emptyResetBtn) {
    emptyResetBtn.addEventListener('click', () => clearFilter(true));
  }

  syncGuideFilterUI();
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
  bindGuideChecklist();
  bindGuideFilter();
});
