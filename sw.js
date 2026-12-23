const CACHE_NAME = 'mendtrack-shell-v77-blog-manual-inline-compact';
const APP_SHELL = [
  '/admin.html',
  '/index.html',
  '/blog.html',
  '/shop.html',
  '/guide.html',
  '/terms.html',
  '/privacy.html',
  '/contact.html',
  '/track.html',
  '/css/tailwind.css',
  '/css/theme.css',
  '/css/brkh-editorial.css',
  '/js/theme-toggle.js',
  '/js/sidebar.js',
  '/js/i18n.js',
  '/js/public-site.js',
  '/js/brkh-home.js',
  '/js/brkh-blog.js',
  '/js/brkh-shop.js',
  '/js/admin-cms.js',
  '/js/admin-shop.js',
  '/js/qr-svg.js',
  '/js/voucher-card.js',
  '/js/pin-canvas.js',
  '/js/config.js',
  '/js/utils.js',
  '/js/store-settings.js',
  '/js/supabase-client.js',
  '/js/storage-draft.js',
  '/js/admin-panel.js',
  '/js/public-tracker.js',
  '/manifest.webmanifest',
  '/icons/01-primary-horizontal-transparent.png',
  '/icons/03-reversed-horizontal-dark-background.png',
  '/icons/04-symbol-only-transparent.png',
  '/icons/app-icon-32.png',
  '/icons/app-icon-180.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/assets/brkh-logo-dark.png',
  '/assets/brkh-logo-light.png',
  '/assets/brkh-icon-64.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (
    url.pathname === '/embed' ||
    url.pathname.startsWith('/embed/') ||
    url.pathname === '/embed.html' ||
    url.pathname.startsWith('/api/') ||
    url.pathname === '/robots.txt' ||
    url.pathname === '/sitemap.xml' ||
    url.pathname.startsWith('/rest/') ||
    url.pathname.startsWith('/auth/') ||
    url.pathname.includes('/functions/') ||
    url.pathname.includes('/storage/')
  ) {
    return;
  }

  // Network-first (bypassing stale HTTP disk cache) for HTML/JS/CSS so PWA reloads immediately pick up new deploys.
  const isAppCode = request.mode === 'navigate' || /\.(?:html|js|css|webmanifest)$/.test(url.pathname);
  if (isAppCode) {
    event.respondWith(
      fetch(request, { cache: 'no-cache' })
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() =>
          caches.match(request).then((cached) => {
            if (cached) return cached;
            if (request.mode === 'navigate') {
              if (url.pathname.startsWith('/t/')) return caches.match('/track.html');
              if (url.pathname === '/blog' || url.pathname.startsWith('/blog/')) return caches.match('/blog.html');
              if (url.pathname.startsWith('/admin')) return caches.match('/admin.html');
              if (url.pathname === '/guide' || url.pathname.startsWith('/guide/') || url.pathname === '/panduan') return caches.match('/guide.html');
              if (url.pathname === '/terms') return caches.match('/terms.html');
              if (url.pathname === '/privacy') return caches.match('/privacy.html');
              if (url.pathname === '/contact') return caches.match('/contact.html');
              return caches.match('/index.html');
            }
            return Response.error();
          })
        )
    );
    return;
  }

  event.respondWith(
    caches.match(request).then(
      (cached) =>
        cached ||
        fetch(request).then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
    )
  );
});
