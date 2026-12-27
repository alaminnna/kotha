/**
 * Kotha — Production Anonymous Random Chat Client (Vanilla ES6+)
 * Zero frameworks · Zero mock/demo code · Strictly zero `innerHTML`
 */
(function () {
  'use strict';

  const CONFIG = typeof window !== 'undefined' ? window.KOTHA_CONFIG : undefined;
  if (!CONFIG) return;

  const textEncoder = new TextEncoder();
  const reducedMotionQuery = window.matchMedia
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : { matches: false };

  const isReducedMotion = () => Boolean(reducedMotionQuery.matches);
  const $ = (id) => document.getElementById(id);

  function createEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  const clamp = (n, min, max) => Math.min(Math.max(n, min), max);
  const formatNumber = (n) => Number(n).toLocaleString('en-US');

  function formatClock(ts) {
    try {
      return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(new Date(ts));
    } catch {
      const d = new Date(ts);
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    }
  }

  function formatDuration(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60]
      .map((v) => String(v).padStart(2, '0'))
      .join(':');
  }

  const byteLength = (str) => textEncoder.encode(str).length;

  function readStorage(key, fallback) {
    try {
      const raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function writeStorage(key, value) {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
    } catch {}
  }

  function removeStorage(key) {
    try {
      window.localStorage.removeItem(key);
    } catch {}
  }

  /* State */
  const savedPrefs = readStorage(CONFIG.STORAGE_KEYS.PREFS, {});
  const state = {
    view: 'landing',
    prefs: {
      darkMode: typeof savedPrefs.darkMode === 'boolean' ? savedPrefs.darkMode : true,
      sound: typeof savedPrefs.sound === 'boolean' ? savedPrefs.sound : false,
      alerts: typeof savedPrefs.alerts === 'boolean' ? savedPrefs.alerts : false,
    },
    turnstileWidgetId: null,
    turnstileToken: null,
    queuePass: null,
    onlineCount: 0,
    partnerConnected: false,
    e2eReady: false,
    e2eStatus: 'idle',
    typingSentActive: false,
    typingIdleTimer: null,
    sentTimestamps: [],
    nextCooldownUntil: 0,
    nextConfirmTimer: null,
    nextConfirmArmed: false,
    strikes: 0,
    banTimerId: null,
    viewTransitionTimer: null,
    menuCloseTimer: null,
    modalCloseTimer: null,
    queueHintTimerId: null,
    queueSwapTimerId: null,
    queueSlowTimerId: null,
    nextRequeueFallbackTimer: null,
    connectTimeoutId: null,
    matchTransitionTimer: null,
    connPillTimerId: null,
    unreadCount: 0,
    baseTitle: document.title,
    chatBuffer: [],
    messageMap: new Map(),
    seenIncomingIds: new Set(),
    outbox: new Map(),
    msgSeq: 0,
    replyTo: null,
    activePickerMsgId: null,
    lastSentMetaNode: null,
    lastSender: null,
  };

  /* DOM Cache */
  const dom = {
    html: document.documentElement,
    metaThemeColor: $('meta-theme-color'),
    metaRobots: $('meta-robots'),
    appShell: $('app-shell'),
    topBar: $('top-bar'),
    siteFooter: $('site-footer'),
    brandHomeBtn: $('brand-home-btn'),
    themeToggleTop: $('theme-toggle-top'),
    headerOnline: $('header-online-count'),
    heroOnline: $('hero-online-count'),
    chatOnline: $('chat-online-count'),
    previewRegionBadge: $('preview-region-badge'),
    heroPreviewStream: $('hero-preview-stream'),
    heroPreviewTyping: $('hero-preview-typing'),
    views: {
      landing: $('view-landing'),
      rules: $('view-rules'),
      queue: $('view-queue'),
      chat: $('view-chat'),
    },
    landingStartBtn: $('landing-start-btn'),
    rulesBackBtn: $('rules-back-btn'),
    agreeCheckbox: $('agree-checkbox'),
    turnstileContainer: $('turnstile-container'),
    rulesStartBtn: $('rules-start-btn'),
    queueCard: $('queue-card'),
    queueTitle: $('queue-title'),
    queueMeta: $('queue-meta'),
    queueCancelBtn: $('queue-cancel-btn'),
    chatStatusDot: $('chat-status-dot'),
    chatStatusTitle: $('chat-status-title'),
    chatRegionBadge: $('chat-region-badge'),
    e2eBadge: $('e2e-badge'),
    e2eBadgeLabel: $('e2e-badge-label'),
    connPill: $('conn-pill'),
    deskSoundBtn: $('desk-sound-btn'),
    deskEndBtn: $('desk-end-btn'),
    chatMenuBtn: $('chat-menu-btn'),
    sheetBackdrop: $('sheet-backdrop'),
    sheetHandle: $('sheet-handle'),
    chatMenu: $('chat-menu'),
    menuEndBtn: $('menu-end-btn'),
    menuSoundBtn: $('menu-sound-btn'),
    menuThemeBtn: $('menu-theme-btn'),
    menuAlertsBtn: $('menu-alerts-btn'),
    menuReportBtn: $('menu-report-btn'),
    menuBlockBtn: $('menu-block-btn'),
    chatStream: $('chat-stream'),
    typingIndicator: $('typing-indicator'),
    chatComposer: $('chat-composer'),
    nextBtn: $('next-btn'),
    nextBtnLabel: $('next-btn-label'),
    messageInput: $('message-input'),
    charCounter: $('char-counter'),
    sendBtn: $('send-btn'),
    replyPreview: $('reply-preview'),
    replyPreviewSender: $('reply-preview-sender'),
    replyPreviewText: $('reply-preview-text'),
    replyCancelBtn: $('reply-cancel-btn'),
    reactionPicker: $('reaction-picker'),
    banOverlay: $('ban-overlay'),
    banReason: $('ban-reason'),
    banCountdown: $('ban-countdown'),
    infoOverlay: $('info-overlay'),
    infoModalTitle: $('info-modal-title'),
    infoModalBody: $('info-modal-body'),
    infoModalClose: $('info-modal-close'),
    toastContainer: $('toast-container'),
  };

  /* Haptics & Web Audio API */
  const haptics = {
    patterns: Object.freeze({
      tap: 8,
      send: 10,
      next: [10, 24, 10],
      sheetOpen: 12,
      match: [15, 40, 15],
      warning: [22, 40, 22],
      error: [38, 35, 38],
      ban: [55, 45, 55, 45, 70],
    }),
    trigger(name) {
      if (isReducedMotion() || typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;
      const p = this.patterns[name];
      if (!p) return;
      try { navigator.vibrate(p); } catch {}
    },
  };

  const soundEngine = (function () {
    let ctx = null;
    let masterFilter = null;

    function getBus() {
      if (!state.prefs.sound) return null;
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      if (!ctx) {
        ctx = new AudioCtx();
        masterFilter = ctx.createBiquadFilter();
        masterFilter.type = 'lowpass';
        masterFilter.frequency.value = 2800;
        masterFilter.Q.value = 0.7;
        masterFilter.connect(ctx.destination);
      }
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      return { ctx, out: masterFilter };
    }

    function voice(opts) {
      const bus = getBus();
      if (!bus) return;
      try {
        const audio = bus.ctx;
        const start = audio.currentTime + (opts.offsetMs || 0) / 1000;
        const dur = opts.durationMs / 1000;
        const attack = Math.min((opts.attackMs || 6) / 1000, dur * 0.45);
        const osc = audio.createOscillator();
        const gain = audio.createGain();
        osc.type = opts.type || 'sine';
        osc.frequency.setValueAtTime(opts.freqStart, start);
        if (opts.freqEnd && opts.freqEnd !== opts.freqStart) {
          osc.frequency.exponentialRampToValueAtTime(Math.max(20, opts.freqEnd), start + dur);
        }
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.linearRampToValueAtTime(Math.min(opts.peak, 0.08), start + attack);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
        osc.connect(gain);
        gain.connect(bus.out);
        osc.start(start);
        osc.stop(start + dur + 0.025);
      } catch {}
    }

    return {
      tap: () => voice({ type: 'triangle', freqStart: 1050, freqEnd: 520, durationMs: 28, attackMs: 2, peak: 0.025 }),
      send: () => {
        voice({ type: 'sine', freqStart: 320, freqEnd: 580, durationMs: 78, attackMs: 6, peak: 0.045 });
        voice({ type: 'triangle', freqStart: 640, freqEnd: 880, offsetMs: 12, durationMs: 62, attackMs: 5, peak: 0.016 });
      },
      message: () => {
        voice({ type: 'sine', freqStart: 540, freqEnd: 580, durationMs: 110, attackMs: 8, peak: 0.055 });
        voice({ type: 'sine', freqStart: 784, freqEnd: 760, offsetMs: 55, durationMs: 155, attackMs: 10, peak: 0.038 });
      },
      match: () => {
        voice({ type: 'triangle', freqStart: 440, freqEnd: 440, durationMs: 210, attackMs: 12, peak: 0.052 });
        voice({ type: 'sine', freqStart: 659.25, freqEnd: 659.25, offsetMs: 95, durationMs: 310, attackMs: 14, peak: 0.05 });
        voice({ type: 'sine', freqStart: 880, freqEnd: 880, offsetMs: 120, durationMs: 260, attackMs: 20, peak: 0.014 });
      },
      skip: () => voice({ type: 'sine', freqStart: 210, freqEnd: 108, durationMs: 115, attackMs: 6, peak: 0.048 }),
      queueEnter: () => voice({ type: 'sine', freqStart: 240, freqEnd: 196, durationMs: 95, attackMs: 8, peak: 0.03 }),
      react: () => voice({ type: 'sine', freqStart: 500, freqEnd: 760, durationMs: 75, attackMs: 5, peak: 0.046 }),
      unreact: () => voice({ type: 'sine', freqStart: 380, freqEnd: 240, durationMs: 65, attackMs: 4, peak: 0.032 }),
      warning: () => {
        voice({ type: 'triangle', freqStart: 310, freqEnd: 240, durationMs: 130, attackMs: 8, peak: 0.048 });
        voice({ type: 'triangle', freqStart: 248, freqEnd: 196, offsetMs: 140, durationMs: 160, attackMs: 8, peak: 0.042 });
      },
      error: () => voice({ type: 'sine', freqStart: 180, freqEnd: 78, durationMs: 190, attackMs: 5, peak: 0.068 }),
    };
  })();

  /* Client-Side Moderation & Ban */
  function normalizeForCheck(text) {
    return text.toLowerCase().replace(/@/g, 'a').replace(/[!1]/g, 'i').replace(/3/g, 'e').replace(/0/g, 'o').replace(/[$5]/g, 's');
  }

  function inspectMessage(rawText) {
    const trimmed = rawText.trim();
    if (!trimmed) return { ok: false, reason: 'empty' };
    if (trimmed.length > CONFIG.LIMITS.MAX_MESSAGE_CHARS) {
      return { ok: false, severity: 'soft', message: `Messages are limited to ${CONFIG.LIMITS.MAX_MESSAGE_CHARS} characters.` };
    }
    if (byteLength(trimmed) > CONFIG.LIMITS.MAX_PAYLOAD_BYTES) {
      return { ok: false, severity: 'soft', message: 'Message payload exceeds the 2 KB safety limit.' };
    }
    const now = Date.now();
    state.sentTimestamps = state.sentTimestamps.filter((t) => now - t < 1000);
    if (state.sentTimestamps.length >= CONFIG.LIMITS.MAX_MSGS_PER_SECOND) {
      return { ok: false, severity: 'soft', message: 'Slow down — max 5 messages per second.' };
    }
    if (CONFIG.MODERATION.URL_REGEX.test(trimmed)) {
      return { ok: false, severity: 'strike', reason: 'Sharing links or websites is not allowed.' };
    }
    const digits = trimmed.match(CONFIG.MODERATION.PHONE_REGEX);
    if (digits && digits[0].replace(/\D/g, '').length >= 8) {
      return { ok: false, severity: 'strike', reason: 'Sharing phone numbers is not allowed.' };
    }
    const norm = normalizeForCheck(trimmed);
    const hit = CONFIG.MODERATION.BLOCKED_TERMS.find((term) =>
      new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(norm)
    );
    if (hit) {
      return { ok: false, severity: 'strike', reason: 'Your message triggered the safety filter.' };
    }
    return { ok: true, text: trimmed };
  }

  function getActiveBan() {
    const ban = readStorage(CONFIG.STORAGE_KEYS.BAN, null);
    if (!ban || !ban.banned || !ban.until) return null;
    if (Date.now() >= ban.until) {
      removeStorage(CONFIG.STORAGE_KEYS.BAN);
      return null;
    }
    return ban;
  }

  function renderBanOverlay(ban) {
    closeChatMenu();
    closeInfoModal();
    dom.banReason.textContent = ban.reason || 'Your access was paused due to repeated rule violations.';
    dom.banOverlay.hidden = false;

    const tick = () => {
      const remaining = ban.until - Date.now();
      if (remaining <= 0) {
        clearInterval(state.banTimerId);
        state.banTimerId = null;
        removeStorage(CONFIG.STORAGE_KEYS.BAN);
        dom.banOverlay.hidden = true;
        showToast('Your restriction has ended. Welcome back!');
        return;
      }
      dom.banCountdown.textContent = formatDuration(remaining);
    };
    clearInterval(state.banTimerId);
    tick();
    state.banTimerId = setInterval(tick, 1000);
  }

  function applyBan(untilTimestamp, reason) {
    const banRecord = { banned: true, until: untilTimestamp, reason: reason || 'Repeated rule violations' };
    writeStorage(CONFIG.STORAGE_KEYS.BAN, banRecord);
    transport.disconnect();
    state.partnerConnected = false;
    soundEngine.error();
    haptics.trigger('ban');
    renderBanOverlay(banRecord);
  }

  /* Cached Turnstile Session (12h default, issued once by Hub) */
  const SESSION_KEY = 'ts_session';
  const RESUME_KEY = 'ts_resume';
  const CHAT_SNAPSHOT_KEY = 'ts_chat_snapshot';
  const RESUME_MAX_AGE_MS = 60000;
  let turnstileRetryTimer = null;
  let resumeTimeoutId = null;

  function saveChatSnapshot() {
    try {
      const items = state.chatBuffer.slice(-150).map((m) => ({
        id: m.id,
        sender: m.sender,
        text: m.text,
        ts: m.ts,
        seen: Boolean(m.seen),
        replyTo: m.replyTo || null,
      }));
      window.sessionStorage.setItem(
        CHAT_SNAPSHOT_KEY,
        JSON.stringify({ savedAt: Date.now(), items })
      );
    } catch {}
  }

  function clearChatSnapshot() {
    try {
      window.sessionStorage.removeItem(CHAT_SNAPSHOT_KEY);
    } catch {}
  }

  function restoreChatSnapshot() {
    try {
      const raw = window.sessionStorage.getItem(CHAT_SNAPSHOT_KEY);
      if (!raw) return false;
      const data = JSON.parse(raw);
      if (!data || !Array.isArray(data.items) || !data.savedAt) return false;
      if (Date.now() - Number(data.savedAt) > RESUME_MAX_AGE_MS) {
        clearChatSnapshot();
        return false;
      }
      state.chatBuffer = [];
      state.messageMap.clear();
      state.lastSentMetaNode = null;
      state.lastSender = null;
      dom.chatStream.textContent = '';
      data.items.forEach((m) => {
        if (!m || typeof m.text !== 'string') return;
        if (m.sender === 'system') {
          addSystemMessage(m.text, '', true);
        } else if (m.sender === 'me' || m.sender === 'stranger') {
          const rec = addChatMessage(m.sender, m.text, m.id || null, m.replyTo || null, true);
          if (m.sender === 'me') {
            setMsgDeliveryState(rec.id, 'sent');
            if (m.seen) markLastSentAsSeen();
          }
        }
      });
      scrollStreamToBottom();
      return data.items.length > 0;
    } catch {
      return false;
    }
  }

  function readResumeStorage() {
    try {
      const raw = window.sessionStorage.getItem(RESUME_KEY);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!data || !data.workerUrl || !data.room || !data.token || !data.savedAt) return null;
      if (Date.now() - Number(data.savedAt) > RESUME_MAX_AGE_MS) {
        window.sessionStorage.removeItem(RESUME_KEY);
        return null;
      }
      return data;
    } catch {
      return null;
    }
  }

  function writeResumeStorage(workerUrl, room, token) {
    try {
      window.sessionStorage.setItem(
        RESUME_KEY,
        JSON.stringify({ workerUrl, room, token, savedAt: Date.now() })
      );
    } catch {}
  }

  function clearResumeStorage() {
    clearTimeout(resumeTimeoutId);
    resumeTimeoutId = null;
    try {
      window.sessionStorage.removeItem(RESUME_KEY);
    } catch {}
  }

  const IS_BN = document.documentElement.lang === 'bn' || window.location.pathname.startsWith('/bn');
  const BASE_ROUTE = IS_BN ? '/bn/' : '/';
  const CHAT_ROUTE = IS_BN ? '/bn/chat' : '/chat';
  const t = (en, bn) => (IS_BN ? bn : en);

  function syncRoute(viewName, push = false) {
    try {
      const target = viewName === 'chat' ? CHAT_ROUTE : BASE_ROUTE;
      if (dom.metaRobots) {
        dom.metaRobots.setAttribute(
          'content',
          viewName === 'chat'
            ? 'noindex, nofollow'
            : 'index, follow, max-snippet:-1, max-image-preview:large, max-video-preview:-1'
        );
      }
      if (!window.history || typeof window.history.replaceState !== 'function') return;
      if (window.location.pathname !== target) {
        if (push && typeof window.history.pushState === 'function') {
          window.history.pushState({ view: viewName }, '', target);
        } else {
          window.history.replaceState({ view: viewName }, '', target);
        }
      }
    } catch {}
  }

  function normalizeExpiryMs(rawExpiry, token) {
    const num = Number(rawExpiry);
    if (Number.isFinite(num) && num > 0) {
      return num < 10_000_000_000 ? num * 1000 : num;
    }
    if (typeof token === 'string') {
      const dot = token.indexOf('.');
      if (dot > 0) {
        const secs = parseInt(token.slice(0, dot), 10);
        if (Number.isFinite(secs) && secs > 0) return secs * 1000;
      }
    }
    return 0;
  }

  function isSessionTokenValid(token) {
    if (typeof token !== 'string') return false;
    const dot = token.indexOf('.');
    if (dot <= 0 || dot === token.length - 1) return false;
    const expirySecs = parseInt(token.slice(0, dot), 10);
    if (!Number.isFinite(expirySecs) || String(expirySecs) !== token.slice(0, dot)) return false;
    return expirySecs > Math.floor(Date.now() / 1000) + 30;
  }

  let memSession = null;

  function getValidTurnstileSession() {
    const sess = memSession || readStorage(SESSION_KEY, null);
    if (!sess) return null;
    const token = typeof sess === 'string' ? sess : sess.token;
    const expiresAt = typeof sess === 'string'
      ? normalizeExpiryMs(0, token)
      : normalizeExpiryMs(sess.expiresAt, token);
    if (!isSessionTokenValid(token) || Date.now() + 30000 >= expiresAt) {
      memSession = null;
      removeStorage(SESSION_KEY);
      return null;
    }
    memSession = { token, expiresAt };
    return memSession;
  }

  function saveTurnstileSession(token, expiresAt) {
    const normMs = normalizeExpiryMs(expiresAt, token);
    if (!isSessionTokenValid(token) || normMs <= Date.now() + 30000) return;
    memSession = { token, expiresAt: normMs };
    writeStorage(SESSION_KEY, memSession);
  }

  function clearTurnstileSession() {
    memSession = null;
    removeStorage(SESSION_KEY);
  }

  /* Live Cloudflare Turnstile */
  function renderTurnstile() {
    clearTimeout(turnstileRetryTimer);
    turnstileRetryTimer = null;
    if (!dom.turnstileContainer) return;
    // Skip rendering widget if user already has a valid unexpired session token
    if (getValidTurnstileSession()) {
      dom.turnstileContainer.hidden = true;
      state.turnstileToken = null;
      updateRulesStartButton();
      return;
    }
    dom.turnstileContainer.hidden = false;
    if (!window.turnstile) {
      if (state.view === 'rules') {
        turnstileRetryTimer = setTimeout(renderTurnstile, 250);
      }
      return;
    }
    const theme = state.prefs.darkMode ? 'dark' : 'light';
    if (state.turnstileWidgetId !== null) {
      try { window.turnstile.remove(state.turnstileWidgetId); } catch {}
      state.turnstileWidgetId = null;
    }
    state.turnstileToken = null;
    updateRulesStartButton();

    try {
      state.turnstileWidgetId = window.turnstile.render(dom.turnstileContainer, {
        sitekey: CONFIG.TURNSTILE_SITE_KEY,
        theme,
        callback(token) {
          state.turnstileToken = token;
          updateRulesStartButton();
        },
        'expired-callback'() {
          state.turnstileToken = null;
          updateRulesStartButton();
        },
        'error-callback'() {
          state.turnstileToken = null;
          updateRulesStartButton();
        },
      });
    } catch {}
  }

  function resetTurnstile() {
    state.turnstileToken = null;
    updateRulesStartButton();
    if (window.turnstile && state.turnstileWidgetId !== null) {
      try { window.turnstile.reset(state.turnstileWidgetId); } catch {}
    }
  }

  /* Live WebSocket Transport (Hub -> Worker + Resume + Heartbeat) */
  const transport = (function () {
    let hubSocket = null;
    let workerSocket = null;
    let attempts = 0;
    let lastJoinPayload = null;
    let resumeSession = null;
    let intentionallyClosed = false;
    let reconnectTimer = null;
    let pingTimer = null;

    const backoffDelay = () =>
      Math.min(CONFIG.RECONNECT.MAX_DELAY_MS, CONFIG.RECONNECT.BASE_DELAY_MS * Math.pow(2, attempts)) +
      Math.floor(Math.random() * 400);

    function safeSend(ws, data) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(data));
        return true;
      }
      return false;
    }

    function stopPing() {
      clearInterval(pingTimer);
      pingTimer = null;
    }

    function startPing() {
      stopPing();
      pingTimer = setInterval(() => safeSend(workerSocket, { t: 'ping' }), 10000);
    }

    function closeSocket(ws) {
      if (!ws) return;
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
    }

    function scheduleResume() {
      if (intentionallyClosed || !resumeSession) return;
      clearTimeout(reconnectTimer);
      showConnPill('Reconnecting...');
      const delay = attempts === 0 ? 300 : backoffDelay();
      attempts = Math.min(attempts + 1, CONFIG.RECONNECT.MAX_ATTEMPTS);
      reconnectTimer = setTimeout(() => {
        if (!intentionallyClosed && resumeSession) {
          connectWorker(resumeSession.workerUrl, resumeSession.room, resumeSession.token, true);
        }
      }, delay);
    }

    function connectWorker(workerUrl, room, token, isResume = false) {
      closeSocket(hubSocket);
      hubSocket = null;
      closeSocket(workerSocket);
      stopPing();
      const ws = new WebSocket(workerUrl);
      workerSocket = ws;

      ws.onopen = () => {
        if (workerSocket !== ws) return;
        attempts = 0;
        startPing();
        if (isResume && resumeSession) {
          safeSend(ws, { t: 'resume', room: resumeSession.room, token: resumeSession.token });
        } else {
          if (state.view === 'queue' && dom.queueCard.classList.contains('is-matched')) {
            dom.queueMeta.textContent = 'Connected — waiting for partner...';
          }
          safeSend(ws, { t: 'enter', room, token });
        }
      };

      ws.onmessage = (evt) => {
        if (workerSocket !== ws) return;
        try {
          const msg = JSON.parse(evt.data);
          if (msg.t === 'resume_token' && msg.room && msg.token) {
            resumeSession = { workerUrl, room: msg.room, token: msg.token };
            writeResumeStorage(workerUrl, msg.room, msg.token);
            return;
          }
          if (msg.t === 'pong') return;
          handleTransportEvent(msg);
        } catch {}
      };

      ws.onclose = () => {
        if (workerSocket !== ws) return;
        stopPing();
        workerSocket = null;
        if (!intentionallyClosed && resumeSession) {
          scheduleResume();
        } else if (!intentionallyClosed && state.view === 'queue') {
          clearTimeout(state.connectTimeoutId);
          state.connectTimeoutId = null;
          startMatchmaking(true);
        } else if (!intentionallyClosed) {
          handleTransportEvent({ t: 'partner_left' });
        }
      };
    }

    function attachHubListeners(ws) {
      ws.onopen = () => {
        attempts = 0;
        if (lastJoinPayload) safeSend(ws, lastJoinPayload);
      };

      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          if (msg.t === 'session' && msg.token) {
            saveTurnstileSession(msg.token, msg.expires_at);
            state.turnstileToken = null;
            renderTurnstile();
            return;
          }
          if (msg.t === 'match' && msg.worker && msg.room && msg.token) {
            if (msg.pass) state.queuePass = msg.pass;
            stopQueueFeedback();
            dom.queueCard.classList.add('is-matched');
            dom.queueTitle.textContent = 'Connecting...';
            dom.queueMeta.textContent = 'Joining chat room...';
            if (state.view === 'chat') setPartnerHeader('Connecting...', 'connected');
            clearTimeout(state.connectTimeoutId);
            state.connectTimeoutId = setTimeout(() => {
              state.connectTimeoutId = null;
              if (state.view === 'queue' && !state.partnerConnected) {
                transport.disconnect();
                startMatchmaking(true);
              }
            }, 7500);
            connectWorker(msg.worker, msg.room, msg.token, false);
          } else {
            handleTransportEvent(msg);
          }
        } catch {}
      };

      ws.onclose = () => {
        if (hubSocket === ws) hubSocket = null;
        if (intentionallyClosed || !lastJoinPayload || resumeSession) return;
        if (attempts < CONFIG.RECONNECT.MAX_ATTEMPTS) {
          const delay = backoffDelay();
          attempts += 1;
          reconnectTimer = setTimeout(() => {
            const sess = getValidTurnstileSession();
            if (sess || state.queuePass) {
              connectHub({ t: 'join', turnstile: '', session: sess ? sess.token : '', pass: state.queuePass || '' });
            } else {
              // Never replay a spent single-use Turnstile token on reconnect
              stopQueueFeedback();
              switchView('rules');
            }
          }, delay);
        } else {
          soundEngine.error();
          haptics.trigger('error');
          showToast('Unable to reach server. Please try again.', 'danger');
        }
      };
    }

    function warmHub() {
      if (workerSocket && (workerSocket.readyState === WebSocket.OPEN || workerSocket.readyState === WebSocket.CONNECTING)) return;
      if (hubSocket && (hubSocket.readyState === WebSocket.OPEN || hubSocket.readyState === WebSocket.CONNECTING)) return;
      intentionallyClosed = false;
      lastJoinPayload = null;
      hubSocket = new WebSocket(CONFIG.HUB_URL);
      attachHubListeners(hubSocket);
    }

    function connectHub(joinPayload) {
      intentionallyClosed = false;
      resumeSession = null;
      lastJoinPayload = joinPayload;
      if (hubSocket && hubSocket.readyState === WebSocket.OPEN) {
        safeSend(hubSocket, joinPayload);
        return;
      }
      if (hubSocket && hubSocket.readyState === WebSocket.CONNECTING) {
        return;
      }
      closeSocket(hubSocket);
      hubSocket = new WebSocket(CONFIG.HUB_URL);
      attachHubListeners(hubSocket);
    }

    return {
      send(payload) {
        if (payload.t === 'join') {
          if (workerSocket) {
            stopPing();
            closeSocket(workerSocket);
            workerSocket = null;
          }
          connectHub(payload);
          return true;
        }
        if (payload.t === 'next') {
          resumeSession = null;
          clearResumeStorage();
          if (workerSocket && workerSocket.readyState === WebSocket.OPEN) return safeSend(workerSocket, payload);
          if (lastJoinPayload) { connectHub(lastJoinPayload); return true; }
          return false;
        }
        if (payload.t === 'leave') {
          resumeSession = null;
          clearResumeStorage();
          return safeSend(workerSocket, payload);
        }
        return safeSend(workerSocket, payload);
      },
      isOnWorker: () => Boolean(workerSocket && workerSocket.readyState === WebSocket.OPEN),
      warmHub,
      resumeFromStorage(saved) {
        if (!saved || !saved.workerUrl || !saved.room || !saved.token) return;
        intentionallyClosed = false;
        attempts = 0;
        resumeSession = { workerUrl: saved.workerUrl, room: saved.room, token: saved.token };
        connectWorker(saved.workerUrl, saved.room, saved.token, true);
      },
      tryReconnectNow() {
        if (intentionallyClosed || (workerSocket && workerSocket.readyState === WebSocket.OPEN)) return;
        attempts = 0;
        clearTimeout(reconnectTimer);
        if (resumeSession) {
          connectWorker(resumeSession.workerUrl, resumeSession.room, resumeSession.token, true);
        } else if (lastJoinPayload && state.view === 'queue') {
          connectHub(lastJoinPayload);
        }
      },
      disconnect() {
        intentionallyClosed = true;
        stopPing();
        clearTimeout(reconnectTimer);
        lastJoinPayload = null;
        resumeSession = null;
        closeSocket(workerSocket);
        closeSocket(hubSocket);
        workerSocket = hubSocket = null;
      },
    };
  })();

  function handleTransportEvent(evt) {
    if (!evt || typeof evt.t !== 'string') return;
    switch (evt.t) {
      case 'online':
        if (typeof evt.count === 'number') {
          state.onlineCount = evt.count;
          updateOnlineDisplay();
        }
        break;
      case 'requeue':
        clearTimeout(state.nextRequeueFallbackTimer);
        state.nextRequeueFallbackTimer = null;
        if (evt.pass) state.queuePass = evt.pass;
        stopQueueFeedback();
        dom.queueCard.classList.remove('is-matched');
        transport.disconnect();
        startMatchmaking(true);
        break;
      case 'error':
        if (typeof evt.msg === 'string') {
          soundEngine.warning();
          haptics.trigger('warning');
          showToast(evt.msg, 'warn');
          if (evt.msg.includes('Human verification failed') && state.view === 'queue') {
            clearTurnstileSession();
            resetTurnstile();
            state.queuePass = null;
            stopQueueFeedback();
            transport.disconnect();
            switchView('rules');
          } else if (evt.msg.includes('Chat session expired')) {
            clearResumeStorage();
            transport.disconnect();
            state.partnerConnected = false;
            resetChatMemory();
            if (getValidTurnstileSession()) {
              showToast('Previous chat ended — finding someone new.');
              startMatchmaking(true);
            } else {
              showToast('Previous chat ended while you were away.');
              revealView('landing');
            }
          }
        }
        break;
      case 'ack':
        if (evt.id) handleMsgAck(evt.id);
        break;
      case 'partner_reconnecting':
        setPartnerHeader('Stranger is away', 'away');
        dom.messageInput.placeholder = 'Stranger is away...';
        showConnPill('Stranger reconnecting...');
        break;
      case 'partner_reconnected':
        clearTimeout(resumeTimeoutId);
        resumeTimeoutId = null;
        state.partnerConnected = true;
        dom.messageInput.placeholder = 'Type a message...';
        setPartnerHeader('Chatting with a stranger', 'connected');
        updateComposerState();
        showConnPill('Back online', true);
        flushOutboxNow();
        break;
      case 'partner_joined': {
        clearTimeout(state.nextRequeueFallbackTimer);
        state.nextRequeueFallbackTimer = null;
        clearTimeout(state.connectTimeoutId);
        state.connectTimeoutId = null;
        stopQueueFeedback();
        dom.queueCard.classList.remove('is-matched');
        dom.queueTitle.textContent = 'Finding someone...';
        resetChatMemory();
        state.partnerConnected = true;
        state.e2eReady = false;
        setTypingIndicator(false);
        setPartnerHeader(t('Securing chat...', 'চ্যাট নিরাপদ করা হচ্ছে...'), 'reconnecting');
        updateE2eBadge('handshaking');
        soundEngine.match();
        haptics.trigger('match');
        revealView('chat');
        addSystemMessage(t('Matched — establishing QTala E2E encrypted session...', 'ম্যাচ হয়েছে — QTala E2E এনক্রিপ্টেড সেশন চালু হচ্ছে...'));
        updateComposerState();

        const role = evt.role === 'initiator' ? 'initiator' : 'responder';
        if (!window.KOTHA_E2E) {
          handleE2eFailure(t('QTala WASM E2E module failed to load. Plaintext sending is disabled.', 'QTala WASM E2E লোড হয়নি। প্লেইনটেক্সট পাঠানো বন্ধ রাখা হয়েছে।'));
          break;
        }
        window.KOTHA_E2E.startSession(
          role,
          (frame) => transport.send(frame),
          (info) => {
            if (!state.partnerConnected) return;
            updateE2eBadge(info.status, info);
            if (info.status === 'ready' && !state.e2eReady) {
              state.e2eReady = true;
              setPartnerHeader(t('Chatting with a stranger', 'অজানা মানুষের সাথে চ্যাট'), 'connected');
              addSystemMessage(t('QTala E2E active (Balanced · Cat 5). Tap the lock badge to verify fingerprint.', 'QTala E2E চালু (Balanced · Cat 5)। ফিঙ্গারপ্রিন্ট যাচাই করতে লক ব্যাজে ট্যাপ করুন।'));
              updateComposerState();
              dom.messageInput.focus({ preventScroll: true });
            } else if (info.status === 'reauth') {
              showConnPill(t('Refreshing E2E keys...', 'E2E কী রিফ্রেশ হচ্ছে...'));
            } else if (info.status === 'ready' && state.e2eReady) {
              showConnPill(t(`Keys refreshed · epoch ${info.epoch}`, `কী রিফ্রেশ হয়েছে · ইপক ${info.epoch}`), true);
            }
          },
          (reason) => handleE2eFailure(reason),
        );
        break;
      }
      case 'e2e_hello':
      case 'e2e_init':
      case 'e2e_accept':
      case 'e2e_reauth_offer':
      case 'e2e_reauth_resp':
      case 'e2e_fail':
        if (window.KOTHA_E2E) {
          window.KOTHA_E2E.handleHandshakeFrame(evt);
        }
        break;
      case 'e2e_msg':
        if (!state.partnerConnected || !state.e2eReady || typeof evt.ct !== 'string') return;
        if (evt.id && state.seenIncomingIds.has(evt.id)) return;
        if (evt.id) state.seenIncomingIds.add(evt.id);
        if (!window.KOTHA_E2E) return;
        try {
          const inner = window.KOTHA_E2E.decryptMessage(evt.ct);
          if (!inner || typeof inner !== 'object') return;
          if (inner.kind === 'react' && inner.msgId && inner.emoji) {
            toggleReaction(inner.msgId, inner.emoji, 'stranger', false);
            return;
          }
          if (typeof inner.text !== 'string') return;
          const msgId = inner.id || evt.id || null;
          setTypingIndicator(false);
          addChatMessage('stranger', inner.text, msgId, inner.replyTo || null);
          soundEngine.message();
          maybeNotifyAlert(inner.text);
          transport.send({ t: 'seen' });
        } catch {
          soundEngine.error();
          haptics.trigger('error');
          showToast('Rejected tampered or replayed E2E message.', 'danger');
          addSystemMessage('A message failed E2E authentication and was rejected.', 'danger');
        }
        break;
      case 'msg':
        // Fail-closed: refuse unencrypted plaintext messages from relay.
        showToast('Blocked unencrypted message.', 'danger');
        break;
      case 'react':
        // Fail-closed: ignore unencrypted reaction frames.
        break;
      case 'typing':
        if (state.partnerConnected) setTypingIndicator(Boolean(evt.active));
        break;
      case 'seen':
        markLastSentAsSeen();
        break;
      case 'partner_left': {
        const wasResuming = resumeTimeoutId !== null;
        clearResumeStorage();
        hideConnPill();
        state.partnerConnected = false;
        setTypingIndicator(false);
        if (wasResuming) {
          transport.disconnect();
          resetChatMemory();
          if (getValidTurnstileSession()) {
            showToast('Stranger left — finding someone new.');
            startMatchmaking(true);
          } else {
            showToast('Previous chat ended.');
            revealView('landing');
          }
          break;
        }
        setPartnerHeader('Disconnected', 'left');
        renderDisconnectedState();
        soundEngine.warning();
        haptics.trigger('warning');
        updateComposerState();
        break;
      }
      case 'ban':
        clearResumeStorage();
        applyBan(evt.until || Date.now() + CONFIG.LIMITS.BAN_DURATION_MS, evt.reason);
        break;
    }
  }

  /* UI & Views */
  function applyTheme(darkMode) {
    state.prefs.darkMode = Boolean(darkMode);
    dom.html.setAttribute('data-theme', state.prefs.darkMode ? 'dark' : 'light');
    if (dom.metaThemeColor) dom.metaThemeColor.setAttribute('content', state.prefs.darkMode ? '#0C0B0A' : '#F3EFE9');
    syncToggleButtons();
    writeStorage(CONFIG.STORAGE_KEYS.PREFS, state.prefs);
    if (state.view === 'rules' && state.turnstileWidgetId !== null) renderTurnstile();
  }

  function syncToggleButtons() {
    const s = String(state.prefs.sound);
    dom.menuSoundBtn.setAttribute('aria-checked', s);
    dom.menuAlertsBtn.setAttribute('aria-checked', String(state.prefs.alerts));
    dom.menuThemeBtn.setAttribute('aria-checked', String(state.prefs.darkMode));
    if (dom.deskSoundBtn) dom.deskSoundBtn.setAttribute('aria-pressed', s);
  }

  function revealView(nextView) {
    state.view = nextView;
    const isChat = nextView === 'chat';
    dom.appShell.classList.toggle('is-chat-mode', isChat);
    dom.topBar.hidden = isChat;
    dom.siteFooter.hidden = isChat || nextView === 'queue';
    Object.entries(dom.views).forEach(([key, el]) => {
      const active = key === nextView;
      el.classList.remove('is-leaving');
      el.hidden = !active;
      el.classList.toggle('is-active', active);
    });
    if (nextView === 'landing') {
      stopQueueFeedback();
      heroPreview.start();
    } else if (nextView === 'rules') {
      stopQueueFeedback();
      heroPreview.stop();
      renderTurnstile();
      if (getValidTurnstileSession()) transport.warmHub();
    } else {
      heroPreview.stop();
      if (nextView !== 'queue') stopQueueFeedback();
    }
    closeChatMenu();
    closeReactionPicker();
    if (!isChat) resetUnreadTitle();
    syncRoute(nextView, isChat);
  }

  function switchView(nextView) {
    if (state.view === nextView && !dom.views[nextView].hidden) return;
    clearTimeout(state.viewTransitionTimer);
    const cur = dom.views[state.view];
    if (!cur || cur.hidden || isReducedMotion()) { revealView(nextView); return; }
    cur.classList.add('is-leaving');
    state.viewTransitionTimer = setTimeout(() => revealView(nextView), 155);
  }

  function setPartnerHeader(title, mode) {
    dom.chatStatusTitle.textContent = title;
    dom.chatStatusDot.classList.toggle('is-connected', mode === 'connected');
    dom.chatStatusDot.classList.toggle('is-away', mode === 'away');
    dom.chatStatusDot.classList.toggle('is-reconnecting', mode === 'reconnecting');
    dom.chatStatusDot.classList.toggle('is-left', mode === 'left');
    if (dom.chatRegionBadge) {
      dom.chatRegionBadge.className = `chat-region-pill is-${mode}`;
      dom.chatRegionBadge.textContent =
        mode === 'connected'
          ? t('Online', 'অনলাইন')
          : mode === 'away'
            ? t('Away', 'বাইরে')
            : mode === 'reconnecting'
              ? t('Reconnecting', 'পুনরায় যুক্ত হচ্ছে')
              : t('Offline', 'অফলাইন');
    }
  }

  function setTypingIndicator(active) {
    dom.typingIndicator.hidden = !active;
    if (state.partnerConnected) {
      dom.chatStatusTitle.textContent = active
        ? t('Stranger is typing...', 'অজানা ব্যক্তি লিখছেন...')
        : t('Chatting with a stranger', 'অজানা মানুষের সাথে চ্যাট');
    }
  }

  function updateOnlineDisplay() {
    const f = formatNumber(state.onlineCount);
    dom.headerOnline.textContent = f;
    dom.heroOnline.textContent = f;
    dom.chatOnline.textContent = f;
    if (state.view === 'queue' && !dom.queueCard.classList.contains('is-matched')) {
      dom.queueMeta.textContent = `${f} online`;
    }
  }

  let statsTimerId = null;
  function fetchOnlineStats() {
    if (!CONFIG.STATS_URL || typeof fetch !== 'function') return;
    fetch(CONFIG.STATS_URL, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && typeof data.online === 'number') {
          state.onlineCount = data.online;
          updateOnlineDisplay();
        }
      })
      .catch(() => {});
  }

  function startStatsRefresh() {
    clearInterval(statsTimerId);
    fetchOnlineStats();
    statsTimerId = setInterval(() => {
      if (!document.hidden && (state.view === 'landing' || state.view === 'rules')) {
        fetchOnlineStats();
      }
    }, 15000);
  }

  function updateRulesStartButton() {
    const hasVerification = Boolean(state.turnstileToken || getValidTurnstileSession());
    dom.rulesStartBtn.disabled = !(dom.agreeCheckbox.checked && hasVerification);
  }

  /* Live Landing Preview */
  const heroPreview = (function () {
    const SCRIPT = IS_BN
      ? [
          { role: 'system', text: 'একজন অজানা মানুষের সাথে কানেক্ট হয়েছে' },
          { role: 'stranger', text: 'হ্যালো! এদিকেও কি রাত জেগে আছেন?' },
          { role: 'me', text: 'হ্যাঁ, গান শুনছিলাম আর একটু আড্ডা দিচ্ছিলাম।' },
          { role: 'stranger', text: 'দারুণ! কোনো ভালো গান সাজেস্ট করবেন?' },
        ]
      : [
          { role: 'system', text: 'Connected with a stranger' },
          { role: 'stranger', text: 'Hey! Late night over here too?' },
          { role: 'me', text: 'Yeah, just unwinding with some music.' },
          { role: 'stranger', text: 'Same. Any good album you recommend?' },
        ];
    let timerId = null;
    let step = 0;

    const clearTimer = () => { clearTimeout(timerId); timerId = null; };
    const add = (item) => dom.heroPreviewStream.appendChild(createEl('div', `preview-bubble is-${item.role}`, item.text));

    function runStep() {
      if (state.view !== 'landing' || document.hidden) return;
      if (step >= SCRIPT.length) {
        timerId = setTimeout(() => { dom.heroPreviewStream.textContent = ''; step = 0; runStep(); }, 2800);
        return;
      }
      const item = SCRIPT[step];
      if (item.role === 'stranger') {
        dom.heroPreviewTyping.hidden = false;
        timerId = setTimeout(() => {
          dom.heroPreviewTyping.hidden = true;
          add(item);
          step += 1;
          timerId = setTimeout(runStep, 1100);
        }, 950);
      } else {
        dom.heroPreviewTyping.hidden = true;
        add(item);
        step += 1;
        timerId = setTimeout(runStep, item.role === 'system' ? 750 : 1050);
      }
    }

    return {
      start() {
        if (!dom.heroPreviewStream || !dom.heroPreviewTyping) return;
        if (dom.previewRegionBadge) dom.previewRegionBadge.textContent = 'Live';
        clearTimer();
        dom.heroPreviewTyping.hidden = true;
        dom.heroPreviewStream.textContent = '';
        if (isReducedMotion()) { SCRIPT.forEach(add); return; }
        step = 0;
        timerId = setTimeout(runStep, 350);
      },
      stop() {
        clearTimer();
        if (dom.heroPreviewTyping) dom.heroPreviewTyping.hidden = true;
      },
    };
  })();

  /* Connection Pill & Outbox Retry */
  function showConnPill(text, isOk = false) {
    if (!dom.connPill) return;
    clearTimeout(state.connPillTimerId);
    dom.connPill.textContent = text;
    dom.connPill.classList.toggle('is-ok', isOk);
    dom.connPill.hidden = false;
    if (isOk) state.connPillTimerId = setTimeout(() => { dom.connPill.hidden = true; }, 2400);
  }

  function hideConnPill() {
    clearTimeout(state.connPillTimerId);
    if (dom.connPill) dom.connPill.hidden = true;
  }

  function clearOutbox() {
    state.outbox.forEach((item) => clearTimeout(item.timerId));
    state.outbox.clear();
  }

  function setMsgDeliveryState(msgId, status) {
    const entry = state.messageMap.get(msgId);
    if (!entry || !entry.deliveryEl) return;
    const el = entry.deliveryEl;
    el.className = `msg-delivery is-${status}`;
    if (status === 'sending') { el.textContent = 'Sending...'; el.disabled = true; }
    else if (status === 'sent') { el.textContent = 'Sent'; el.disabled = true; }
    else { el.textContent = 'Failed · Tap to retry'; el.disabled = false; }
  }

  function handleMsgAck(msgId) {
    const item = state.outbox.get(msgId);
    if (item) { clearTimeout(item.timerId); state.outbox.delete(msgId); }
    setMsgDeliveryState(msgId, 'sent');
  }

  function dispatchOutboxItem(msgId) {
    const item = state.outbox.get(msgId);
    if (!item) return;
    clearTimeout(item.timerId);
    setMsgDeliveryState(msgId, 'sending');
    transport.send(item.payload);
    const backoffs = [2000, 4000, 8000];
    item.timerId = setTimeout(() => {
      if (!state.outbox.has(msgId)) return;
      if (item.retries >= 3) { setMsgDeliveryState(msgId, 'failed'); return; }
      const wait = backoffs[item.retries] || 8000;
      item.retries += 1;
      item.timerId = setTimeout(() => dispatchOutboxItem(msgId), wait);
    }, 4000);
  }

  function flushOutboxNow() {
    state.outbox.forEach((_, msgId) => dispatchOutboxItem(msgId));
  }

  /* Messages, Reply & Emoji Reactions */
  const nextMsgId = () => `m_${Date.now().toString(36)}_${++state.msgSeq}`;

  function resetChatMemory() {
    clearOutbox();
    clearChatSnapshot();
    hideConnPill();
    if (window.KOTHA_E2E) {
      window.KOTHA_E2E.destroySession();
    }
    state.e2eReady = false;
    state.e2eStatus = 'idle';
    updateE2eBadge('idle');
    state.chatBuffer = [];
    state.messageMap.clear();
    state.seenIncomingIds.clear();
    state.msgSeq = 0;
    state.lastSentMetaNode = null;
    state.lastSender = null;
    clearReply(false);
    closeReactionPicker();
    dom.chatStream.classList.remove('is-empty-disconnect');
    if (dom.chatComposer) dom.chatComposer.classList.remove('is-hidden-disconnect');
    dom.chatStream.textContent = '';
  }

  function renderDisconnectedState() {
    const hasMessages = state.chatBuffer.some((m) => m.sender === 'me' || m.sender === 'stranger');
    if (!hasMessages) {
      dom.chatStream.textContent = '';
      dom.chatStream.classList.add('is-empty-disconnect');
      if (dom.chatComposer) dom.chatComposer.classList.add('is-hidden-disconnect');

      const card = createEl('div', 'disconnect-card');
      const iconWrap = createEl('div', 'disconnect-icon');
      iconWrap.setAttribute('aria-hidden', 'true');
      iconWrap.appendChild(makeSvgIcon([
        ['path', { d: 'M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z' }],
        ['path', { d: 'M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1' }],
      ], 26));

      const title = createEl('h3', 'disconnect-title', 'Stranger left the chat');
      const sub = createEl('p', 'disconnect-sub', 'No trace left behind. Ready to meet someone new?');

      const cta = createEl('button', 'btn btn-primary disconnect-cta');
      cta.type = 'button';
      cta.appendChild(createEl('span', '', 'Find someone new'));
      cta.appendChild(makeSvgIcon([
        ['line', { x1: 5, y1: 12, x2: 19, y2: 12 }],
        ['polyline', { points: '12 5 19 12 12 19' }],
      ], 16));
      cta.addEventListener('click', handleNextClick);

      const back = createEl('button', 'disconnect-back', 'Back to home');
      back.type = 'button';
      back.addEventListener('click', () => { endChatToLanding(); });

      card.append(iconWrap, title, sub, cta, back);
      dom.chatStream.appendChild(card);
      return;
    }

    // Conversation had messages — keep history readable and append clean inline divider
    const row = createEl('div', 'msg-row is-system disconnect-inline-row');
    const card = createEl('div', 'disconnect-inline-card');
    const label = createEl('span', 'disconnect-inline-text', 'Conversation ended · Stranger disconnected');
    const btn = createEl('button', 'disconnect-inline-btn', 'Find next stranger');
    btn.type = 'button';
    btn.addEventListener('click', handleNextClick);
    card.append(label, btn);
    row.appendChild(card);
    dom.chatStream.appendChild(row);
    scrollStreamToBottom();
  }

  function makeSvgIcon(paths, size = 14) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    paths.forEach(([tag, attrs]) => {
      const node = document.createElementNS(NS, tag);
      Object.entries(attrs).forEach(([k, v]) => node.setAttribute(k, String(v)));
      svg.appendChild(node);
    });
    return svg;
  }

  const scrollStreamToBottom = () => window.requestAnimationFrame(() => {
    dom.chatStream.scrollTop = dom.chatStream.scrollHeight;
  });

  function jumpToMessage(msgId) {
    const entry = state.messageMap.get(msgId);
    if (!entry) return;
    entry.row.scrollIntoView({ behavior: isReducedMotion() ? 'auto' : 'smooth', block: 'center' });
    entry.row.classList.remove('is-highlighted');
    void entry.row.offsetWidth;
    entry.row.classList.add('is-highlighted');
    setTimeout(() => entry.row.classList.remove('is-highlighted'), 1150);
  }

  function setReplyTarget(record) {
    if (!record || !state.partnerConnected) return;
    state.replyTo = { id: record.id, sender: record.sender, text: record.text };
    dom.replyPreviewSender.textContent = record.sender === 'me' ? 'You' : 'Stranger';
    dom.replyPreviewText.textContent = record.text;
    dom.replyPreview.classList.remove('is-closing');
    dom.replyPreview.hidden = false;
    soundEngine.tap();
    haptics.trigger('send');
    dom.messageInput.focus({ preventScroll: true });
  }

  function clearReply(animate = true) {
    state.replyTo = null;
    if (dom.replyPreview.hidden) return;
    if (!animate || isReducedMotion()) {
      dom.replyPreview.hidden = true;
      dom.replyPreview.classList.remove('is-closing');
      return;
    }
    dom.replyPreview.classList.add('is-closing');
    setTimeout(() => {
      if (!state.replyTo) { dom.replyPreview.hidden = true; dom.replyPreview.classList.remove('is-closing'); }
    }, 145);
  }

  function openReactionPicker(msgId, anchorEl) {
    if (!state.partnerConnected || !state.messageMap.has(msgId)) return;
    state.activePickerMsgId = msgId;
    const p = dom.reactionPicker;
    p.classList.remove('is-closing');
    p.hidden = false;
    const r = anchorEl.getBoundingClientRect();
    const w = p.offsetWidth || 256;
    const h = p.offsetHeight || 48;
    p.style.left = `${Math.round(clamp(r.left + r.width / 2 - w / 2, 12, window.innerWidth - w - 12))}px`;
    p.style.top = `${Math.round(r.top - h - 8 >= 12 ? r.top - h - 8 : Math.min(window.innerHeight - h - 12, r.bottom + 8))}px`;
    soundEngine.react();
    haptics.trigger('tap');
  }

  function closeReactionPicker() {
    state.activePickerMsgId = null;
    if (dom.reactionPicker.hidden) return;
    if (isReducedMotion()) { dom.reactionPicker.hidden = true; return; }
    dom.reactionPicker.classList.add('is-closing');
    setTimeout(() => {
      if (!state.activePickerMsgId) { dom.reactionPicker.hidden = true; dom.reactionPicker.classList.remove('is-closing'); }
    }, 135);
  }

  function renderReactions(msgId) {
    const entry = state.messageMap.get(msgId);
    if (!entry) return;
    entry.reactionsEl.textContent = '';
    const frag = document.createDocumentFragment();
    entry.record.reactions.forEach((actors, emoji) => {
      if (actors.size === 0) return;
      const pill = createEl('button', `reaction-pill${actors.has('me') ? ' is-mine' : ''}`);
      pill.type = 'button';
      pill.appendChild(document.createTextNode(emoji));
      if (actors.size > 1) pill.appendChild(createEl('span', 'reaction-count', String(actors.size)));
      pill.addEventListener('click', () => toggleReaction(msgId, emoji, 'me', true));
      frag.appendChild(pill);
    });
    entry.reactionsEl.appendChild(frag);
  }

  function toggleReaction(msgId, emoji, actor = 'me', emit = true) {
    const entry = state.messageMap.get(msgId);
    if (!entry) return;
    const map = entry.record.reactions;
    let actors = map.get(emoji);
    if (!actors) { actors = new Set(); map.set(emoji, actors); }
    let added = false;
    if (actors.has(actor)) { actors.delete(actor); if (actors.size === 0) map.delete(emoji); }
    else { actors.add(actor); added = true; }
    renderReactions(msgId);
    if (actor === 'me') {
      added ? soundEngine.react() : soundEngine.unreact();
      haptics.trigger('tap');
      if (emit && state.e2eReady && window.KOTHA_E2E) {
        try {
          const ct = window.KOTHA_E2E.encryptMessage({ v: 1, kind: 'react', msgId, emoji });
          transport.send({ t: 'e2e_msg', id: nextMsgId(), ct });
        } catch {}
      }
    } else if (added) {
      soundEngine.react();
    }
  }

  function attachBubbleGestures(row, bubble, swipeIcon, record) {
    let sx = 0, sy = 0, dx = 0, swiping = false, thresholdHit = false, timer = null, held = false;
    const isMe = record.sender === 'me';
    const clearHold = () => { clearTimeout(timer); timer = null; row.classList.remove('is-pressing'); };

    bubble.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse') return;
      sx = e.clientX; sy = e.clientY; dx = 0; swiping = thresholdHit = held = false;
      row.classList.add('is-pressing');
      timer = setTimeout(() => {
        if (!swiping && state.partnerConnected) { held = true; row.classList.remove('is-pressing'); openReactionPicker(record.id, bubble); }
      }, 420);
    });
    bubble.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'mouse' || held) return;
      const mx = e.clientX - sx, my = e.clientY - sy;
      if (Math.abs(my) > 12 && !swiping) { clearHold(); return; }
      if ((isMe ? mx < -8 : mx > 8) && Math.abs(mx) > Math.abs(my)) {
        swiping = true; clearHold();
        const raw = isMe ? Math.min(0, mx) : Math.max(0, mx);
        dx = Math.sign(raw) * Math.min(72, Math.abs(raw) * 0.68);
        bubble.style.transition = 'none';
        bubble.style.transform = `translateX(${dx}px)`;
        const crossed = Math.abs(dx) >= 40;
        swipeIcon.classList.toggle('is-visible', Math.abs(dx) >= 20);
        if (crossed && !thresholdHit) { thresholdHit = true; soundEngine.tap(); haptics.trigger('send'); }
        else if (!crossed && thresholdHit) thresholdHit = false;
      }
    });
    const end = () => {
      clearHold();
      if (!swiping) return;
      bubble.style.transition = bubble.style.transform = '';
      swipeIcon.classList.remove('is-visible');
      if (thresholdHit) setReplyTarget(record);
      swiping = thresholdHit = false; dx = 0;
    };
    bubble.addEventListener('pointerup', end);
    bubble.addEventListener('pointercancel', end);
  }

  function addSystemMessage(text, tone = '', skipSave = false) {
    const ts = Date.now();
    state.chatBuffer.push({ id: nextMsgId(), sender: 'system', text, ts, seen: false });
    state.lastSender = 'system';
    const row = createEl('div', 'msg-row is-system');
    row.appendChild(createEl('div', tone ? `system-pill is-${tone}` : 'system-pill', text));
    dom.chatStream.appendChild(row);
    if (!skipSave) saveChatSnapshot();
    scrollStreamToBottom();
  }

  function addChatMessage(sender, text, id = null, replyToId = null, skipSave = false) {
    const ts = Date.now();
    const msgId = id || nextMsgId();
    const record = { id: msgId, sender, text, ts, seen: false, replyTo: replyToId || null, reactions: new Map() };
    state.chatBuffer.push(record);
    const row = createEl('div', `msg-row ${sender === 'me' ? 'is-me' : 'is-stranger'}${state.lastSender === sender ? ' is-grouped' : ''}`);
    state.lastSender = sender;
    row.dataset.msgId = msgId;

    const line = createEl('div', 'msg-line');
    const swipeIcon = createEl('span', 'msg-swipe-icon');
    swipeIcon.setAttribute('aria-hidden', 'true');
    swipeIcon.appendChild(makeSvgIcon([['polyline', { points: '9 14 4 9 9 4' }], ['path', { d: 'M20 20v-7a4 4 0 0 0-4-4H4' }]], 13));
    line.appendChild(swipeIcon);

    const bubble = createEl('div', 'msg-bubble');
    if (replyToId && state.messageMap.has(replyToId)) {
      const ref = state.messageMap.get(replyToId).record;
      const q = createEl('button', 'msg-quote');
      q.type = 'button';
      q.appendChild(createEl('span', 'msg-quote-sender', ref.sender === 'me' ? 'You' : 'Stranger'));
      q.appendChild(createEl('span', 'msg-quote-text', ref.text));
      q.addEventListener('click', (e) => { e.stopPropagation(); jumpToMessage(replyToId); });
      bubble.appendChild(q);
    }
    bubble.appendChild(document.createTextNode(text));
    line.appendChild(bubble);

    const actions = createEl('div', 'msg-actions');
    const reactBtn = createEl('button', 'msg-action-btn');
    reactBtn.type = 'button';
    reactBtn.setAttribute('aria-label', 'Add reaction');
    reactBtn.appendChild(makeSvgIcon([['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M8 14s1.5 2 4 2 4-2 4-2' }], ['line', { x1: 9, y1: 9, x2: 9.01, y2: 9 }], ['line', { x1: 15, y1: 9, x2: 15.01, y2: 9 }]], 14));
    reactBtn.addEventListener('click', (e) => { e.stopPropagation(); openReactionPicker(msgId, reactBtn); });

    const replyBtn = createEl('button', 'msg-action-btn');
    replyBtn.type = 'button';
    replyBtn.setAttribute('aria-label', 'Reply to message');
    replyBtn.appendChild(makeSvgIcon([['polyline', { points: '9 14 4 9 9 4' }], ['path', { d: 'M20 20v-7a4 4 0 0 0-4-4H4' }]], 14));
    replyBtn.addEventListener('click', (e) => { e.stopPropagation(); setReplyTarget(record); });

    actions.append(reactBtn, replyBtn);
    line.appendChild(actions);
    row.appendChild(line);

    const reactionsEl = createEl('div', 'msg-reactions');
    row.appendChild(reactionsEl);

    const meta = createEl('div', 'msg-meta');
    meta.appendChild(createEl('span', 'tabular', formatClock(ts)));
    let deliveryEl = null;
    if (sender === 'me') {
      deliveryEl = createEl('button', 'msg-delivery is-sending', 'Sending...');
      deliveryEl.type = 'button';
      deliveryEl.disabled = true;
      deliveryEl.addEventListener('click', () => {
        if (state.outbox.has(msgId)) { state.outbox.get(msgId).retries = 0; dispatchOutboxItem(msgId); }
      });
      meta.appendChild(deliveryEl);
      state.lastSentMetaNode = meta;
    }
    row.appendChild(meta);

    state.messageMap.set(msgId, { row, bubble, reactionsEl, deliveryEl, record });
    attachBubbleGestures(row, bubble, swipeIcon, record);
    dom.chatStream.appendChild(row);
    if (!skipSave) saveChatSnapshot();
    scrollStreamToBottom();
    return record;
  }

  function markLastSentAsSeen() {
    for (let i = state.chatBuffer.length - 1; i >= 0; i -= 1) {
      if (state.chatBuffer[i].sender === 'me') { state.chatBuffer[i].seen = true; break; }
    }
    if (!state.lastSentMetaNode || state.lastSentMetaNode.querySelector('.msg-seen')) return;
    state.lastSentMetaNode.appendChild(createEl('span', 'msg-seen', 'Seen'));
  }

  function updateComposerState() {
    const len = dom.messageInput.value.length;
    const max = CONFIG.LIMITS.MAX_MESSAGE_CHARS;
    const canSend = state.partnerConnected && state.e2eReady;
    dom.charCounter.textContent = `${len}/${max}`;
    dom.charCounter.classList.toggle('is-near-limit', len >= max * 0.85 && len < max);
    dom.charCounter.classList.toggle('is-at-limit', len >= max);
    dom.messageInput.disabled = !canSend;
    dom.sendBtn.disabled = !canSend || dom.messageInput.value.trim().length === 0;
    if (dom.chatComposer) {
      dom.chatComposer.classList.toggle('is-disconnected', !state.partnerConnected);
    }
    if (!state.nextConfirmArmed && dom.nextBtnLabel) {
      dom.nextBtnLabel.textContent = state.partnerConnected ? t('Next', 'পরের জন') : t('Find someone new', 'নতুন কাউকে খুঁজুন');
    }
    if (canSend) {
      dom.messageInput.placeholder = t('Type an encrypted message...', 'এনক্রিপ্টেড মেসেজ লিখুন...');
    } else if (state.partnerConnected && state.e2eStatus === 'error') {
      dom.messageInput.placeholder = t('E2E unavailable — sending disabled', 'E2E বন্ধ — মেসেজ পাঠানো যাবে না');
    } else if (state.partnerConnected) {
      dom.messageInput.placeholder = t('Securing connection (QTala E2E)...', 'সংযোগ নিরাপদ হচ্ছে (QTala E2E)...');
    }
  }

  function autoResizeTextarea() {
    dom.messageInput.style.height = 'auto';
    dom.messageInput.style.height = `${clamp(dom.messageInput.scrollHeight, 32, 112)}px`;
  }

  function stopTypingSignal() {
    clearTimeout(state.typingIdleTimer);
    if (state.typingSentActive) {
      state.typingSentActive = false;
      transport.send({ t: 'typing', active: false });
    }
  }

  function handleTypingInput() {
    updateComposerState();
    autoResizeTextarea();
    if (!state.partnerConnected) return;
    if (!state.typingSentActive && dom.messageInput.value.trim().length > 0) {
      state.typingSentActive = true;
      transport.send({ t: 'typing', active: true });
    }
    clearTimeout(state.typingIdleTimer);
    state.typingIdleTimer = setTimeout(stopTypingSignal, CONFIG.LIMITS.TYPING_IDLE_MS);
  }

  function handleSendMessage() {
    if (!state.partnerConnected) return;
    if (!state.e2eReady || !window.KOTHA_E2E) {
      showToast('QTala E2E encryption is not ready. Never sending plaintext.', 'danger');
      return;
    }
    const check = inspectMessage(dom.messageInput.value);
    if (!check.ok) {
      if (check.reason === 'empty') return;
      if (check.severity === 'strike') {
        soundEngine.error();
        haptics.trigger('error');
        state.strikes += 1;
        const left = CONFIG.LIMITS.MAX_STRIKES_BEFORE_BAN - state.strikes;
        if (left <= 0) {
          applyBan(Date.now() + CONFIG.LIMITS.BAN_DURATION_MS, 'Repeated rule violations.');
          return;
        }
        addSystemMessage(`${check.reason} Warning ${state.strikes}/${CONFIG.LIMITS.MAX_STRIKES_BEFORE_BAN}.`, 'danger');
        showToast(`${check.reason} (${left} warning${left === 1 ? '' : 's'} left)`, 'danger');
      } else {
        soundEngine.warning();
        haptics.trigger('warning');
        showToast(check.message, 'warn');
      }
      return;
    }

    stopTypingSignal();
    const replyToId = state.replyTo ? state.replyTo.id : null;
    const msgId = nextMsgId();
    let ct;
    try {
      ct = window.KOTHA_E2E.encryptMessage({ v: 1, kind: 'msg', id: msgId, text: check.text, replyTo: replyToId });
    } catch {
      soundEngine.error();
      haptics.trigger('error');
      showToast('Encryption failed. Message was not sent.', 'danger');
      return;
    }

    state.sentTimestamps.push(Date.now());
    const record = addChatMessage('me', check.text, msgId, replyToId);
    clearReply(true);
    soundEngine.send();
    haptics.trigger('send');

    const payload = { t: 'e2e_msg', id: record.id, ct };
    state.outbox.set(record.id, { payload, retries: 0, timerId: null });
    dispatchOutboxItem(record.id);

    dom.messageInput.value = '';
    autoResizeTextarea();
    updateComposerState();
    dom.messageInput.focus({ preventScroll: true });
  }

  /* Queue & Next */
  function startQueueFeedback() {
    stopQueueFeedback();
    if (dom.queueCard.classList.contains('is-matched')) return;
    dom.queueTitle.textContent = 'Finding someone...';
    const lines = [`${formatNumber(state.onlineCount)} online`, 'Looking for an open chat...', 'Almost there...'];
    let idx = 0;
    dom.queueMeta.textContent = lines[0];
    state.queueHintTimerId = setInterval(() => {
      if (dom.queueCard.classList.contains('is-matched')) {
        stopQueueFeedback();
        return;
      }
      idx = (idx + 1) % lines.length;
      dom.queueMeta.classList.add('is-swapping');
      clearTimeout(state.queueSwapTimerId);
      state.queueSwapTimerId = setTimeout(() => {
        state.queueSwapTimerId = null;
        if (state.queueHintTimerId && !dom.queueCard.classList.contains('is-matched')) {
          dom.queueMeta.textContent = lines[idx];
          dom.queueMeta.classList.remove('is-swapping');
        }
      }, 220);
    }, 2600);
    state.queueSlowTimerId = setTimeout(() => {
      if (state.view === 'queue' && !dom.queueCard.classList.contains('is-matched')) {
        dom.queueMeta.textContent = 'Taking a bit longer — staying in queue';
      }
    }, 6500);
  }

  function stopQueueFeedback() {
    clearInterval(state.queueHintTimerId);
    clearTimeout(state.queueSwapTimerId);
    clearTimeout(state.queueSlowTimerId);
    clearTimeout(state.matchTransitionTimer);
    state.queueHintTimerId = state.queueSwapTimerId = state.queueSlowTimerId = state.matchTransitionTimer = null;
    if (dom.queueMeta) dom.queueMeta.classList.remove('is-swapping');
  }

  function startMatchmaking(usePass = false) {
    clearTimeout(state.nextRequeueFallbackTimer);
    state.nextRequeueFallbackTimer = null;
    clearTimeout(state.connectTimeoutId);
    state.connectTimeoutId = null;
    const activeBan = getActiveBan();
    if (activeBan) { renderBanOverlay(activeBan); return; }
    state.partnerConnected = false;
    dom.queueCard.classList.remove('is-matched');
    clearReply(false);
    closeReactionPicker();
    soundEngine.queueEnter();
    startQueueFeedback();
    switchView('queue');
    const sess = getValidTurnstileSession();
    if (sess) {
      transport.send({ t: 'join', turnstile: '', session: sess.token, pass: state.queuePass || '' });
    } else if (usePass && state.queuePass) {
      transport.send({ t: 'join', turnstile: '', session: '', pass: state.queuePass });
    } else {
      transport.send({ t: 'join', turnstile: state.turnstileToken || '', session: '', pass: state.queuePass || '' });
    }
  }

  function disarmNextConfirm() {
    clearTimeout(state.nextConfirmTimer);
    state.nextConfirmArmed = false;
    dom.nextBtnLabel.textContent = 'Next';
    dom.nextBtn.classList.remove('is-confirm');
  }

  function handleNextClick() {
    if (Date.now() < state.nextCooldownUntil) {
      soundEngine.warning();
      haptics.trigger('warning');
      showToast('Please wait a moment before skipping again.', 'warn');
      return;
    }
    if (CONFIG.LIMITS.NEXT_REQUIRE_CONFIRM && state.partnerConnected && !state.nextConfirmArmed) {
      state.nextConfirmArmed = true;
      dom.nextBtnLabel.textContent = 'Sure?';
      dom.nextBtn.classList.add('is-confirm');
      soundEngine.tap();
      haptics.trigger('next');
      state.nextConfirmTimer = setTimeout(disarmNextConfirm, 3000);
      return;
    }
    disarmNextConfirm();
    stopTypingSignal();
    soundEngine.skip();
    haptics.trigger('send');
    state.nextCooldownUntil = Date.now() + CONFIG.LIMITS.NEXT_COOLDOWN_MS;
    if (transport.isOnWorker()) {
      clearResumeStorage();
      resetChatMemory();
      state.partnerConnected = false;
      dom.queueCard.classList.remove('is-matched');
      soundEngine.queueEnter();
      startQueueFeedback();
      switchView('queue');
      transport.send({ t: 'next' });
      clearTimeout(state.nextRequeueFallbackTimer);
      state.nextRequeueFallbackTimer = setTimeout(() => {
        state.nextRequeueFallbackTimer = null;
        if (state.view === 'queue' && !state.partnerConnected && !dom.queueCard.classList.contains('is-matched')) {
          transport.disconnect();
          startMatchmaking(true);
        }
      }, 1200);
      return;
    }
    clearResumeStorage();
    transport.send({ t: 'next' });
    startMatchmaking(true);
  }

  function endChatToLanding() {
    clearTimeout(state.nextRequeueFallbackTimer);
    state.nextRequeueFallbackTimer = null;
    clearTimeout(state.connectTimeoutId);
    state.connectTimeoutId = null;
    disarmNextConfirm();
    stopTypingSignal();
    stopQueueFeedback();
    dom.queueCard.classList.remove('is-matched');
    transport.send({ t: 'leave' });
    transport.disconnect();
    state.partnerConnected = false;
    state.queuePass = null;
    resetChatMemory();
    soundEngine.skip();
    switchView('landing');
  }

  /* Sheet / Popover, Modals, Notifications & Toasts */
  function openChatMenu() {
    clearTimeout(state.menuCloseTimer);
    dom.chatMenu.style.transform = '';
    dom.chatMenu.classList.remove('is-closing');
    dom.sheetBackdrop.classList.remove('is-closing');
    dom.sheetBackdrop.hidden = false;
    dom.chatMenu.hidden = false;
    dom.chatMenuBtn.setAttribute('aria-expanded', 'true');
    haptics.trigger(window.innerWidth < 640 ? 'sheetOpen' : 'tap');
  }

  function closeChatMenu() {
    if (dom.chatMenu.hidden) return;
    clearTimeout(state.menuCloseTimer);
    dom.chatMenuBtn.setAttribute('aria-expanded', 'false');
    const delay = isReducedMotion() ? 0 : window.innerWidth < 640 ? 240 : 130;
    if (delay === 0) {
      dom.chatMenu.hidden = dom.sheetBackdrop.hidden = true;
      dom.chatMenu.style.transform = '';
      return;
    }
    dom.chatMenu.classList.add('is-closing');
    dom.sheetBackdrop.classList.add('is-closing');
    state.menuCloseTimer = setTimeout(() => {
      dom.chatMenu.hidden = dom.sheetBackdrop.hidden = true;
      dom.chatMenu.classList.remove('is-closing');
      dom.sheetBackdrop.classList.remove('is-closing');
      dom.chatMenu.style.transform = '';
    }, delay);
  }

  function bindSheetDrag() {
    let sy = 0, dy = 0, dragging = false;
    dom.sheetHandle.addEventListener('pointerdown', (e) => {
      if (window.innerWidth >= 640) return;
      dragging = true; sy = e.clientY; dy = 0;
      dom.chatMenu.style.transition = 'none';
      dom.sheetHandle.setPointerCapture(e.pointerId);
    });
    dom.sheetHandle.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      dy = Math.max(0, e.clientY - sy);
      dom.chatMenu.style.transform = `translateY(${dy}px)`;
    });
    const end = () => {
      if (!dragging) return;
      dragging = false;
      dom.chatMenu.style.transition = '';
      if (dy >= 72) closeChatMenu();
      else dom.chatMenu.style.transform = '';
      dy = 0;
    };
    dom.sheetHandle.addEventListener('pointerup', end);
    dom.sheetHandle.addEventListener('pointercancel', end);
  }

  function maybeNotifyAlert(text) {
    if (!document.hidden || !state.prefs.alerts) return;
    state.unreadCount += 1;
    document.title = `(${state.unreadCount}) New message — ${CONFIG.BRAND_NAME}`;
    if ('Notification' in window && Notification.permission === 'granted') {
      try { new Notification('New message from a stranger', { body: text.slice(0, 80), silent: true }); } catch {}
    }
  }

  function resetUnreadTitle() {
    if (state.unreadCount > 0) { state.unreadCount = 0; document.title = state.baseTitle; }
  }

  function showToast(message, tone = '') {
    const el = createEl('div', `toast${tone ? ` is-${tone}` : ''}`, message);
    dom.toastContainer.appendChild(el);
    setTimeout(() => { el.classList.add('is-leaving'); setTimeout(() => el.remove(), 200); }, 2600);
  }

  const MODAL_CONTENT = {
    about: {
      title: 'About Kotha',
      blocks: [{ type: 'p', text: 'Kotha is a minimalist, text-only anonymous chat platform built for instant 1-on-1 conversations with zero signup and zero stored history.' }],
    },
    help: {
      title: 'Help & Shortcuts',
      blocks: [{ type: 'ul', items: [
        'Enter sends a message, Shift+Enter adds a new line.',
        'Esc cancels a reply/menu or arms Next (press twice to skip).',
        'Swipe right/left on mobile (or hover on desktop) to quote reply.',
        'Long-press on mobile (or click the smiley on desktop) to react.',
      ] }],
    },
    feedback: {
      title: 'Feedback',
      blocks: [{ type: 'p', text: 'Kotha stays deliberately lightweight and ad-free. Share feedback anytime as the community grows.' }],
    },
    updates: {
      title: 'Latest Updates',
      blocks: [{ type: 'ul', items: [
        'Live Rust WebSocket backend with zero-copy message relay.',
        'Automatic message ACK, retry outbox, and 12-second mobile tab-switch resume.',
        'Quote replies and emoji reactions with sound & haptic feedback.',
      ] }],
    },
    terms: {
      title: 'Terms of Use',
      blocks: [{ type: 'ul', items: [
        'You must be 18 or older to use Kotha.',
        'No harassment, hate speech, explicit content, spam, or illegal activity.',
        'No sharing phone numbers, links, or external social handles.',
        'Repeated violations trigger automatic temporary IP-hash restrictions.',
      ] }],
    },
    privacy: {
      title: 'Privacy Policy',
      blocks: [{ type: 'ul', items: [
        'No accounts, no profiles, and zero chat history stored on our servers.',
        'Messages exist strictly in active memory and disappear when you leave.',
        'Only theme/sound/alert preferences and active ban timers live in localStorage.',
      ] }],
    },
  };

  function updateE2eBadge(status, info) {
    state.e2eStatus = status || 'idle';
    if (!dom.e2eBadge) return;
    dom.e2eBadge.classList.remove('is-handshaking', 'is-ready', 'is-reauth', 'is-error');
    if (status === 'ready') {
      dom.e2eBadge.classList.add('is-ready');
      if (dom.e2eBadgeLabel) dom.e2eBadgeLabel.textContent = 'QTala E2E';
    } else if (status === 'reauth') {
      dom.e2eBadge.classList.add('is-reauth');
      if (dom.e2eBadgeLabel) dom.e2eBadgeLabel.textContent = t('Rekeying...', 'কী বদলাচ্ছে...');
    } else if (status === 'error' || status === 'failed') {
      dom.e2eBadge.classList.add('is-error');
      if (dom.e2eBadgeLabel) dom.e2eBadgeLabel.textContent = t('E2E Error', 'E2E ত্রুটি');
    } else {
      dom.e2eBadge.classList.add('is-handshaking');
      if (dom.e2eBadgeLabel) dom.e2eBadgeLabel.textContent = status === 'handshaking' ? t('Securing...', 'নিরাপদ হচ্ছে...') : 'QTala E2E';
    }
    if (info && info.fingerprint) {
      dom.e2eBadge.title = `QTala E2E active · Fingerprint: ${info.fingerprint}`;
    }
  }

  function handleE2eFailure(reason) {
    const msg = reason || 'E2E verification failed. Session disconnected.';
    try {
      transport.send({ t: 'e2e_fail', reason: msg.slice(0, 120) });
    } catch {}
    state.e2eReady = false;
    state.partnerConnected = false;
    updateE2eBadge('error');
    setPartnerHeader('Disconnected (E2E failed)', 'left');
    addSystemMessage(msg, 'danger');
    showToast(msg, 'danger');
    soundEngine.error();
    haptics.trigger('error');
    transport.disconnect();
    updateComposerState();
  }

  function openE2eModal() {
    clearTimeout(state.modalCloseTimer);
    const info = window.KOTHA_E2E ? window.KOTHA_E2E.getInfo() : {
      status: 'error',
      level: 'balanced',
      category: 'NIST Cat 5',
      suite: 'ML-KEM-1024 + X25519 / ML-DSA-87 + Ed25519 / AES-256-GCM',
      fingerprint: '',
      epoch: 0,
      note: 'QTala WASM module did not load. Plaintext sending is disabled.',
    };
    dom.infoModalTitle.textContent = t('QTala E2E Encryption', 'QTala E2E এনক্রিপশন');
    dom.infoModalBody.textContent = '';
    const frag = document.createDocumentFragment();
    frag.appendChild(createEl('p', '', t(
      `Status: ${info.status.toUpperCase()} · Level: ${info.level} (${info.category}) · Epoch: ${info.epoch}`,
      `অবস্থা: ${info.status.toUpperCase()} · লেভেল: ${info.level} (${info.category}) · ইপক: ${info.epoch}`
    )));
    frag.appendChild(createEl('p', '', t(`Suite: ${info.suite}`, `স্যুট: ${info.suite}`)));
    frag.appendChild(createEl('p', '', t(
      'Keys are generated ephemerally in your browser and never leave your device. Kotha servers relay ciphertext only and cannot read messages.',
      'কী আপনার ব্রাউজারেই অস্থায়ীভাবে তৈরি হয় এবং কখনো ডিভাইসের বাইরে যায় না। Kotha সার্ভার শুধু সাইফারটেক্সট রিলে করে, মেসেজ পড়তে পারে না।'
    )));
    if (info.fingerprint) {
      frag.appendChild(createEl('p', '', t(
        'Compare this shared fingerprint out-of-band with your partner to optionally verify there is no MITM:',
        'MITM নেই তা ঐচ্ছিকভাবে যাচাই করতে এই শেয়ার্ড ফিঙ্গারপ্রিন্টটি আপনার পার্টনারের সাথে মিলিয়ে নিন:'
      )));
      frag.appendChild(createEl('div', 'e2e-fp-box', info.fingerprint));
    } else if (info.error) {
      frag.appendChild(createEl('p', '', t(
        `Error: ${info.error}. Plaintext fallback is disabled.`,
        `ত্রুটি: ${info.error}। প্লেইনটেক্সট ফলব্যাক বন্ধ রাখা হয়েছে।`
      )));
    }
    frag.appendChild(createEl('div', 'e2e-honest-note', t(
      info.note,
      'সৎ নোট: QTala v0.11.0 এখনো স্বাধীনভাবে অডিট করা হয়নি এবং 1.0 নয় (OTF Security Lab #24988 রিভিউ চলছে)।'
    )));
    dom.infoModalBody.appendChild(frag);
    dom.infoOverlay.classList.remove('is-closing');
    dom.infoOverlay.hidden = false;
    dom.infoModalClose.focus({ preventScroll: true });
    soundEngine.tap();
    haptics.trigger('tap');
  }

  function openInfoModal(key) {
    clearTimeout(state.modalCloseTimer);
    const data = MODAL_CONTENT[key] || MODAL_CONTENT.about;
    dom.infoModalTitle.textContent = data.title;
    dom.infoModalBody.textContent = '';
    const frag = document.createDocumentFragment();
    data.blocks.forEach((b) => {
      if (b.type === 'p') frag.appendChild(createEl('p', '', b.text));
      else {
        const ul = createEl('ul');
        b.items.forEach((item) => ul.appendChild(createEl('li', '', item)));
        frag.appendChild(ul);
      }
    });
    dom.infoModalBody.appendChild(frag);
    dom.infoOverlay.classList.remove('is-closing');
    dom.infoOverlay.hidden = false;
    dom.infoModalClose.focus({ preventScroll: true });
    soundEngine.tap();
    haptics.trigger('tap');
  }

  function closeInfoModal() {
    if (dom.infoOverlay.hidden) return;
    clearTimeout(state.modalCloseTimer);
    if (isReducedMotion()) { dom.infoOverlay.hidden = true; return; }
    dom.infoOverlay.classList.add('is-closing');
    state.modalCloseTimer = setTimeout(() => { dom.infoOverlay.hidden = true; dom.infoOverlay.classList.remove('is-closing'); }, 160);
  }

  const toggleSoundPref = () => {
    state.prefs.sound = !state.prefs.sound;
    writeStorage(CONFIG.STORAGE_KEYS.PREFS, state.prefs);
    syncToggleButtons();
    haptics.trigger('tap');
    showToast(state.prefs.sound ? 'Sound enabled.' : 'Sound muted.');
    if (state.prefs.sound) soundEngine.match();
  };

  const toggleThemePref = (closeAfter = false) => {
    applyTheme(!state.prefs.darkMode);
    soundEngine.tap();
    haptics.trigger('tap');
    if (closeAfter) closeChatMenu();
  };

  const toggleAlertsPref = () => {
    state.prefs.alerts = !state.prefs.alerts;
    if (state.prefs.alerts && 'Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
    writeStorage(CONFIG.STORAGE_KEYS.PREFS, state.prefs);
    syncToggleButtons();
    soundEngine.tap();
    haptics.trigger('tap');
    showToast(state.prefs.alerts ? 'Message alerts enabled.' : 'Message alerts turned off.');
  };

  function bindEvents() {
    dom.themeToggleTop.addEventListener('click', () => toggleThemePref(false));
    dom.menuThemeBtn.addEventListener('click', () => toggleThemePref(true));
    dom.menuSoundBtn.addEventListener('click', toggleSoundPref);
    dom.menuAlertsBtn.addEventListener('click', toggleAlertsPref);
    dom.deskSoundBtn.addEventListener('click', toggleSoundPref);
    dom.deskEndBtn.addEventListener('click', () => { endChatToLanding(); showToast('Chat ended.'); });

    dom.brandHomeBtn.addEventListener('click', () => {
      if (state.view === 'queue') { stopQueueFeedback(); transport.disconnect(); }
      soundEngine.tap();
      haptics.trigger('tap');
      switchView('landing');
    });

    dom.landingStartBtn.addEventListener('click', () => {
      const ban = getActiveBan();
      if (ban) { renderBanOverlay(ban); return; }
      soundEngine.tap();
      haptics.trigger('tap');
      switchView('rules');
    });

    const landingStartBottom = $('landing-start-bottom-btn');
    if (landingStartBottom) {
      landingStartBottom.addEventListener('click', () => {
        const ban = getActiveBan();
        if (ban) { renderBanOverlay(ban); return; }
        soundEngine.tap();
        haptics.trigger('tap');
        switchView('rules');
      });
    }

    dom.rulesBackBtn.addEventListener('click', () => { soundEngine.tap(); haptics.trigger('tap'); switchView('landing'); });
    dom.agreeCheckbox.addEventListener('change', () => { soundEngine.tap(); haptics.trigger('tap'); updateRulesStartButton(); });
    dom.rulesStartBtn.addEventListener('click', () => { soundEngine.tap(); haptics.trigger('tap'); startMatchmaking(); });

    dom.queueCancelBtn.addEventListener('click', () => {
      stopQueueFeedback();
      transport.disconnect();
      soundEngine.skip();
      haptics.trigger('tap');
      switchView('rules');
    });

    dom.replyCancelBtn.addEventListener('click', () => { soundEngine.tap(); haptics.trigger('tap'); clearReply(true); });
    dom.reactionPicker.querySelectorAll('.reaction-choice').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const emoji = btn.getAttribute('data-emoji');
        const msgId = state.activePickerMsgId;
        closeReactionPicker();
        if (msgId && emoji) toggleReaction(msgId, emoji, 'me', true);
      });
    });
    document.addEventListener('click', (e) => {
      if (state.activePickerMsgId && !dom.reactionPicker.contains(e.target)) closeReactionPicker();
    });

    dom.messageInput.addEventListener('input', handleTypingInput);
    dom.messageInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSendMessage(); }
    });
    dom.sendBtn.addEventListener('click', handleSendMessage);
    dom.nextBtn.addEventListener('click', handleNextClick);

    dom.chatMenuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (dom.chatMenu.hidden || dom.chatMenu.classList.contains('is-closing')) openChatMenu();
      else closeChatMenu();
    });
    dom.sheetBackdrop.addEventListener('click', closeChatMenu);
    bindSheetDrag();

    dom.menuEndBtn.addEventListener('click', () => { closeChatMenu(); endChatToLanding(); showToast('Chat ended.'); });
    dom.menuReportBtn.addEventListener('click', () => {
      closeChatMenu();
      transport.send({ t: 'report' });
      soundEngine.warning();
      haptics.trigger('warning');
      showToast('Stranger reported.');
    });
    dom.menuBlockBtn.addEventListener('click', () => {
      closeChatMenu();
      transport.send({ t: 'report' });
      soundEngine.skip();
      haptics.trigger('warning');
      showToast('Stranger blocked.');
      transport.send({ t: 'block' });
      clearResumeStorage();
      if (!transport.isOnWorker()) startMatchmaking(true);
      else {
        resetChatMemory();
        state.partnerConnected = false;
        dom.queueCard.classList.remove('is-matched');
        startQueueFeedback();
        switchView('queue');
        clearTimeout(state.nextRequeueFallbackTimer);
        state.nextRequeueFallbackTimer = setTimeout(() => {
          state.nextRequeueFallbackTimer = null;
          if (state.view === 'queue' && !state.partnerConnected && !dom.queueCard.classList.contains('is-matched')) {
            transport.disconnect();
            startMatchmaking(true);
          }
        }, 1200);
      }
    });

    document.querySelectorAll('[data-modal]').forEach((btn) => {
      btn.addEventListener('click', (e) => { e.preventDefault(); openInfoModal(btn.getAttribute('data-modal')); });
    });
    dom.infoModalClose.addEventListener('click', closeInfoModal);
    if (dom.e2eBadge) dom.e2eBadge.addEventListener('click', openE2eModal);
    dom.infoOverlay.addEventListener('click', (e) => { if (e.target === dom.infoOverlay) closeInfoModal(); });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!dom.infoOverlay.hidden) closeInfoModal();
      else if (!dom.reactionPicker.hidden) closeReactionPicker();
      else if (state.replyTo) clearReply(true);
      else if (!dom.chatMenu.hidden) closeChatMenu();
      else if (state.view === 'chat') handleNextClick();
      else if (state.view === 'queue') { stopQueueFeedback(); transport.disconnect(); switchView('rules'); }
    });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        resetUnreadTitle();
        if (state.view === 'landing') heroPreview.start();
        transport.tryReconnectNow();
      } else {
        heroPreview.stop();
      }
    });
    window.addEventListener('online', () => { showConnPill('Back online', true); transport.tryReconnectNow(); flushOutboxNow(); });
    window.addEventListener('offline', () => { if (state.view === 'chat') showConnPill('Reconnecting...'); });
    window.addEventListener('pageshow', (e) => { if (e.persisted) transport.tryReconnectNow(); });
    window.addEventListener('popstate', () => {
      if (window.location.pathname !== CHAT_ROUTE && state.view === 'chat') {
        endChatToLanding();
        showToast(t('Chat ended.', 'চ্যাট শেষ হয়েছে।'));
      } else if (window.location.pathname !== CHAT_ROUTE && state.view === 'queue') {
        stopQueueFeedback();
        transport.disconnect();
        revealView('landing');
      }
    });
  }

  function init() {
    applyTheme(state.prefs.darkMode);
    getValidTurnstileSession(); // Prune expired token immediately on load
    updateRulesStartButton();
    updateComposerState();
    startStatsRefresh();
    bindEvents();
    const ban = getActiveBan();
    if (ban) {
      clearResumeStorage();
      heroPreview.start();
      renderBanOverlay(ban);
      return;
    }

    const savedResume = readResumeStorage();
    if (savedResume) {
      revealView('chat');
      restoreChatSnapshot();
      state.partnerConnected = true;
      setPartnerHeader('Reconnecting...', 'reconnecting');
      updateComposerState();
      showConnPill('Reconnecting to your chat...');
      transport.resumeFromStorage(savedResume);
      resumeTimeoutId = setTimeout(() => {
        if (!resumeTimeoutId) return;
        clearResumeStorage();
        transport.disconnect();
        state.partnerConnected = false;
        resetChatMemory();
        if (getValidTurnstileSession()) {
          showToast('Previous chat ended — finding someone new.');
          startMatchmaking(true);
        } else {
          showToast('Previous chat ended.');
          revealView('landing');
        }
      }, 8000);
      return;
    }

    if (window.location.pathname === CHAT_ROUTE) {
      if (getValidTurnstileSession()) {
        startMatchmaking(true);
        return;
      }
      showToast('Verify once to start chatting.');
      syncRoute('rules', false);
      revealView('rules');
      return;
    }
    heroPreview.start();
  }

  init();
})();
