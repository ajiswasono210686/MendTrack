// Public Blog controller for /blog (archive list) and /blog/<slug> (article detail page).
import { supabase, isSupabaseConfigured } from './supabase-client.js';
import { formatDate, buildWhatsAppLink, escapeHTML } from './utils.js';
import {
  detectPreferredLocale,
  getLocale,
  setLocale,
  applyTranslations,
  t,
  LOCALE_STORAGE_KEY,
} from './i18n.js';

const DEFAULT_WORKSHOP_SLUG = 'brkh-denim';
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
};

let workshopData = { ...DEFAULT_WORKSHOP };
let allPosts = [];
let activePost = null;
let relatedPosts = [];
let activeCategory = 'all';
let searchQuery = '';
let activeSlug = '';
let lightboxImages = [];
let lightboxIndex = 0;

function isLocalHtmlMode() {
  const isLocalHost =
    window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost';
  return isLocalHost && window.location.pathname.endsWith('.html');
}

function getBlogPostHref(slug) {
  if (isLocalHtmlMode()) return `/blog.html?slug=${encodeURIComponent(slug)}`;
  return `/blog/${encodeURIComponent(slug)}`;
}

function getBlogListHref() {
  return isLocalHtmlMode() ? '/blog.html' : '/blog';
}

function resolvePostSlug() {
  const pathMatch = window.location.pathname.match(/^\/blog\/([^/]+)\/?$/i);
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
    '/blog': '/blog.html',
    '/admin': '/admin.html',
    '/t/brkh-denim': '/track.html?store=brkh-denim',
  };
  document.querySelectorAll('a[href]').forEach((a) => {
    const href = a.getAttribute('href') || '';
    if (map[href]) a.setAttribute('href', map[href]);
  });
}

function getWaHref(msg) {
  const phone = workshopData.admin_phone || DEFAULT_WORKSHOP.admin_phone;
  return buildWhatsAppLink(phone, msg || t('home.waDefaultMessage'));
}

function isSafeBlogImageUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return false;
  if (/^\/assets\/[a-zA-Z0-9._/-]+$/.test(trimmed) && !trimmed.includes('..')) return true;
  try {
    const u = new URL(trimmed);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

// Safely render lightweight markdown (## Heading, **bold**, - list items, ![caption](url), paragraphs)
// and automatically interleave unplaced extra gallery images below subheadings or between paragraphs.
function renderFormattedProse(rawText, extraGalleryUrls = [], fallbackTitle = '') {
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  const usedInlineUrls = new Set();
  let inList = false;
  let listItems = [];
  let paragraphBuf = [];

  const formatInline = (text) => {
    const escaped = escapeHTML(text);
    return escaped.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  };

  const flushParagraph = () => {
    if (!paragraphBuf.length) return;
    blocks.push({ type: 'p', html: `<p>${formatInline(paragraphBuf.join(' '))}</p>` });
    paragraphBuf = [];
  };

  const closeList = () => {
    if (!inList) return;
    blocks.push({ type: 'ul', html: `<ul>${listItems.join('')}</ul>` });
    listItems = [];
    inList = false;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushParagraph();
      closeList();
      continue;
    }
    const imgMatch = line.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/);
    if (imgMatch && isSafeBlogImageUrl(imgMatch[2])) {
      flushParagraph();
      closeList();
      const url = imgMatch[2].trim();
      const caption = imgMatch[1].trim();
      usedInlineUrls.add(url);
      blocks.push({ type: 'img', url, caption });
      continue;
    }
    if (line.startsWith('## ')) {
      flushParagraph();
      closeList();
      blocks.push({ type: 'h2', html: `<h2>${formatInline(line.slice(3).trim())}</h2>` });
      continue;
    }
    if (line.startsWith('- ')) {
      flushParagraph();
      if (!inList) inList = true;
      listItems.push(`<li>${formatInline(line.slice(2).trim())}</li>`);
      continue;
    }
    closeList();
    paragraphBuf.push(line);
  }

  flushParagraph();
  closeList();

  // Interleave any remaining extra gallery images right under subheadings or evenly between paragraphs
  const remainingExtras = (Array.isArray(extraGalleryUrls) ? extraGalleryUrls : []).filter(
    (u) => isSafeBlogImageUrl(u) && !usedInlineUrls.has(String(u).trim())
  );

  if (remainingExtras.length && blocks.length > 0) {
    // Prefer slots directly after <h2> headings that aren't already followed by an image
    const headingSlots = [];
    for (let i = 0; i < blocks.length; i += 1) {
      if (blocks[i].type === 'h2' && blocks[i + 1]?.type !== 'img') {
        headingSlots.push(i + 1);
      }
    }

    const chosenSlots = [];
    for (const slot of headingSlots) {
      if (chosenSlots.length >= remainingExtras.length) break;
      chosenSlots.push(slot);
    }

    // If more images remain, distribute them evenly between paragraph/list blocks (never clumped at the very end)
    if (chosenSlots.length < remainingExtras.length) {
      const needed = remainingExtras.length - chosenSlots.length;
      const candidateSlots = [];
      for (let i = 0; i < blocks.length; i += 1) {
        const pos = i + 1;
        if (blocks[i].type === 'img' || blocks[pos]?.type === 'img') continue;
        if (chosenSlots.includes(pos)) continue;
        // Prefer interior positions before the very last block when article has multiple blocks
        if (pos < blocks.length || blocks.length <= 2) {
          candidateSlots.push(pos);
        }
      }
      if (candidateSlots.length) {
        for (let k = 0; k < needed; k += 1) {
          const pickIdx = Math.min(
            candidateSlots.length - 1,
            Math.floor(((k + 1) * candidateSlots.length) / (needed + 1))
          );
          const pos = candidateSlots.splice(pickIdx, 1)[0];
          if (pos !== undefined) chosenSlots.push(pos);
        }
      }
    }

    // Insert from back to front so earlier indices stay accurate
    const placements = remainingExtras.map((url, idx) => ({
      url: String(url).trim(),
      pos: chosenSlots[idx] !== undefined ? chosenSlots[idx] : blocks.length,
    }));
    placements.sort((a, b) => b.pos - a.pos);
    for (const item of placements) {
      blocks.splice(item.pos, 0, { type: 'img', url: item.url, caption: '' });
    }
  } else if (remainingExtras.length) {
    for (const url of remainingExtras) {
      blocks.push({ type: 'img', url: String(url).trim(), caption: '' });
    }
  }

  const collectedImages = [];
  const renderedHtml = blocks
    .map((blk) => {
      if (blk.type !== 'img') return blk.html;
      const photoIdx = collectedImages.length;
      collectedImages.push(blk.url);
      const altText = blk.caption || fallbackTitle || 'BRKH Denim';
      return `<figure class="brkh-prose-figure">
        <button type="button" class="brkh-prose-figure-btn" data-open-article-photo="${photoIdx}" aria-label="${escapeHTML(t('blogPage.openPhotoAria', { index: photoIdx + 1 }))}">
          <img src="${escapeHTML(blk.url)}" alt="${escapeHTML(altText)}" loading="lazy" />
        </button>
        ${blk.caption ? `<figcaption class="brkh-prose-figcaption">${escapeHTML(blk.caption)}</figcaption>` : ''}
      </figure>`;
    })
    .join('');

  return { html: renderedHtml, images: collectedImages };
}

function syncHeaderAndFooter() {
  const waHref = getWaHref();
  document.querySelectorAll('[data-ws-wa-link]').forEach((el) => el.setAttribute('href', waHref));
  document.querySelectorAll('[data-ws-name]').forEach((el) => {
    el.textContent = workshopData.name || 'BRKH DENIM';
  });
  document.querySelectorAll('[data-ws-tagline]').forEach((el) => {
    el.textContent = workshopData.tagline || 'RAW AUTHENTIC DURABLE';
  });
  document.querySelectorAll('[data-ws-ig-link]').forEach((el) => {
    if (workshopData.instagram_url) {
      el.setAttribute('href', workshopData.instagram_url);
      el.classList.remove('brkh-hidden');
    } else {
      el.classList.add('brkh-hidden');
    }
  });
  document.querySelectorAll('[data-ws-tiktok-link]').forEach((el) => {
    if (workshopData.tiktok_url) {
      el.setAttribute('href', workshopData.tiktok_url);
      el.classList.remove('brkh-hidden');
    } else {
      el.classList.add('brkh-hidden');
    }
  });
  document.querySelectorAll('[data-ws-maps-link]').forEach((el) => {
    el.setAttribute('href', workshopData.maps_url || DEFAULT_WORKSHOP.maps_url);
  });
}

function renderListView() {
  document.getElementById('blog-list-view')?.classList.remove('brkh-hidden');
  document.getElementById('blog-detail-view')?.classList.add('brkh-hidden');
  document.getElementById('blog-not-found')?.classList.add('brkh-hidden');

  document.title = t('blogPage.listTitle');
  const grid = document.getElementById('blog-archive-grid');
  if (!grid) return;

  const q = searchQuery.trim().toLowerCase();
  const filtered = allPosts.filter((post) => {
    if (activeCategory !== 'all' && post.category !== activeCategory) return false;
    if (q) {
      const hay = `${post.title || ''} ${post.excerpt || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!filtered.length) {
    grid.innerHTML = `
      <div class="brkh-empty-state">
        <p class="brkh-empty-title">${escapeHTML(t('blogPage.emptyTitle'))}</p>
        <p class="brkh-empty-desc">${escapeHTML(t('blogPage.emptyDesc'))}</p>
      </div>`;
    return;
  }

  grid.innerHTML = filtered
    .map((post) => {
      const catLabel = t(`cms.blogCat.${post.category}`) || post.category;
      const dateStr = formatDate(post.published_at || post.created_at);
      return `
      <a href="${escapeHTML(getBlogPostHref(post.slug))}" class="brkh-blog-card">
        <div class="brkh-blog-cover">
          ${
            post.cover_image_url
              ? `<img src="${escapeHTML(post.cover_image_url)}" alt="${escapeHTML(post.title)}" loading="lazy" />`
              : `<span class="brkh-blog-cover-placeholder">BRKH DENIM</span>`
          }
        </div>
        <div class="brkh-blog-body">
          <span class="brkh-meta-cat">${escapeHTML(catLabel)} · ${escapeHTML(dateStr)}</span>
          <h2 class="brkh-blog-title">${escapeHTML(post.title)}</h2>
          ${post.excerpt ? `<p class="brkh-blog-excerpt">${escapeHTML(post.excerpt)}</p>` : ''}
        </div>
      </a>`;
    })
    .join('');
}

function renderDetailView() {
  document.getElementById('blog-list-view')?.classList.add('brkh-hidden');

  if (!activePost) {
    document.getElementById('blog-detail-view')?.classList.add('brkh-hidden');
    document.getElementById('blog-not-found')?.classList.remove('brkh-hidden');
    document.title = t('blogPage.notFoundPageTitle');
    return;
  }

  document.getElementById('blog-not-found')?.classList.add('brkh-hidden');
  document.getElementById('blog-detail-view')?.classList.remove('brkh-hidden');

  document.title = `${activePost.title} | BRKH Denim`;
  const metaDesc = document.querySelector('meta[name="description"]');
  if (metaDesc && activePost.excerpt) metaDesc.setAttribute('content', activePost.excerpt);

  const catLabel = t(`cms.blogCat.${activePost.category}`) || activePost.category;
  const dateStr = formatDate(activePost.published_at || activePost.created_at);

  const metaEl = document.getElementById('article-meta');
  if (metaEl) metaEl.textContent = `${catLabel} · ${dateStr}`;
  const titleEl = document.getElementById('article-title');
  if (titleEl) titleEl.textContent = activePost.title;

  const coverWrap = document.getElementById('article-cover-wrap');
  const coverImg = document.getElementById('article-cover-img');
  if (coverWrap && coverImg) {
    if (activePost.cover_image_url) {
      coverImg.src = activePost.cover_image_url;
      coverImg.alt = activePost.title;
      coverWrap.classList.remove('brkh-hidden');
    } else {
      coverWrap.classList.add('brkh-hidden');
    }
  }

  const extras = Array.isArray(activePost.gallery_images)
    ? activePost.gallery_images.filter(Boolean)
    : [];
  const rendered = renderFormattedProse(activePost.content, extras, activePost.title);
  const proseEl = document.getElementById('article-prose');
  if (proseEl) proseEl.innerHTML = rendered.html;

  lightboxImages = rendered.images;
  const galleryWrap = document.getElementById('article-extra-gallery');
  if (galleryWrap) {
    galleryWrap.classList.add('brkh-hidden');
    galleryWrap.innerHTML = '';
  }

  const shareWa = document.getElementById('article-share-wa');
  if (shareWa) {
    const shareText = `${activePost.title} - ${window.location.href}`;
    shareWa.setAttribute('href', `https://wa.me/?text=${encodeURIComponent(shareText)}`);
  }

  const ctaWa = document.getElementById('article-cta-wa');
  if (ctaWa) {
    ctaWa.setAttribute('href', getWaHref(t('blogPage.waArticleCta', { title: activePost.title })));
  }

  // Related posts
  const relWrap = document.getElementById('article-related-section');
  const relGrid = document.getElementById('article-related-grid');
  if (relWrap && relGrid) {
    if (relatedPosts.length) {
      relWrap.classList.remove('brkh-hidden');
      relGrid.innerHTML = relatedPosts
        .map((post) => {
          const rCat = t(`cms.blogCat.${post.category}`) || post.category;
          const rDate = formatDate(post.published_at || post.created_at);
          return `
          <a href="${escapeHTML(getBlogPostHref(post.slug))}" class="brkh-blog-card">
            <div class="brkh-blog-cover">
              ${
                post.cover_image_url
                  ? `<img src="${escapeHTML(post.cover_image_url)}" alt="${escapeHTML(post.title)}" loading="lazy" />`
                  : `<span class="brkh-blog-cover-placeholder">BRKH DENIM</span>`
              }
            </div>
            <div class="brkh-blog-body">
              <span class="brkh-meta-cat">${escapeHTML(rCat)} · ${escapeHTML(rDate)}</span>
              <h3 class="brkh-blog-title">${escapeHTML(post.title)}</h3>
            </div>
          </a>`;
        })
        .join('');
    } else {
      relWrap.classList.add('brkh-hidden');
    }
  }
}

function openArticleLightbox(idx) {
  const modal = document.getElementById('article-photo-lightbox');
  const img = document.getElementById('article-lightbox-img');
  if (!modal || !img || !lightboxImages.length) return;
  lightboxIndex = Math.max(0, Math.min(idx, lightboxImages.length - 1));
  img.src = lightboxImages[lightboxIndex];
  document.getElementById('article-lightbox-prev')?.classList.toggle('brkh-hidden', lightboxImages.length <= 1);
  document.getElementById('article-lightbox-next')?.classList.toggle('brkh-hidden', lightboxImages.length <= 1);
  modal.classList.remove('brkh-hidden');
  document.body.style.overflow = 'hidden';
}

function closeArticleLightbox() {
  document.getElementById('article-photo-lightbox')?.classList.add('brkh-hidden');
  document.body.style.overflow = '';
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

function syncUI() {
  applyTranslations(document);
  syncHeaderAndFooter();
  if (activeSlug) renderDetailView();
  else renderListView();
  if (window.lucide) window.lucide.createIcons();
}

async function loadData() {
  activeSlug = resolvePostSlug();
  if (!isSupabaseConfigured) {
    syncUI();
    return;
  }

  try {
    if (activeSlug) {
      const { data, error } = await supabase.rpc('get_public_blog_post', {
        p_slug: activeSlug,
        p_workshop_slug: DEFAULT_WORKSHOP_SLUG,
      });
      if (error) throw error;
      if (data?.workshop) workshopData = { ...DEFAULT_WORKSHOP, ...data.workshop };
      if (data?.found && data.post) {
        activePost = data.post;
        relatedPosts = Array.isArray(data.related) ? data.related : [];
      } else {
        activePost = null;
        relatedPosts = [];
      }
    } else {
      const { data, error } = await supabase.rpc('get_public_workshop_site', {
        p_slug: DEFAULT_WORKSHOP_SLUG,
      });
      if (error) throw error;
      if (data?.found) {
        workshopData = { ...DEFAULT_WORKSHOP, ...(data.workshop || {}) };
        allPosts = Array.isArray(data.posts) ? data.posts : [];
      }
    }
  } catch (err) {
    console.warn('Gagal memuat data blog BRKH Denim:', err);
  }
  syncUI();
}

function bindEvents() {
  document.querySelectorAll('[data-mt-lang-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = getLocale() === 'en' ? 'id' : 'en';
      setLocale(next, { persist: true, storageKey: LOCALE_STORAGE_KEY });
      syncUI();
    });
  });

  document.getElementById('mobile-menu-open-btn')?.addEventListener('click', openMobileDrawer);
  document.getElementById('mobile-menu-close-btn')?.addEventListener('click', closeMobileDrawer);
  document.getElementById('mobile-drawer-backdrop')?.addEventListener('click', closeMobileDrawer);
  document.querySelectorAll('#mobile-drawer a').forEach((a) => a.addEventListener('click', closeMobileDrawer));

  document.getElementById('blog-archive-filters')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-blog-filter]');
    if (!btn) return;
    activeCategory = btn.dataset.blogFilter || 'all';
    document.querySelectorAll('#blog-archive-filters [data-blog-filter]').forEach((el) => {
      const active = el === btn;
      el.classList.toggle('is-active', active);
      el.setAttribute('aria-pressed', String(active));
    });
    renderListView();
  });

  document.getElementById('blog-search-input')?.addEventListener('input', (e) => {
    searchQuery = e.target.value || '';
    renderListView();
  });

  document.getElementById('article-copy-link-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    try {
      await navigator.clipboard.writeText(window.location.href);
      const label = btn.querySelector('span');
      if (label) {
        label.textContent = t('common.copied');
        setTimeout(() => {
          label.textContent = t('blogPage.copyLinkBtn');
        }, 1800);
      }
    } catch {
      alert(window.location.href);
    }
  });

  const handleArticlePhotoClick = (e) => {
    const btn = e.target.closest('[data-open-article-photo]');
    if (!btn) return;
    openArticleLightbox(Number(btn.dataset.openArticlePhoto) || 0);
  };
  document.getElementById('article-prose')?.addEventListener('click', handleArticlePhotoClick);
  document.getElementById('article-extra-gallery')?.addEventListener('click', handleArticlePhotoClick);

  document.getElementById('article-lightbox-close')?.addEventListener('click', closeArticleLightbox);
  document.getElementById('article-lightbox-prev')?.addEventListener('click', () => {
    openArticleLightbox((lightboxIndex - 1 + lightboxImages.length) % lightboxImages.length);
  });
  document.getElementById('article-lightbox-next')?.addEventListener('click', () => {
    openArticleLightbox((lightboxIndex + 1) % lightboxImages.length);
  });
  document.getElementById('article-photo-lightbox')?.addEventListener('click', (e) => {
    if (e.target.id === 'article-photo-lightbox') closeArticleLightbox();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeArticleLightbox();
      closeMobileDrawer();
    } else if (!document.getElementById('article-photo-lightbox')?.classList.contains('brkh-hidden')) {
      if (e.key === 'ArrowRight') openArticleLightbox((lightboxIndex + 1) % lightboxImages.length);
      if (e.key === 'ArrowLeft') openArticleLightbox((lightboxIndex - 1 + lightboxImages.length) % lightboxImages.length);
    }
  });

  document.querySelectorAll('[data-blog-back-link]').forEach((a) => {
    a.setAttribute('href', getBlogListHref());
  });
}

document.addEventListener('DOMContentLoaded', () => {
  setLocale(detectPreferredLocale(LOCALE_STORAGE_KEY), { persist: false });
  normalizeLocalLinks();
  bindEvents();
  loadData();
});
