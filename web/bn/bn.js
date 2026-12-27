(function () {
  'use strict';

  const html = document.documentElement;
  const themeBtn = document.getElementById('theme-toggle-top');
  const headerOnline = document.getElementById('header-online-count');
  const heroOnline = document.getElementById('hero-online-count');
  const metaTheme = document.getElementById('meta-theme-color');

  try {
    const saved = JSON.parse(localStorage.getItem('ts_prefs') || '{}');
    if (typeof saved.darkMode === 'boolean') {
      html.setAttribute('data-theme', saved.darkMode ? 'dark' : 'light');
      if (metaTheme) metaTheme.setAttribute('content', saved.darkMode ? '#0C0B0A' : '#F3EFE9');
    }
  } catch {}

  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      const nextDark = html.getAttribute('data-theme') !== 'dark';
      html.setAttribute('data-theme', nextDark ? 'dark' : 'light');
      if (metaTheme) metaTheme.setAttribute('content', nextDark ? '#0C0B0A' : '#F3EFE9');
      try {
        const saved = JSON.parse(localStorage.getItem('ts_prefs') || '{}');
        saved.darkMode = nextDark;
        localStorage.setItem('ts_prefs', JSON.stringify(saved));
      } catch {}
    });
  }

  function updateOnline() {
    if (!window.KOTHA_CONFIG || !window.KOTHA_CONFIG.STATS_URL) return;
    fetch(window.KOTHA_CONFIG.STATS_URL, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data || typeof data.online !== 'number') return;
        const text = data.online.toLocaleString('en-US');
        if (headerOnline) headerOnline.textContent = text;
        if (heroOnline) heroOnline.textContent = text;
      })
      .catch(() => {});
  }

  updateOnline();
  setInterval(() => {
    if (!document.hidden) updateOnline();
  }, 15000);
})();
