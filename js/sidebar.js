(() => {
  const KEY = 'mendtrack-sidebar';
  const root = document.documentElement;
  const desktop = window.matchMedia('(min-width: 1024px)');
  const $ = (sel) => document.querySelector(sel);
  let lastTrigger = null;

  const tr = (key, fallback) => {
    const api = window.MendTrackI18n;
    return api && typeof api.t === 'function' ? api.t(key) : fallback;
  };

  const syncA11y = () => {
    const collapsed = root.dataset.sidebar === 'collapsed';
    document.querySelectorAll('[data-sidebar-collapse]').forEach((b) => {
      b.setAttribute('aria-expanded', String(!collapsed));
      b.setAttribute(
        'aria-label',
        collapsed
          ? tr('common.expandSidebar', 'Lebarkan menu samping')
          : tr('common.collapseSidebar', 'Ciutkan menu samping')
      );
      b.setAttribute('title', tr('common.toggleSidebarTitle', 'Ciutkan atau lebarkan menu'));
    });
  };

  const setCollapsed = (collapsed) => {
    if (collapsed) root.dataset.sidebar = 'collapsed';
    else delete root.dataset.sidebar;
    try {
      localStorage.setItem(KEY, collapsed ? 'collapsed' : 'expanded');
    } catch (_) {
      // Storage may be unavailable in private browsing.
    }
    syncA11y();
  };

  const setDrawer = (open, restoreFocus = false) => {
    const sidebar = $('#admin-sidebar');
    const wasOpen = Boolean(sidebar?.classList.contains('is-open'));
    sidebar?.classList.toggle('is-open', open);
    $('#sidebar-backdrop')?.classList.toggle('is-open', open);
    document.querySelectorAll('[data-sidebar-open]').forEach((btn) => {
      btn.setAttribute('aria-expanded', String(open));
    });
    if (open) {
      sidebar?.querySelector('button, a')?.focus();
    } else if (wasOpen && restoreFocus && lastTrigger) {
      lastTrigger.focus();
      lastTrigger = null;
    }
    if (wasOpen !== Boolean(open)) {
      document.dispatchEvent(new CustomEvent('mendtrack:drawerchange', { detail: { open: Boolean(open) } }));
    }
  };

  window.MendTrackSidebar = {
    isOpen: () => Boolean($('#admin-sidebar')?.classList.contains('is-open')),
    close: (restoreFocus = false) => setDrawer(false, restoreFocus),
  };

  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-sidebar-collapse]')) {
      return setCollapsed(root.dataset.sidebar !== 'collapsed');
    }
    const openBtn = e.target.closest('[data-sidebar-open]');
    if (openBtn) {
      lastTrigger = openBtn;
      return setDrawer(true);
    }
    if (e.target.closest('[data-sidebar-close]')) {
      return setDrawer(false, true);
    }
    if (!desktop.matches && e.target.closest('#admin-sidebar .mt-sb-item')) {
      setDrawer(false, false);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('#admin-sidebar')?.classList.contains('is-open')) {
      setDrawer(false, true);
    }
  });

  document.addEventListener('mendtrack:localechange', syncA11y);
  desktop.addEventListener?.('change', () => setDrawer(false, false));
  syncA11y();

  // Mobile floating dock: hidden below bottom edge by default; only edge swipe-up from bottom reveals it.
  const dock = $('#mobile-floating-dock');
  const dockHandle = $('#mobile-dock-handle');
  if (dock) {
    const BOTTOM_EDGE_PX = 64;
    let dockVisible = false;
    let touchStartX = 0;
    let touchStartY = 0;
    let touchMode = ''; // 'open-from-edge' | 'close-from-dock' | ''

    const hasBlockingOverlayOpen = () => {
      if ($('#admin-sidebar')?.classList.contains('is-open')) return true;
      return Boolean(document.querySelector('[role="dialog"]:not(.hidden), [role="alertdialog"]:not(.hidden)'));
    };

    const setDockVisible = (visible) => {
      dockVisible = Boolean(visible) && !desktop.matches;
      dock.classList.toggle('is-visible', dockVisible);
      dock.setAttribute('aria-hidden', String(!dockVisible));
      if (dockHandle) {
        dockHandle.classList.toggle('is-hidden', dockVisible);
        dockHandle.setAttribute('aria-expanded', String(dockVisible));
      }
    };

    dockHandle?.addEventListener('click', () => {
      if (!hasBlockingOverlayOpen()) setDockVisible(true);
    });

    dock.addEventListener('click', (e) => {
      if (e.target.closest('.mt-mobile-dock-btn')) {
        setDockVisible(false);
      }
    });

    document.addEventListener('click', (e) => {
      if (!dockVisible) return;
      if (e.target.closest('#mobile-floating-dock') || e.target.closest('#mobile-dock-handle')) return;
      setDockVisible(false);
    });

    document.addEventListener(
      'touchstart',
      (e) => {
        touchMode = '';
        if (desktop.matches || e.touches.length !== 1 || hasBlockingOverlayOpen()) return;
        const t0 = e.touches[0];
        const viewportH = window.visualViewport?.height || window.innerHeight;
        const startedAtBottomEdge =
          Boolean(e.target.closest('#mobile-dock-handle')) ||
          t0.clientY >= viewportH - BOTTOM_EDGE_PX;

        if (!dockVisible && startedAtBottomEdge) {
          touchStartX = t0.clientX;
          touchStartY = t0.clientY;
          touchMode = 'open-from-edge';
        } else if (dockVisible && e.target.closest('#mobile-floating-dock')) {
          touchStartX = t0.clientX;
          touchStartY = t0.clientY;
          touchMode = 'close-from-dock';
        }
      },
      { passive: true }
    );

    document.addEventListener(
      'touchmove',
      (e) => {
        if (!touchMode || desktop.matches || e.touches.length !== 1) return;
        const t1 = e.touches[0];
        const dx = t1.clientX - touchStartX;
        const dy = t1.clientY - touchStartY;
        if (Math.abs(dy) < 28 || Math.abs(dy) <= Math.abs(dx) * 1.1) return;

        if (touchMode === 'open-from-edge' && dy <= -28) {
          setDockVisible(true);
          touchMode = '';
        } else if (touchMode === 'close-from-dock' && dy >= 28) {
          setDockVisible(false);
          touchMode = '';
        }
      },
      { passive: true }
    );

    document.addEventListener(
      'touchend',
      () => {
        touchMode = '';
      },
      { passive: true }
    );

    document.addEventListener('mendtrack:drawerchange', (e) => {
      if (e.detail?.open) setDockVisible(false);
    });

    desktop.addEventListener?.('change', () => setDockVisible(false));
    setDockVisible(false);
  }
})();
