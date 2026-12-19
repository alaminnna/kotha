(function (root) {
  'use strict';

  const CONFIG = Object.freeze({
    BRAND_NAME: 'Kotha',
    SITE_URL: 'https://kotha.dpdns.org',
    HUB_URL: 'wss://hub.kotha.dpdns.org/ws',
    STATS_URL: 'https://hub.kotha.dpdns.org/stats',
    TURNSTILE_SITE_KEY: '0x4AAAAAAG331mMoZ-Gm0TlG',

    STORAGE_KEYS: Object.freeze({
      PREFS: 'ts_prefs',
      BAN: 'ts_ban',
    }),

    LIMITS: Object.freeze({
      MAX_MESSAGE_CHARS: 500,
      MAX_PAYLOAD_BYTES: 2048,
      MAX_MSGS_PER_SECOND: 5,
      NEXT_COOLDOWN_MS: 2000,
      TYPING_IDLE_MS: 3000,
      MAX_STRIKES_BEFORE_BAN: 3,
      BAN_DURATION_MS: 60 * 60 * 1000,
      NEXT_REQUIRE_CONFIRM: true,
    }),

    RECONNECT: Object.freeze({
      BASE_DELAY_MS: 1000,
      MAX_DELAY_MS: 15000,
      MAX_ATTEMPTS: 5,
    }),

    MODERATION: Object.freeze({
      BLOCKED_TERMS: [
        'idiot', 'bastard', 'bitch', 'fuck', 'shit', 'asshole', 'nude', 'nudes',
        'sex', 'porn', 'scam', 'crypto', 'whatsapp', 'telegram', 'snapchat',
        'instagram', 'insta', 'facebook', 'fb.com', 'imo', 'magi', 'bokachoda',
        'khanki', 'harami', 'bal', 'choda',
      ],
      URL_REGEX: /(?:https?:\/\/|www\.)\S+|\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com|net|org|io|me|co|xyz|info|biz|tv|gg|bd|app|dev|link|ly|t\.me)(?:\/\S*)?\b/i,
      PHONE_REGEX: /(?:\+?880|01[3-9]|\+?\d{1,3}[\s.-]?)?(?:\d[\s().-]*){8,14}/,
    }),
  });

  Object.defineProperty(root, 'KOTHA_CONFIG', {
    value: CONFIG,
    writable: false,
    configurable: false,
    enumerable: true,
  });
})(typeof window !== 'undefined' ? window : {});
