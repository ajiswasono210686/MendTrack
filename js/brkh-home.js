// Public homepage controller for BRKH Denim (Hero, Gallery + Lightbox, Blog preview, Quick Estimate, Inline Order Tracker, Maps).
import { SUPABASE_CONFIG } from './config.js';
import { supabase, isSupabaseConfigured } from './supabase-client.js';
import {
  formatCurrency,
  formatDate,
  buildWhatsAppLink,
  escapeHTML,
  normalizePhone,
  getDeadlineStatus,
} from './utils.js';
import {
  detectPreferredLocale,
  getLocale,
  setLocale,
  setCurrency,
  applyTranslations,
  t,
  getOrderSteps,
  getStatusMeta,
  getPaymentStatusMeta,
  LOCALE_STORAGE_KEY,
} from './i18n.js';
import { renderQrSvg, downloadQrTagCardPng } from './qr-svg.js';

const DEFAULT_WORKSHOP_SLUG = 'brkh-denim';
const DEFAULT_FALLBACK_WORKSHOP = {
  name: 'BRKH DENIM',
  slug: 'brkh-denim',
  tagline: 'RAW AUTHENTIC DURABLE',
  address: 'Jl. Gajayana 21B Malang',
  opening_hours: 'Senin - Sabtu, 09.00 - 17.00',
  admin_phone: '6285648492858',
  hero_banner_url: '',
  instagram_url: 'https://www.instagram.com/brkhdenim',
  tiktok_url: 'https://www.tiktok.com/@brkhdenim',
  maps_url: 'https://share.google/qkyIM2FzEHHHE0ifW',
  maps_embed_url: 'https://www.google.com/maps?q=BRKH+Denim+Jl.+Gajayana+21B+Malang&output=embed',
  google_rating: null,
  google_review_count: null,
  google_reviews: [],
  currency: 'IDR',
  locale: 'id',
  shop_qris_image_url: '',
  shop_bank_accounts: [],
  shop_payment_note: '',
};

let workshopData = { ...DEFAULT_FALLBACK_WORKSHOP };
let servicesData = [];
let galleryData = [];
let postsData = [];
let featuredProductsData = [];

let activeGalleryCategory = 'all';
let lightboxItem = null;
let lightboxIndex = 0;
let lastLightboxTrigger = null;

let trackerModalOpen = false;
let lastTrackerTrigger = null;
let trackerPhone = '';
let trackerTickets = [];
let trackerDetail = null;
let currentTrackerQrPayload = null;
let trackerStatusView = 'idle'; // idle | loading | empty | list | detail
let trackerEmptyMessage = '';

function isLocalHtmlMode() {
  const isLocalHost =
    window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost';
  return isLocalHost && window.location.pathname.endsWith('.html');
}

function getBlogPostHref(slug) {
  if (isLocalHtmlMode()) {
    return `/blog.html?slug=${encodeURIComponent(slug)}`;
  }
  return `/blog/${encodeURIComponent(slug)}`;
}

function getShopProductHref(slug) {
  if (isLocalHtmlMode()) {
    return `/shop.html?slug=${encodeURIComponent(slug)}`;
  }
  return `/shop/${encodeURIComponent(slug)}`;
}

function normalizeLocalLinks() {
  if (!isLocalHtmlMode()) return;
  const map = {
    '/': '/index.html',
    '/blog': '/blog.html',
    '/shop': '/shop.html',
    '/admin': '/admin.html',
    '/t/brkh-denim': '/track.html?store=brkh-denim',
  };
  document.querySelectorAll('a[href]').forEach((a) => {
    const href = a.getAttribute('href') || '';
    if (map[href]) a.setAttribute('href', map[href]);
  });
}

function getWorkshopWhatsAppHref(customText = '') {
  const phone = workshopData.admin_phone || DEFAULT_FALLBACK_WORKSHOP.admin_phone;
  const msg = customText || t('home.waDefaultMessage');
  return buildWhatsAppLink(phone, msg);
}

function getSafeMapsEmbedUrl() {
  if (workshopData.maps_embed_url && /^https:\/\/(?:www\.)?google\.[a-z.]+\/maps/i.test(workshopData.maps_embed_url)) {
    return workshopData.maps_embed_url;
  }
  const q = encodeURIComponent(`${workshopData.name || 'BRKH Denim'} ${workshopData.address || 'Jl. Gajayana 21B Malang'}`);
  return `https://www.google.com/maps?q=${q}&output=embed`;
}

function formatDisplayPhone(raw) {
  const digits = String(raw || '').replace(/\D+/g, '');
  if (!digits) return '-';
  if (digits.startsWith('62')) {
    const rest = digits.slice(2);
    return `+62 ${rest.replace(/(\d{3})(\d{4})(\d+)/, '$1-$2-$3')}`;
  }
  return `+${digits}`;
}

function renderWorkshopIdentity() {
  const name = workshopData.name || 'BRKH DENIM';
  const tagline = workshopData.tagline || 'RAW AUTHENTIC DURABLE';
  const address = workshopData.address || 'Jl. Gajayana 21B Malang';
  const hours = workshopData.opening_hours || 'Senin - Sabtu, 09.00 - 17.00';

  document.querySelectorAll('[data-ws-name]').forEach((el) => {
    el.textContent = name;
  });
  document.querySelectorAll('[data-ws-tagline]').forEach((el) => {
    el.textContent = tagline;
  });
  document.querySelectorAll('[data-ws-address]').forEach((el) => {
    el.textContent = address;
  });
  document.querySelectorAll('[data-ws-hours]').forEach((el) => {
    el.textContent = hours;
  });
  document.querySelectorAll('[data-ws-phone-display]').forEach((el) => {
    el.textContent = formatDisplayPhone(workshopData.admin_phone);
  });

  const waHref = getWorkshopWhatsAppHref();
  document.querySelectorAll('[data-ws-wa-link]').forEach((el) => {
    el.setAttribute('href', waHref);
  });

  // Hero Banner image
  const heroImg = document.getElementById('hero-banner-img');
  if (heroImg) {
    if (workshopData.hero_banner_url) {
      heroImg.src = workshopData.hero_banner_url;
      heroImg.classList.remove('brkh-hidden');
    } else {
      heroImg.removeAttribute('src');
      heroImg.classList.add('brkh-hidden');
    }
  }

  // Social & Maps links
  const igUrl = workshopData.instagram_url || '';
  const ttUrl = workshopData.tiktok_url || '';
  const mapsUrl = workshopData.maps_url || 'https://share.google/qkyIM2FzEHHHE0ifW';

  document.querySelectorAll('[data-ws-ig-link]').forEach((el) => {
    if (igUrl) {
      el.setAttribute('href', igUrl);
      el.classList.remove('brkh-hidden');
    } else {
      el.classList.add('brkh-hidden');
    }
  });
  document.querySelectorAll('[data-ws-tiktok-link]').forEach((el) => {
    if (ttUrl) {
      el.setAttribute('href', ttUrl);
      el.classList.remove('brkh-hidden');
    } else {
      el.classList.add('brkh-hidden');
    }
  });
  document.querySelectorAll('[data-ws-maps-link]').forEach((el) => {
    el.setAttribute('href', mapsUrl);
  });

  const mapIframe = document.getElementById('workshop-maps-iframe');
  if (mapIframe) {
    const nextSrc = getSafeMapsEmbedUrl();
    if (mapIframe.getAttribute('src') !== nextSrc) {
      mapIframe.setAttribute('src', nextSrc);
    }
  }
}

function renderQuickEstimateServices() {
  const select = document.getElementById('quick-estimate-select');
  if (!select) return;
  const prevValue = select.value;

  const placeholderOpt = `<option value="">${escapeHTML(t('home.estimateSelectPlaceholder'))}</option>`;
  const options = servicesData
    .map((svc) => `<option value="${escapeHTML(svc.id)}">${escapeHTML(svc.name)}</option>`)
    .join('');
  select.innerHTML = placeholderOpt + options;
  if (prevValue && servicesData.some((s) => s.id === prevValue)) {
    select.value = prevValue;
  }
  updateQuickEstimateOutput();
}

function updateQuickEstimateOutput() {
  const select = document.getElementById('quick-estimate-select');
  const priceLabelEl = document.getElementById('quick-estimate-price-label');
  const priceEl = document.getElementById('quick-estimate-price');
  const ctaLink = document.getElementById('quick-estimate-wa-btn');
  if (!select || !priceEl) return;

  const selected = servicesData.find((s) => s.id === select.value);
  if (!selected) {
    if (priceLabelEl) priceLabelEl.textContent = t('home.estimatePriceLabelIdle');
    priceEl.textContent = formatCurrency(0, { currency: workshopData.currency || 'IDR' });
    if (ctaLink) ctaLink.setAttribute('href', getWorkshopWhatsAppHref(t('home.waDefaultMessage')));
    return;
  }

  const basePrice = Math.max(0, Number(selected.base_price || 0));
  if (basePrice > 0) {
    if (priceLabelEl) priceLabelEl.textContent = t('home.estimatePriceLabelFrom');
    priceEl.textContent = formatCurrency(basePrice, { currency: workshopData.currency || 'IDR' });
  } else {
    if (priceLabelEl) priceLabelEl.textContent = t('home.estimatePriceLabelCustom');
    priceEl.textContent = t('home.estimateCustomValue');
  }

  if (ctaLink) {
    const msg = t('home.waEstimateMessage', { service: selected.name });
    ctaLink.setAttribute('href', getWorkshopWhatsAppHref(msg));
  }
}

function renderGalleryGrid() {
  const grid = document.getElementById('home-gallery-grid');
  if (!grid) return;

  const filtered = galleryData.filter((item) => {
    if (activeGalleryCategory === 'all') return true;
    return item.category === activeGalleryCategory;
  });

  if (!filtered.length) {
    const isFiltered = activeGalleryCategory !== 'all';
    grid.innerHTML = `
      <div class="brkh-empty-state">
        <p class="brkh-empty-title">${escapeHTML(isFiltered ? t('home.galleryEmptyFiltered') : t('home.galleryEmptyTitle'))}</p>
        <p class="brkh-empty-desc">${escapeHTML(t('home.galleryEmptyDesc'))}</p>
        <div class="brkh-social-links" style="justify-content:center; margin-top: 0.5rem;">
          ${
            workshopData.instagram_url
              ? `<a href="${escapeHTML(workshopData.instagram_url)}" target="_blank" rel="noopener noreferrer" class="brkh-btn brkh-btn-outline brkh-btn-sm">Instagram</a>`
              : ''
          }
          <a href="${escapeHTML(getWorkshopWhatsAppHref())}" target="_blank" rel="noopener noreferrer" class="brkh-btn brkh-btn-primary brkh-btn-sm">${escapeHTML(t('home.ctaWhatsapp'))}</a>
        </div>
      </div>`;
    return;
  }

  grid.innerHTML = filtered
    .map((item) => {
      const imgs = Array.isArray(item.images) ? item.images.filter(Boolean) : [];
      const cover = imgs[0] || '';
      const catLabel = t(`cms.galleryCat.${item.category}`) || item.category;
      return `
      <button type="button" class="brkh-gallery-card" data-open-gallery="${escapeHTML(item.id)}">
        <div class="brkh-gallery-frame">
          ${cover ? `<img src="${escapeHTML(cover)}" alt="${escapeHTML(item.title)}" loading="lazy" />` : ''}
          ${imgs.length > 1 ? `<span class="brkh-album-count">1 / ${imgs.length}</span>` : ''}
        </div>
        <div class="brkh-gallery-meta">
          <span class="brkh-meta-cat">${escapeHTML(catLabel)}</span>
          <h3 class="brkh-gallery-title">${escapeHTML(item.title)}</h3>
          ${item.caption ? `<p class="brkh-gallery-caption">${escapeHTML(item.caption)}</p>` : ''}
        </div>
      </button>`;
    })
    .join('');
}

function renderBlogPreviewGrid() {
  const grid = document.getElementById('home-blog-grid');
  if (!grid) return;

  const latest = postsData.slice(0, 3);
  if (!latest.length) {
    grid.innerHTML = `
      <div class="brkh-empty-state">
        <p class="brkh-empty-title">${escapeHTML(t('home.blogEmptyTitle'))}</p>
        <p class="brkh-empty-desc">${escapeHTML(t('home.blogEmptyDesc'))}</p>
      </div>`;
    return;
  }

  grid.innerHTML = latest
    .map((post) => {
      const catLabel = t(`cms.blogCat.${post.category}`) || post.category;
      const dateStr = formatDate(post.published_at || post.created_at);
      const href = getBlogPostHref(post.slug);
      return `
      <a href="${escapeHTML(href)}" class="brkh-blog-card">
        <div class="brkh-blog-cover">
          ${
            post.cover_image_url
              ? `<img src="${escapeHTML(post.cover_image_url)}" alt="${escapeHTML(post.title)}" loading="lazy" />`
              : `<span class="brkh-blog-cover-placeholder">BRKH DENIM</span>`
          }
        </div>
        <div class="brkh-blog-body">
          <span class="brkh-meta-cat">${escapeHTML(catLabel)} · ${escapeHTML(dateStr)}</span>
          <h3 class="brkh-blog-title">${escapeHTML(post.title)}</h3>
          ${post.excerpt ? `<p class="brkh-blog-excerpt">${escapeHTML(post.excerpt)}</p>` : ''}
        </div>
      </a>`;
    })
    .join('');
}

function renderFeaturedProductsSection() {
  const section = document.getElementById('toko');
  const grid = document.getElementById('home-shop-grid');
  if (!section || !grid) return;
  if (!featuredProductsData.length) {
    section.classList.add('brkh-hidden');
    return;
  }
  const currencyOpts = { currency: workshopData.currency || 'IDR' };
  section.classList.remove('brkh-hidden');
  grid.innerHTML = featuredProductsData
    .slice(0, 4)
    .map((prod) => {
      const imgs = Array.isArray(prod.images) ? prod.images.filter(Boolean) : [];
      const primaryImg = imgs[0] || '';
      const hoverImg = imgs[1] || '';
      const isSoldOut = prod.stock_status === 'sold_out';
      const statusClass =
        prod.stock_status === 'sold_out'
          ? 'is-sold'
          : prod.stock_status === 'preorder'
            ? 'is-preorder'
            : 'is-ready';
      return `
      <a href="${escapeHTML(getShopProductHref(prod.slug))}" class="brkh-product-card${isSoldOut ? ' is-sold-out' : ''}">
        <div class="brkh-product-frame">
          ${
            primaryImg
              ? `<img src="${escapeHTML(primaryImg)}" alt="${escapeHTML(prod.name)}" width="400" height="500" class="brkh-product-img-primary" loading="lazy" />`
              : `<span class="brkh-blog-cover-placeholder">BRKH DENIM</span>`
          }
          ${
            hoverImg
              ? `<img src="${escapeHTML(hoverImg)}" alt="" aria-hidden="true" width="400" height="500" class="brkh-product-img-hover" loading="lazy" />`
              : ''
          }
          <span class="brkh-stock-pill ${statusClass}">${escapeHTML(t(`shop.stock.${prod.stock_status}`) || prod.stock_status)}</span>
        </div>
        <div class="brkh-product-meta">
          <span class="brkh-meta-cat">${escapeHTML(t(`shop.cat.${prod.category}`) || prod.category)}</span>
          <h3 class="brkh-product-title">${escapeHTML(prod.name)}</h3>
          <div class="brkh-product-price-row">
            <span class="brkh-product-price">${escapeHTML(formatCurrency(prod.price || 0, currencyOpts))}</span>
            ${prod.specs?.fabric_oz ? `<span class="brkh-product-oz">${escapeHTML(prod.specs.fabric_oz)}</span>` : ''}
          </div>
        </div>
      </a>`;
    })
    .join('');
}

function renderGoogleReviewsSection() {
  const summaryEl = document.getElementById('google-rating-summary');
  const gridEl = document.getElementById('google-reviews-grid');
  if (!summaryEl || !gridEl) return;

  const rating = workshopData.google_rating ? Number(workshopData.google_rating).toFixed(1) : '';
  const count = Number(workshopData.google_review_count || 0);
  const reviews = Array.isArray(workshopData.google_reviews) ? workshopData.google_reviews : [];

  if (rating) {
    summaryEl.innerHTML = `
      <span class="brkh-rating-score">${escapeHTML(rating)}</span>
      <div>
        <div class="brkh-stars" aria-label="${escapeHTML(rating)} / 5">★★★★★</div>
        <p style="margin:0.15rem 0 0; font-size:0.8rem; color:var(--brkh-muted);">
          ${escapeHTML(count > 0 ? t('home.reviewsSummaryCount', { count }) : t('home.reviewsSummaryVerified'))}
        </p>
      </div>`;
  } else {
    summaryEl.innerHTML = `
      <div>
        <p class="brkh-section-kicker" style="margin-bottom:0.2rem;">GOOGLE BUSINESS</p>
        <p style="margin:0; font-size:1rem; font-weight:600; color:var(--brkh-ink);">${escapeHTML(t('home.reviewsHeadingFallback'))}</p>
      </div>`;
  }

  if (!reviews.length) {
    gridEl.innerHTML = `
      <div class="brkh-empty-state" style="padding: 2rem;">
        <p class="brkh-empty-desc">${escapeHTML(t('home.reviewsEmptyDesc'))}</p>
        <a href="${escapeHTML(workshopData.maps_url || 'https://share.google/qkyIM2FzEHHHE0ifW')}" target="_blank" rel="noopener noreferrer" class="brkh-btn brkh-btn-outline brkh-btn-sm">
          <span>${escapeHTML(t('home.viewGoogleReviewsBtn'))}</span>
        </a>
      </div>`;
    return;
  }

  gridEl.innerHTML = reviews
    .slice(0, 3)
    .map((rev) => {
      const starsCount = Math.min(5, Math.max(1, Math.round(Number(rev.rating) || 5)));
      const stars = '★'.repeat(starsCount) + '☆'.repeat(5 - starsCount);
      return `
      <article class="brkh-review-card">
        <div style="display:flex; flex-direction:column; gap:0.75rem;">
          <div class="brkh-stars" aria-label="${starsCount} / 5">${stars}</div>
          <p class="brkh-review-quote">"${escapeHTML(rev.text)}"</p>
        </div>
        <div class="brkh-review-author">
          <strong style="color:var(--brkh-ink);">${escapeHTML(rev.author)}</strong>
          ${rev.date ? `<span style="color:var(--brkh-muted); font-family:var(--brkh-font-mono); font-size:0.72rem;">${escapeHTML(rev.date)}</span>` : ''}
        </div>
      </article>`;
    })
    .join('');
}

// ==================== GALLERY LIGHTBOX ====================

function openLightbox(item, triggerEl = null) {
  const modal = document.getElementById('gallery-lightbox');
  if (!modal || !item) return;
  const imgs = Array.isArray(item.images) ? item.images.filter(Boolean) : [];
  if (!imgs.length) return;

  lastLightboxTrigger = triggerEl || document.activeElement;
  lightboxItem = { ...item, images: imgs };
  lightboxIndex = 0;

  renderLightboxFrame();
  modal.classList.remove('brkh-hidden');
  document.body.style.overflow = 'hidden';
  document.getElementById('lightbox-close-btn')?.focus();
}

function closeLightbox() {
  const modal = document.getElementById('gallery-lightbox');
  if (!modal || modal.classList.contains('brkh-hidden')) return;
  modal.classList.add('brkh-hidden');
  if (!trackerModalOpen) document.body.style.overflow = '';
  lightboxItem = null;
  if (lastLightboxTrigger instanceof HTMLElement) {
    lastLightboxTrigger.focus();
  }
}

function renderLightboxFrame() {
  if (!lightboxItem) return;
  const imgs = lightboxItem.images;
  const currentUrl = imgs[lightboxIndex] || imgs[0];
  const imgEl = document.getElementById('lightbox-main-img');
  const titleEl = document.getElementById('lightbox-title');
  const catEl = document.getElementById('lightbox-cat');
  const captionEl = document.getElementById('lightbox-caption');
  const counterEl = document.getElementById('lightbox-counter');
  const thumbsEl = document.getElementById('lightbox-thumbs');
  const prevBtn = document.getElementById('lightbox-prev-btn');
  const nextBtn = document.getElementById('lightbox-next-btn');
  const waBtn = document.getElementById('lightbox-wa-btn');

  if (imgEl) {
    imgEl.src = currentUrl;
    imgEl.alt = lightboxItem.title || 'BRKH Denim';
  }
  if (titleEl) titleEl.textContent = lightboxItem.title || '';
  if (catEl) {
    catEl.textContent = t(`cms.galleryCat.${lightboxItem.category}`) || lightboxItem.category || '';
  }
  if (captionEl) {
    captionEl.textContent = lightboxItem.caption || '';
    captionEl.classList.toggle('brkh-hidden', !lightboxItem.caption);
  }
  if (counterEl) {
    counterEl.textContent = imgs.length > 1 ? `${lightboxIndex + 1} / ${imgs.length}` : '';
  }
  if (prevBtn) prevBtn.classList.toggle('brkh-hidden', imgs.length <= 1);
  if (nextBtn) nextBtn.classList.toggle('brkh-hidden', imgs.length <= 1);

  if (thumbsEl) {
    if (imgs.length > 1) {
      thumbsEl.classList.remove('brkh-hidden');
      thumbsEl.innerHTML = imgs
        .map(
          (url, idx) => `
        <button type="button" class="brkh-lightbox-thumb${idx === lightboxIndex ? ' is-active' : ''}" data-lightbox-idx="${idx}" aria-label="Foto ${idx + 1}">
          <img src="${escapeHTML(url)}" alt="" />
        </button>`
        )
        .join('');
    } else {
      thumbsEl.classList.add('brkh-hidden');
      thumbsEl.innerHTML = '';
    }
  }

  if (waBtn) {
    const msg = t('home.waGalleryMessage', { title: lightboxItem.title || 'reparasi denim' });
    waBtn.setAttribute('href', getWorkshopWhatsAppHref(msg));
  }
}

function stepLightbox(delta) {
  if (!lightboxItem || lightboxItem.images.length <= 1) return;
  const len = lightboxItem.images.length;
  lightboxIndex = (lightboxIndex + delta + len) % len;
  renderLightboxFrame();
}

// ==================== INLINE ORDER TRACKER MODAL ====================

async function callPublicTrackerApi(payload) {
  const endpoint = `${SUPABASE_CONFIG.URL.replace(/\/+$/, '')}/functions/v1/public-tracker`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: SUPABASE_CONFIG.ANON_KEY,
    },
    body: JSON.stringify(payload),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    throw new Error(data?.error || data?.message || t('common.genericError'));
  }
  return data;
}

function getOrderStepIndex(status) {
  if (status === 'completed') return 3;
  if (status === 'ready') return 2;
  if (status === 'in_progress' || status === 'qc' || status === 'queued') return 1;
  return 0;
}

function renderInlineTrackerOutput() {
  const out = document.getElementById('inline-track-output');
  if (!out) return;

  if (trackerStatusView === 'idle') {
    out.innerHTML = `
      <div class="brkh-tracker-box">
        <p style="margin:0; font-size:0.875rem; color:var(--brkh-muted); line-height:1.7;">
          ${escapeHTML(t('home.trackModalIntro'))}
        </p>
      </div>`;
    return;
  }

  if (trackerStatusView === 'loading') {
    out.innerHTML = `
      <div class="brkh-tracker-box" style="text-align:center; padding:2rem;">
        <p style="margin:0; font-size:0.875rem; color:var(--brkh-muted);">${escapeHTML(t('tracker.loadingTitle'))}</p>
      </div>`;
    return;
  }

  if (trackerStatusView === 'empty') {
    out.innerHTML = `
      <div class="brkh-tracker-box" style="text-align:center; padding:2rem;">
        <p style="margin:0; font-size:0.95rem; font-weight:600; color:var(--brkh-ink);">${escapeHTML(t('tracker.emptyTitleDefault'))}</p>
        <p style="margin:0.35rem 0 0; font-size:0.85rem; color:var(--brkh-muted);">${escapeHTML(trackerEmptyMessage || t('tracker.emptyMessageDefault'))}</p>
      </div>`;
    return;
  }

  if (trackerStatusView === 'list') {
    const rows = trackerTickets
      .map((tk) => {
        const meta = getStatusMeta(tk.status);
        const dateStr = formatDate(tk.created_at);
        const typeLabel = tk.order_type === 'mail_in' ? t('home.stepShipTitle') : t('home.stepVisitTitle');
        return `
        <button type="button" class="brkh-tracker-ticket-btn" data-select-ticket="${escapeHTML(tk.ticket_code)}">
          <div>
            <div style="display:flex; flex-wrap:wrap; align-items:center; gap:0.5rem;">
              <strong style="font-family:var(--brkh-font-mono); font-size:0.95rem; color:var(--brkh-ink);">${escapeHTML(tk.ticket_code)}</strong>
              ${tk.is_warranty ? `<span class="brkh-tracker-badge is-accent">${escapeHTML(t('warranty.badge'))}</span>` : ''}
            </div>
            <p style="margin:0.25rem 0 0; font-size:0.78rem; color:var(--brkh-muted);">
              ${escapeHTML(typeLabel)} · ${escapeHTML(dateStr)} · ${Number(tk.item_count || 0)} item
            </p>
          </div>
          <span class="brkh-tracker-badge${tk.status === 'ready' || tk.status === 'completed' ? ' is-done' : ''}">${escapeHTML(meta.label)}</span>
        </button>`;
      })
      .join('');

    out.innerHTML = `
      <div style="display:flex; flex-direction:column; gap:0.75rem;">
        <p style="margin:0; font-family:var(--brkh-font-mono); font-size:0.72rem; letter-spacing:0.12em; text-transform:uppercase; color:var(--brkh-muted);">
          ${escapeHTML(t('home.trackFoundCount', { count: trackerTickets.length }))}
        </p>
        ${rows}
      </div>`;
    return;
  }

  if (trackerStatusView === 'detail' && trackerDetail?.order) {
    const { order, items = [], logs = [] } = trackerDetail;
    const statusMeta = getStatusMeta(order.status);
    const payMeta = getPaymentStatusMeta(order.payment_status);
    const steps = getOrderSteps();
    const curStepIdx = getOrderStepIndex(order.status);
    const currencyOpts = { currency: workshopData.currency || 'IDR' };
    const totalAmount = Math.max(0, Number(order.total_amount || 0));
    const paidAmount = Math.max(0, Number(order.paid_amount || 0));
    const remaining = Math.max(0, totalAmount - paidAmount);
    const discountAmount = Math.max(0, Number(order.discount_amount || 0));
    const isMailInOrder = order.order_type === 'mail_in';
    const isCompletedStage = order.status === 'completed' || order.status === 'shipped';
    const isReadyStage = order.status === 'ready';
    const isDoneStage = isReadyStage || isCompletedStage;
    const findLatestLogTime = (statuses) => {
      for (let i = logs.length - 1; i >= 0; i -= 1) {
        if (statuses.includes(logs[i]?.status) && logs[i]?.created_at) {
          return logs[i].created_at;
        }
      }
      return null;
    };
    const readyAt = findLatestLogTime(['ready']);
    const completedAt = findLatestLogTime(['completed', 'shipped']);
    const deadline = isDoneStage ? null : getDeadlineStatus(order.estimated_done_date);
    const orderTypeLabel = isMailInOrder ? t('home.stepShipTitle') : t('home.stepVisitTitle');

    let scheduleLineHtml = '';
    if (isCompletedStage) {
      const doneDate = completedAt || readyAt || order.updated_at || order.estimated_done_date;
      if (doneDate) {
        const doneLabel = isMailInOrder ? t('home.trackShippedAtLabel') : t('home.trackCompletedAtLabel');
        scheduleLineHtml = `<p style="margin:0.25rem 0 0; font-family:var(--brkh-font-mono); font-size:0.78rem; color:var(--brkh-muted);">
            ${escapeHTML(doneLabel)}: <strong style="color:var(--brkh-ink);">${escapeHTML(formatDate(doneDate))}</strong>
          </p>`;
      }
    } else if (isReadyStage) {
      const readyDate = readyAt || order.updated_at || order.estimated_done_date;
      if (readyDate) {
        const readyLabel = isMailInOrder ? t('home.trackMailInReadySinceLabel') : t('home.trackReadySinceLabel');
        scheduleLineHtml = `<p style="margin:0.25rem 0 0; font-family:var(--brkh-font-mono); font-size:0.78rem; color:var(--brkh-muted);">
            ${escapeHTML(readyLabel)}: <strong style="color:var(--brkh-ink);">${escapeHTML(formatDate(readyDate))}</strong>
          </p>`;
      }
    } else if (order.estimated_done_date) {
      scheduleLineHtml = `<p style="margin:0.25rem 0 0; font-family:var(--brkh-font-mono); font-size:0.78rem; color:var(--brkh-muted);">
          ${escapeHTML(t('home.trackEstDoneLabel'))}: <strong style="color:var(--brkh-ink);">${escapeHTML(formatDate(order.estimated_done_date))}</strong> (${escapeHTML(deadline.label)})
        </p>`;
    }

    const backBtnHtml =
      trackerTickets.length > 1
        ? `<button type="button" id="inline-track-back-list-btn" class="brkh-back-link" style="background:transparent; border:0; padding:0; margin-bottom:0.5rem; cursor:pointer;">
            <i data-lucide="arrow-left" class="w-4 h-4" aria-hidden="true"></i>
            <span>${escapeHTML(t('home.trackBackToList'))}</span>
          </button>`
        : '';

    const stepperHtml = steps
      .map((st, idx) => {
        const cls = idx < curStepIdx ? 'is-done' : idx === curStepIdx ? 'is-current' : '';
        return `
        <div class="brkh-stepper-col ${cls}">
          <div class="brkh-stepper-bar"></div>
          <span class="brkh-stepper-label">${escapeHTML(st.shortLabel || st.label)}</span>
        </div>`;
      })
      .join('');

    const itemsHtml = items
      .map((it) => {
        const photos = [];
        if (it.before_photo_url) photos.push({ url: it.before_photo_url, tag: 'Before' });
        if (it.after_photo_url) photos.push({ url: it.after_photo_url, tag: 'After' });
        const photosHtml = photos.length
          ? `<div class="brkh-tracker-photos">
              ${photos
                .map(
                  (p) => `
                <button type="button" class="brkh-tracker-photo-btn" data-track-photo="${escapeHTML(p.url)}" data-track-photo-title="${escapeHTML(`${it.garment_name} (${p.tag})`)}" aria-label="${escapeHTML(p.tag)}">
                  <img src="${escapeHTML(p.url)}" alt="${escapeHTML(it.garment_name)}" loading="lazy" />
                  <span class="brkh-tracker-photo-tag">${escapeHTML(p.tag)}</span>
                </button>`
                )
                .join('')}
            </div>`
          : '';
        return `
        <div style="padding-block:0.75rem; border-bottom:1px solid var(--brkh-line);">
          <div style="display:flex; align-items:baseline; justify-content:space-between; gap:0.75rem;">
            <strong style="font-size:0.9rem; color:var(--brkh-ink);">${escapeHTML(it.garment_name || '-')}</strong>
            <span style="font-family:var(--brkh-font-mono); font-size:0.82rem; color:var(--brkh-ink);">${escapeHTML(formatCurrency(it.price || 0, currencyOpts))}</span>
          </div>
          <p style="margin:0.2rem 0 0; font-size:0.8rem; color:var(--brkh-muted);">${escapeHTML(it.service_type || '-')}</p>
          ${photosHtml}
        </div>`;
      })
      .join('');

    const hasCourier = Boolean(order.inbound_tracking || order.outbound_tracking);
    const courierHtml = hasCourier
      ? `<div class="brkh-tracker-box">
          <p class="brkh-field-label" style="margin:0;">${escapeHTML(t('home.trackCourierTitle'))}</p>
          ${
            order.inbound_tracking
              ? `<div class="brkh-tracker-kv"><span>${escapeHTML(t('home.trackInboundLabel'))}</span><strong style="font-family:var(--brkh-font-mono);">${escapeHTML([order.inbound_courier, order.inbound_tracking].filter(Boolean).join(' · '))}</strong></div>`
              : ''
          }
          ${
            order.outbound_tracking
              ? `<div class="brkh-tracker-kv"><span>${escapeHTML(t('home.trackOutboundLabel'))}</span><strong style="font-family:var(--brkh-font-mono);">${escapeHTML([order.outbound_courier, order.outbound_tracking].filter(Boolean).join(' · '))}</strong></div>`
              : ''
          }
        </div>`
      : '';

    const qrDeepLinkUrl = `${window.location.origin}/admin?ticket=${encodeURIComponent(order.ticket_code || '')}`;
    const trackingPortalUrl = `${window.location.origin}/#cek-order`;
    const visibleQrItems = items.slice(0, 3);
    const extraQrItemCount = Math.max(0, items.length - visibleQrItems.length);
    const qrItemLines = visibleQrItems.map((it) => `• ${it.garment_name} (${it.service_type})`);
    if (extraQrItemCount > 0) {
      qrItemLines.push(t('qrTag.moreItems', { count: extraQrItemCount }));
    }
    const qrScheduleDate = isCompletedStage
      ? completedAt || readyAt || order.updated_at || order.estimated_done_date
      : isReadyStage
        ? readyAt || order.updated_at || order.estimated_done_date
        : order.estimated_done_date;
    const qrScheduleLabel = isCompletedStage
      ? isMailInOrder
        ? t('home.trackShippedAtLabel')
        : t('home.trackCompletedAtLabel')
      : isReadyStage
        ? isMailInOrder
          ? t('home.trackMailInReadySinceLabel')
          : t('home.trackReadySinceLabel')
        : t('qrTag.targetLabel');
    currentTrackerQrPayload = {
      workshopName: workshopData.name || 'BRKH Denim',
      workshopLogo: workshopData.logo_data_url || '',
      badgeText: t('qrTag.cardBadge'),
      orderTypeLabel,
      ticketCode: order.ticket_code || '',
      warrantyBadge: order.is_warranty ? t('warranty.badge') : '',
      customerLabel: t('qrTag.cardCustomerLabel'),
      customerName: order.customer_name || '-',
      targetLabel: qrScheduleLabel,
      targetDate: qrScheduleDate ? formatDate(qrScheduleDate) : '-',
      itemLines: qrItemLines,
      hintText: t('qrTag.cardHint'),
      portalUrl: trackingPortalUrl.replace(/^https?:\/\//, ''),
      trackingUrl: trackingPortalUrl,
      qrUrl: qrDeepLinkUrl,
    };
    const trackerQrSvg = renderQrSvg(qrDeepLinkUrl, {
      ariaLabel: `${t('qrTag.trackerHeading')} ${order.ticket_code || ''}`,
    });

    const waHref = getWorkshopWhatsAppHref(t('home.trackWaOrderMessage', { ticket: order.ticket_code }));

    const qrisUrl = String(workshopData.shop_qris_image_url || '').trim();
    const bankAccounts = Array.isArray(workshopData.shop_bank_accounts)
      ? workshopData.shop_bank_accounts.filter((b) => b && (b.bank_name || b.account_number))
      : [];
    const paymentNote = String(workshopData.shop_payment_note || '').trim();
    const storeName = workshopData.name || 'BRKH Denim';

    const paymentInfoHtml =
      qrisUrl || bankAccounts.length || paymentNote
        ? `<div class="brkh-tracker-box" style="gap:0.9rem;">
            <p class="brkh-field-label" style="margin:0;">${escapeHTML(t('tracker.paymentMethodsTitle'))}</p>
            ${
              qrisUrl
                ? `<div style="display:flex; flex-direction:column; align-items:center; gap:0.65rem; text-align:center;">
                    <p style="margin:0; font-family:var(--brkh-font-mono); font-size:0.75rem; font-weight:600; color:var(--brkh-muted);">${escapeHTML(t('tracker.qrisTitle', { store: storeName }))}</p>
                    <button type="button" data-track-photo="${escapeHTML(qrisUrl)}" data-track-photo-title="${escapeHTML(t('tracker.qrisTitle', { store: storeName }))}" class="brkh-qris-preview-btn" aria-label="${escapeHTML(t('tracker.qrisZoomAria'))}">
                      <img src="${escapeHTML(qrisUrl)}" alt="${escapeHTML(t('tracker.qrisTitle', { store: storeName }))}" width="240" height="240" loading="lazy" />
                    </button>
                    <button type="button" data-download-qris="${escapeHTML(qrisUrl)}" class="brkh-btn brkh-btn-outline brkh-btn-sm">
                      <i data-lucide="download" aria-hidden="true"></i>
                      <span>${escapeHTML(t('shop.saveQrisBtn'))}</span>
                    </button>
                    <p id="inline-track-qris-feedback" role="status" aria-live="polite" class="brkh-tracker-qr-feedback brkh-hidden"></p>
                  </div>`
                : ''
            }
            ${
              bankAccounts.length
                ? `<div style="display:flex; flex-direction:column; gap:0.55rem;">
                    <p class="brkh-field-label" style="margin:0;">${escapeHTML(t('shop.bankListTitle'))}</p>
                    ${bankAccounts
                      .map(
                        (b) => `
                      <div class="brkh-bank-row">
                        <div style="min-width:0;">
                          <strong style="font-size:0.85rem; color:var(--brkh-ink);">${escapeHTML(b.bank_name || '')}</strong>
                          <p style="margin:0.15rem 0 0; font-family:var(--brkh-font-mono); font-variant-numeric:tabular-nums; font-size:0.95rem; font-weight:700; color:var(--brkh-ink); overflow-wrap:anywhere;">${escapeHTML(b.account_number || '')}</p>
                          ${b.account_holder ? `<p style="margin:0.1rem 0 0; font-size:0.76rem; color:var(--brkh-muted);">a.n. ${escapeHTML(b.account_holder)}</p>` : ''}
                        </div>
                        ${
                          b.account_number
                            ? `<button type="button" data-copy-account="${escapeHTML(b.account_number)}" aria-label="${escapeHTML(t('tracker.copyAccountAria', { bank: b.bank_name || b.account_number }))}" class="brkh-btn brkh-btn-outline brkh-btn-sm">${escapeHTML(t('common.copy'))}</button>`
                            : ''
                        }
                      </div>`
                      )
                      .join('')}
                  </div>`
                : ''
            }
            ${
              paymentNote
                ? `<p style="margin:0; font-size:0.78rem; color:var(--brkh-copper); line-height:1.5;">${escapeHTML(paymentNote)}</p>`
                : ''
            }
          </div>`
        : '';

    out.innerHTML = `
      <div style="display:flex; flex-direction:column; gap:1rem;">
        ${backBtnHtml}
        <div class="brkh-tracker-box">
          <div style="display:flex; flex-wrap:wrap; align-items:flex-start; justify-content:space-between; gap:0.75rem;">
            <div>
              <div style="display:flex; flex-wrap:wrap; align-items:center; gap:0.5rem;">
                <span style="font-family:var(--brkh-font-mono); font-size:1.05rem; font-weight:700; color:var(--brkh-ink);">${escapeHTML(order.ticket_code)}</span>
                ${order.is_warranty ? `<span class="brkh-tracker-badge is-accent">${escapeHTML(t('warranty.badge'))}</span>` : ''}
              </div>
              <p style="margin:0.35rem 0 0; display:flex; flex-wrap:wrap; align-items:baseline; gap:0.45rem; font-size:0.85rem; color:var(--brkh-muted);">
                <strong style="font-size:1.125rem; font-weight:700; color:var(--brkh-ink); line-height:1.25;">${escapeHTML(order.customer_name || '-')}</strong>
                <span>· ${escapeHTML(orderTypeLabel)}</span>
              </p>
            </div>
            <span class="brkh-tracker-badge${order.status === 'ready' || order.status === 'completed' ? ' is-done' : ' is-accent'}">${escapeHTML(statusMeta.label)}</span>
          </div>

          <div class="brkh-stepper">${stepperHtml}</div>

          ${scheduleLineHtml}
          ${
            order.notes
              ? `<p style="margin:0; font-size:0.82rem; color:var(--brkh-muted); padding-top:0.5rem; border-top:1px solid var(--brkh-line);">${escapeHTML(order.notes)}</p>`
              : ''
          }
        </div>

        <div class="brkh-tracker-box">
          <div class="brkh-tracker-qr-card">
            <div class="brkh-tracker-qr-frame">${trackerQrSvg}</div>
            <div class="brkh-tracker-qr-info">
              <p class="brkh-field-label" style="margin:0;">${escapeHTML(t('qrTag.trackerHeading'))}</p>
              <strong style="font-family:var(--brkh-font-mono); font-size:0.95rem; color:var(--brkh-ink);">${escapeHTML(order.ticket_code || '')}</strong>
              <p style="margin:0; font-size:0.8rem; line-height:1.55; color:var(--brkh-muted);">${escapeHTML(t('qrTag.cardHint'))}</p>
              <div style="padding-top:0.25rem;">
                <button type="button" id="inline-track-save-qr-btn" class="brkh-btn brkh-btn-primary brkh-btn-sm">
                  <i data-lucide="download" aria-hidden="true"></i>
                  <span>${escapeHTML(t('qrTag.saveBtn'))}</span>
                </button>
              </div>
              <p id="inline-track-qr-feedback" role="status" aria-live="polite" class="brkh-tracker-qr-feedback brkh-hidden"></p>
            </div>
          </div>
        </div>

        <div class="brkh-tracker-box">
          <p class="brkh-field-label" style="margin:0;">${escapeHTML(t('home.trackItemsTitle'))}</p>
          <div>${itemsHtml}</div>
        </div>

        <div class="brkh-tracker-box">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:0.5rem;">
            <p class="brkh-field-label" style="margin:0;">${escapeHTML(t('home.trackPaymentTitle'))}</p>
            <span class="brkh-tracker-badge${order.payment_status === 'paid' ? ' is-done' : ''}">${escapeHTML(payMeta.label)}</span>
          </div>
          <div>
            ${
              discountAmount > 0
                ? `<div class="brkh-tracker-kv"><span>${escapeHTML(order.voucher_code ? `Voucher (${order.voucher_code})` : 'Diskon')}</span><span style="font-family:var(--brkh-font-mono);">- ${escapeHTML(formatCurrency(discountAmount, currencyOpts))}</span></div>`
                : ''
            }
            <div class="brkh-tracker-kv"><span>Total</span><strong style="font-family:var(--brkh-font-mono);">${escapeHTML(formatCurrency(totalAmount, currencyOpts))}</strong></div>
            <div class="brkh-tracker-kv"><span>${escapeHTML(t('home.trackPaidLabel'))}</span><span style="font-family:var(--brkh-font-mono);">${escapeHTML(formatCurrency(paidAmount, currencyOpts))}</span></div>
            <div class="brkh-tracker-kv"><span>${escapeHTML(t('home.trackRemainingLabel'))}</span><strong style="font-family:var(--brkh-font-mono);">${escapeHTML(formatCurrency(remaining, currencyOpts))}</strong></div>
          </div>
        </div>

        ${paymentInfoHtml}

        ${courierHtml}

        <a href="${escapeHTML(waHref)}" target="_blank" rel="noopener noreferrer" class="brkh-btn brkh-btn-outline brkh-btn-full">
          <i data-lucide="message-circle" aria-hidden="true"></i>
          <span>${escapeHTML(t('home.trackAskWaBtn'))}</span>
        </a>
      </div>`;

    if (window.lucide) window.lucide.createIcons();
  }
}

async function loadTrackerTicketDetail(ticketCode) {
  trackerStatusView = 'loading';
  renderInlineTrackerOutput();
  try {
    const data = await callPublicTrackerApi({
      action: 'detail',
      slug: DEFAULT_WORKSHOP_SLUG,
      phone: trackerPhone,
      ticket_code: ticketCode,
    });
    if (!data?.found) {
      trackerStatusView = 'empty';
      trackerEmptyMessage = data?.message || t('tracker.emptyMessageDefault');
      renderInlineTrackerOutput();
      return;
    }
    trackerDetail = data;
    trackerStatusView = 'detail';
    renderInlineTrackerOutput();
  } catch (err) {
    trackerStatusView = 'empty';
    trackerEmptyMessage = err.message || t('common.genericError');
    renderInlineTrackerOutput();
  }
}

async function handleInlineTrackSubmit(event) {
  event.preventDefault();
  const input = document.getElementById('inline-track-phone');
  const raw = String(input?.value || '').trim();
  const normalized = normalizePhone(raw);
  if (normalized.length < 10) {
    trackerStatusView = 'empty';
    trackerEmptyMessage = t('home.trackInvalidPhone');
    renderInlineTrackerOutput();
    input?.focus();
    return;
  }

  trackerPhone = normalized;
  trackerTickets = [];
  trackerDetail = null;
  trackerStatusView = 'loading';
  renderInlineTrackerOutput();

  try {
    const data = await callPublicTrackerApi({
      action: 'lookup',
      slug: DEFAULT_WORKSHOP_SLUG,
      phone: trackerPhone,
    });
    if (!data?.found || !Array.isArray(data.tickets) || !data.tickets.length) {
      trackerStatusView = 'empty';
      trackerEmptyMessage = data?.message || t('tracker.emptyMessageDefault');
      renderInlineTrackerOutput();
      return;
    }
    trackerTickets = data.tickets;
    if (trackerTickets.length === 1) {
      await loadTrackerTicketDetail(trackerTickets[0].ticket_code);
    } else {
      trackerStatusView = 'list';
      renderInlineTrackerOutput();
    }
  } catch (err) {
    trackerStatusView = 'empty';
    trackerEmptyMessage = err.message || t('common.genericError');
    renderInlineTrackerOutput();
  }
}

function openTrackerModal(triggerEl = null) {
  const modal = document.getElementById('track-order-modal');
  if (!modal) return;
  closeMobileDrawer();
  lastTrackerTrigger = triggerEl || document.activeElement;
  trackerModalOpen = true;
  modal.classList.remove('brkh-hidden');
  document.body.style.overflow = 'hidden';
  renderInlineTrackerOutput();
  if (window.lucide) window.lucide.createIcons();
  document.getElementById('inline-track-phone')?.focus();
}

function closeTrackerModal() {
  const modal = document.getElementById('track-order-modal');
  if (!modal || modal.classList.contains('brkh-hidden')) return;
  modal.classList.add('brkh-hidden');
  trackerModalOpen = false;
  if (window.location.hash.toLowerCase() === '#cek-order') {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }
  if (!lightboxItem) document.body.style.overflow = '';
  if (lastTrackerTrigger instanceof HTMLElement) {
    lastTrackerTrigger.focus();
  }
}

// ==================== MOBILE DRAWER ====================

function openMobileDrawer() {
  document.getElementById('mobile-drawer-backdrop')?.classList.remove('brkh-hidden');
  document.getElementById('mobile-drawer')?.classList.remove('brkh-hidden');
  document.getElementById('mobile-menu-open-btn')?.setAttribute('aria-expanded', 'true');
  document.body.style.overflow = 'hidden';
}

function closeMobileDrawer() {
  document.getElementById('mobile-drawer-backdrop')?.classList.add('brkh-hidden');
  document.getElementById('mobile-drawer')?.classList.add('brkh-hidden');
  document.getElementById('mobile-menu-open-btn')?.setAttribute('aria-expanded', 'false');
  if (!lightboxItem && !trackerModalOpen) document.body.style.overflow = '';
}

// ==================== DATA LOADING & LOCALE ====================

function syncAllTextAndRenders() {
  applyTranslations(document);
  document.title = t('home.pageTitle');
  const metaDesc = document.querySelector('meta[name="description"]');
  if (metaDesc) metaDesc.setAttribute('content', t('home.metaDescription'));

  renderWorkshopIdentity();
  renderQuickEstimateServices();
  renderFeaturedProductsSection();
  renderGalleryGrid();
  renderBlogPreviewGrid();
  if (trackerModalOpen) renderInlineTrackerOutput();
  if (lightboxItem) renderLightboxFrame();
  if (window.lucide) window.lucide.createIcons();
}

async function fetchPublicSiteData() {
  if (!isSupabaseConfigured) return;
  try {
    const { data, error } = await supabase.rpc('get_public_workshop_site', {
      p_slug: DEFAULT_WORKSHOP_SLUG,
    });
    if (error) throw error;
    if (data && data.found) {
      workshopData = { ...DEFAULT_FALLBACK_WORKSHOP, ...(data.workshop || {}) };
      servicesData = Array.isArray(data.services) ? data.services : [];
      galleryData = Array.isArray(data.gallery) ? data.gallery : [];
      postsData = Array.isArray(data.posts) ? data.posts : [];
      featuredProductsData = Array.isArray(data.featured_products) ? data.featured_products : [];
      if (workshopData.currency) setCurrency(workshopData.currency);
    }
  } catch (err) {
    console.warn('Gagal memuat data website BRKH Denim:', err);
  }
  syncAllTextAndRenders();
}

function bindEvents() {
  document.querySelectorAll('[data-mt-lang-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = getLocale() === 'en' ? 'id' : 'en';
      setLocale(next, { persist: true, storageKey: LOCALE_STORAGE_KEY });
      syncAllTextAndRenders();
    });
  });

  document.getElementById('mobile-menu-open-btn')?.addEventListener('click', openMobileDrawer);
  document.getElementById('mobile-menu-close-btn')?.addEventListener('click', closeMobileDrawer);
  document.getElementById('mobile-drawer-backdrop')?.addEventListener('click', closeMobileDrawer);
  document.querySelectorAll('#mobile-drawer a').forEach((a) => {
    a.addEventListener('click', closeMobileDrawer);
  });

  document.getElementById('home-gallery-filters')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-gallery-filter]');
    if (!btn) return;
    activeGalleryCategory = btn.dataset.galleryFilter || 'all';
    document.querySelectorAll('#home-gallery-filters [data-gallery-filter]').forEach((el) => {
      const active = el === btn;
      el.classList.toggle('is-active', active);
      el.setAttribute('aria-pressed', String(active));
    });
    renderGalleryGrid();
  });

  document.getElementById('home-gallery-grid')?.addEventListener('click', (e) => {
    const card = e.target.closest('[data-open-gallery]');
    if (!card) return;
    const item = galleryData.find((g) => g.id === card.dataset.openGallery);
    if (item) openLightbox(item, card);
  });

  document.getElementById('quick-estimate-select')?.addEventListener('change', updateQuickEstimateOutput);

  document.getElementById('lightbox-close-btn')?.addEventListener('click', closeLightbox);
  document.getElementById('lightbox-prev-btn')?.addEventListener('click', () => stepLightbox(-1));
  document.getElementById('lightbox-next-btn')?.addEventListener('click', () => stepLightbox(1));
  document.getElementById('gallery-lightbox')?.addEventListener('click', (e) => {
    if (e.target.id === 'gallery-lightbox') closeLightbox();
  });
  document.getElementById('lightbox-thumbs')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-lightbox-idx]');
    if (!btn) return;
    lightboxIndex = Number(btn.dataset.lightboxIdx) || 0;
    renderLightboxFrame();
  });

  document.querySelectorAll('[data-open-tracker]').forEach((btn) => {
    btn.addEventListener('click', () => openTrackerModal(btn));
  });
  document.getElementById('track-modal-close-btn')?.addEventListener('click', closeTrackerModal);
  document.getElementById('track-order-modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'track-order-modal') closeTrackerModal();
  });
  document.getElementById('inline-track-form')?.addEventListener('submit', handleInlineTrackSubmit);
  document.getElementById('inline-track-output')?.addEventListener('click', async (e) => {
    const saveQrBtn = e.target.closest('#inline-track-save-qr-btn');
    if (saveQrBtn && currentTrackerQrPayload) {
      const feedbackEl = document.getElementById('inline-track-qr-feedback');
      saveQrBtn.disabled = true;
      if (feedbackEl) {
        feedbackEl.classList.add('brkh-hidden');
        feedbackEl.textContent = '';
      }
      try {
        const fileName = await downloadQrTagCardPng(currentTrackerQrPayload);
        if (feedbackEl) {
          feedbackEl.textContent = t('qrTag.pngDownloaded', { file: fileName });
          feedbackEl.classList.remove('brkh-hidden');
        }
      } catch (err) {
        if (feedbackEl) {
          feedbackEl.textContent = err?.message || t('common.genericError');
          feedbackEl.classList.remove('brkh-hidden');
        }
      } finally {
        saveQrBtn.disabled = false;
      }
      return;
    }
    const ticketBtn = e.target.closest('[data-select-ticket]');
    if (ticketBtn) {
      loadTrackerTicketDetail(ticketBtn.dataset.selectTicket);
      return;
    }
    if (e.target.closest('#inline-track-back-list-btn')) {
      trackerStatusView = 'list';
      renderInlineTrackerOutput();
      return;
    }
    const downloadQrisBtn = e.target.closest('[data-download-qris]');
    if (downloadQrisBtn) {
      const url = downloadQrisBtn.getAttribute('data-download-qris') || '';
      const feedbackEl = document.getElementById('inline-track-qris-feedback');
      if (!url) return;
      downloadQrisBtn.disabled = true;
      const safeSlug = String(workshopData.name || 'BRKH-Denim')
        .replace(/[^a-z0-9]+/gi, '-')
        .replace(/^-+|-+$/g, '') || 'BRKH-Denim';
      let usedFallback = false;
      try {
        const res = await fetch(url, { mode: 'cors' });
        if (!res.ok) throw new Error('fetch failed');
        const blob = await res.blob();
        const ext = blob.type.includes('png') ? 'png' : blob.type.includes('webp') ? 'webp' : 'jpg';
        const objUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = objUrl;
        a.download = `QRIS-${safeSlug}.${ext}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(objUrl), 2500);
      } catch {
        usedFallback = true;
        const a = document.createElement('a');
        a.href = url;
        a.download = `QRIS-${safeSlug}.jpg`;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        document.body.appendChild(a);
        a.click();
        a.remove();
      } finally {
        downloadQrisBtn.disabled = false;
        if (feedbackEl) {
          feedbackEl.textContent = usedFallback ? t('tracker.qrisOpenedTab') : t('tracker.qrisDownloadSaved');
          feedbackEl.classList.remove('brkh-hidden');
        }
      }
      return;
    }
    const copyAccBtn = e.target.closest('[data-copy-account]');
    if (copyAccBtn) {
      const acc = copyAccBtn.getAttribute('data-copy-account') || '';
      if (acc) {
        try {
          await navigator.clipboard.writeText(acc);
          copyAccBtn.textContent = t('common.copied');
          setTimeout(() => {
            copyAccBtn.textContent = t('common.copy');
          }, 1800);
        } catch {
          window.prompt(t('common.copy'), acc);
        }
      }
      return;
    }
    const photoBtn = e.target.closest('[data-track-photo]');
    if (photoBtn) {
      openLightbox(
        {
          title: photoBtn.dataset.trackPhotoTitle || 'Dokumentasi Order',
          category: 'aktivitas',
          caption: '',
          images: [photoBtn.dataset.trackPhoto],
        },
        photoBtn
      );
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (lightboxItem) {
        closeLightbox();
      } else if (trackerModalOpen) {
        closeTrackerModal();
      } else {
        closeMobileDrawer();
      }
    } else if (lightboxItem && e.key === 'ArrowRight') {
      stepLightbox(1);
    } else if (lightboxItem && e.key === 'ArrowLeft') {
      stepLightbox(-1);
    }
  });
}

document.addEventListener('DOMContentLoaded', () => {
  setLocale(detectPreferredLocale(LOCALE_STORAGE_KEY), { persist: false });
  normalizeLocalLinks();
  bindEvents();
  syncAllTextAndRenders();
  fetchPublicSiteData();

  const shouldOpenTrackerFromUrl = () => {
    const params = new URLSearchParams(window.location.search);
    return (
      window.location.hash.toLowerCase() === '#cek-order' ||
      params.get('cek-order') === '1' ||
      params.get('track') === '1'
    );
  };
  if (shouldOpenTrackerFromUrl()) {
    openTrackerModal();
  }
  window.addEventListener('hashchange', () => {
    if (window.location.hash.toLowerCase() === '#cek-order' && !trackerModalOpen) {
      openTrackerModal();
    }
  });
});
