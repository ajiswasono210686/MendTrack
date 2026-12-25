// Public Online Shop controller for /shop (catalog) and /shop/<slug> (product detail), Shopping Cart & Checkout.
import { supabase, isSupabaseConfigured } from './supabase-client.js';
import { formatCurrency, buildWhatsAppLink, escapeHTML, normalizePhone } from './utils.js';
import {
  detectPreferredLocale,
  getLocale,
  setLocale,
  setCurrency,
  applyTranslations,
  t,
  LOCALE_STORAGE_KEY,
} from './i18n.js';

const DEFAULT_WORKSHOP_SLUG = 'brkh-denim';
const CART_STORAGE_KEY = 'brkh_shop_cart_v1';

const DEFAULT_WORKSHOP = {
  name: 'BRKH DENIM',
  slug: 'brkh-denim',
  tagline: 'RAW AUTHENTIC DURABLE',
  address: 'Jl. Gajayana 21B Malang',
  opening_hours: 'Senin - Sabtu, 09.00 - 17.00',
  admin_phone: '6285648492858',
  instagram_url: 'https://www.instagram.com/brkhdenim',
  tiktok_url: 'https://www.tiktok.com/@brkhdenim',
  maps_url: 'https://share.google/qkyIM2FzEHHHE0ifW',
  currency: 'IDR',
  shop_qris_image_url: '',
  shop_bank_accounts: [],
  shop_payment_note: '',
};

let workshopData = { ...DEFAULT_WORKSHOP };
let allProducts = [];
let activeProduct = null;
let relatedProducts = [];
let activeSlug = '';
let activeCategory = 'all';
let searchQuery = '';

let selectedSize = '';
let selectedQty = 1;
let activeImageIdx = 0;
let cartItems = loadCartFromStorage();
let lastOrderConfirmation = null;

function isLocalHtmlMode() {
  const isLocalHost =
    window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost';
  return isLocalHost && window.location.pathname.endsWith('.html');
}

function getShopListHref() {
  return isLocalHtmlMode() ? '/shop.html' : '/shop';
}

function getProductHref(slug) {
  if (isLocalHtmlMode()) return `/shop.html?slug=${encodeURIComponent(slug)}`;
  return `/shop/${encodeURIComponent(slug)}`;
}

function resolveProductSlug() {
  const pathMatch = window.location.pathname.match(/^\/shop\/([^/]+)\/?$/i);
  if (pathMatch && pathMatch[1]) {
    try {
      return decodeURIComponent(pathMatch[1]).trim().toLowerCase();
    } catch {
      return '';
    }
  }
  const params = new URLSearchParams(window.location.search);
  return String(params.get('slug') || '').trim().toLowerCase();
}

function normalizeLocalLinks() {
  if (!isLocalHtmlMode()) return;
  const map = {
    '/': '/index.html',
    '/#galeri': '/index.html#galeri',
    '/#cara-order': '/index.html#cara-order',
    '/#kontak': '/index.html#kontak',
    '/#cek-order': '/index.html#cek-order',
    '/blog': '/blog.html',
    '/shop': '/shop.html',
    '/admin': '/admin.html',
  };
  document.querySelectorAll('a[href]').forEach((a) => {
    const href = a.getAttribute('href') || '';
    if (map[href]) a.setAttribute('href', map[href]);
  });
}

function loadCartFromStorage() {
  try {
    const raw = localStorage.getItem(CART_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((it) => it && it.product_id && Number(it.qty) > 0)
      .map((it) => ({
        product_id: String(it.product_id),
        slug: String(it.slug || ''),
        name: String(it.name || ''),
        price: Math.max(0, Number(it.price || 0)),
        size: String(it.size || ''),
        inseam_note: String(it.inseam_note || ''),
        qty: Math.min(20, Math.max(1, Math.round(Number(it.qty) || 1))),
        image: String(it.image || ''),
      }));
  } catch {
    return [];
  }
}

function saveCartToStorage() {
  try {
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(cartItems));
  } catch (_) {}
  updateCartBadge();
}

function updateCartBadge() {
  const count = cartItems.reduce((sum, it) => sum + Number(it.qty || 0), 0);
  const badge = document.getElementById('shop-cart-badge');
  if (badge) badge.textContent = String(count);
}

function getCartSubtotal() {
  return cartItems.reduce((sum, it) => sum + Number(it.price || 0) * Number(it.qty || 1), 0);
}

function getShopWaHref(msg) {
  const phone = workshopData.admin_phone || DEFAULT_WORKSHOP.admin_phone;
  return buildWhatsAppLink(phone, msg || t('home.waDefaultMessage'));
}

function getCategoryLabel(cat) {
  return t(`shop.cat.${cat}`) || cat;
}

function getStockLabel(status) {
  return t(`shop.stock.${status}`) || status;
}

function renderWorkshopChrome() {
  const tagline = workshopData.tagline || DEFAULT_WORKSHOP.tagline;
  const address = workshopData.address || DEFAULT_WORKSHOP.address;
  const hours = workshopData.opening_hours || DEFAULT_WORKSHOP.opening_hours;

  document.querySelectorAll('[data-ws-tagline]').forEach((el) => {
    el.textContent = tagline;
  });
  document.querySelectorAll('[data-ws-address]').forEach((el) => {
    el.textContent = address;
  });
  document.querySelectorAll('[data-ws-hours]').forEach((el) => {
    el.textContent = hours;
  });
  document.querySelectorAll('[data-ws-wa-link]').forEach((a) => {
    a.setAttribute('href', getShopWaHref());
  });
  document.querySelectorAll('[data-ws-ig-link]').forEach((a) => {
    a.setAttribute('href', workshopData.instagram_url || DEFAULT_WORKSHOP.instagram_url);
  });
  document.querySelectorAll('[data-ws-tiktok-link]').forEach((a) => {
    a.setAttribute('href', workshopData.tiktok_url || DEFAULT_WORKSHOP.tiktok_url);
  });
  document.querySelectorAll('[data-ws-maps-link]').forEach((a) => {
    a.setAttribute('href', workshopData.maps_url || DEFAULT_WORKSHOP.maps_url);
  });
  document.querySelectorAll('[data-shop-back-link]').forEach((a) => {
    a.setAttribute('href', getShopListHref());
  });
}

function renderProductCardHtml(prod) {
  const imgs = Array.isArray(prod.images) ? prod.images.filter(Boolean) : [];
  const primaryImg = imgs[0] || '';
  const hoverImg = imgs[1] || '';
  const currencyOpts = { currency: workshopData.currency || 'IDR' };
  const isSoldOut = prod.stock_status === 'sold_out';
  const statusClass =
    prod.stock_status === 'sold_out'
      ? 'is-sold'
      : prod.stock_status === 'preorder'
        ? 'is-preorder'
        : 'is-ready';

  return `
    <a href="${escapeHTML(getProductHref(prod.slug))}" class="brkh-product-card${isSoldOut ? ' is-sold-out' : ''}">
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
        <span class="brkh-stock-pill ${statusClass}">${escapeHTML(getStockLabel(prod.stock_status))}</span>
      </div>
      <div class="brkh-product-meta">
        <span class="brkh-meta-cat">${escapeHTML(getCategoryLabel(prod.category))}</span>
        <h3 class="brkh-product-title">${escapeHTML(prod.name)}</h3>
        <div class="brkh-product-price-row">
          <span class="brkh-product-price">${escapeHTML(formatCurrency(prod.price || 0, currencyOpts))}</span>
          ${prod.specs?.fabric_oz ? `<span class="brkh-product-oz">${escapeHTML(prod.specs.fabric_oz)}</span>` : ''}
        </div>
      </div>
    </a>
  `;
}

// ==================== CATALOG LIST VIEW ====================

function renderCatalogGrid() {
  const grid = document.getElementById('shop-catalog-grid');
  if (!grid) return;

  const q = searchQuery.trim().toLowerCase();
  const filtered = allProducts.filter((prod) => {
    if (activeCategory !== 'all' && prod.category !== activeCategory) return false;
    if (q) {
      const hay = `${prod.name} ${prod.description || ''} ${prod.specs?.fabric_oz || ''} ${prod.specs?.material || ''}`.toLowerCase();
      return hay.includes(q);
    }
    return true;
  });

  if (!filtered.length) {
    grid.innerHTML = `
      <div class="brkh-empty-state">
        <p class="brkh-empty-title">${escapeHTML(t('shop.emptyTitle'))}</p>
        <p class="brkh-empty-desc">${escapeHTML(t('shop.emptyDesc'))}</p>
      </div>`;
    return;
  }

  grid.innerHTML = filtered.map(renderProductCardHtml).join('');
  if (window.lucide) window.lucide.createIcons();
}

// ==================== PRODUCT DETAIL VIEW ====================

function renderProductDetail() {
  const body = document.getElementById('shop-product-detail-body');
  if (!body || !activeProduct) return;

  const prod = activeProduct;
  const imgs = Array.isArray(prod.images) ? prod.images.filter(Boolean) : [];
  if (activeImageIdx >= imgs.length) activeImageIdx = 0;
  const mainImg = imgs[activeImageIdx] || '';
  const sizes = Array.isArray(prod.sizes) ? prod.sizes.filter(Boolean) : [];
  if (sizes.length && !sizes.includes(selectedSize)) {
    selectedSize = sizes[0];
  }
  const specs = prod.specs && typeof prod.specs === 'object' ? prod.specs : {};
  const extLinks = prod.external_links && typeof prod.external_links === 'object' ? prod.external_links : {};
  const isSoldOut = prod.stock_status === 'sold_out';
  const statusClass =
    prod.stock_status === 'sold_out'
      ? 'is-sold'
      : prod.stock_status === 'preorder'
        ? 'is-preorder'
        : 'is-ready';
  const currencyOpts = { currency: workshopData.currency || 'IDR' };

  document.title = `${prod.name} | BRKH Denim`;
  const metaDesc = document.querySelector('meta[name="description"]');
  if (metaDesc && prod.description) metaDesc.setAttribute('content', prod.description.slice(0, 155));

  const specRows = [
    [t('shop.specFabricOz'), specs.fabric_oz],
    [t('shop.specMaterial'), specs.material],
    [t('shop.specFit'), specs.fit],
  ].filter(([, val]) => String(val || '').trim() !== '');

  const specsHtml = specRows.length
    ? `<div class="brkh-spec-table">
        ${specRows
          .map(
            ([label, val]) => `
          <div class="brkh-tracker-kv">
            <span style="color:var(--brkh-muted); font-size:0.8rem;">${escapeHTML(label)}</span>
            <strong style="font-family:var(--brkh-font-mono); font-size:0.82rem; color:var(--brkh-ink);">${escapeHTML(val)}</strong>
          </div>`
          )
          .join('')}
      </div>`
    : '';

  const sizesHtml = sizes.length
    ? `<div class="brkh-detail-block">
        <span class="brkh-field-label">${escapeHTML(t('shop.selectSizeLabel'))}</span>
        <div class="brkh-size-grid" role="radiogroup" aria-label="${escapeHTML(t('shop.selectSizeLabel'))}">
          ${sizes
            .map(
              (sz) => `
            <button
              type="button"
              data-select-size="${escapeHTML(sz)}"
              aria-pressed="${selectedSize === sz}"
              class="brkh-size-btn${selectedSize === sz ? ' is-active' : ''}"
              ${isSoldOut ? 'disabled' : ''}
            >${escapeHTML(sz)}</button>`
            )
            .join('')}
        </div>
      </div>`
    : '';

  const hemmingHtml =
    prod.allow_hemming && !isSoldOut
      ? `<div class="brkh-detail-block brkh-hemming-box">
          <label class="brkh-hemming-check">
            <input type="checkbox" id="detail-hemming-toggle" />
            <span>
              <strong>${escapeHTML(t('shop.hemmingToggleTitle'))}</strong>
              <small>${escapeHTML(t('shop.hemmingToggleSub'))}</small>
            </span>
          </label>
          <div id="detail-hemming-input-wrap" class="brkh-hidden" style="margin-top:0.75rem;">
            <label for="detail-hemming-inseam" class="brkh-field-label">${escapeHTML(t('shop.hemmingInseamLabel'))}</label>
            <input id="detail-hemming-inseam" type="text" maxlength="100" class="brkh-input" placeholder="${escapeHTML(t('shop.hemmingInseamPlaceholder'))}" />
          </div>
        </div>`
      : '';

  const extButtons = [];
  if (extLinks.shopee) {
    extButtons.push(
      `<a href="${escapeHTML(extLinks.shopee)}" target="_blank" rel="noopener noreferrer" class="brkh-btn brkh-btn-outline brkh-btn-sm">Shopee</a>`
    );
  }
  if (extLinks.tokopedia) {
    extButtons.push(
      `<a href="${escapeHTML(extLinks.tokopedia)}" target="_blank" rel="noopener noreferrer" class="brkh-btn brkh-btn-outline brkh-btn-sm">Tokopedia</a>`
    );
  }

  const descParagraphs = String(prod.description || '')
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => `<p>${escapeHTML(line)}</p>`)
    .join('');

  const sizeChartHtml = String(prod.size_chart || '').trim()
    ? `<details class="brkh-detail-accordion">
        <summary>
          <span>${escapeHTML(t('shop.sizeChartTitle'))}</span>
          <i data-lucide="chevron-down" aria-hidden="true"></i>
        </summary>
        <pre class="brkh-size-chart-pre">${escapeHTML(prod.size_chart)}</pre>
      </details>`
    : '';

  const directWaMsg = t('shop.productWaAsk', {
    name: prod.name,
    url: window.location.href,
  });

  body.innerHTML = `
    <div class="brkh-product-detail-layout">
      <div class="brkh-product-gallery-col">
        <button type="button" id="detail-main-photo-btn" class="brkh-detail-main-frame" ${mainImg ? '' : 'disabled'} aria-label="${escapeHTML(t('shop.zoomPhotoAria'))}">
          ${
            mainImg
              ? `<img id="detail-main-photo" src="${escapeHTML(mainImg)}" alt="${escapeHTML(prod.name)}" />`
              : `<span class="brkh-blog-cover-placeholder">BRKH DENIM</span>`
          }
        </button>
        ${
          imgs.length > 1
            ? `<div class="brkh-detail-thumbs">
                ${imgs
                  .map(
                    (url, idx) => `
                  <button type="button" data-detail-thumb="${idx}" class="brkh-detail-thumb${idx === activeImageIdx ? ' is-active' : ''}" aria-label="Foto ${idx + 1}">
                    <img src="${escapeHTML(url)}" alt="" />
                  </button>`
                  )
                  .join('')}
              </div>`
            : ''
        }
      </div>

      <div class="brkh-product-info-col">
        <div style="display:flex; flex-wrap:wrap; align-items:center; gap:0.65rem;">
          <span class="brkh-meta-cat">${escapeHTML(getCategoryLabel(prod.category))}</span>
          <span class="brkh-stock-inline ${statusClass}">${escapeHTML(getStockLabel(prod.stock_status))}</span>
        </div>

        <h1 class="brkh-detail-title">${escapeHTML(prod.name)}</h1>
        <p class="brkh-detail-price">${escapeHTML(formatCurrency(prod.price || 0, currencyOpts))}</p>

        ${specsHtml}
        ${sizesHtml}
        ${hemmingHtml}

        ${
          isSoldOut
            ? `<div class="brkh-detail-sold-box">
                <p style="margin:0; font-size:0.875rem; color:var(--brkh-muted);">${escapeHTML(t('shop.soldOutNote'))}</p>
                <a href="${escapeHTML(getShopWaHref(directWaMsg))}" target="_blank" rel="noopener noreferrer" class="brkh-btn brkh-btn-outline brkh-btn-full">
                  <i data-lucide="message-circle" aria-hidden="true"></i>
                  <span>${escapeHTML(t('shop.askSimilarWaBtn'))}</span>
                </a>
              </div>`
            : `<div class="brkh-detail-actions">
                <div class="brkh-qty-stepper" aria-label="${escapeHTML(t('shop.qtyLabel'))}">
                  <button type="button" id="detail-qty-minus" aria-label="Kurangi jumlah">&minus;</button>
                  <span id="detail-qty-val">${selectedQty}</span>
                  <button type="button" id="detail-qty-plus" aria-label="Tambah jumlah">+</button>
                </div>
                <button type="button" id="detail-add-to-cart-btn" class="brkh-btn brkh-btn-primary" style="flex:1;">
                  <i data-lucide="shopping-bag" aria-hidden="true"></i>
                  <span>${escapeHTML(t('shop.addToCartBtn'))}</span>
                </button>
              </div>
              <p id="detail-add-feedback" role="status" aria-live="polite" class="brkh-hidden" style="margin:0; font-family:var(--brkh-font-mono); font-size:0.75rem; color:var(--brkh-copper);"></p>`
        }

        <div class="brkh-detail-secondary-links">
          <a href="${escapeHTML(getShopWaHref(directWaMsg))}" target="_blank" rel="noopener noreferrer" class="brkh-btn brkh-btn-outline brkh-btn-sm">
            <i data-lucide="message-circle" aria-hidden="true"></i>
            <span>${escapeHTML(t('shop.askProductWaBtn'))}</span>
          </a>
          ${extButtons.join('')}
        </div>

        ${
          descParagraphs
            ? `<div class="brkh-detail-desc">
                <p class="brkh-field-label" style="margin-bottom:0.65rem;">${escapeHTML(t('shop.descriptionTitle'))}</p>
                ${descParagraphs}
              </div>`
            : ''
        }

        ${sizeChartHtml}
      </div>
    </div>
  `;

  // Related products
  const relSection = document.getElementById('shop-related-section');
  const relGrid = document.getElementById('shop-related-grid');
  if (relSection && relGrid) {
    if (relatedProducts.length) {
      relGrid.innerHTML = relatedProducts.map(renderProductCardHtml).join('');
      relSection.classList.remove('brkh-hidden');
    } else {
      relSection.classList.add('brkh-hidden');
    }
  }

  if (window.lucide) window.lucide.createIcons();
}

function addActiveProductToCart() {
  if (!activeProduct || activeProduct.stock_status === 'sold_out') return;
  const sizes = Array.isArray(activeProduct.sizes) ? activeProduct.sizes.filter(Boolean) : [];
  const chosenSize = sizes.length ? selectedSize || sizes[0] : '';
  const hemmingChecked = Boolean(document.getElementById('detail-hemming-toggle')?.checked);
  const inseamRaw = hemmingChecked
    ? String(document.getElementById('detail-hemming-inseam')?.value || '').trim()
    : '';
  const inseamNote = hemmingChecked ? inseamRaw || t('shop.hemmingDefaultNote') : '';

  const imgs = Array.isArray(activeProduct.images) ? activeProduct.images.filter(Boolean) : [];
  const existing = cartItems.find(
    (it) =>
      it.product_id === activeProduct.id &&
      it.size === chosenSize &&
      it.inseam_note === inseamNote
  );
  if (existing) {
    existing.qty = Math.min(20, existing.qty + selectedQty);
  } else {
    cartItems.push({
      product_id: activeProduct.id,
      slug: activeProduct.slug,
      name: activeProduct.name,
      price: Number(activeProduct.price || 0),
      size: chosenSize,
      inseam_note: inseamNote,
      qty: selectedQty,
      image: imgs[0] || '',
    });
  }
  saveCartToStorage();
  renderCartDrawer();
  openCartDrawer();
}

// ==================== SHOPPING CART DRAWER ====================

function renderCartDrawer() {
  const listEl = document.getElementById('shop-cart-items');
  const footerEl = document.getElementById('shop-cart-footer');
  const subtotalEl = document.getElementById('shop-cart-subtotal');
  if (!listEl) return;

  const currencyOpts = { currency: workshopData.currency || 'IDR' };
  updateCartBadge();

  if (!cartItems.length) {
    listEl.innerHTML = `
      <div class="brkh-empty-state" style="border:0; background:transparent;">
        <p class="brkh-empty-title">${escapeHTML(t('shop.cartEmptyTitle'))}</p>
        <p class="brkh-empty-desc">${escapeHTML(t('shop.cartEmptyDesc'))}</p>
      </div>`;
    footerEl?.classList.add('brkh-hidden');
    return;
  }

  listEl.innerHTML = cartItems
    .map(
      (it, idx) => `
      <div class="brkh-cart-item">
        <div class="brkh-cart-thumb">
          ${it.image ? `<img src="${escapeHTML(it.image)}" alt="${escapeHTML(it.name)}" />` : ''}
        </div>
        <div style="min-width:0; flex:1; display:flex; flex-direction:column; gap:0.25rem;">
          <a href="${escapeHTML(getProductHref(it.slug))}" style="font-size:0.88rem; font-weight:600; color:var(--brkh-ink); line-height:1.35;">${escapeHTML(it.name)}</a>
          ${it.size ? `<span style="font-family:var(--brkh-font-mono); font-size:0.72rem; color:var(--brkh-muted);">${escapeHTML(t('shop.sizePrefix'))}: ${escapeHTML(it.size)}</span>` : ''}
          ${it.inseam_note ? `<span style="font-size:0.74rem; color:var(--brkh-copper);">${escapeHTML(t('shop.hemmingTag'))}: ${escapeHTML(it.inseam_note)}</span>` : ''}
          <div style="display:flex; align-items:center; justify-content:space-between; gap:0.5rem; margin-top:0.35rem;">
            <div class="brkh-qty-stepper is-compact">
              <button type="button" data-cart-dec="${idx}" aria-label="Kurangi">&minus;</button>
              <span>${it.qty}</span>
              <button type="button" data-cart-inc="${idx}" aria-label="Tambah">+</button>
            </div>
            <strong style="font-family:var(--brkh-font-mono); font-size:0.82rem; color:var(--brkh-ink);">${escapeHTML(formatCurrency(it.price * it.qty, currencyOpts))}</strong>
          </div>
        </div>
        <button type="button" data-cart-remove="${idx}" class="brkh-cart-remove" aria-label="${escapeHTML(t('common.delete'))}">&times;</button>
      </div>`
    )
    .join('');

  if (subtotalEl) subtotalEl.textContent = formatCurrency(getCartSubtotal(), currencyOpts);
  footerEl?.classList.remove('brkh-hidden');
}

function openCartDrawer() {
  renderCartDrawer();
  document.getElementById('shop-cart-backdrop')?.classList.remove('brkh-hidden');
  document.getElementById('shop-cart-drawer')?.classList.remove('brkh-hidden');
  document.body.style.overflow = 'hidden';
}

function closeCartDrawer() {
  document.getElementById('shop-cart-backdrop')?.classList.add('brkh-hidden');
  document.getElementById('shop-cart-drawer')?.classList.add('brkh-hidden');
  const checkoutOpen = !document.getElementById('shop-checkout-modal')?.classList.contains('brkh-hidden');
  if (!checkoutOpen) document.body.style.overflow = '';
}

// ==================== CHECKOUT & PAYMENT ====================

function renderCheckoutSummary() {
  const wrap = document.getElementById('shop-checkout-summary');
  if (!wrap) return;
  const currencyOpts = { currency: workshopData.currency || 'IDR' };
  const rows = cartItems
    .map(
      (it) => `
      <div class="brkh-tracker-kv">
        <span style="font-size:0.82rem; color:var(--brkh-ink);">
          ${escapeHTML(it.name)}
          ${it.size ? ` (${escapeHTML(it.size)})` : ''}
          &times; ${it.qty}
          ${it.inseam_note ? `<br /><small style="color:var(--brkh-copper);">${escapeHTML(t('shop.hemmingTag'))}: ${escapeHTML(it.inseam_note)}</small>` : ''}
        </span>
        <strong style="font-family:var(--brkh-font-mono); font-size:0.82rem; white-space:nowrap;">${escapeHTML(formatCurrency(it.price * it.qty, currencyOpts))}</strong>
      </div>`
    )
    .join('');
  wrap.innerHTML = `
    ${rows}
    <div class="brkh-tracker-kv" style="padding-top:0.65rem; border-top:1px solid var(--brkh-line-strong); border-bottom:0;">
      <strong>${escapeHTML(t('shop.subtotalLabel'))}</strong>
      <strong style="font-family:var(--brkh-font-mono); font-size:0.98rem;">${escapeHTML(formatCurrency(getCartSubtotal(), currencyOpts))}</strong>
    </div>
  `;
}

function openCheckoutModal() {
  if (!cartItems.length) return;
  closeCartDrawer();
  renderCheckoutSummary();
  document.getElementById('shop-checkout-error')?.classList.add('brkh-hidden');
  document.getElementById('shop-checkout-form')?.classList.remove('brkh-hidden');
  document.getElementById('shop-checkout-success')?.classList.add('brkh-hidden');
  syncDeliveryFieldVisibility();
  document.getElementById('shop-checkout-modal')?.classList.remove('brkh-hidden');
  document.body.style.overflow = 'hidden';
  if (window.lucide) window.lucide.createIcons();
  document.getElementById('checkout-name')?.focus();
}

function closeCheckoutModal() {
  document.getElementById('shop-checkout-modal')?.classList.add('brkh-hidden');
  document.body.style.overflow = '';
}

function syncDeliveryFieldVisibility() {
  const delivery = document.querySelector('input[name="checkout-delivery"]:checked')?.value || 'shipping';
  const wrap = document.getElementById('checkout-address-wrap');
  const textarea = document.getElementById('checkout-address');
  if (!wrap) return;
  if (delivery === 'pickup') {
    wrap.classList.add('brkh-hidden');
    if (textarea) textarea.required = false;
  } else {
    wrap.classList.remove('brkh-hidden');
    if (textarea) textarea.required = true;
  }
}

function buildOrderWhatsAppMessage(order) {
  const currencyOpts = { currency: workshopData.currency || 'IDR' };
  const lines = [
    `Halo BRKH Denim, saya ingin konfirmasi pesanan toko online:`,
    ``,
    `Kode Pesanan: *${order.order_code}*`,
    `Nama: ${order.customer_name}`,
    `Pengiriman: ${order.delivery_method === 'pickup' ? 'Ambil di Workshop (Malang)' : 'Kirim Ekspedisi'}`,
  ];
  if (order.delivery_method === 'shipping' && order.shipping_address) {
    lines.push(`Alamat: ${order.shipping_address}`);
  }
  lines.push(`Pembayaran: ${order.payment_method === 'transfer' ? 'Transfer Bank' : 'QRIS'}`);
  lines.push(``);
  lines.push(`Rincian Pesanan:`);
  (order.items || []).forEach((it, i) => {
    const sizePart = it.size ? ` [${it.size}]` : '';
    const hemmingPart = it.inseam_note ? ` (Hemming: ${it.inseam_note})` : '';
    lines.push(`${i + 1}. ${it.name}${sizePart} x${it.qty} - ${formatCurrency(it.line_total, currencyOpts)}${hemmingPart}`);
  });
  lines.push(``);
  lines.push(`Subtotal Produk: *${formatCurrency(order.subtotal, currencyOpts)}*`);
  if (order.delivery_method === 'shipping') {
    lines.push(`Mohon info total ongkos kirimnya agar saya bisa segera lakukan pembayaran. Terima kasih!`);
  } else {
    lines.push(`Saya siap melakukan pembayaran dan ambil pesanan di workshop. Terima kasih!`);
  }
  return lines.join('\n');
}

function renderOrderConfirmation(order) {
  const box = document.getElementById('shop-checkout-success');
  const form = document.getElementById('shop-checkout-form');
  if (!box || !form) return;

  const currencyOpts = { currency: workshopData.currency || 'IDR' };
  const banks = Array.isArray(order.bank_accounts) ? order.bank_accounts : [];
  const qrisUrl = order.qris_image_url || '';
  const waHref = getShopWaHref(buildOrderWhatsAppMessage(order));

  const qrisBlock = qrisUrl
    ? `<div class="brkh-tracker-box" style="align-items:center; text-align:center;">
        <p class="brkh-field-label" style="margin:0;">QRIS BRKH DENIM</p>
        <button type="button" data-zoom-img="${escapeHTML(qrisUrl)}" class="brkh-qris-preview-btn" aria-label="Perbesar QRIS">
          <img src="${escapeHTML(qrisUrl)}" alt="QRIS BRKH Denim" />
        </button>
        <div style="display:flex; flex-wrap:wrap; gap:0.5rem; justify-content:center;">
          <a href="${escapeHTML(qrisUrl)}" download="QRIS-BRKH-Denim.jpg" target="_blank" rel="noopener noreferrer" class="brkh-btn brkh-btn-outline brkh-btn-sm">
            <i data-lucide="download" aria-hidden="true"></i>
            <span>${escapeHTML(t('shop.saveQrisBtn'))}</span>
          </a>
        </div>
      </div>`
    : order.payment_method === 'qris'
      ? `<div class="brkh-tracker-box">
          <p class="brkh-field-label" style="margin:0;">QRIS BRKH DENIM</p>
          <p style="margin:0; font-size:0.84rem; color:var(--brkh-muted);">${escapeHTML(t('shop.qrisViaWaHint'))}</p>
        </div>`
      : '';

  const bankBlock = banks.length
    ? `<div class="brkh-tracker-box">
        <p class="brkh-field-label" style="margin:0;">${escapeHTML(t('shop.bankListTitle'))}</p>
        <div style="display:flex; flex-direction:column; gap:0.65rem;">
          ${banks
            .map(
              (b) => `
            <div class="brkh-bank-row">
              <div>
                <strong style="font-size:0.85rem; color:var(--brkh-ink);">${escapeHTML(b.bank_name || '')}</strong>
                <p style="margin:0.15rem 0 0; font-family:var(--brkh-font-mono); font-size:0.95rem; font-weight:700; color:var(--brkh-ink);">${escapeHTML(b.account_number || '')}</p>
                ${b.account_holder ? `<p style="margin:0.1rem 0 0; font-size:0.76rem; color:var(--brkh-muted);">a.n. ${escapeHTML(b.account_holder)}</p>` : ''}
              </div>
              <button type="button" data-copy-account="${escapeHTML(b.account_number || '')}" class="brkh-btn brkh-btn-outline brkh-btn-sm">${escapeHTML(t('common.copy'))}</button>
            </div>`
            )
            .join('')}
        </div>
      </div>`
    : order.payment_method === 'transfer'
      ? `<div class="brkh-tracker-box">
          <p class="brkh-field-label" style="margin:0;">${escapeHTML(t('shop.bankListTitle'))}</p>
          <p style="margin:0; font-size:0.84rem; color:var(--brkh-muted);">${escapeHTML(t('shop.bankViaWaHint'))}</p>
        </div>`
      : '';

  // Put user's chosen payment method first
  const paymentBlocksHtml =
    order.payment_method === 'transfer' ? `${bankBlock}${qrisBlock}` : `${qrisBlock}${bankBlock}`;

  box.innerHTML = `
    <div class="brkh-tracker-box">
      <div style="display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:0.5rem;">
        <span class="brkh-tracker-badge is-done">${escapeHTML(t('shop.orderCreatedBadge'))}</span>
        <strong style="font-family:var(--brkh-font-mono); font-size:1.05rem; color:var(--brkh-ink);">${escapeHTML(order.order_code)}</strong>
      </div>
      <p style="margin:0; font-size:0.86rem; color:var(--brkh-muted); line-height:1.6;">
        ${escapeHTML(
          order.delivery_method === 'shipping'
            ? t('shop.confirmShippingGuide')
            : t('shop.confirmPickupGuide')
        )}
      </p>
      <div class="brkh-tracker-kv" style="border-bottom:0; padding-block:0.35rem 0;">
        <span>${escapeHTML(t('shop.subtotalLabel'))}</span>
        <strong style="font-family:var(--brkh-font-mono); font-size:1rem;">${escapeHTML(formatCurrency(order.subtotal, currencyOpts))}</strong>
      </div>
      ${order.payment_note ? `<p style="margin:0; font-size:0.78rem; color:var(--brkh-copper);">${escapeHTML(order.payment_note)}</p>` : ''}
    </div>

    ${paymentBlocksHtml}

    <a href="${escapeHTML(waHref)}" target="_blank" rel="noopener noreferrer" class="brkh-btn brkh-btn-primary brkh-btn-full">
      <i data-lucide="message-circle" aria-hidden="true"></i>
      <span>${escapeHTML(t('shop.confirmWaBtn'))}</span>
    </a>
  `;

  form.classList.add('brkh-hidden');
  box.classList.remove('brkh-hidden');
  if (window.lucide) window.lucide.createIcons();
}

async function handleCheckoutSubmit(event) {
  event.preventDefault();
  const errBox = document.getElementById('shop-checkout-error');
  const submitBtn = document.getElementById('shop-checkout-submit-btn');
  const showErr = (msg) => {
    if (!errBox) return alert(msg);
    errBox.textContent = msg;
    errBox.classList.remove('brkh-hidden');
  };
  errBox?.classList.add('brkh-hidden');

  if (!cartItems.length) {
    showErr(t('shop.cartEmptyTitle'));
    return;
  }

  const name = String(document.getElementById('checkout-name')?.value || '').trim();
  const phone = normalizePhone(document.getElementById('checkout-phone')?.value || '');
  const delivery = document.querySelector('input[name="checkout-delivery"]:checked')?.value || 'shipping';
  const address = String(document.getElementById('checkout-address')?.value || '').trim();
  const payment = document.querySelector('input[name="checkout-payment"]:checked')?.value || 'qris';
  const notes = String(document.getElementById('checkout-notes')?.value || '').trim();

  if (name.length < 2) {
    showErr(t('shop.errNameRequired'));
    document.getElementById('checkout-name')?.focus();
    return;
  }
  if (phone.length < 10) {
    showErr(t('shop.errPhoneInvalid'));
    document.getElementById('checkout-phone')?.focus();
    return;
  }
  if (delivery === 'shipping' && address.length < 8) {
    showErr(t('shop.errAddressRequired'));
    document.getElementById('checkout-address')?.focus();
    return;
  }

  if (submitBtn) submitBtn.disabled = true;
  try {
    const payloadItems = cartItems.map((it) => ({
      product_id: it.product_id,
      size: it.size,
      inseam_note: it.inseam_note,
      qty: it.qty,
    }));
    const { data, error } = await supabase.rpc('create_public_shop_order', {
      p_workshop_slug: DEFAULT_WORKSHOP_SLUG,
      p_customer_name: name,
      p_customer_phone: phone,
      p_delivery_method: delivery,
      p_shipping_address: address,
      p_payment_method: payment,
      p_customer_notes: notes,
      p_items: payloadItems,
    });
    if (error) throw error;
    lastOrderConfirmation = data;
    cartItems = [];
    saveCartToStorage();
    renderCartDrawer();
    renderOrderConfirmation(data);
  } catch (err) {
    showErr(err.message || t('common.genericError'));
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

// ==================== LIGHTBOX & DRAWER ====================

function openZoomLightbox(url) {
  const modal = document.getElementById('shop-lightbox');
  const img = document.getElementById('shop-lightbox-img');
  if (!modal || !img || !url) return;
  img.src = url;
  modal.classList.remove('brkh-hidden');
}

function closeZoomLightbox() {
  document.getElementById('shop-lightbox')?.classList.add('brkh-hidden');
}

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
  document.body.style.overflow = '';
}

// ==================== DATA LOAD & EVENTS ====================

function syncAllTextAndRenders() {
  applyTranslations(document);
  renderWorkshopChrome();
  updateCartBadge();
  if (activeSlug && activeProduct) {
    renderProductDetail();
  } else if (!activeSlug) {
    document.title = t('shop.pageTitle');
    renderCatalogGrid();
  }
  renderCartDrawer();
  if (lastOrderConfirmation && !document.getElementById('shop-checkout-success')?.classList.contains('brkh-hidden')) {
    renderOrderConfirmation(lastOrderConfirmation);
  }
  if (window.lucide) window.lucide.createIcons();
}

async function loadShopData() {
  activeSlug = resolveProductSlug();
  const listView = document.getElementById('shop-list-view');
  const detailView = document.getElementById('shop-detail-view');
  const notFoundView = document.getElementById('shop-not-found');

  if (!isSupabaseConfigured) {
    syncAllTextAndRenders();
    return;
  }

  try {
    if (activeSlug) {
      listView?.classList.add('brkh-hidden');
      const { data, error } = await supabase.rpc('get_public_shop_product', {
        p_slug: activeSlug,
        p_workshop_slug: DEFAULT_WORKSHOP_SLUG,
      });
      if (error) throw error;
      if (data?.workshop) {
        workshopData = { ...DEFAULT_WORKSHOP, ...data.workshop };
        if (workshopData.currency) setCurrency(workshopData.currency);
      }
      if (data?.found && data.product) {
        activeProduct = data.product;
        relatedProducts = Array.isArray(data.related) ? data.related : [];
        selectedQty = 1;
        activeImageIdx = 0;
        detailView?.classList.remove('brkh-hidden');
        notFoundView?.classList.add('brkh-hidden');
      } else {
        detailView?.classList.add('brkh-hidden');
        notFoundView?.classList.remove('brkh-hidden');
      }
    } else {
      listView?.classList.remove('brkh-hidden');
      detailView?.classList.add('brkh-hidden');
      notFoundView?.classList.add('brkh-hidden');
      const { data, error } = await supabase.rpc('get_public_shop_catalog', {
        p_slug: DEFAULT_WORKSHOP_SLUG,
      });
      if (error) throw error;
      if (data?.workshop) {
        workshopData = { ...DEFAULT_WORKSHOP, ...data.workshop };
        if (workshopData.currency) setCurrency(workshopData.currency);
      }
      allProducts = Array.isArray(data?.products) ? data.products : [];
    }
  } catch (err) {
    console.warn('Gagal memuat data toko BRKH Denim:', err);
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

  // Catalog filters & search
  document.getElementById('shop-category-filters')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-shop-filter]');
    if (!btn) return;
    activeCategory = btn.dataset.shopFilter || 'all';
    document.querySelectorAll('#shop-category-filters [data-shop-filter]').forEach((el) => {
      const isAct = el === btn;
      el.classList.toggle('is-active', isAct);
      el.setAttribute('aria-pressed', String(isAct));
    });
    renderCatalogGrid();
  });

  document.getElementById('shop-search-input')?.addEventListener('input', (e) => {
    searchQuery = e.target.value || '';
    renderCatalogGrid();
  });

  // Product detail interactions (delegated)
  document.getElementById('shop-product-detail-body')?.addEventListener('click', (e) => {
    const thumbBtn = e.target.closest('[data-detail-thumb]');
    if (thumbBtn) {
      activeImageIdx = Number(thumbBtn.dataset.detailThumb) || 0;
      const imgs = Array.isArray(activeProduct?.images) ? activeProduct.images.filter(Boolean) : [];
      const mainImgEl = document.getElementById('detail-main-photo');
      if (mainImgEl && imgs[activeImageIdx]) mainImgEl.src = imgs[activeImageIdx];
      document.querySelectorAll('[data-detail-thumb]').forEach((b) => {
        b.classList.toggle('is-active', Number(b.dataset.detailThumb) === activeImageIdx);
      });
      return;
    }

    if (e.target.closest('#detail-main-photo-btn')) {
      const imgs = Array.isArray(activeProduct?.images) ? activeProduct.images.filter(Boolean) : [];
      if (imgs[activeImageIdx]) openZoomLightbox(imgs[activeImageIdx]);
      return;
    }

    const sizeBtn = e.target.closest('[data-select-size]');
    if (sizeBtn && !sizeBtn.disabled) {
      selectedSize = sizeBtn.dataset.selectSize || '';
      document.querySelectorAll('[data-select-size]').forEach((b) => {
        const active = b === sizeBtn;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', String(active));
      });
      return;
    }

    if (e.target.closest('#detail-qty-minus')) {
      selectedQty = Math.max(1, selectedQty - 1);
      const qEl = document.getElementById('detail-qty-val');
      if (qEl) qEl.textContent = String(selectedQty);
      return;
    }

    if (e.target.closest('#detail-qty-plus')) {
      selectedQty = Math.min(20, selectedQty + 1);
      const qEl = document.getElementById('detail-qty-val');
      if (qEl) qEl.textContent = String(selectedQty);
      return;
    }

    if (e.target.closest('#detail-add-to-cart-btn')) {
      addActiveProductToCart();
    }
  });

  document.getElementById('shop-product-detail-body')?.addEventListener('change', (e) => {
    if (e.target?.id === 'detail-hemming-toggle') {
      document.getElementById('detail-hemming-input-wrap')?.classList.toggle('brkh-hidden', !e.target.checked);
    }
  });

  // Cart drawer interactions
  document.getElementById('shop-cart-open-btn')?.addEventListener('click', openCartDrawer);
  document.getElementById('shop-cart-close-btn')?.addEventListener('click', closeCartDrawer);
  document.getElementById('shop-cart-backdrop')?.addEventListener('click', closeCartDrawer);
  document.getElementById('shop-cart-items')?.addEventListener('click', (e) => {
    const decBtn = e.target.closest('[data-cart-dec]');
    if (decBtn) {
      const idx = Number(decBtn.dataset.cartDec);
      if (cartItems[idx]) {
        if (cartItems[idx].qty <= 1) cartItems.splice(idx, 1);
        else cartItems[idx].qty -= 1;
        saveCartToStorage();
        renderCartDrawer();
      }
      return;
    }
    const incBtn = e.target.closest('[data-cart-inc]');
    if (incBtn) {
      const idx = Number(incBtn.dataset.cartInc);
      if (cartItems[idx]) {
        cartItems[idx].qty = Math.min(20, cartItems[idx].qty + 1);
        saveCartToStorage();
        renderCartDrawer();
      }
      return;
    }
    const remBtn = e.target.closest('[data-cart-remove]');
    if (remBtn) {
      const idx = Number(remBtn.dataset.cartRemove);
      if (Number.isInteger(idx) && cartItems[idx]) {
        cartItems.splice(idx, 1);
        saveCartToStorage();
        renderCartDrawer();
      }
    }
  });

  // Checkout modal
  document.getElementById('shop-checkout-open-btn')?.addEventListener('click', openCheckoutModal);
  document.getElementById('shop-checkout-close-btn')?.addEventListener('click', closeCheckoutModal);
  document.getElementById('shop-checkout-modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'shop-checkout-modal') closeCheckoutModal();
  });
  document.querySelectorAll('input[name="checkout-delivery"]').forEach((r) => {
    r.addEventListener('change', syncDeliveryFieldVisibility);
  });
  document.getElementById('shop-checkout-form')?.addEventListener('submit', handleCheckoutSubmit);

  document.getElementById('shop-checkout-success')?.addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('[data-copy-account]');
    if (copyBtn) {
      const acc = copyBtn.dataset.copyAccount || '';
      if (!acc) return;
      try {
        await navigator.clipboard.writeText(acc);
        const orig = copyBtn.textContent;
        copyBtn.textContent = t('common.copied');
        setTimeout(() => {
          copyBtn.textContent = orig;
        }, 1600);
      } catch (_) {}
      return;
    }
    const zoomBtn = e.target.closest('[data-zoom-img]');
    if (zoomBtn) {
      openZoomLightbox(zoomBtn.dataset.zoomImg);
    }
  });

  // Lightbox
  document.getElementById('shop-lightbox-close')?.addEventListener('click', closeZoomLightbox);
  document.getElementById('shop-lightbox')?.addEventListener('click', (e) => {
    if (e.target.id === 'shop-lightbox') closeZoomLightbox();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeZoomLightbox();
      closeCheckoutModal();
      closeCartDrawer();
      closeMobileDrawer();
    }
  });
}

document.addEventListener('DOMContentLoaded', () => {
  setLocale(detectPreferredLocale(LOCALE_STORAGE_KEY), { persist: false });
  normalizeLocalLinks();
  bindEvents();
  syncAllTextAndRenders();
  loadShopData();
});
