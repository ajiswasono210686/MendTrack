// Admin CMS module: Blog posts, Gallery albums (1-4 photos), Hero Banner upload, and Google Reviews editor.
import { supabase } from './supabase-client.js';
import { compressImage, escapeHTML, formatDate } from './utils.js';
import { t } from './i18n.js';
import { sanitizeGoogleReviewsList } from './store-settings.js';

const WORKSHOP_MEDIA_BUCKET = 'workshop-media';
const MAX_BLOG_EXTRA_PHOTOS = 6;
const MAX_GALLERY_PHOTOS = 4;
const MAX_GOOGLE_REVIEWS = 6;

const BLOG_CATEGORIES = ['aktivitas', 'reparasi', 'tips', 'custom'];
const GALLERY_CATEGORIES = ['tambal', 'hemming', 'vermak', 'hardware', 'custom', 'aktivitas'];

export function createAdminCmsController({
  getActiveTenantId,
  getActiveUserId,
  isAdminOrOwnerRole,
  rememberTrigger,
  restoreTriggerFocus,
}) {
  let blogPostsCache = [];
  let galleryItemsCache = [];
  let blogStatusFilter = 'all';
  let galleryCategoryFilter = 'all';

  let editingBlogId = null;
  let pendingBlogCoverUrl = '';
  let pendingBlogExtraPhotos = [];
  let isUploadingBlogMedia = false;

  let editingGalleryId = null;
  let pendingGalleryPhotos = [];
  let isUploadingGalleryMedia = false;

  let pendingHeroBannerUrl = '';
  let pendingGoogleReviews = [];
  let isUploadingHeroBanner = false;

  function slugifyTitle(raw) {
    const base = String(raw || '')
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 72);
    return base || `post-${Date.now().toString(36)}`;
  }

  async function uploadPublicMediaFile(file, folder, maxWidth = 1400, quality = 0.82) {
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

  function getBlogCategoryLabel(cat) {
    return t(`cms.blogCat.${cat}`) || cat;
  }

  function getGalleryCategoryLabel(cat) {
    return t(`cms.galleryCat.${cat}`) || cat;
  }

  // ==================== HERO BANNER & GOOGLE REVIEWS (IN STORE SETTINGS) ====================

  function renderHeroBannerPreview(url) {
    const wrap = document.getElementById('store-hero-banner-preview');
    const removeBtn = document.getElementById('remove-hero-banner-btn');
    if (!wrap) return;
    if (url) {
      wrap.innerHTML = `<img src="${escapeHTML(url)}" alt="Banner hero" class="w-full h-full object-cover" />`;
      removeBtn?.classList.remove('hidden');
    } else {
      wrap.innerHTML = `<div class="flex flex-col items-center justify-center gap-1.5 text-center p-4">
        <i data-lucide="image" class="w-6 h-6 mt-muted" aria-hidden="true"></i>
        <span class="text-xs mt-muted">${escapeHTML(t('settings.heroBannerEmpty'))}</span>
      </div>`;
      removeBtn?.classList.add('hidden');
    }
    if (window.lucide) window.lucide.createIcons();
  }

  function renderGoogleReviewsEditor() {
    const listEl = document.getElementById('store-google-reviews-list');
    const addBtn = document.getElementById('add-google-review-btn');
    if (!listEl) return;

    if (addBtn) {
      addBtn.disabled = pendingGoogleReviews.length >= MAX_GOOGLE_REVIEWS;
    }

    if (!pendingGoogleReviews.length) {
      listEl.innerHTML = `<p class="text-xs mt-muted">${escapeHTML(t('settings.reviewsEmpty'))}</p>`;
      return;
    }

    listEl.innerHTML = pendingGoogleReviews
      .map(
        (rev, idx) => `
      <div class="mt-card-muted p-3 space-y-2.5" data-review-row="${idx}">
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-bold mt-text">${escapeHTML(t('settings.reviewItemTitle', { index: idx + 1 }))}</span>
          <button type="button" data-remove-review="${idx}" class="mt-btn mt-btn-danger-ghost text-xs">${escapeHTML(t('common.delete'))}</button>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <div>
            <label class="block text-xs mt-muted mb-1">${escapeHTML(t('settings.reviewAuthorLabel'))}</label>
            <input type="text" maxlength="80" data-review-field="author" data-review-idx="${idx}" value="${escapeHTML(rev.author || '')}" placeholder="Contoh: Raka P." class="mt-input text-xs" />
          </div>
          <div>
            <label class="block text-xs mt-muted mb-1">${escapeHTML(t('settings.reviewRatingLabel'))}</label>
            <select data-review-field="rating" data-review-idx="${idx}" class="mt-select text-xs">
              ${[5, 4, 3, 2, 1]
                .map((n) => `<option value="${n}"${Number(rev.rating || 5) === n ? ' selected' : ''}>${'★'.repeat(n)} (${n})</option>`)
                .join('')}
            </select>
          </div>
          <div>
            <label class="block text-xs mt-muted mb-1">${escapeHTML(t('settings.reviewDateLabel'))}</label>
            <input type="text" maxlength="40" data-review-field="date" data-review-idx="${idx}" value="${escapeHTML(rev.date || '')}" placeholder="Contoh: Nov 2026" class="mt-input text-xs" />
          </div>
        </div>
        <div>
          <label class="block text-xs mt-muted mb-1">${escapeHTML(t('settings.reviewTextLabel'))}</label>
          <textarea rows="2" maxlength="600" data-review-field="text" data-review-idx="${idx}" placeholder="${escapeHTML(t('settings.reviewTextPlaceholder'))}" class="mt-textarea text-xs">${escapeHTML(rev.text || '')}</textarea>
        </div>
      </div>`
      )
      .join('');
  }

  function hydrateWebsiteSettingsFields(settings) {
    pendingHeroBannerUrl = settings.HERO_BANNER_URL || '';

    const fileInput = document.getElementById('store-hero-banner-input');
    if (fileInput) fileInput.value = '';
    const statusEl = document.getElementById('store-hero-banner-status');
    if (statusEl) statusEl.textContent = '';

    renderHeroBannerPreview(pendingHeroBannerUrl);

    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.value = val ?? '';
    };
    setVal('store-instagram-input', settings.INSTAGRAM_URL || '');
    setVal('store-tiktok-input', settings.TIKTOK_URL || '');
    setVal('store-maps-url-input', settings.MAPS_URL || '');
    setVal('store-google-review-url-input', settings.GOOGLE_REVIEW_URL || '');
    setVal('store-maps-embed-input', settings.MAPS_EMBED_URL || '');
  }

  function collectWebsiteSettingsValues() {
    if (isUploadingHeroBanner) {
      throw new Error(t('cms.waitUpload'));
    }
    const normalizeSocial = (raw, basePrefix) => {
      const trimmed = String(raw || '').trim();
      if (!trimmed) return '';
      if (/^https?:\/\//i.test(trimmed)) return trimmed;
      const handle = trimmed.replace(/^@+/, '').replace(/\/+$/, '');
      if (!handle) return '';
      return `${basePrefix}${handle}`;
    };

    return {
      HERO_BANNER_URL: pendingHeroBannerUrl || '',
      INSTAGRAM_URL: normalizeSocial(
        document.getElementById('store-instagram-input')?.value,
        'https://www.instagram.com/'
      ),
      TIKTOK_URL: normalizeSocial(
        document.getElementById('store-tiktok-input')?.value,
        'https://www.tiktok.com/@'
      ),
      MAPS_URL: String(document.getElementById('store-maps-url-input')?.value || '').trim(),
      GOOGLE_REVIEW_URL: String(document.getElementById('store-google-review-url-input')?.value || '').trim(),
      MAPS_EMBED_URL: String(document.getElementById('store-maps-embed-input')?.value || '').trim(),
    };
  }

  // ==================== BLOG CMS ====================

  async function loadBlogPage() {
    if (!isAdminOrOwnerRole()) return;
    const tenantId = getActiveTenantId();
    const listEl = document.getElementById('cms-blog-list');
    if (!tenantId || !listEl) return;

    listEl.innerHTML = `<p class="text-xs mt-muted py-6 text-center">${escapeHTML(t('common.loading'))}</p>`;
    try {
      const { data, error } = await supabase
        .from('blog_posts')
        .select('id,slug,title,category,excerpt,content,cover_image_url,gallery_images,is_published,published_at,created_at,updated_at')
        .eq('tenant_id', tenantId)
        .order('created_at', { ascending: false });
      if (error) throw error;
      blogPostsCache = Array.isArray(data) ? data : [];
      renderBlogList();
    } catch (err) {
      listEl.innerHTML = `<div class="mt-notice-error p-3 text-xs">${escapeHTML(t('cms.blogLoadFailed', { message: err.message || '' }))}</div>`;
    }
  }

  function renderBlogList() {
    const listEl = document.getElementById('cms-blog-list');
    const countEl = document.getElementById('cms-blog-count');
    if (!listEl) return;

    const filtered = blogPostsCache.filter((p) => {
      if (blogStatusFilter === 'published') return Boolean(p.is_published);
      if (blogStatusFilter === 'draft') return !p.is_published;
      return true;
    });

    if (countEl) {
      countEl.textContent = t('cms.blogCount', { count: filtered.length });
    }

    if (!filtered.length) {
      listEl.innerHTML = `<div class="mt-card p-8 text-center space-y-2">
        <p class="text-sm font-semibold mt-text">${escapeHTML(t('cms.blogEmptyTitle'))}</p>
        <p class="text-xs mt-muted">${escapeHTML(t('cms.blogEmptyDesc'))}</p>
      </div>`;
      return;
    }

    listEl.innerHTML = filtered
      .map((post) => {
        const statusBadge = post.is_published
          ? `<span class="mt-badge mt-badge-paid">${escapeHTML(t('cms.statusPublished'))}</span>`
          : `<span class="mt-badge mt-badge-queued">${escapeHTML(t('cms.statusDraft'))}</span>`;
        const dateLabel = formatDate(post.published_at || post.created_at);
        const extraCount = Array.isArray(post.gallery_images) ? post.gallery_images.length : 0;
        const thumb = post.cover_image_url
          ? `<img src="${escapeHTML(post.cover_image_url)}" alt="" class="w-full h-full object-cover" loading="lazy" />`
          : `<i data-lucide="file-text" class="w-6 h-6 mt-muted" aria-hidden="true"></i>`;
        const publicUrl = `/blog/${encodeURIComponent(post.slug)}`;
        return `
        <article class="mt-card p-4 mt-cms-blog-card">
          <div class="mt-cms-blog-thumb mt-card-muted">
            ${thumb}
          </div>
          <div class="min-w-0 flex-1 space-y-1.5">
            <div class="flex flex-wrap items-center gap-2">
              ${statusBadge}
              <span class="text-xs font-mono-code mt-muted uppercase">${escapeHTML(getBlogCategoryLabel(post.category))}</span>
              <span class="text-xs mt-muted">· ${escapeHTML(dateLabel)}</span>
              ${extraCount > 0 ? `<span class="text-xs mt-muted">· +${extraCount} ${escapeHTML(t('cms.photosUnit'))}</span>` : ''}
            </div>
            <h3 class="text-sm sm:text-base font-bold mt-text truncate">${escapeHTML(post.title)}</h3>
            <p class="text-xs mt-muted font-mono-code truncate">/blog/${escapeHTML(post.slug)}</p>
          </div>
          <div class="mt-cms-blog-actions">
            ${
              post.is_published
                ? `<a href="${publicUrl}" target="_blank" rel="noopener noreferrer" class="mt-btn mt-btn-secondary text-xs">
                    <i data-lucide="external-link" class="w-3.5 h-3.5" aria-hidden="true"></i>
                    <span>${escapeHTML(t('cms.viewBtn'))}</span>
                  </a>`
                : ''
            }
            <button type="button" data-edit-blog="${post.id}" class="mt-btn mt-btn-secondary text-xs">${escapeHTML(t('common.edit'))}</button>
            <button type="button" data-delete-blog="${post.id}" class="mt-btn mt-btn-danger-ghost text-xs">${escapeHTML(t('common.delete'))}</button>
          </div>
        </article>`;
      })
      .join('');

    if (window.lucide) window.lucide.createIcons();
  }

  function renderBlogCoverPreview() {
    const wrap = document.getElementById('blog-cover-preview');
    const removeBtn = document.getElementById('blog-remove-cover-btn');
    if (!wrap) return;
    if (pendingBlogCoverUrl) {
      wrap.innerHTML = `<img src="${escapeHTML(pendingBlogCoverUrl)}" alt="" class="w-full h-full object-cover" />`;
      removeBtn?.classList.remove('hidden');
    } else {
      wrap.innerHTML = `<div class="flex flex-col items-center justify-center gap-1 p-3 text-center">
        <i data-lucide="image" class="w-6 h-6 mt-muted" aria-hidden="true"></i>
        <span class="text-xs mt-muted">${escapeHTML(t('cms.noCover'))}</span>
      </div>`;
      removeBtn?.classList.add('hidden');
    }
    if (window.lucide) window.lucide.createIcons();
  }

  function renderBlogExtraPhotosPreview() {
    const grid = document.getElementById('blog-extra-photos-grid');
    const countLabel = document.getElementById('blog-extra-photos-count');
    if (countLabel) {
      countLabel.textContent = `${pendingBlogExtraPhotos.length}/${MAX_BLOG_EXTRA_PHOTOS}`;
    }
    if (!grid) return;
    if (!pendingBlogExtraPhotos.length) {
      grid.innerHTML = `<p class="text-xs mt-muted col-span-full">${escapeHTML(t('cms.extraPhotosEmpty'))}</p>`;
      return;
    }
    grid.innerHTML = pendingBlogExtraPhotos
      .map(
        (url, idx) => `
      <div class="mt-cms-thumb-square mt-card-muted">
        <img src="${escapeHTML(url)}" alt="" />
        <button
          type="button"
          data-remove-blog-extra="${idx}"
          aria-label="${escapeHTML(t('common.delete'))}"
          class="mt-cms-thumb-remove"
        >&times;</button>
        <button
          type="button"
          data-insert-blog-extra="${idx}"
          title="${escapeHTML(t('cms.insertPhotoAtCursor'))}"
          aria-label="${escapeHTML(t('cms.insertPhotoAtCursor'))}"
          class="mt-cms-thumb-move"
        >+</button>
      </div>`
      )
      .join('');
  }

  function openBlogEditorModal(post = null) {
    const modal = document.getElementById('blog-editor-modal');
    if (!modal) return;
    rememberTrigger?.();
    editingBlogId = post ? post.id : null;
    pendingBlogCoverUrl = post?.cover_image_url || '';
    pendingBlogExtraPhotos = Array.isArray(post?.gallery_images) ? [...post.gallery_images] : [];

    const titleHeading = document.getElementById('blog-editor-modal-title');
    if (titleHeading) {
      titleHeading.textContent = post ? t('cms.editBlogTitle') : t('cms.newBlogTitle');
    }

    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.value = val ?? '';
    };
    setVal('blog-title-input', post?.title || '');
    setVal('blog-slug-input', post?.slug || '');
    const slugInput = document.getElementById('blog-slug-input');
    if (slugInput) slugInput.dataset.touched = post ? '1' : '';
    setVal('blog-category-input', BLOG_CATEGORIES.includes(post?.category) ? post.category : 'aktivitas');
    setVal('blog-excerpt-input', post?.excerpt || '');
    setVal('blog-content-input', post?.content || '');

    const pubToggle = document.getElementById('blog-published-input');
    if (pubToggle) pubToggle.checked = post ? Boolean(post.is_published) : true;

    const coverFile = document.getElementById('blog-cover-input');
    if (coverFile) coverFile.value = '';
    const extraFile = document.getElementById('blog-extra-photos-input');
    if (extraFile) extraFile.value = '';
    const errBox = document.getElementById('blog-editor-error');
    if (errBox) {
      errBox.textContent = '';
      errBox.classList.add('hidden');
    }

    renderBlogCoverPreview();
    renderBlogExtraPhotosPreview();

    modal.classList.remove('hidden');
    modal.classList.add('flex');
    if (window.lucide) window.lucide.createIcons();
    document.getElementById('blog-title-input')?.focus();
  }

  function closeBlogEditorModal() {
    const modal = document.getElementById('blog-editor-modal');
    if (!modal || modal.classList.contains('hidden')) return;
    modal.classList.add('hidden');
    modal.classList.remove('flex');
    editingBlogId = null;
    restoreTriggerFocus?.();
  }

  function insertBlogImageMarkdown(url, caption = '') {
    const textarea = document.getElementById('blog-content-input');
    if (!textarea || !url) return;
    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? textarea.value.length;
    const selected = textarea.value.slice(start, end).trim();
    const before = textarea.value.slice(0, start);
    const after = textarea.value.slice(end);
    const lead = before.length > 0 && !before.endsWith('\n\n') ? (before.endsWith('\n') ? '\n' : '\n\n') : '';
    const trail = after.length > 0 && !after.startsWith('\n') ? '\n\n' : '\n';
    const altText = (selected || caption || '').replace(/[\[\]\r\n]+/g, ' ').trim();
    const snippet = `${lead}![${altText}](${url})${trail}`;
    textarea.value = before + snippet + after;
    const nextPos = start + snippet.length;
    textarea.focus();
    textarea.setSelectionRange(nextPos, nextPos);
  }

  function applyBlogFormat(kind) {
    const textarea = document.getElementById('blog-content-input');
    if (!textarea) return;
    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? textarea.value.length;
    const selected = textarea.value.slice(start, end);
    const before = textarea.value.slice(0, start);
    const after = textarea.value.slice(end);
    const needsLeadingNewline = before.length > 0 && !before.endsWith('\n');

    let insert = '';
    let cursorOffset = 0;
    if (kind === 'heading') {
      const text = selected || t('cms.formatHeadingPlaceholder');
      insert = `${needsLeadingNewline ? '\n\n' : ''}## ${text}\n`;
      cursorOffset = insert.length;
    } else if (kind === 'bold') {
      const text = selected || t('cms.formatBoldPlaceholder');
      insert = `**${text}**`;
      cursorOffset = insert.length;
    } else if (kind === 'bullet') {
      const lines = (selected || t('cms.formatBulletPlaceholder')).split('\n');
      const bulleted = lines.map((l) => (l.trim().startsWith('- ') ? l : `- ${l.trim()}`)).join('\n');
      insert = `${needsLeadingNewline ? '\n' : ''}${bulleted}\n`;
      cursorOffset = insert.length;
    }

    textarea.value = before + insert + after;
    const nextPos = start + cursorOffset;
    textarea.focus();
    textarea.setSelectionRange(nextPos, nextPos);
  }

  async function saveBlogPost(event) {
    event.preventDefault();
    const errBox = document.getElementById('blog-editor-error');
    const saveBtn = document.getElementById('blog-save-btn');
    const showErr = (msg) => {
      if (!errBox) return alert(msg);
      errBox.textContent = msg;
      errBox.classList.remove('hidden');
    };
    errBox?.classList.add('hidden');

    if (isUploadingBlogMedia) {
      showErr(t('cms.waitUpload'));
      return;
    }

    const tenantId = getActiveTenantId();
    if (!tenantId) {
      showErr(t('common.noActiveTenant'));
      return;
    }

    const title = String(document.getElementById('blog-title-input')?.value || '').trim();
    const rawSlug = String(document.getElementById('blog-slug-input')?.value || '').trim();
    const slug = slugifyTitle(rawSlug || title);
    const category = document.getElementById('blog-category-input')?.value || 'aktivitas';
    const content = String(document.getElementById('blog-content-input')?.value || '').trim();
    const rawExcerpt = String(document.getElementById('blog-excerpt-input')?.value || '').trim();
    const isPublished = Boolean(document.getElementById('blog-published-input')?.checked);

    if (!title) {
      showErr(t('cms.blogTitleRequired'));
      return;
    }
    if (!content) {
      showErr(t('cms.blogContentRequired'));
      return;
    }

    const plainExcerpt =
      rawExcerpt ||
      content
        .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
        .replace(/^##\s+/gm, '')
        .replace(/\*\*(.*?)\*\*/g, '$1')
        .replace(/^-\s+/gm, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 170);

    const existing = editingBlogId ? blogPostsCache.find((p) => p.id === editingBlogId) : null;
    const publishedAt = isPublished
      ? existing?.published_at || new Date().toISOString()
      : existing?.published_at || null;

    if (saveBtn) saveBtn.disabled = true;
    try {
      const inlineImageUrls = Array.from(content.matchAll(/^!\[[^\]]*\]\(([^)\s]+)\)$/gm))
        .map((m) => String(m[1] || '').trim())
        .filter(Boolean)
        .slice(0, MAX_BLOG_EXTRA_PHOTOS);

      const payload = {
        tenant_id: tenantId,
        title,
        slug,
        category: BLOG_CATEGORIES.includes(category) ? category : 'aktivitas',
        excerpt: plainExcerpt,
        content,
        cover_image_url: pendingBlogCoverUrl || null,
        gallery_images: inlineImageUrls,
        is_published: isPublished,
        published_at: publishedAt,
        updated_at: new Date().toISOString(),
      };

      let error = null;
      if (editingBlogId) {
        ({ error } = await supabase
          .from('blog_posts')
          .update(payload)
          .eq('id', editingBlogId)
          .eq('tenant_id', tenantId));
      } else {
        payload.created_by = getActiveUserId?.() || null;
        ({ error } = await supabase.from('blog_posts').insert(payload));
      }
      if (error) {
        if (error.code === '23505') {
          throw new Error(t('cms.blogSlugDuplicate'));
        }
        throw error;
      }
      closeBlogEditorModal();
      await loadBlogPage();
    } catch (err) {
      showErr(err.message || t('common.genericError'));
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  async function deleteBlogPost(postId) {
    const post = blogPostsCache.find((p) => p.id === postId);
    if (!post) return;
    if (!window.confirm(t('cms.blogDeleteConfirm', { title: post.title }))) return;
    const tenantId = getActiveTenantId();
    try {
      const { error } = await supabase
        .from('blog_posts')
        .delete()
        .eq('id', postId)
        .eq('tenant_id', tenantId);
      if (error) throw error;
      await loadBlogPage();
    } catch (err) {
      alert(err.message || t('common.genericError'));
    }
  }

  // ==================== GALLERY CMS ====================

  async function loadGalleryPage() {
    if (!isAdminOrOwnerRole()) return;
    const tenantId = getActiveTenantId();
    const listEl = document.getElementById('cms-gallery-list');
    if (!tenantId || !listEl) return;

    listEl.innerHTML = `<p class="text-xs mt-muted py-6 text-center col-span-full">${escapeHTML(t('common.loading'))}</p>`;
    try {
      const { data, error } = await supabase
        .from('gallery_items')
        .select('id,title,caption,category,images,is_visible,sort_order,created_at,updated_at')
        .eq('tenant_id', tenantId)
        .order('sort_order', { ascending: true })
        .order('created_at', { ascending: false });
      if (error) throw error;
      galleryItemsCache = Array.isArray(data) ? data : [];
      renderGalleryList();
    } catch (err) {
      listEl.innerHTML = `<div class="mt-notice-error p-3 text-xs col-span-full">${escapeHTML(t('cms.galleryLoadFailed', { message: err.message || '' }))}</div>`;
    }
  }

  function renderGalleryList() {
    const listEl = document.getElementById('cms-gallery-list');
    const countEl = document.getElementById('cms-gallery-count');
    if (!listEl) return;

    const filtered = galleryItemsCache.filter((item) => {
      if (galleryCategoryFilter === 'all') return true;
      return item.category === galleryCategoryFilter;
    });

    if (countEl) {
      countEl.textContent = t('cms.galleryCount', { count: filtered.length });
    }

    if (!filtered.length) {
      listEl.innerHTML = `<div class="mt-card p-8 text-center space-y-2 col-span-full">
        <p class="text-sm font-semibold mt-text">${escapeHTML(t('cms.galleryEmptyTitle'))}</p>
        <p class="text-xs mt-muted">${escapeHTML(t('cms.galleryEmptyDesc'))}</p>
      </div>`;
      return;
    }

    listEl.innerHTML = filtered
      .map((item) => {
        const imgs = Array.isArray(item.images) ? item.images : [];
        const cover = imgs[0] || '';
        const visibleBadge = item.is_visible
          ? `<span class="mt-badge mt-badge-paid">${escapeHTML(t('cms.statusVisible'))}</span>`
          : `<span class="mt-badge mt-badge-queued">${escapeHTML(t('cms.statusHidden'))}</span>`;
        return `
        <article class="mt-card overflow-hidden flex flex-col">
          <div class="mt-cms-gallery-media mt-card-muted">
            ${
              cover
                ? `<img src="${escapeHTML(cover)}" alt="${escapeHTML(item.title)}" loading="lazy" />`
                : `<i data-lucide="image" class="w-8 h-8 mt-muted" aria-hidden="true"></i>`
            }
            <span class="mt-cms-photo-pill">${imgs.length} ${escapeHTML(t('cms.photosUnit'))}</span>
          </div>
          <div class="p-3.5 flex-1 flex flex-col justify-between gap-3">
            <div class="space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                ${visibleBadge}
                <span class="text-xs font-mono-code mt-muted uppercase">${escapeHTML(getGalleryCategoryLabel(item.category))}</span>
              </div>
              <h3 class="text-sm font-bold mt-text">${escapeHTML(item.title)}</h3>
              ${item.caption ? `<p class="text-xs mt-muted mt-cms-line-clamp-2">${escapeHTML(item.caption)}</p>` : ''}
            </div>
            <div class="flex items-center justify-end gap-2 pt-2 mt-seam-t">
              <button type="button" data-edit-gallery="${item.id}" class="mt-btn mt-btn-secondary text-xs">${escapeHTML(t('common.edit'))}</button>
              <button type="button" data-delete-gallery="${item.id}" class="mt-btn mt-btn-danger-ghost text-xs">${escapeHTML(t('common.delete'))}</button>
            </div>
          </div>
        </article>`;
      })
      .join('');

    if (window.lucide) window.lucide.createIcons();
  }

  function renderGalleryPhotosPreview() {
    const grid = document.getElementById('gallery-photos-grid');
    const countEl = document.getElementById('gallery-photos-count');
    if (countEl) {
      countEl.textContent = `${pendingGalleryPhotos.length}/${MAX_GALLERY_PHOTOS}`;
    }
    if (!grid) return;
    if (!pendingGalleryPhotos.length) {
      grid.innerHTML = `<p class="text-xs mt-muted col-span-full">${escapeHTML(t('cms.galleryPhotosEmpty'))}</p>`;
      return;
    }
    grid.innerHTML = pendingGalleryPhotos
      .map(
        (url, idx) => `
      <div class="mt-cms-thumb-square mt-card-muted">
        <img src="${escapeHTML(url)}" alt="" />
        ${idx === 0 ? `<span class="mt-cms-cover-tag">${escapeHTML(t('cms.coverTag'))}</span>` : ''}
        <button
          type="button"
          data-remove-gallery-photo="${idx}"
          aria-label="${escapeHTML(t('common.delete'))}"
          class="mt-cms-thumb-remove"
        >&times;</button>
        ${
          idx > 0
            ? `<button
                type="button"
                data-move-gallery-left="${idx}"
                title="${escapeHTML(t('cms.moveLeft'))}"
                aria-label="${escapeHTML(t('cms.moveLeft'))}"
                class="mt-cms-thumb-move"
              >&larr;</button>`
            : ''
        }
      </div>`
      )
      .join('');
  }

  function openGalleryEditorModal(item = null) {
    const modal = document.getElementById('gallery-editor-modal');
    if (!modal) return;
    rememberTrigger?.();
    editingGalleryId = item ? item.id : null;
    pendingGalleryPhotos = Array.isArray(item?.images) ? [...item.images] : [];

    const heading = document.getElementById('gallery-editor-modal-title');
    if (heading) {
      heading.textContent = item ? t('cms.editGalleryTitle') : t('cms.newGalleryTitle');
    }

    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.value = val ?? '';
    };
    setVal('gallery-title-input', item?.title || '');
    setVal(
      'gallery-category-input',
      GALLERY_CATEGORIES.includes(item?.category) ? item.category : 'tambal'
    );
    setVal('gallery-caption-input', item?.caption || '');
    const visToggle = document.getElementById('gallery-visible-input');
    if (visToggle) visToggle.checked = item ? Boolean(item.is_visible) : true;

    const fileInput = document.getElementById('gallery-photos-input');
    if (fileInput) fileInput.value = '';
    const errBox = document.getElementById('gallery-editor-error');
    if (errBox) {
      errBox.textContent = '';
      errBox.classList.add('hidden');
    }

    renderGalleryPhotosPreview();

    modal.classList.remove('hidden');
    modal.classList.add('flex');
    if (window.lucide) window.lucide.createIcons();
    document.getElementById('gallery-title-input')?.focus();
  }

  function closeGalleryEditorModal() {
    const modal = document.getElementById('gallery-editor-modal');
    if (!modal || modal.classList.contains('hidden')) return;
    modal.classList.add('hidden');
    modal.classList.remove('flex');
    editingGalleryId = null;
    restoreTriggerFocus?.();
  }

  async function saveGalleryItem(event) {
    event.preventDefault();
    const errBox = document.getElementById('gallery-editor-error');
    const saveBtn = document.getElementById('gallery-save-btn');
    const showErr = (msg) => {
      if (!errBox) return alert(msg);
      errBox.textContent = msg;
      errBox.classList.remove('hidden');
    };
    errBox?.classList.add('hidden');

    if (isUploadingGalleryMedia) {
      showErr(t('cms.waitUpload'));
      return;
    }

    const tenantId = getActiveTenantId();
    if (!tenantId) {
      showErr(t('common.noActiveTenant'));
      return;
    }

    const title = String(document.getElementById('gallery-title-input')?.value || '').trim();
    const category = document.getElementById('gallery-category-input')?.value || 'tambal';
    const caption = String(document.getElementById('gallery-caption-input')?.value || '').trim();
    const isVisible = Boolean(document.getElementById('gallery-visible-input')?.checked);

    if (!title) {
      showErr(t('cms.galleryTitleRequired'));
      return;
    }
    if (!pendingGalleryPhotos.length) {
      showErr(t('cms.galleryPhotoRequired'));
      return;
    }

    if (saveBtn) saveBtn.disabled = true;
    try {
      const payload = {
        tenant_id: tenantId,
        title,
        caption,
        category: GALLERY_CATEGORIES.includes(category) ? category : 'tambal',
        images: pendingGalleryPhotos.slice(0, MAX_GALLERY_PHOTOS),
        is_visible: isVisible,
        updated_at: new Date().toISOString(),
      };

      let error = null;
      if (editingGalleryId) {
        ({ error } = await supabase
          .from('gallery_items')
          .update(payload)
          .eq('id', editingGalleryId)
          .eq('tenant_id', tenantId));
      } else {
        payload.created_by = getActiveUserId?.() || null;
        ({ error } = await supabase.from('gallery_items').insert(payload));
      }
      if (error) throw error;
      closeGalleryEditorModal();
      await loadGalleryPage();
    } catch (err) {
      showErr(err.message || t('common.genericError'));
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  async function deleteGalleryItem(itemId) {
    const item = galleryItemsCache.find((g) => g.id === itemId);
    if (!item) return;
    if (!window.confirm(t('cms.galleryDeleteConfirm', { title: item.title }))) return;
    const tenantId = getActiveTenantId();
    try {
      const { error } = await supabase
        .from('gallery_items')
        .delete()
        .eq('id', itemId)
        .eq('tenant_id', tenantId);
      if (error) throw error;
      await loadGalleryPage();
    } catch (err) {
      alert(err.message || t('common.genericError'));
    }
  }

  // ==================== BIND EVENTS ====================

  function bindEvents() {
    // Hero banner upload inside Store Settings
    document.getElementById('store-hero-banner-input')?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const statusEl = document.getElementById('store-hero-banner-status');
      isUploadingHeroBanner = true;
      if (statusEl) statusEl.textContent = t('cms.uploadingPhoto');
      try {
        const url = await uploadPublicMediaFile(file, 'hero', 1800, 0.84);
        pendingHeroBannerUrl = url;
        renderHeroBannerPreview(url);
        if (statusEl) statusEl.textContent = t('cms.uploadDoneSaveHint');
      } catch (err) {
        if (statusEl) statusEl.textContent = '';
        alert(err.message || t('cms.uploadFailed'));
      } finally {
        isUploadingHeroBanner = false;
        e.target.value = '';
      }
    });

    document.getElementById('remove-hero-banner-btn')?.addEventListener('click', () => {
      pendingHeroBannerUrl = '';
      renderHeroBannerPreview('');
      const statusEl = document.getElementById('store-hero-banner-status');
      if (statusEl) statusEl.textContent = t('cms.bannerRemovedSaveHint');
    });

    // Google Reviews editor inside Store Settings
    document.getElementById('add-google-review-btn')?.addEventListener('click', () => {
      if (pendingGoogleReviews.length >= MAX_GOOGLE_REVIEWS) return;
      pendingGoogleReviews.push({ author: '', rating: 5, date: '', text: '' });
      renderGoogleReviewsEditor();
    });

    document.getElementById('store-google-reviews-list')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-remove-review]');
      if (!btn) return;
      const idx = Number(btn.dataset.removeReview);
      if (Number.isInteger(idx) && idx >= 0 && idx < pendingGoogleReviews.length) {
        pendingGoogleReviews.splice(idx, 1);
        renderGoogleReviewsEditor();
      }
    });

    const syncReviewField = (e) => {
      const field = e.target?.dataset?.reviewField;
      const idx = Number(e.target?.dataset?.reviewIdx);
      if (!field || !Number.isInteger(idx) || !pendingGoogleReviews[idx]) return;
      pendingGoogleReviews[idx][field] =
        field === 'rating' ? Number(e.target.value || 5) : e.target.value;
    };
    document.getElementById('store-google-reviews-list')?.addEventListener('input', syncReviewField);
    document.getElementById('store-google-reviews-list')?.addEventListener('change', syncReviewField);

    // Blog page actions
    document.getElementById('cms-new-blog-btn')?.addEventListener('click', () => openBlogEditorModal(null));
    document.getElementById('cms-blog-filter')?.addEventListener('change', (e) => {
      blogStatusFilter = e.target.value || 'all';
      renderBlogList();
    });
    document.getElementById('cms-blog-list')?.addEventListener('click', (e) => {
      const editBtn = e.target.closest('[data-edit-blog]');
      if (editBtn) {
        const post = blogPostsCache.find((p) => p.id === editBtn.dataset.editBlog);
        if (post) openBlogEditorModal(post);
        return;
      }
      const delBtn = e.target.closest('[data-delete-blog]');
      if (delBtn) {
        deleteBlogPost(delBtn.dataset.deleteBlog);
      }
    });

    // Blog modal events
    document.getElementById('close-blog-editor-btn')?.addEventListener('click', closeBlogEditorModal);
    document.getElementById('cancel-blog-editor-btn')?.addEventListener('click', closeBlogEditorModal);
    document.getElementById('blog-editor-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'blog-editor-modal') closeBlogEditorModal();
    });
    document.getElementById('blog-editor-form')?.addEventListener('submit', saveBlogPost);

    document.getElementById('blog-title-input')?.addEventListener('input', (e) => {
      const slugInput = document.getElementById('blog-slug-input');
      if (slugInput && !slugInput.dataset.touched) {
        slugInput.value = slugifyTitle(e.target.value);
      }
    });
    document.getElementById('blog-slug-input')?.addEventListener('input', (e) => {
      e.target.dataset.touched = e.target.value.trim() ? '1' : '';
    });

    document.querySelectorAll('[data-blog-format]').forEach((btn) => {
      btn.addEventListener('click', () => applyBlogFormat(btn.dataset.blogFormat));
    });

    document.getElementById('blog-inline-image-input')?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const statusEl = document.getElementById('blog-inline-image-status');
      isUploadingBlogMedia = true;
      if (statusEl) statusEl.textContent = t('cms.uploadingPhoto');
      try {
        const url = await uploadPublicMediaFile(file, 'blog', 1000, 0.82);
        insertBlogImageMarkdown(url);
        if (statusEl) statusEl.textContent = '';
      } catch (err) {
        if (statusEl) statusEl.textContent = '';
        alert(err.message || t('cms.uploadFailed'));
      } finally {
        isUploadingBlogMedia = false;
        e.target.value = '';
      }
    });

    document.getElementById('blog-cover-input')?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const statusEl = document.getElementById('blog-cover-status');
      isUploadingBlogMedia = true;
      if (statusEl) statusEl.textContent = t('cms.uploadingPhoto');
      try {
        pendingBlogCoverUrl = await uploadPublicMediaFile(file, 'blog', 1500, 0.82);
        renderBlogCoverPreview();
        if (statusEl) statusEl.textContent = '';
      } catch (err) {
        if (statusEl) statusEl.textContent = '';
        alert(err.message || t('cms.uploadFailed'));
      } finally {
        isUploadingBlogMedia = false;
        e.target.value = '';
      }
    });

    document.getElementById('blog-remove-cover-btn')?.addEventListener('click', () => {
      pendingBlogCoverUrl = '';
      renderBlogCoverPreview();
    });

    document.getElementById('blog-extra-photos-input')?.addEventListener('change', async (e) => {
      const files = Array.from(e.target.files || []);
      if (!files.length) return;
      const remaining = MAX_BLOG_EXTRA_PHOTOS - pendingBlogExtraPhotos.length;
      if (remaining <= 0) {
        alert(t('cms.maxPhotosReached', { max: MAX_BLOG_EXTRA_PHOTOS }));
        e.target.value = '';
        return;
      }
      const statusEl = document.getElementById('blog-extra-status');
      isUploadingBlogMedia = true;
      if (statusEl) statusEl.textContent = t('cms.uploadingPhoto');
      try {
        for (const file of files.slice(0, remaining)) {
          const url = await uploadPublicMediaFile(file, 'blog', 1400, 0.82);
          pendingBlogExtraPhotos.push(url);
        }
        renderBlogExtraPhotosPreview();
        if (statusEl) statusEl.textContent = '';
      } catch (err) {
        if (statusEl) statusEl.textContent = '';
        alert(err.message || t('cms.uploadFailed'));
      } finally {
        isUploadingBlogMedia = false;
        e.target.value = '';
      }
    });

    document.getElementById('blog-extra-photos-grid')?.addEventListener('click', (e) => {
      const insBtn = e.target.closest('[data-insert-blog-extra]');
      if (insBtn) {
        const idx = Number(insBtn.dataset.insertBlogExtra);
        if (Number.isInteger(idx) && pendingBlogExtraPhotos[idx]) {
          insertBlogImageMarkdown(pendingBlogExtraPhotos[idx]);
        }
        return;
      }
      const btn = e.target.closest('[data-remove-blog-extra]');
      if (!btn) return;
      const idx = Number(btn.dataset.removeBlogExtra);
      if (Number.isInteger(idx) && idx >= 0 && idx < pendingBlogExtraPhotos.length) {
        pendingBlogExtraPhotos.splice(idx, 1);
        renderBlogExtraPhotosPreview();
      }
    });

    // Gallery page actions
    document.getElementById('cms-new-gallery-btn')?.addEventListener('click', () => openGalleryEditorModal(null));
    document.getElementById('cms-gallery-filter')?.addEventListener('change', (e) => {
      galleryCategoryFilter = e.target.value || 'all';
      renderGalleryList();
    });
    document.getElementById('cms-gallery-list')?.addEventListener('click', (e) => {
      const editBtn = e.target.closest('[data-edit-gallery]');
      if (editBtn) {
        const item = galleryItemsCache.find((g) => g.id === editBtn.dataset.editGallery);
        if (item) openGalleryEditorModal(item);
        return;
      }
      const delBtn = e.target.closest('[data-delete-gallery]');
      if (delBtn) {
        deleteGalleryItem(delBtn.dataset.deleteGallery);
      }
    });

    // Gallery modal events
    document.getElementById('close-gallery-editor-btn')?.addEventListener('click', closeGalleryEditorModal);
    document.getElementById('cancel-gallery-editor-btn')?.addEventListener('click', closeGalleryEditorModal);
    document.getElementById('gallery-editor-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'gallery-editor-modal') closeGalleryEditorModal();
    });
    document.getElementById('gallery-editor-form')?.addEventListener('submit', saveGalleryItem);

    document.getElementById('gallery-photos-input')?.addEventListener('change', async (e) => {
      const files = Array.from(e.target.files || []);
      if (!files.length) return;
      const remaining = MAX_GALLERY_PHOTOS - pendingGalleryPhotos.length;
      if (remaining <= 0) {
        alert(t('cms.maxPhotosReached', { max: MAX_GALLERY_PHOTOS }));
        e.target.value = '';
        return;
      }
      const statusEl = document.getElementById('gallery-photos-status');
      isUploadingGalleryMedia = true;
      if (statusEl) statusEl.textContent = t('cms.uploadingPhoto');
      try {
        for (const file of files.slice(0, remaining)) {
          const url = await uploadPublicMediaFile(file, 'gallery', 1400, 0.82);
          pendingGalleryPhotos.push(url);
        }
        renderGalleryPhotosPreview();
        if (statusEl) statusEl.textContent = '';
      } catch (err) {
        if (statusEl) statusEl.textContent = '';
        alert(err.message || t('cms.uploadFailed'));
      } finally {
        isUploadingGalleryMedia = false;
        e.target.value = '';
      }
    });

    document.getElementById('gallery-photos-grid')?.addEventListener('click', (e) => {
      const removeBtn = e.target.closest('[data-remove-gallery-photo]');
      if (removeBtn) {
        const idx = Number(removeBtn.dataset.removeGalleryPhoto);
        if (Number.isInteger(idx) && idx >= 0 && idx < pendingGalleryPhotos.length) {
          pendingGalleryPhotos.splice(idx, 1);
          renderGalleryPhotosPreview();
        }
        return;
      }
      const moveBtn = e.target.closest('[data-move-gallery-left]');
      if (moveBtn) {
        const idx = Number(moveBtn.dataset.moveGalleryLeft);
        if (Number.isInteger(idx) && idx > 0 && idx < pendingGalleryPhotos.length) {
          const tmp = pendingGalleryPhotos[idx - 1];
          pendingGalleryPhotos[idx - 1] = pendingGalleryPhotos[idx];
          pendingGalleryPhotos[idx] = tmp;
          renderGalleryPhotosPreview();
        }
      }
    });
  }

  function closeTopModal() {
    const blogModal = document.getElementById('blog-editor-modal');
    if (blogModal && !blogModal.classList.contains('hidden')) {
      closeBlogEditorModal();
      return true;
    }
    const galleryModal = document.getElementById('gallery-editor-modal');
    if (galleryModal && !galleryModal.classList.contains('hidden')) {
      closeGalleryEditorModal();
      return true;
    }
    return false;
  }

  bindEvents();

  return {
    loadBlogPage,
    loadGalleryPage,
    renderBlogList,
    renderGalleryList,
    hydrateWebsiteSettingsFields,
    collectWebsiteSettingsValues,
    closeTopModal,
  };
}
