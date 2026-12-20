/**
 * Kotha — Animated Signal Field (Cobalt-style ASCII / Braille Lanes + Gate)
 * Packets travel along converging lanes, cross the vertical gate, and resolve
 * from raw WebSocket frames into clean chat states. 100% theme-colored.
 */
(function () {
  'use strict';

  const canvas = document.getElementById('ambient-field');
  if (!canvas || !canvas.getContext) return;
  const ctx = canvas.getContext('2d');

  const CW = 8;
  const CH = 16;
  const MONO = 'ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, monospace';
  const RAMP = [' ', '·', ':', '-', '=', '+', '*', '#', '%', '@'];
  const BRAILLE = [' ', '⠁', '⠃', '⠇', '⡇', '⣇', '⣧', '⣷', '⣿', '⣿'];
  const SCRAMBLE = '#%*+=?/\\<>{}[]:;';
  const GLYPHS = [...RAMP.slice(1), ...BRAILLE.slice(1, 9), '┊', '┼', '┬', '┴'];
  const TINT_OF = [0, 0, 0, 1, 1, 2, 2, 3, 3, 3];

  const EVENTS = [
    { name: 'matched', raw: '{"t":"match","room":"live"}' },
    { name: 'connected', raw: '{"t":"enter","slot":"a"}' },
    { name: 'hello', raw: '{"t":"msg","text":"hi"}' },
    { name: 'typing', raw: '{"t":"typing","on":true}' },
    { name: 'delivered', raw: '{"t":"msg_ack","ok":1}' },
    { name: 'seen', raw: '{"t":"seen","peer":1}' },
    { name: 'next', raw: '{"t":"requeue","fast":1}' },
    { name: 'wiped', raw: '{"t":"leave","log":0}' },
  ];

  const reduceMotion = window.matchMedia
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : { matches: false };

  /* Seeded gradient noise for consistent organic wave flow */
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

  const gi = (g) => GLYPHS.indexOf(g);
  const RAMP_I = RAMP.map((g) => (g === ' ' ? -1 : gi(g)));
  const BR_I = BRAILLE.map((g) => (g === ' ' ? -1 : gi(g)));
  const GATE_I = gi('┊');
  const CROSS_I = gi('┼');
  const CAP_T = gi('┬');
  const CAP_B = gi('┴');

  const tok = (name, fallback) =>
    getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;

  function buildAtlas(tints, dpr) {
    const c = document.createElement('canvas');
    c.width = GLYPHS.length * CW * dpr;
    c.height = tints.length * CH * dpr;
    const x = c.getContext('2d');
    x.scale(dpr, dpr);
    x.font = `400 12.5px ${MONO}`;
    x.textAlign = 'center';
    x.textBaseline = 'middle';
    tints.forEach((tint, r) => {
      x.fillStyle = tint;
      GLYPHS.forEach((g, i) => {
        x.fillText(g, i * CW + CW / 2, r * CH + CH / 2 + 0.5);
      });
    });
    return c;
  }

  let W = 0;
  let H = 0;
  let cols = 0;
  let rows = 0;
  let dpr = 1;
  let wide = true;
  let sheet = null;
  let colors = null;
  let CALM = new Float32Array(0);
  let YC = new Float32Array(0);
  let SG = new Float32Array(0);
  let AM = new Float32Array(0);
  let gate = 0;
  let nb = 5;
  let yLeft = [];
  let yGate = [];
  let laneRow = [];
  let gTop = 0;
  let gBot = 0;
  let packets = [];
  let laneNext = [];
  let flash = [];
  let spawned = 0;
  let clock = 0;
  let lastFrame = 0;
  let rafId = 0;
  let resizeTimer = 0;
  const pointer = { x: -1e4, y: -1e4, tx: -1e4, ty: -1e4, k: 0, tk: 0 };

  function loadColors() {
    colors = {
      paper: tok('--bg-0', '#0C0B0A'),
      ink: tok('--text-primary', '#F2ECE4'),
      muted: tok('--text-muted', '#91897E'),
      accent: tok('--accent', '#DF8B5A'),
      g1: tok('--glyph-1', 'rgba(145, 137, 126, 0.14)'),
      g2: tok('--glyph-2', 'rgba(145, 137, 126, 0.24)'),
      g3: tok('--glyph-3', 'rgba(223, 139, 90, 0.22)'),
      g4: tok('--glyph-4', 'rgba(223, 139, 90, 0.36)'),
    };
    const tints = [colors.g1, colors.g2, colors.g3, colors.g4, colors.accent];
    sheet = buildAtlas(tints, dpr);
  }

  function makePacket(lane, ev, x) {
    const label = ' ' + ev.name + ' ';
    const raw = ev.raw;
    const len = raw.length;
    const cross = new Float32Array(len).fill(NaN);
    for (let i = 0; i < len; i++) {
      if (Math.floor(x) + i >= gate) cross[i] = -10;
    }
    spawned++;
    return {
      lane,
      ev,
      label,
      raw,
      len,
      x,
      speed: 7.5 + ((spawned * 3) % 5),
      cross,
      alpha: 1,
      doneAt: 0,
    };
  }

  function seedPackets() {
    packets = [];
    spawned = 0;
    const span = Math.max(20, cols - gate);
    const plan = [
      { lane: 0, ev: 0, x: cols * 0.16 },
      { lane: 0, ev: 4, x: gate + span * 0.42 },
      { lane: 1, ev: 2, x: gate + span * 0.10 },
      { lane: 2, ev: 1, x: gate - 16 },
      { lane: 3, ev: 3, x: gate + span * 0.30 },
      { lane: 4, ev: 5, x: gate - 26 },
      { lane: 4, ev: 6, x: gate + span * 0.48 },
    ];
    plan.forEach((p) => {
      if (p.lane < nb) packets.push(makePacket(p.lane, EVENTS[p.ev], p.x));
    });
    for (let i = 0; i < nb; i++) laneNext[i] = clock + 1.0 + i * 0.8;
  }

  function computeCalm() {
    CALM = new Float32Array(cols * rows);
    const copy = document.querySelector('.hero-copy');
    const cr = copy ? copy.getBoundingClientRect() : null;
    for (let y = 0; y < rows; y++) {
      const py = y * CH + CH / 2;
      for (let x = 0; x < cols; x++) {
        const px = x * CW + CW / 2;
        let m = 0;
        if (cr && cr.width > 0 && cr.height > 0) {
          const dx = Math.max(cr.left - 24 - px, 0, px - (cr.right + 32));
          const dy = Math.max(cr.top - 16 - py, 0, py - (cr.bottom + 16));
          const d = Math.hypot(dx, dy);
          m = d <= 0 ? 1 : Math.max(0, 1 - d / 68);
        }
        CALM[y * cols + x] = m * m * (3 - 2 * m);
      }
    }
  }

  function layout() {
    W = window.innerWidth;
    H = window.innerHeight;
    wide = W >= 900;
    dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.width = W + 'px';
    canvas.style.height = H + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    cols = Math.ceil(W / CW);
    rows = Math.ceil(H / CH);

    loadColors();
    computeCalm();

    gate = Math.round((wide ? W * 0.44 : W * 0.34) / CW);
    nb = wide ? (H > 760 ? 6 : 5) : 4;
    const top = wide ? H * 0.12 : H * 0.18;
    const bottom = wide ? H * 0.88 : H * 0.82;
    const spacing = (wide ? 4.5 : 3.5) * CH;
    const mid = H * 0.48;

    yLeft = [];
    yGate = [];
    laneRow = [];
    for (let i = 0; i < nb; i++) {
      yLeft.push(top + ((bottom - top) * (i + 0.5)) / nb);
      const row = Math.round((mid + (i - (nb - 1) / 2) * spacing) / CH - 0.5);
      laneRow.push(row);
      yGate.push(row * CH + CH / 2);
    }
    gTop = Math.max(0, laneRow[0] - 2);
    gBot = Math.min(rows - 1, laneRow[nb - 1] + 2);
    YC = new Float32Array(nb * cols);
    SG = new Float32Array(nb * cols);
    AM = new Float32Array(nb * cols);

    seedPackets();
    draw(clock);
  }

  function computeBands(t) {
    const k = pointer.k;
    const mx = pointer.x;
    const my = pointer.y;
    const R = 180;
    for (let i = 0; i < nb; i++) {
      for (let c = 0; c < cols; c++) {
        const px = c * CW + CW / 2;
        const j = i * cols + c;
        let yc;
        let sg;
        let am;
        if (c < gate) {
          let s = Math.max(0, Math.min(1, (px - gate * CW * 0.25) / (gate * CW * 0.65)));
          s = s * s * (3 - 2 * s);
          const wave = noise((px - t * 28) / 250, i * 3.7 + 0.5) * 95 * (1 - s);
          yc = yLeft[i] + (yGate[i] - yLeft[i]) * s + wave;
          sg = (1 - s) * (24 + 16 * (0.5 + noise((px - t * 38) / 170, i * 5.1 + 9))) + s * 8;
          am = Math.min(1, 0.45 + 0.65 * (0.5 + noise((px - t * 44) / 145, i * 7.3 + 3)));
          am = am * (1 - s * 0.25) + s * 0.25;
        } else {
          yc = yGate[i];
          sg = 7;
          am = 0.42 + 0.14 * Math.sin((px - t * 72) / 48 + i);
        }
        if (k > 0.01) {
          const dx = px - mx;
          const dy = yc - my;
          const d = Math.hypot(dx, dy);
          if (d < R) {
            const f = Math.pow(1 - d / R, 2) * k;
            yc += (dy >= 0 ? 1 : -1) * f * 38;
            am = Math.min(1, am * (1 + f * 0.65));
          }
        }
        YC[j] = yc;
        SG[j] = sg;
        AM[j] = am;
      }
    }
  }

  function rowAt(i, c) {
    const cc = Math.max(0, Math.min(cols - 1, c));
    return Math.round(YC[i * cols + cc] / CH - 0.5);
  }

  function step(dt, now) {
    for (const p of packets) {
      if (!p.doneAt) {
        p.x += p.speed * dt;
        if (p.x >= cols + 2) {
          p.doneAt = now;
          p.alpha = 0;
        }
      }
      for (let i = 0; i < p.len; i++) {
        if (Number.isNaN(p.cross[i]) && Math.floor(p.x) + i >= gate) {
          p.cross[i] = now;
          flash[p.lane] = now;
        }
      }
    }
    packets = packets.filter((p) => p.alpha > 0);

    for (let i = 0; i < nb; i++) {
      if (now < (laneNext[i] || 0)) continue;
      if (packets.some((p) => p.lane === i && p.x < 10)) {
        laneNext[i] = now + 0.6;
        continue;
      }
      const ev = EVENTS[(spawned * 3 + i) % EVENTS.length];
      packets.push(makePacket(i, ev, -ev.raw.length - 6));
      laneNext[i] = now + 3.0 + ((spawned * 1.4 + i * 0.85) % 3.8);
    }
  }

  function putGlyph(gIdx, tintRow, col, row) {
    if (gIdx < 0 || col < 0 || col >= cols || row < 0 || row >= rows) return;
    const sw = CW * dpr;
    const sh = CH * dpr;
    ctx.drawImage(sheet, gIdx * sw, tintRow * sh, sw, sh, col * CW, row * CH, CW, CH);
  }

  function draw(now) {
    if (!sheet || cols === 0 || rows === 0) return;
    ctx.clearRect(0, 0, W, H);
    computeBands(now);

    /* 1. Draw converging ASCII / Braille wave lanes */
    for (let y = 0; y < rows; y++) {
      const py = y * CH + CH / 2;
      for (let x = 0; x < cols; x++) {
        const calm = CALM[y * cols + x];
        if (calm > 0.92) continue;

        let best = 0;
        for (let i = 0; i < nb; i++) {
          const j = i * cols + x;
          const d = (py - YC[j]) / SG[j];
          if (Math.abs(d) > 2.2) continue;
          const v = Math.exp(-d * d) * AM[j];
          if (v > best) best = v;
        }
        best *= 1 - calm * 0.88;
        if (best < 0.08) continue;

        const lvl = Math.min(9, Math.floor(best * 9.5));
        const right = x >= gate;
        const gIdx = right ? BR_I[lvl] : RAMP_I[lvl];
        if (gIdx < 0) continue;
        const tint = TINT_OF[lvl];
        putGlyph(gIdx, tint, x, y);
      }
    }

    /* 2. Draw vertical gate column */
    for (let y = gTop; y <= gBot; y++) {
      const isCapT = y === gTop;
      const isCapB = y === gBot;
      const laneIdx = laneRow.indexOf(y);
      let tint = 1;
      if (laneIdx >= 0 && flash[laneIdx] && now - flash[laneIdx] < 0.55) {
        tint = 4;
      }
      const gIdx = isCapT ? CAP_T : isCapB ? CAP_B : laneIdx >= 0 ? CROSS_I : GATE_I;
      putGlyph(gIdx, tint, gate, y);
    }

    /* 3. Draw flowing packet labels resolving at the gate */
    ctx.font = `500 11.5px ${MONO}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    for (const p of packets) {
      const baseCol = Math.floor(p.x);
      const isRight = baseCol >= gate;
      const str = isRight ? p.label : p.raw;
      const len = str.length;
      for (let i = 0; i < len; i++) {
        const col = baseCol + i;
        if (col < 0 || col >= cols) continue;
        const row = rowAt(p.lane, col);
        if (row < 0 || row >= rows) continue;
        if (CALM[row * cols + col] > 0.72) continue;

        const crossedAt = i < p.cross.length ? p.cross[i] : NaN;
        let ch = str[i];
        let color = colors.muted;
        if (col >= gate) {
          const age = Number.isNaN(crossedAt) ? 0 : now - crossedAt;
          if (age >= 0 && age < 0.22 && ch !== ' ') {
            ch = SCRAMBLE[(col + Math.floor(now * 28)) % SCRAMBLE.length];
            color = colors.accent;
          } else {
            color = colors.accent;
          }
        }
        ctx.globalAlpha = col >= gate ? 0.78 : 0.42;
        ctx.fillStyle = color;
        ctx.fillText(ch, col * CW + 1, row * CH + CH / 2 + 0.5);
      }
    }
    ctx.globalAlpha = 1;
  }

  function shouldAnimate() {
    if (document.hidden || reduceMotion.matches) return false;
    const landing = document.getElementById('view-landing');
    return Boolean(landing && !landing.hidden && landing.classList.contains('is-active'));
  }

  function tick(now) {
    if (!shouldAnimate()) {
      rafId = 0;
      return;
    }
    rafId = requestAnimationFrame(tick);
    if (now - lastFrame < 33) return; // ~30fps smooth Cobalt motion
    const dt = lastFrame ? Math.min(0.08, (now - lastFrame) / 1000) : 0.033;
    lastFrame = now;
    clock += dt;
    pointer.x += (pointer.tx - pointer.x) * 0.14;
    pointer.y += (pointer.ty - pointer.y) * 0.14;
    pointer.k += (pointer.tk - pointer.k) * 0.08;
    step(dt, clock);
    draw(clock);
  }

  function syncLoop() {
    if (shouldAnimate()) {
      canvas.classList.remove('is-dimmed');
      if (!rafId) {
        lastFrame = 0;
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
    pointer.tk = 1;
  }, { passive: true });

  window.addEventListener('pointerleave', () => {
    pointer.tk = 0;
  }, { passive: true });

  document.addEventListener('visibilitychange', syncLoop);

  const themeObserver = new MutationObserver(() => {
    loadColors();
    draw(clock);
  });
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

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
