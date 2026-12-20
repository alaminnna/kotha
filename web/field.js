/**
 * Kotha — Lightweight ASCII / Braille Signal Field Canvas
 * Inspired by Hallmark Cobalt's character-grid field.
 * Zero dependencies · Theme-reactive · Pauses off-landing / hidden tabs / reduced motion.
 */
(function () {
  'use strict';

  const canvas = document.getElementById('ambient-field');
  if (!canvas || !canvas.getContext) return;
  const ctx = canvas.getContext('2d');

  const CW = 10;
  const CH = 18;
  const MONO = 'ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, monospace';
  const RAMP = [' ', '·', ':', '-', '=', '+', '*', '⠁', '⠃', '⠇', '⡇'];
  const GLYPHS = ['·', ':', '-', '=', '+', '*', '⠁', '⠃', '⠇', '⡇', '┊'];
  const TINT_OF = [0, 0, 0, 1, 1, 2, 2, 1, 2, 3, 3];
  const reduceMotion = window.matchMedia
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : { matches: false };

  /* Seeded gradient noise for consistent organic flow */
  const P = new Uint8Array(512);
  (function seedNoise() {
    const p = Array.from({ length: 256 }, (_, i) => i);
    let s = 1042;
    const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
    for (let i = 255; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      const t = p[i];
      p[i] = p[j];
      p[j] = t;
    }
    for (let i = 0; i < 512; i++) P[i] = p[i & 255];
  })();

  const GX = [1, -1, 1, -1, 1, -1, 0, 0];
  const GY = [1, 1, -1, -1, 0, 0, 1, -1];

  function noise(x, y) {
    const X = Math.floor(x);
    const Y = Math.floor(y);
    const xf = x - X;
    const yf = y - Y;
    const xi = X & 255;
    const yi = Y & 255;
    const u = xf * xf * xf * (xf * (xf * 6 - 15) + 10);
    const v = yf * yf * yf * (yf * (yf * 6 - 15) + 10);
    const aa = P[P[xi] + yi] & 7;
    const ab = P[P[xi] + yi + 1] & 7;
    const ba = P[P[xi + 1] + yi] & 7;
    const bb = P[P[xi + 1] + yi + 1] & 7;
    const n00 = GX[aa] * xf + GY[aa] * yf;
    const n10 = GX[ba] * (xf - 1) + GY[ba] * yf;
    const n01 = GX[ab] * xf + GY[ab] * (yf - 1);
    const n11 = GX[bb] * (xf - 1) + GY[bb] * (yf - 1);
    const a = n00 + u * (n10 - n00);
    const b = n01 + u * (n11 - n01);
    return a + v * (b - a);
  }

  function fieldAt(px, py, t) {
    return (
      0.48 +
      0.62 * noise(px / 280 + t * 0.032, py / 220 - t * 0.014) +
      0.28 * noise(px / 115 - t * 0.055, py / 98 + t * 0.021)
    );
  }

  let W = 0;
  let H = 0;
  let cols = 0;
  let rows = 0;
  let dpr = 1;
  let atlas = null;
  let calm = new Float32Array(0);
  let rafId = 0;
  let lastDraw = 0;
  let clock = 0;
  let resizeTimer = 0;
  const pointer = { x: -1e4, y: -1e4, tx: -1e4, ty: -1e4 };

  const tok = (name, fallback) =>
    getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;

  function buildAtlas() {
    const tints = [
      tok('--glyph-1', 'rgba(145, 137, 126, 0.14)'),
      tok('--glyph-2', 'rgba(145, 137, 126, 0.24)'),
      tok('--glyph-3', 'rgba(34, 197, 94, 0.30)'),
      tok('--glyph-4', 'rgba(223, 139, 90, 0.34)'),
    ];
    const c = document.createElement('canvas');
    c.width = GLYPHS.length * CW * dpr;
    c.height = tints.length * CH * dpr;
    const x = c.getContext('2d');
    x.scale(dpr, dpr);
    x.font = `500 12.5px ${MONO}`;
    x.textAlign = 'center';
    x.textBaseline = 'middle';
    tints.forEach((tint, row) => {
      x.fillStyle = tint;
      GLYPHS.forEach((g, idx) => {
        x.fillText(g, idx * CW + CW / 2, row * CH + CH / 2 + 0.5);
      });
    });
    atlas = c;
  }

  function computeCalm() {
    calm = new Float32Array(cols * rows);
    const copy = document.querySelector('.hero-copy');
    const cr = copy ? copy.getBoundingClientRect() : null;
    for (let y = 0; y < rows; y++) {
      const py = y * CH + CH / 2;
      for (let x = 0; x < cols; x++) {
        const px = x * CW + CW / 2;
        let k = 1;
        // Soft quiet mask behind hero headline/copy for crisp readability
        if (cr && cr.width > 0 && cr.height > 0) {
          const dx = Math.max(cr.left - 36 - px, 0, px - (cr.right + 44));
          const dy = Math.max(cr.top - 28 - py, 0, py - (cr.bottom + 28));
          const d = Math.hypot(dx, dy);
          if (d < 120) {
            k = Math.min(k, Math.max(0.14, d / 120));
          }
        }
        // Subtle fade at the very bottom so footer stays crisp
        const fromBottom = H - py;
        if (fromBottom < 90) {
          k *= Math.max(0.2, fromBottom / 90);
        }
        calm[y * cols + x] = k;
      }
    }
  }

  function layout() {
    W = window.innerWidth;
    H = window.innerHeight;
    dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.width = W + 'px';
    canvas.style.height = H + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    cols = Math.ceil(W / CW);
    rows = Math.ceil(H / CH);
    buildAtlas();
    computeCalm();
    draw(clock);
  }

  function shouldAnimate() {
    if (document.hidden || reduceMotion.matches) return false;
    const landing = document.getElementById('view-landing');
    return Boolean(landing && !landing.hidden && landing.classList.contains('is-active'));
  }

  function draw(t) {
    if (!atlas || cols === 0 || rows === 0) return;
    ctx.clearRect(0, 0, W, H);
    const sw = CW * dpr;
    const sh = CH * dpr;
    const px = pointer.x;
    const py = pointer.y;

    for (let y = 0; y < rows; y++) {
      const cy = y * CH;
      const midY = cy + CH / 2;
      for (let x = 0; x < cols; x++) {
        const cx = x * CW;
        const midX = cx + CW / 2;
        const ck = calm[y * cols + x];
        let v = fieldAt(midX, midY, t) * ck;

        // Gentle pointer ripple glow
        const dist = Math.hypot(midX - px, midY - py);
        if (dist < 130) {
          v += (1 - dist / 130) * 0.34;
        }

        const idx = Math.floor(v * (RAMP.length - 1));
        if (idx <= 0) continue;
        const clamped = Math.min(RAMP.length - 1, idx);
        const gi = clamped - 1;
        let tintRow = TINT_OF[clamped];

        // Occasional subtle signal pulse along horizontal wave bands
        if (dist < 100) tintRow = 2; // live green glint near cursor
        else if (Math.sin(t * 0.9 + x * 0.14 - y * 0.22) > 0.965 && clamped >= 4) tintRow = 2;

        ctx.drawImage(atlas, gi * sw, tintRow * sh, sw, sh, cx, cy, CW, CH);
      }
    }
  }

  function tick(now) {
    if (!shouldAnimate()) {
      rafId = 0;
      return;
    }
    rafId = requestAnimationFrame(tick);
    if (now - lastDraw < 48) return; // ~20fps: silky calm, near-zero CPU
    const dt = lastDraw ? Math.min(0.1, (now - lastDraw) / 1000) : 0.048;
    lastDraw = now;
    clock += dt;
    pointer.x += (pointer.tx - pointer.x) * 0.16;
    pointer.y += (pointer.ty - pointer.y) * 0.16;
    draw(clock);
  }

  function syncLoop() {
    if (shouldAnimate()) {
      canvas.classList.remove('is-dimmed');
      if (!rafId) {
        lastDraw = 0;
        rafId = requestAnimationFrame(tick);
      }
    } else {
      canvas.classList.add('is-dimmed');
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    }
  }

  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(layout, 120);
  }, { passive: true });

  window.addEventListener('pointermove', (e) => {
    pointer.tx = e.clientX;
    pointer.ty = e.clientY;
  }, { passive: true });

  window.addEventListener('pointerleave', () => {
    pointer.tx = -1e4;
    pointer.ty = -1e4;
  }, { passive: true });

  document.addEventListener('visibilitychange', syncLoop);

  const observer = new MutationObserver(() => {
    buildAtlas();
    computeCalm();
    draw(clock);
    syncLoop();
  });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  const landing = document.getElementById('view-landing');
  if (landing) {
    const viewObserver = new MutationObserver(syncLoop);
    viewObserver.observe(landing, { attributes: true, attributeFilter: ['class', 'hidden'] });
  }

  if (reduceMotion.addEventListener) {
    reduceMotion.addEventListener('change', syncLoop);
  }

  layout();
  syncLoop();
})();
