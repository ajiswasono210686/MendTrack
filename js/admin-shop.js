// Admin Online Shop module: Product catalog CRUD, Shop Orders management + Cashbook posting, and QRIS/Bank settings.
import { supabase } from './supabase-client.js';
import {
  compressImage,
  escapeHTML,
  formatCurrency,
  formatDate,
  buildWhatsAppLink,
} from './utils.js';
import { t } from './i18n.js';
import { sanitizeShopBankAccounts } from './store-settings.js';

const WORKSHOP_MEDIA_BUCKET = 'workshop-media';
const MAX_PRODUCT_PHOTOS = 6;
const MAX_BANK_ACCOUNTS = 5;
const PRODUCT_CATEGORIES = ['raw_denim', 'reworked', 'custom', 'jacket', 'accessories'];
const STOCK_STATUSES = ['ready', 'preorder', 'sold_out'];

export function createAdminShopController({
  getActiveTenantId,
  getActiveUserId,
  getWorkshopSettings,
  isAdminOrOwnerRole,
  isOwnerRole,
  rememberTrigger,
  restoreTriggerFocus,
  onCashUpdated,
}) {
  let productsCache = [];
  let ordersCache = [];
  let productCatFilter = 'all';
  let productStockFilter = 'all';
  let orderStatusFilter = 'all';

  let editingProductId = null;
  let pendingProductPhotos = [];
  let isUploadingProductMedia = false;

  let shippingModalOrderId = null;

  let pendingQrisUrl = '';
  let pendingBankAccounts = [];
  let isUploadingQris = false;

  function slugify(raw) {
    const base = String(raw || '')
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 72);
    return base || `produk-${Date.now().toString(36)}`;
  }

  async function uploadShopMedia(file, folder, maxWidth = 1400, quality = 0.84) {
    const tenantId = getActiveTenantId();
    if (!tenantId) throw new Error(t('common.noActiveTenant'));
    const blob = await compressImage(file, maxWidth, quality);
    const rand = Math.random().toString(36).slice(2, 8);
    const filePath = `${tenantId}/${folder}/${Date.now()}-${rand}.jpg`;
    const { error } = await supabase.storage
      .from(WORKSHOP_MEDIA_BUCKET)
      .upload(filePath, blob, {
        contentType: 'image/jpeg',
        cacheControl: '31536000',
        upsert: false,
      });
    if (error) throw error;
    const { data } = supabase.storage.from(WORKSHOP_MEDIA_BUCKET).getPublicUrl(filePath);
    if (!data?.publicUrl) throw new Error(t('cms.uploadUrlFailed'));
    return data.publicUrl;
  }

  // ==================== SHOP PAYMENT SETTINGS (IN STORE SETTINGS) ====================

  function renderQrisPreview(url) {
    const wrap = document.getElementById('store-shop-qris-preview');
    const removeBtn = document.getElementById('remove-shop-qris-btn');
    if (!wrap) return;
    if (url) {
      wrap.innerHTML = `<img src="${escapeHTML(url)}" alt="QRIS Workshop" style="width:100%; height:100%; object-fit:contain; background:#ffffff; padding:6px;" />`;
      removeBtn?.classList.remove('hidden');
    } else {
      wrap.innerHTML = `<div class="flex flex-col items-center justify-center gap-1 text-center p-3">
        <i data-lucide="qr-code" class="w-6 h-6 mt-muted" aria-hidden="true"></i>
        <span class="text-xs mt-muted">${escapeHTML(t('shopAdmin.qrisEmpty'))}</span>
      </div>`;
      removeBtn?.classList.add('hidden');
    }
    if (window.lucide) window.lucide.createIcons();
  }

  function renderBankAccountsEditor() {
    const listEl = document.getElementById('store-shop-banks-list');
    const addBtn = document.getElementById('add-shop-bank-btn');
    if (!listEl) return;
    if (addBtn) addBtn.disabled = pendingBankAccounts.length >= MAX_BANK_ACCOUNTS;

    if (!pendingBankAccounts.length) {
      listEl.innerHTML = `<p class="text-xs mt-muted">${escapeHTML(t('shopAdmin.banksEmpty'))}</p>`;
      return;
    }

    listEl.innerHTML = pendingBankAccounts
      .map(
        (b, idx) => `
      <div class="mt-card-muted p-3 space-y-2">
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-bold mt-text">Rekening #${idx + 1}</span>
          <button type="button" data-remove-bank="${idx}" class="mt-btn mt-btn-danger-ghost text-xs">${escapeHTML(t('common.delete'))}</button>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <input type="text" maxlength="50" data-bank-field="bank_name" data-bank-idx="${idx}" value="${escapeHTML(b.bank_name || '')}" placeholder="Bank (BCA / BRI / Mandiri)" class="mt-input text-xs" />
          <input type="text" maxlength="40" data-bank-field="account_number" data-bank-idx="${idx}" value="${escapeHTML(b.account_number || '')}" placeholder="Nomor Rekening" class="mt-input font-mono-code text-xs" />
          <input type="text" maxlength="80" data-bank-field="account_holder" data-bank-idx="${idx}" value="${escapeHTML(b.account_holder || '')}" placeholder="Atas Nama" class="mt-input text-xs" />
        </div>
      </div>`
      )
      .join('');
  }

  function hydrateShopPaymentSettings(settings) {
    pendingQrisUrl = settings.SHOP_QRIS_IMAGE_URL || '';
    pendingBankAccounts = sanitizeShopBankAccounts(settings.SHOP_BANK_ACCOUNTS);
    const fileInput = document.getElementById('store-shop-qris-input');
    if (fileInput) fileInput.value = '';
    const statusEl = document.getElementById('store-shop-qris-status');
    if (statusEl) statusEl.textContent = '';
    const noteEl = document.getElementById('store-shop-payment-note-input');
    if (noteEl) noteEl.value = settings.SHOP_PAYMENT_NOTE || '';
    renderQrisPreview(pendingQrisUrl);
    renderBankAccountsEditor();
  }

  function collectShopPaymentSettingsValues() {
    if (isUploadingQris) {
      throw new Error(t('cms.waitUpload'));
    }
    return {
      SHOP_QRIS_IMAGE_URL: pendingQrisUrl || '',
      SHOP_BANK_ACCOUNTS: sanitizeShopBankAccounts(pendingBankAccounts),
      SHOP_PAYMENT_NOTE: String(document.getElementById('store-shop-payment-note-input')?.value || '').trim(),
    };
  }

  // ==================== SHOP PRODUCTS CMS ====================

  async function loadShopProductsPage() {
    if (!isAdminOrOwnerRole()) return;
    const tenantId = getActiveTenantId();
    const listEl = document.getElementById('cms-shop-products-list');
    if (!tenantId || !listEl) return;

    listEl.innerHTML = `<p class="text-xs mt-muted py-6 text-center col-span-full">${escapeHTML(t('common.loading'))}</p>`;
    try {
      const { data, error } = await supabase
        .from('shop_products')
        .select('id,slug,name,category,stock_status,price,description,specs,sizes,allow_hemming,size_chart,images,external_links,is_visible,is_featured,sort_order,created_at,updated_at')
        .eq('tenant_id', tenantId)
        .order('is_featured', { ascending: false })
        .order('sort_order', { ascending: true })
        .order('created_at', { ascending: false });
      if (error) throw error;
      productsCache = Array.isArray(data) ? data : [];
      renderProductsList();
    } catch (err) {
      listEl.innerHTML = `<div class="mt-notice-error p-3 text-xs col-span-full">${escapeHTML(t('shopAdmin.productLoadFailed', { message: err.message || '' }))}</div>`;
    }
  }

  function renderProductsList() {
    const listEl = document.getElementById('cms-shop-products-list');
    const countEl = document.getElementById('cms-shop-products-count');
    if (!listEl) return;

    const filtered = productsCache.filter((p) => {
      if (productCatFilter !== 'all' && p.category !== productCatFilter) return false;
      if (productStockFilter !== 'all' && p.stock_status !== productStockFilter) return false;
      return true;
    });

    if (countEl) {
      countEl.textContent = t('shopAdmin.productsCount', { count: filtered.length });
    }

    if (!filtered.length) {
      listEl.innerHTML = `<div class="mt-card p-8 text-center space-y-2 col-span-full">
        <p class="text-sm font-semibold mt-text">${escapeHTML(t('shopAdmin.productsEmptyTitle'))}</p>
        <p class="text-xs mt-muted">${escapeHTML(t('shopAdmin.productsEmptyDesc'))}</p>
      </div>`;
      return;
    }

    listEl.innerHTML = filtered
      .map((prod) => {
        const imgs = Array.isArray(prod.images) ? prod.images.filter(Boolean) : [];
        const cover = imgs[0] || '';
        const stockBadgeCls =
          prod.stock_status === 'ready'
            ? 'mt-badge mt-badge-paid'
            : prod.stock_status === 'preorder'
              ? 'mt-badge mt-badge-warranty'
              : 'mt-badge mt-badge-queued';
        const hiddenBadge = !prod.is_visible
          ? `<span class="mt-badge mt-badge-queued">${escapeHTML(t('cms.statusHidden'))}</span>`
          : '';
        const publicUrl = `/shop/${encodeURIComponent(prod.slug)}`;
        return `
        <article class="mt-card overflow-hidden flex flex-col">
          <div class="mt-cms-gallery-media mt-card-muted">
            ${
              cover
                ? `<img src="${escapeHTML(cover)}" alt="${escapeHTML(prod.name)}" loading="lazy" />`
                : `<i data-lucide="shopping-bag" class="w-8 h-8 mt-muted" aria-hidden="true"></i>`
            }
            <span class="mt-cms-photo-pill">${imgs.length} ${escapeHTML(t('cms.photosUnit'))}</span>
          </div>
          <div class="p-3.5 flex-1 flex flex-col justify-between gap-3">
            <div class="space-y-1.5">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="${stockBadgeCls}">${escapeHTML(t(`shop.stock.${prod.stock_status}`))}</span>
                ${prod.is_featured ? `<span class="mt-badge mt-badge-ready">Unggulan</span>` : ''}
                ${hiddenBadge}
              </div>
              <p class="text-xs font-mono-code mt-muted uppercase">${escapeHTML(t(`shop.cat.${prod.category}`))}</p>
              <h3 class="text-sm font-bold mt-text">${escapeHTML(prod.name)}</h3>
              <p class="font-mono-code text-sm font-extrabold mt-text">${escapeHTML(formatCurrency(prod.price || 0))}</p>
            </div>
            <div class="flex items-center justify-end gap-2 pt-2 mt-seam-t">
              ${
                prod.is_visible
                  ? `<a href="${publicUrl}" target="_blank" rel="noopener noreferrer" class="mt-btn mt-btn-secondary text-xs">
                      <i data-lucide="external-link" class="w-3.5 h-3.5" aria-hidden="true"></i>
                      <span>${escapeHTML(t('cms.viewBtn'))}</span>
                    </a>`
                  : ''
              }
              <button type="button" data-edit-shop-product="${prod.id}" class="mt-btn mt-btn-secondary text-xs">${escapeHTML(t('common.edit'))}</button>
              <button type="button" data-delete-shop-product="${prod.id}" class="mt-btn mt-btn-danger-ghost text-xs">${escapeHTML(t('common.delete'))}</button>
            </div>
          </div>
        </article>`;
      })
      .join('');

    if (window.lucide) window.lucide.createIcons();
  }

  function renderProductPhotosPreview() {
    const grid = document.getElementById('shop-product-photos-grid');
    const countEl = document.getElementById('shop-product-photos-count');
    if (countEl) countEl.textContent = `${pendingProductPhotos.length}/${MAX_PRODUCT_PHOTOS}`;
    if (!grid) return;
    if (!pendingProductPhotos.length) {
      grid.innerHTML = `<p class="text-xs mt-muted col-span-full">${escapeHTML(t('cms.galleryPhotosEmpty'))}</p>`;
      return;
    }
    grid.innerHTML = pendingProductPhotos
      .map(
        (url, idx) => `
      <div class="mt-cms-thumb-square mt-card-muted">
        <img src="${escapeHTML(url)}" alt="" />
        ${idx === 0 ? `<span class="mt-cms-cover-tag">${escapeHTML(t('cms.coverTag'))}</span>` : ''}
        <button type="button" data-remove-prod-photo="${idx}" aria-label="${escapeHTML(t('common.delete'))}" class="mt-cms-thumb-remove">&times;</button>
        ${
          idx > 0
            ? `<button type="button" data-move-prod-left="${idx}" title="${escapeHTML(t('cms.moveLeft'))}" aria-label="${escapeHTML(t('cms.moveLeft'))}" class="mt-cms-thumb-move">&larr;</button>`
            : ''
        }
      </div>`
      )
      .join('');
  }

  function openProductEditorModal(prod = null) {
    const modal = document.getElementById('shop-product-editor-modal');
    if (!modal) return;
    rememberTrigger?.();
    editingProductId = prod ? prod.id : null;
    pendingProductPhotos = Array.isArray(prod?.images) ? [...prod.images] : [];

    const heading = document.getElementById('shop-product-modal-title');
    if (heading) {
      heading.textContent = prod ? t('shopAdmin.editProductTitle') : t('shopAdmin.newProductTitle');
    }

    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.value = val ?? '';
    };
    const specs = prod?.specs && typeof prod.specs === 'object' ? prod.specs : {};
    const ext = prod?.external_links && typeof prod.external_links === 'object' ? prod.external_links : {};
    const sizesStr = Array.isArray(prod?.sizes) ? prod.sizes.join(', ') : '';

    setVal('shop-prod-name-input', prod?.name || '');
    setVal('shop-prod-slug-input', prod?.slug || '');
    const slugEl = document.getElementById('shop-prod-slug-input');
    if (slugEl) slugEl.dataset.touched = prod ? '1' : '';
    setVal('shop-prod-category-input', PRODUCT_CATEGORIES.includes(prod?.category) ? prod.category : 'raw_denim');
    setVal('shop-prod-stock-input', STOCK_STATUSES.includes(prod?.stock_status) ? prod.stock_status : 'ready');
    setVal('shop-prod-price-input', prod?.price ?? '');
    setVal('shop-prod-sizes-input', sizesStr);
    setVal('shop-prod-oz-input', specs.fabric_oz || '');
    setVal('shop-prod-material-input', specs.material || '');
    setVal('shop-prod-fit-input', specs.fit || '');
    setVal('shop-prod-desc-input', prod?.description || '');
    setVal('shop-prod-sizechart-input', prod?.size_chart || '');
    setVal('shop-prod-shopee-input', ext.shopee || '');
    setVal('shop-prod-tokopedia-input', ext.tokopedia || '');

    const hemEl = document.getElementById('shop-prod-hemming-input');
    if (hemEl) hemEl.checked = prod ? Boolean(prod.allow_hemming) : true;
    const featEl = document.getElementById('shop-prod-featured-input');
    if (featEl) featEl.checked = Boolean(prod?.is_featured);
    const visEl = document.getElementById('shop-prod-visible-input');
    if (visEl) visEl.checked = prod ? Boolean(prod.is_visible) : true;

    const fileEl = document.getElementById('shop-prod-photos-input');
    if (fileEl) fileEl.value = '';
    const errEl = document.getElementById('shop-product-editor-error');
    if (errEl) {
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }

    renderProductPhotosPreview();
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    if (window.lucide) window.lucide.createIcons();
    document.getElementById('shop-prod-name-input')?.focus();
  }

  function closeProductEditorModal() {
    const modal = document.getElementById('shop-product-editor-modal');
    if (!modal || modal.classList.contains('hidden')) return;
    modal.classList.add('hidden');
    modal.classList.remove('flex');
    editingProductId = null;
    restoreTriggerFocus?.();
  }

  async function saveProduct(event) {
    event.preventDefault();
    const errEl = document.getElementById('shop-product-editor-error');
    const saveBtn = document.getElementById('shop-prod-save-btn');
    const showErr = (msg) => {
      if (!errEl) return alert(msg);
      errEl.textContent = msg;
      errEl.classList.remove('hidden');
    };
    errEl?.classList.add('hidden');

    if (isUploadingProductMedia) {
      showErr(t('cms.waitUpload'));
      return;
    }

    const tenantId = getActiveTenantId();
    if (!tenantId) {
      showErr(t('common.noActiveTenant'));
      return;
    }

    const name = String(document.getElementById('shop-prod-name-input')?.value || '').trim();
    const rawSlug = String(document.getElementById('shop-prod-slug-input')?.value || '').trim();
    const slug = slugify(rawSlug || name);
    const category = document.getElementById('shop-prod-category-input')?.value || 'raw_denim';
    const stockStatus = document.getElementById('shop-prod-stock-input')?.value || 'ready';
    const price = Number(document.getElementById('shop-prod-price-input')?.value);
    const sizes = String(document.getElementById('shop-prod-sizes-input')?.value || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 16);

    if (!name) return showErr(t('shopAdmin.productNameRequired'));
    if (Number.isNaN(price) || price < 0) return showErr(t('shopAdmin.productPriceInvalid'));
    if (!pendingProductPhotos.length) return showErr(t('shopAdmin.productPhotoRequired'));

    const specs = {};
    const oz = String(document.getElementById('shop-prod-oz-input')?.value || '').trim();
    const mat = String(document.getElementById('shop-prod-material-input')?.value || '').trim();
    const fit = String(document.getElementById('shop-prod-fit-input')?.value || '').trim();
    if (oz) specs.fabric_oz = oz;
    if (mat) specs.material = mat;
    if (fit) specs.fit = fit;

    const extLinks = {};
    const shopee = String(document.getElementById('shop-prod-shopee-input')?.value || '').trim();
    const tokped = String(document.getElementById('shop-prod-tokopedia-input')?.value || '').trim();
    if (/^https?:\/\//i.test(shopee)) extLinks.shopee = shopee;
    if (/^https?:\/\//i.test(tokped)) extLinks.tokopedia = tokped;

    const payload = {
      tenant_id: tenantId,
      name,
      slug,
      category: PRODUCT_CATEGORIES.includes(category) ? category : 'raw_denim',
      stock_status: STOCK_STATUSES.includes(stockStatus) ? stockStatus : 'ready',
      price,
      description: String(document.getElementById('shop-prod-desc-input')?.value || '').trim(),
      specs,
      sizes,
      allow_hemming: Boolean(document.getElementById('shop-prod-hemming-input')?.checked),
      size_chart: String(document.getElementById('shop-prod-sizechart-input')?.value || '').trim(),
      images: pendingProductPhotos.slice(0, MAX_PRODUCT_PHOTOS),
      external_links: extLinks,
      is_featured: Boolean(document.getElementById('shop-prod-featured-input')?.checked),
      is_visible: Boolean(document.getElementById('shop-prod-visible-input')?.checked),
      updated_at: new Date().toISOString(),
    };

    if (saveBtn) saveBtn.disabled = true;
    try {
      let error = null;
      if (editingProductId) {
        ({ error } = await supabase
          .from('shop_products')
          .update(payload)
          .eq('id', editingProductId)
          .eq('tenant_id', tenantId));
      } else {
        payload.created_by = getActiveUserId?.() || null;
        ({ error } = await supabase.from('shop_products').insert(payload));
      }
      if (error) {
        if (error.code === '23505') throw new Error(t('shopAdmin.productSlugDuplicate'));
        throw error;
      }
      closeProductEditorModal();
      await loadShopProductsPage();
    } catch (err) {
      showErr(err.message || t('common.genericError'));
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  async function deleteProduct(prodId) {
    const prod = productsCache.find((p) => p.id === prodId);
    if (!prod) return;
    if (!window.confirm(t('shopAdmin.productDeleteConfirm', { name: prod.name }))) return;
    const tenantId = getActiveTenantId();
    try {
      const { error } = await supabase
        .from('shop_products')
        .delete()
        .eq('id', prodId)
        .eq('tenant_id', tenantId);
      if (error) throw error;
      await loadShopProductsPage();
    } catch (err) {
      alert(err.message || t('common.genericError'));
    }
  }

  // ==================== SHOP ORDERS MANAGEMENT ====================

  function updatePendingOrdersBadge() {
    const badge = document.getElementById('sidebar-shop-orders-badge');
    if (!badge) return;
    const pendingCount = ordersCache.filter(
      (o) => o.status === 'pending_payment' || o.status === 'processing'
    ).length;
    if (pendingCount > 0) {
      badge.textContent = String(pendingCount);
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }
  }

  async function refreshPendingOrdersBadgeQuiet() {
    if (!isAdminOrOwnerRole()) return;
    const tenantId = getActiveTenantId();
    if (!tenantId) return;
    try {
      const { count, error } = await supabase
        .from('shop_orders')
        .select('id', { count: 'exact', head: true })
        .eq('tenant_id', tenantId)
        .in('status', ['pending_payment', 'processing']);
      if (error) return;
      const badge = document.getElementById('sidebar-shop-orders-badge');
      if (!badge) return;
      if ((count || 0) > 0) {
        badge.textContent = String(count);
        badge.classList.remove('hidden');
      } else {
        badge.classList.add('hidden');
      }
    } catch (_) {}
  }

  async function loadShopOrdersPage() {
    if (!isAdminOrOwnerRole()) return;
    const tenantId = getActiveTenantId();
    const listEl = document.getElementById('cms-shop-orders-list');
    if (!tenantId || !listEl) return;

    listEl.innerHTML = `<p class="text-xs mt-muted py-6 text-center">${escapeHTML(t('common.loading'))}</p>`;
    try {
      const { data, error } = await supabase
        .from('shop_orders')
        .select('*')
        .eq('tenant_id', tenantId)
        .order('created_at', { ascending: false })
        .limit(100);
      if (error) throw error;
      ordersCache = Array.isArray(data) ? data : [];
      updatePendingOrdersBadge();
      renderShopOrdersList();
    } catch (err) {
      listEl.innerHTML = `<div class="mt-notice-error p-3 text-xs">${escapeHTML(t('shopAdmin.ordersLoadFailed', { message: err.message || '' }))}</div>`;
    }
  }

  function buildAdminOrderWaLink(order, customBody = '') {
    const ws = getWorkshopSettings?.() || {};
    const storeName = ws.NAME || 'BRKH Denim';
    const shippingLine =
      order.delivery_method === 'shipping' && Number(order.shipping_cost || 0) > 0
        ? `\nOngkir: ${formatCurrency(order.shipping_cost)}\nTotal Bayar: *${formatCurrency(order.total_amount)}*`
        : `\nTotal: *${formatCurrency(order.total_amount)}*`;
    const body =
      customBody ||
      `Halo Kak *${order.customer_name}*, terima kasih sudah memesan di *${storeName}* (Kode: *${order.order_code}*).${shippingLine}`;
    return buildWhatsAppLink(order.customer_phone, body);
  }

  function renderShopOrdersList() {
    const listEl = document.getElementById('cms-shop-orders-list');
    const countEl = document.getElementById('cms-shop-orders-count');
    if (!listEl) return;

    const filtered = ordersCache.filter((o) => {
      if (orderStatusFilter === 'all') return true;
      return o.status === orderStatusFilter;
    });

    if (countEl) {
      countEl.textContent = t('shopAdmin.ordersCount', { count: filtered.length });
    }

    if (!filtered.length) {
      listEl.innerHTML = `<div class="mt-card p-8 text-center space-y-2">
        <p class="text-sm font-semibold mt-text">${escapeHTML(t('shopAdmin.ordersEmptyTitle'))}</p>
        <p class="text-xs mt-muted">${escapeHTML(t('shopAdmin.ordersEmptyDesc'))}</p>
      </div>`;
      return;
    }

    const canDelete = isOwnerRole?.() === true;
    listEl.innerHTML = filtered
      .map((order) => {
        const items = Array.isArray(order.items) ? order.items : [];
        const isPaid = order.payment_status === 'paid';
        const isCancelled = order.status === 'cancelled';
        const isCompleted = order.status === 'completed';
        const statusCls =
          order.status === 'completed' || order.status === 'shipped'
            ? 'mt-badge mt-badge-paid'
            : order.status === 'processing'
              ? 'mt-badge mt-badge-ready'
              : order.status === 'cancelled'
                ? 'mt-badge mt-badge-overdue'
                : 'mt-badge mt-badge-queued';
        const payBadge = isPaid
          ? `<span class="mt-badge mt-badge-paid">${escapeHTML(t('shopAdmin.paidBadge'))}</span>`
          : `<span class="mt-badge mt-badge-warranty">${escapeHTML(t('shopAdmin.unpaidBadge'))}</span>`;
        const deliveryLabel =
          order.delivery_method === 'pickup' ? t('shop.deliveryPickup') : t('shop.deliveryShipping');
        const payMethodLabel = order.payment_method === 'transfer' ? 'Transfer Bank' : 'QRIS';

        const itemsHtml = items
          .map(
            (it) => `
          <div class="flex items-start justify-between gap-2 text-xs py-1.5 border-b last:border-0" style="border-color:var(--mt-border);">
            <div class="min-w-0">
              <strong class="mt-text">${escapeHTML(it.name || '-')}</strong>
              ${it.size ? `<span class="font-mono-code mt-muted"> (${escapeHTML(it.size)})</span>` : ''}
              <span class="mt-muted"> &times; ${Number(it.qty || 1)}</span>
              ${it.inseam_note ? `<p class="mt-accent text-xs mt-0.5">Hemming: ${escapeHTML(it.inseam_note)}</p>` : ''}
            </div>
            <span class="font-mono-code font-semibold mt-text shrink-0">${escapeHTML(formatCurrency(it.line_total || 0))}</span>
          </div>`
          )
          .join('');

        return `
        <article class="mt-card p-4 sm:p-5 space-y-3.5">
          <div class="flex flex-col sm:flex-row sm:items-start justify-between gap-2.5">
            <div class="min-w-0">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="font-mono-code font-bold text-sm sm:text-base mt-text">${escapeHTML(order.order_code)}</span>
                <span class="${statusCls}">${escapeHTML(t(`shopAdmin.status.${order.status}`))}</span>
                ${payBadge}
              </div>
              <div class="mt-1.5 mt-customer-row text-xs sm:text-sm mt-muted">
                <span class="mt-customer-name">${escapeHTML(order.customer_name)}</span>
                <span aria-hidden="true">·</span>
                <a href="${escapeHTML(buildAdminOrderWaLink(order))}" target="_blank" rel="noopener noreferrer" class="mt-success-text hover:underline font-mono-code text-xs">
                  +${escapeHTML(order.customer_phone)}
                </a>
              </div>
              <p class="text-xs mt-muted mt-1">
                ${escapeHTML(formatDate(order.created_at, true))} · ${escapeHTML(deliveryLabel)} · ${escapeHTML(payMethodLabel)}
              </p>
            </div>
            <div class="sm:text-right shrink-0">
              <p class="font-mono-code font-bold text-base mt-text">${escapeHTML(formatCurrency(order.total_amount || 0))}</p>
              <p class="text-xs mt-muted font-mono-code">Subtotal ${escapeHTML(formatCurrency(order.subtotal || 0))}${Number(order.shipping_cost || 0) > 0 ? ` + Ongkir ${escapeHTML(formatCurrency(order.shipping_cost))}` : ''}</p>
            </div>
          </div>

          ${
            order.delivery_method === 'shipping' && order.shipping_address
              ? `<div class="mt-card-muted p-2.5 text-xs mt-text"><strong>Alamat:</strong> ${escapeHTML(order.shipping_address)}</div>`
              : ''
          }
          ${
            order.customer_notes
              ? `<p class="text-xs mt-muted"><strong>Catatan pembeli:</strong> ${escapeHTML(order.customer_notes)}</p>`
              : ''
          }
          ${
            order.outbound_tracking
              ? `<p class="text-xs font-mono-code mt-text"><strong>Resi kirim:</strong> ${escapeHTML([order.outbound_courier, order.outbound_tracking].filter(Boolean).join(' - '))}</p>`
              : ''
          }

          <div class="mt-card-muted p-3">${itemsHtml}</div>

          ${
            !isPaid && !isCancelled && order.delivery_method === 'shipping'
              ? `<div class="flex flex-wrap items-center gap-2 pt-1">
                  <label class="text-xs font-semibold mt-muted" for="ship-fee-${order.id}">${escapeHTML(t('shopAdmin.shippingCostLabel'))}</label>
                  <input id="ship-fee-${order.id}" type="number" min="0" step="1000" value="${Number(order.shipping_cost || 0)}" class="mt-input font-mono-code text-xs" style="width:130px; min-height:38px;" />
                  <button type="button" data-save-shop-shipping="${order.id}" class="mt-btn mt-btn-secondary text-xs">${escapeHTML(t('shopAdmin.saveShippingBtn'))}</button>
                </div>`
              : ''
          }

          <div class="flex flex-wrap items-center justify-between gap-2 pt-2 mt-seam-t">
            <div class="flex flex-wrap items-center gap-2">
              ${
                !isPaid && !isCancelled
                  ? `<button type="button" data-shop-mark-paid="${order.id}" class="mt-btn mt-btn-primary text-xs">
                      <i data-lucide="check-circle-2" class="w-4 h-4" aria-hidden="true"></i>
                      <span>${escapeHTML(t('shopAdmin.markPaidBtn'))}</span>
                    </button>`
                  : ''
              }
              ${
                isPaid && !isCompleted && !isCancelled && order.delivery_method === 'shipping' && order.status !== 'shipped'
                  ? `<button type="button" data-shop-open-ship="${order.id}" class="mt-btn mt-btn-primary text-xs">
                      <i data-lucide="truck" class="w-4 h-4" aria-hidden="true"></i>
                      <span>${escapeHTML(t('shopAdmin.shipBtn'))}</span>
                    </button>`
                  : ''
              }
              ${
                isPaid && !isCompleted && !isCancelled
                  ? `<button type="button" data-shop-complete="${order.id}" class="mt-btn mt-btn-secondary text-xs">
                      <i data-lucide="check" class="w-4 h-4" aria-hidden="true"></i>
                      <span>${escapeHTML(t('shopAdmin.completeBtn'))}</span>
                    </button>`
                  : ''
              }
              <a href="${escapeHTML(buildAdminOrderWaLink(order))}" target="_blank" rel="noopener noreferrer" class="mt-btn mt-btn-secondary text-xs">
                <i data-lucide="message-circle" class="w-4 h-4" aria-hidden="true"></i>
                <span>WhatsApp</span>
              </a>
            </div>
            <div class="flex items-center gap-1.5">
              ${
                !isCancelled && !isCompleted && !isPaid
                  ? `<button type="button" data-shop-cancel="${order.id}" class="mt-btn mt-btn-danger-ghost text-xs">${escapeHTML(t('shopAdmin.cancelBtn'))}</button>`
                  : ''
              }
              ${
                canDelete
                  ? `<button type="button" data-shop-delete="${order.id}" aria-label="${escapeHTML(t('common.delete'))}" title="${escapeHTML(t('common.delete'))}" class="mt-btn-icon mt-btn-danger-ghost">
                      <i data-lucide="trash-2" class="w-4 h-4" aria-hidden="true"></i>
                    </button>`
                  : ''
              }
            </div>
          </div>
        </article>`;
      })
      .join('');

    if (window.lucide) window.lucide.createIcons();
  }

  function openShipModal(order) {
    const modal = document.getElementById('shop-order-ship-modal');
    if (!modal || !order) return;
    rememberTrigger?.();
    shippingModalOrderId = order.id;
    const sub = document.getElementById('shop-ship-modal-subtitle');
    if (sub) sub.textContent = `${order.order_code} · ${order.customer_name}`;
    const courierEl = document.getElementById('shop-ship-courier-input');
    const trackEl = document.getElementById('shop-ship-tracking-input');
    if (courierEl) courierEl.value = order.outbound_courier || '';
    if (trackEl) trackEl.value = order.outbound_tracking || '';
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    courierEl?.focus();
  }

  function closeShipModal() {
    const modal = document.getElementById('shop-order-ship-modal');
    if (!modal || modal.classList.contains('hidden')) return;
    modal.classList.add('hidden');
    modal.classList.remove('flex');
    shippingModalOrderId = null;
    restoreTriggerFocus?.();
  }

  async function submitShipModal(event) {
    event.preventDefault();
    if (!shippingModalOrderId) return;
    const tenantId = getActiveTenantId();
    const courier = String(document.getElementById('shop-ship-courier-input')?.value || '').trim();
    const tracking = String(document.getElementById('shop-ship-tracking-input')?.value || '').trim();
    const btn = document.getElementById('shop-ship-submit-btn');
    if (btn) btn.disabled = true;
    try {
      const { error } = await supabase
        .from('shop_orders')
        .update({
          outbound_courier: courier || null,
          outbound_tracking: tracking || null,
          status: 'shipped',
          updated_at: new Date().toISOString(),
        })
        .eq('id', shippingModalOrderId)
        .eq('tenant_id', tenantId);
      if (error) throw error;
      const order = ordersCache.find((o) => o.id === shippingModalOrderId);
      closeShipModal();
      await loadShopOrdersPage();
      if (order) {
        const ws = getWorkshopSettings?.() || {};
        const reviewUrl = ws.GOOGLE_REVIEW_URL || ws.MAPS_URL || 'https://share.google/qkyIM2FzEHHHE0ifW';
        const waMsg = `Halo Kak *${order.customer_name}*, pesanan *${order.order_code}* dari *${ws.NAME || 'BRKH Denim'}* sudah kami *Kirim*.\n\nKurir: ${courier || '-'}\nNo. Resi: *${tracking || '-'}*\n\nJika puas dengan produk kami, boleh bantu beri ulasan singkat di Google ya Kak:\n${reviewUrl}\n\nTerima kasih telah berbelanja di ${ws.NAME || 'BRKH Denim'}.`;
        if (window.confirm('Resi tersimpan! Buka WhatsApp untuk kirim nomor resi ke pembeli?')) {
          window.open(buildWhatsAppLink(order.customer_phone, waMsg), '_blank', 'noopener,noreferrer');
        }
      }
    } catch (err) {
      alert(err.message || t('common.genericError'));
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // ==================== BIND EVENTS ====================

  function bindEvents() {
    // QRIS & Bank accounts in Store Settings
    document.getElementById('store-shop-qris-input')?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const statusEl = document.getElementById('store-shop-qris-status');
      isUploadingQris = true;
      if (statusEl) statusEl.textContent = t('cms.uploadingPhoto');
      try {
        const url = await uploadShopMedia(file, 'shop', 1000, 0.9);
        pendingQrisUrl = url;
        renderQrisPreview(url);
        if (statusEl) statusEl.textContent = t('cms.uploadDoneSaveHint');
      } catch (err) {
        if (statusEl) statusEl.textContent = '';
        alert(err.message || t('cms.uploadFailed'));
      } finally {
        isUploadingQris = false;
        e.target.value = '';
      }
    });

    document.getElementById('remove-shop-qris-btn')?.addEventListener('click', () => {
      pendingQrisUrl = '';
      renderQrisPreview('');
      const statusEl = document.getElementById('store-shop-qris-status');
      if (statusEl) statusEl.textContent = t('cms.bannerRemovedSaveHint');
    });

    document.getElementById('add-shop-bank-btn')?.addEventListener('click', () => {
      if (pendingBankAccounts.length >= MAX_BANK_ACCOUNTS) return;
      pendingBankAccounts.push({ bank_name: '', account_number: '', account_holder: '' });
      renderBankAccountsEditor();
    });

    document.getElementById('store-shop-banks-list')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-remove-bank]');
      if (!btn) return;
      const idx = Number(btn.dataset.removeBank);
      if (Number.isInteger(idx) && pendingBankAccounts[idx]) {
        pendingBankAccounts.splice(idx, 1);
        renderBankAccountsEditor();
      }
    });

    document.getElementById('store-shop-banks-list')?.addEventListener('input', (e) => {
      const field = e.target?.dataset?.bankField;
      const idx = Number(e.target?.dataset?.bankIdx);
      if (!field || !Number.isInteger(idx) || !pendingBankAccounts[idx]) return;
      pendingBankAccounts[idx][field] = e.target.value;
    });

    // Products page
    document.getElementById('cms-new-shop-product-btn')?.addEventListener('click', () => openProductEditorModal(null));
    document.getElementById('cms-shop-prod-cat-filter')?.addEventListener('change', (e) => {
      productCatFilter = e.target.value || 'all';
      renderProductsList();
    });
    document.getElementById('cms-shop-prod-stock-filter')?.addEventListener('change', (e) => {
      productStockFilter = e.target.value || 'all';
      renderProductsList();
    });
    document.getElementById('cms-shop-products-list')?.addEventListener('click', (e) => {
      const editBtn = e.target.closest('[data-edit-shop-product]');
      if (editBtn) {
        const prod = productsCache.find((p) => p.id === editBtn.dataset.editShopProduct);
        if (prod) openProductEditorModal(prod);
        return;
      }
      const delBtn = e.target.closest('[data-delete-shop-product]');
      if (delBtn) deleteProduct(delBtn.dataset.deleteShopProduct);
    });

    // Product editor modal
    document.getElementById('close-shop-product-modal-btn')?.addEventListener('click', closeProductEditorModal);
    document.getElementById('cancel-shop-product-modal-btn')?.addEventListener('click', closeProductEditorModal);
    document.getElementById('shop-product-editor-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'shop-product-editor-modal') closeProductEditorModal();
    });
    document.getElementById('shop-product-editor-form')?.addEventListener('submit', saveProduct);

    document.getElementById('shop-prod-name-input')?.addEventListener('input', (e) => {
      const slugEl = document.getElementById('shop-prod-slug-input');
      if (slugEl && !slugEl.dataset.touched) slugEl.value = slugify(e.target.value);
    });
    document.getElementById('shop-prod-slug-input')?.addEventListener('input', (e) => {
      e.target.dataset.touched = e.target.value.trim() ? '1' : '';
    });

    document.querySelectorAll('[data-size-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const inp = document.getElementById('shop-prod-sizes-input');
        if (inp) inp.value = btn.dataset.sizePreset || '';
      });
    });

    document.getElementById('shop-prod-photos-input')?.addEventListener('change', async (e) => {
      const files = Array.from(e.target.files || []);
      if (!files.length) return;
      const remaining = MAX_PRODUCT_PHOTOS - pendingProductPhotos.length;
      if (remaining <= 0) {
        alert(t('cms.maxPhotosReached', { max: MAX_PRODUCT_PHOTOS }));
        e.target.value = '';
        return;
      }
      const statusEl = document.getElementById('shop-prod-photos-status');
      isUploadingProductMedia = true;
      if (statusEl) statusEl.textContent = t('cms.uploadingPhoto');
      try {
        for (const file of files.slice(0, remaining)) {
          const url = await uploadShopMedia(file, 'shop', 1400, 0.84);
          pendingProductPhotos.push(url);
        }
        renderProductPhotosPreview();
        if (statusEl) statusEl.textContent = '';
      } catch (err) {
        if (statusEl) statusEl.textContent = '';
        alert(err.message || t('cms.uploadFailed'));
      } finally {
        isUploadingProductMedia = false;
        e.target.value = '';
      }
    });

    document.getElementById('shop-product-photos-grid')?.addEventListener('click', (e) => {
      const rem = e.target.closest('[data-remove-prod-photo]');
      if (rem) {
        const idx = Number(rem.dataset.removeProdPhoto);
        if (Number.isInteger(idx) && pendingProductPhotos[idx]) {
          pendingProductPhotos.splice(idx, 1);
          renderProductPhotosPreview();
        }
        return;
      }
      const mv = e.target.closest('[data-move-prod-left]');
      if (mv) {
        const idx = Number(mv.dataset.moveProdLeft);
        if (Number.isInteger(idx) && idx > 0 && pendingProductPhotos[idx]) {
          const tmp = pendingProductPhotos[idx - 1];
          pendingProductPhotos[idx - 1] = pendingProductPhotos[idx];
          pendingProductPhotos[idx] = tmp;
          renderProductPhotosPreview();
        }
      }
    });

    // Shop Orders page
    document.getElementById('cms-shop-orders-filter')?.addEventListener('change', (e) => {
      orderStatusFilter = e.target.value || 'all';
      renderShopOrdersList();
    });
    document.getElementById('cms-shop-orders-refresh-btn')?.addEventListener('click', loadShopOrdersPage);

    document.getElementById('cms-shop-orders-list')?.addEventListener('click', async (e) => {
      const tenantId = getActiveTenantId();
      if (!tenantId) return;

      const shipSaveBtn = e.target.closest('[data-save-shop-shipping]');
      if (shipSaveBtn) {
        const id = shipSaveBtn.dataset.saveShopShipping;
        const order = ordersCache.find((o) => o.id === id);
        const inp = document.getElementById(`ship-fee-${id}`);
        const fee = Math.max(0, Math.round(Number(inp?.value || 0)));
        if (!order) return;
        shipSaveBtn.disabled = true;
        try {
          const nextTotal = Math.max(0, Number(order.subtotal || 0) + fee);
          const { error } = await supabase
            .from('shop_orders')
            .update({ shipping_cost: fee, total_amount: nextTotal, updated_at: new Date().toISOString() })
            .eq('id', id)
            .eq('tenant_id', tenantId);
          if (error) throw error;
          await loadShopOrdersPage();
        } catch (err) {
          alert(err.message || t('common.genericError'));
          shipSaveBtn.disabled = false;
        }
        return;
      }

      const paidBtn = e.target.closest('[data-shop-mark-paid]');
      if (paidBtn) {
        const id = paidBtn.dataset.shopMarkPaid;
        const order = ordersCache.find((o) => o.id === id);
        if (!order) return;
        const feeInp = document.getElementById(`ship-fee-${id}`);
        const shipCost = feeInp ? Math.max(0, Math.round(Number(feeInp.value || 0))) : Number(order.shipping_cost || 0);
        const total = Math.max(0, Number(order.subtotal || 0) + shipCost);
        if (
          !window.confirm(
            t('shopAdmin.markPaidConfirm', {
              code: order.order_code,
              customer: order.customer_name,
              total: formatCurrency(total),
            })
          )
        ) {
          return;
        }
        paidBtn.disabled = true;
        try {
          const { error } = await supabase.rpc('mark_shop_order_paid', {
            p_tenant_id: tenantId,
            p_shop_order_id: id,
            p_shipping_cost: shipCost,
            p_payment_method: order.payment_method,
          });
          if (error) throw error;
          await loadShopOrdersPage();
          onCashUpdated?.();
          alert(t('shopAdmin.markPaidSuccess', { code: order.order_code }));
        } catch (err) {
          alert(err.message || t('common.genericError'));
          paidBtn.disabled = false;
        }
        return;
      }

      const shipOpenBtn = e.target.closest('[data-shop-open-ship]');
      if (shipOpenBtn) {
        const order = ordersCache.find((o) => o.id === shipOpenBtn.dataset.shopOpenShip);
        if (order) openShipModal(order);
        return;
      }

      const completeBtn = e.target.closest('[data-shop-complete]');
      if (completeBtn) {
        const id = completeBtn.dataset.shopComplete;
        completeBtn.disabled = true;
        try {
          const { error } = await supabase
            .from('shop_orders')
            .update({ status: 'completed', updated_at: new Date().toISOString() })
            .eq('id', id)
            .eq('tenant_id', tenantId);
          if (error) throw error;
          await loadShopOrdersPage();
        } catch (err) {
          alert(err.message || t('common.genericError'));
          completeBtn.disabled = false;
        }
        return;
      }

      const cancelBtn = e.target.closest('[data-shop-cancel]');
      if (cancelBtn) {
        const id = cancelBtn.dataset.shopCancel;
        const order = ordersCache.find((o) => o.id === id);
        if (!order || !window.confirm(t('shopAdmin.cancelConfirm', { code: order.order_code }))) return;
        cancelBtn.disabled = true;
        try {
          const { error } = await supabase
            .from('shop_orders')
            .update({ status: 'cancelled', updated_at: new Date().toISOString() })
            .eq('id', id)
            .eq('tenant_id', tenantId);
          if (error) throw error;
          await loadShopOrdersPage();
        } catch (err) {
          alert(err.message || t('common.genericError'));
          cancelBtn.disabled = false;
        }
        return;
      }

      const delBtn = e.target.closest('[data-shop-delete]');
      if (delBtn) {
        const id = delBtn.dataset.shopDelete;
        const order = ordersCache.find((o) => o.id === id);
        if (!order || !window.confirm(t('shopAdmin.deleteOrderConfirm', { code: order.order_code }))) return;
        delBtn.disabled = true;
        try {
          const { error } = await supabase
            .from('shop_orders')
            .delete()
            .eq('id', id)
            .eq('tenant_id', tenantId);
          if (error) throw error;
          await loadShopOrdersPage();
        } catch (err) {
          alert(err.message || t('common.genericError'));
          delBtn.disabled = false;
        }
      }
    });

    // Ship modal
    document.getElementById('close-shop-ship-modal-btn')?.addEventListener('click', closeShipModal);
    document.getElementById('cancel-shop-ship-modal-btn')?.addEventListener('click', closeShipModal);
    document.getElementById('shop-order-ship-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'shop-order-ship-modal') closeShipModal();
    });
    document.getElementById('shop-order-ship-form')?.addEventListener('submit', submitShipModal);
  }

  function closeTopModal() {
    const shipModal = document.getElementById('shop-order-ship-modal');
    if (shipModal && !shipModal.classList.contains('hidden')) {
      closeShipModal();
      return true;
    }
    const prodModal = document.getElementById('shop-product-editor-modal');
    if (prodModal && !prodModal.classList.contains('hidden')) {
      closeProductEditorModal();
      return true;
    }
    return false;
  }

  bindEvents();

  return {
    loadShopProductsPage,
    loadShopOrdersPage,
    refreshPendingOrdersBadgeQuiet,
    hydrateShopPaymentSettings,
    collectShopPaymentSettingsValues,
    closeTopModal,
  };
}
