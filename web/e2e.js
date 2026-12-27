import initQtala, {
  keypair_level,
  identity_keypair,
  IdentityHandle,
  auth_session_initiate,
  clear_buffer,
} from './vendor/qtala/qtala_wasm.js';

const REAUTH_MAX_MESSAGES = 100;
const REAUTH_MAX_AGE_SECS = 600;
const REAUTH_TRIGGER_MESSAGES = 80;
const HANDSHAKE_TIMEOUT_MS = 12000;

const enc = new TextEncoder();
const dec = new TextDecoder();

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  if (typeof b64 !== 'string' || b64.length === 0) {
    throw new Error('Invalid base64 payload');
  }
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function compareBytes(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

async function computeSharedFingerprint(idA, idB) {
  const first = compareBytes(idA, idB) <= 0 ? idA : idB;
  const second = first === idA ? idB : idA;
  const combined = new Uint8Array(first.length + second.length);
  combined.set(first, 0);
  combined.set(second, first.length);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', combined));
  const hex = Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, '0').toUpperCase()).join('');
  return hex.match(/.{1,4}/g).join(' ');
}

function safeFree(handle) {
  if (!handle) return;
  try {
    if (typeof handle.clear === 'function') handle.clear();
  } catch {}
  try {
    if (typeof handle.close === 'function') handle.close();
  } catch {}
  try {
    if (typeof handle.free === 'function') handle.free();
  } catch {}
}

function zeroBytes(arr) {
  if (!(arr instanceof Uint8Array)) return;
  try {
    clear_buffer(arr);
  } catch {
    arr.fill(0);
  }
}

let wasmReady = false;
let wasmInitPromise = null;
let wasmInitError = null;

// Active per-chat ephemeral session state (memory only — never persisted)
let state = null;

function clearHandshakeTimer() {
  if (state && state.handshakeTimer) {
    clearTimeout(state.handshakeTimer);
    state.handshakeTimer = null;
  }
}

function emitStatus() {
  if (state && typeof state.onStateChange === 'function') {
    state.onStateChange(getInfo());
  }
}

function destroySession() {
  if (!state) return;
  clearHandshakeTimer();
  const s = state;
  state = null;
  safeFree(s.authSession);
  safeFree(s.secretHandle);
  safeFree(s.idHandle);
  zeroBytes(s.localKemPub);
  zeroBytes(s.localIdPub);
  zeroBytes(s.peerKemPub);
  zeroBytes(s.peerIdPub);
}

function failClosed(reason) {
  const cb = state ? state.onFail : null;
  const msg = reason || 'E2E authentication failed. Disconnected.';
  if (state) {
    state.status = 'failed';
    emitStatus();
  }
  destroySession();
  if (typeof cb === 'function') {
    cb(msg);
  }
}

function init() {
  if (wasmReady) return Promise.resolve(true);
  if (wasmInitPromise) return wasmInitPromise;
  wasmInitPromise = initQtala()
    .then(() => {
      wasmReady = true;
      wasmInitError = null;
      return true;
    })
    .catch((err) => {
      wasmReady = false;
      wasmInitError = (err && err.message) ? String(err.message) : 'WebAssembly failed to initialize.';
      wasmInitPromise = null;
      return false;
    });
  return wasmInitPromise;
}

function getInfo() {
  if (!wasmReady) {
    return {
      status: wasmInitError ? 'error' : 'loading',
      level: 'balanced',
      category: 'NIST Cat 5',
      suite: 'ML-KEM-1024 + X25519 / ML-DSA-87 + Ed25519 / AES-256-GCM',
      fingerprint: '',
      epoch: 0,
      messagesSent: 0,
      error: wasmInitError,
      note: 'QTala v0.11.0 is not yet independently audited and not 1.0 (OTF Security Lab #24988 under review). Never claim unbreakable.',
    };
  }
  if (!state) {
    return {
      status: 'idle',
      level: 'balanced',
      category: 'NIST Cat 5',
      suite: 'ML-KEM-1024 + X25519 / ML-DSA-87 + Ed25519 / AES-256-GCM',
      fingerprint: '',
      epoch: 0,
      messagesSent: 0,
      error: null,
      note: 'QTala v0.11.0 is not yet independently audited and not 1.0 (OTF Security Lab #24988 under review).',
    };
  }
  let epoch = 0;
  try {
    if (state.authSession) epoch = Number(state.authSession.epoch);
  } catch {}
  return {
    status: state.status,
    role: state.role,
    level: 'balanced',
    category: 'NIST Cat 5',
    suite: 'ML-KEM-1024 + X25519 / ML-DSA-87 + Ed25519 / AES-256-GCM',
    fingerprint: state.fingerprint || '',
    epoch,
    messagesSent: state.messagesSinceReauth || 0,
    error: null,
    note: 'QTala v0.11.0 is not yet independently audited and not 1.0 (OTF Security Lab #24988 under review).',
  };
}

function nowSecs() {
  return BigInt(Math.floor(Date.now() / 1000));
}

async function startSession(role, sendFrame, onStateChange, onFail) {
  destroySession();
  const ok = await init();
  if (!ok) {
    if (typeof onFail === 'function') {
      onFail('QTala WASM E2E failed to load. Plaintext sending is disabled.');
    }
    return false;
  }

  let kemKp = null;
  let idKp = null;
  try {
    kemKp = keypair_level('balanced');
    idKp = identity_keypair();
    const localKemPub = new Uint8Array(kemKp.public);
    const localIdPub = new Uint8Array(idKp.public);
    const secretHandle = kemKp.take_secret_handle();
    const idSecret = new Uint8Array(idKp.secret);
    const idHandle = IdentityHandle.from_secret(idSecret);
    zeroBytes(idSecret);
    idKp.clear();
    safeFree(idKp);
    safeFree(kemKp);
    idKp = null;
    kemKp = null;

    state = {
      role: role === 'initiator' ? 'initiator' : 'responder',
      status: 'handshaking',
      localKemPub,
      localIdPub,
      secretHandle,
      idHandle,
      peerKemPub: null,
      peerIdPub: null,
      authSession: null,
      fingerprint: '',
      messagesSinceReauth: 0,
      reauthInFlight: false,
      startedAtSecs: Math.floor(Date.now() / 1000),
      sendFrame,
      onStateChange,
      onFail,
      handshakeTimer: setTimeout(() => {
        if (state && state.status !== 'ready') {
          failClosed('E2E handshake timed out. Disconnected.');
        }
      }, HANDSHAKE_TIMEOUT_MS),
    };

    emitStatus();
    sendFrame({
      t: 'e2e_hello',
      lvl: 'balanced',
      pk: bytesToBase64(localKemPub),
      id: bytesToBase64(localIdPub),
    });
    return true;
  } catch (err) {
    safeFree(idKp);
    safeFree(kemKp);
    failClosed(`E2E key generation failed: ${err && err.message ? err.message : 'unknown error'}`);
    return false;
  }
}

async function handleHandshakeFrame(msg) {
  if (!state || !msg || typeof msg.t !== 'string') return;
  const active = state;

  try {
    if (msg.t === 'e2e_fail') {
      failClosed(typeof msg.reason === 'string' && msg.reason ? msg.reason : 'Partner E2E check failed.');
      return;
    }

    if (msg.t === 'e2e_hello') {
      if (active.peerKemPub || active.peerIdPub) {
        failClosed('Duplicate E2E hello rejected.');
        return;
      }
      if (msg.lvl !== 'balanced') {
        failClosed('Partner requested unsupported E2E level.');
        return;
      }
      active.peerKemPub = base64ToBytes(msg.pk);
      active.peerIdPub = base64ToBytes(msg.id);
      active.fingerprint = await computeSharedFingerprint(active.localIdPub, active.peerIdPub);
      if (state !== active) return;

      if (active.role === 'initiator') {
        const initiated = auth_session_initiate(
          active.peerKemPub,
          active.idHandle,
          active.peerIdPub,
          BigInt(REAUTH_MAX_MESSAGES),
          BigInt(REAUTH_MAX_AGE_SECS),
        );
        const hsBytes = new Uint8Array(initiated.handshake);
        active.authSession = initiated.take_session();
        active.authSession.set_clock_secs(nowSecs());
        safeFree(initiated);

        active.sendFrame({
          t: 'e2e_init',
          data: bytesToBase64(hsBytes),
        });
      }
      emitStatus();
      return;
    }

    if (msg.t === 'e2e_init') {
      if (active.role !== 'responder' || active.authSession) {
        failClosed('Unexpected E2E init frame.');
        return;
      }
      if (!active.peerIdPub) {
        failClosed('E2E init received before partner hello.');
        return;
      }
      const initBytes = base64ToBytes(msg.data);
      const accepted = active.secretHandle.auth_session_accept(
        active.idHandle,
        active.peerIdPub,
        initBytes,
        BigInt(REAUTH_MAX_MESSAGES),
        BigInt(REAUTH_MAX_AGE_SECS),
      );
      const acceptBytes = new Uint8Array(accepted.accept_wire);
      active.authSession = accepted.take_session();
      active.authSession.set_clock_secs(nowSecs());
      safeFree(accepted);

      clearHandshakeTimer();
      active.status = 'ready';
      active.startedAtSecs = Math.floor(Date.now() / 1000);
      active.messagesSinceReauth = 0;
      active.sendFrame({
        t: 'e2e_accept',
        data: bytesToBase64(acceptBytes),
      });
      emitStatus();
      return;
    }

    if (msg.t === 'e2e_accept') {
      if (active.role !== 'initiator' || !active.authSession || active.status === 'ready') {
        failClosed('Unexpected E2E accept frame.');
        return;
      }
      const acceptBytes = base64ToBytes(msg.data);
      active.authSession.finish_accept(acceptBytes);
      active.authSession.set_clock_secs(nowSecs());
      clearHandshakeTimer();
      active.status = 'ready';
      active.startedAtSecs = Math.floor(Date.now() / 1000);
      active.messagesSinceReauth = 0;
      emitStatus();
      return;
    }

    if (msg.t === 'e2e_reauth_offer') {
      if (!active.authSession || active.status !== 'ready') {
        failClosed('Unexpected E2E re-handshake offer.');
        return;
      }
      const offerBytes = base64ToBytes(msg.data);
      const respBytes = new Uint8Array(active.authSession.recv_full_rehandshake_offer(active.idHandle, offerBytes));
      active.authSession.set_clock_secs(nowSecs());
      active.messagesSinceReauth = 0;
      active.startedAtSecs = Math.floor(Date.now() / 1000);
      active.sendFrame({
        t: 'e2e_reauth_resp',
        data: bytesToBase64(respBytes),
      });
      emitStatus();
      return;
    }

    if (msg.t === 'e2e_reauth_resp') {
      if (!active.authSession || !active.reauthInFlight) {
        failClosed('Unexpected E2E re-handshake response.');
        return;
      }
      const respBytes = base64ToBytes(msg.data);
      active.authSession.recv_full_rehandshake_response(respBytes);
      active.authSession.set_clock_secs(nowSecs());
      active.reauthInFlight = false;
      active.messagesSinceReauth = 0;
      active.startedAtSecs = Math.floor(Date.now() / 1000);
      active.status = 'ready';
      emitStatus();
    }
  } catch (err) {
    failClosed(`E2E verification failed: ${err && err.message ? err.message : 'invalid frame'}`);
  }
}

function maybeTriggerReauth() {
  if (!state || !state.authSession || state.status !== 'ready' || state.reauthInFlight) return;
  if (state.role !== 'initiator') return;
  const age = Math.floor(Date.now() / 1000) - state.startedAtSecs;
  if (state.messagesSinceReauth >= REAUTH_TRIGGER_MESSAGES || age >= REAUTH_MAX_AGE_SECS - 60 || state.authSession.needs_reauth) {
    try {
      state.reauthInFlight = true;
      state.status = 'reauth';
      const offer = new Uint8Array(state.authSession.full_rehandshake_offer(state.idHandle));
      state.sendFrame({
        t: 'e2e_reauth_offer',
        data: bytesToBase64(offer),
      });
      emitStatus();
    } catch (err) {
      failClosed(`E2E re-handshake failed: ${err && err.message ? err.message : 'unknown error'}`);
    }
  }
}

function encryptMessage(obj) {
  if (!state || !state.authSession || !state.authSession.is_ready) {
    throw new Error('E2E session is not ready');
  }
  state.authSession.set_clock_secs(nowSecs());
  const plain = enc.encode(JSON.stringify(obj));
  const ct = new Uint8Array(state.authSession.send(plain));
  plain.fill(0);
  state.messagesSinceReauth += 1;
  maybeTriggerReauth();
  return bytesToBase64(ct);
}

function decryptMessage(ctB64) {
  if (!state || !state.authSession || !state.authSession.is_ready) {
    throw new Error('E2E session is not ready');
  }
  state.authSession.set_clock_secs(nowSecs());
  const ct = base64ToBytes(ctB64);
  const plain = new Uint8Array(state.authSession.recv(ct));
  state.messagesSinceReauth += 1;
  try {
    return JSON.parse(dec.decode(plain));
  } finally {
    plain.fill(0);
  }
}

const API = Object.freeze({
  init,
  isReady: () => wasmReady,
  getInitError: () => wasmInitError,
  isSessionReady: () => Boolean(state && state.authSession && state.authSession.is_ready && !state.authSession.is_closed),
  getStatus: () => (wasmReady ? (state ? state.status : 'idle') : (wasmInitError ? 'error' : 'loading')),
  getFingerprint: () => (state ? state.fingerprint : ''),
  getEpoch: () => {
    try {
      return state && state.authSession ? Number(state.authSession.epoch) : 0;
    } catch {
      return 0;
    }
  },
  getInfo,
  startSession,
  handleHandshakeFrame,
  encryptMessage,
  decryptMessage,
  destroySession,
});

Object.defineProperty(window, 'KOTHA_E2E', {
  value: API,
  writable: false,
  configurable: false,
  enumerable: true,
});

// Begin loading WASM immediately so it is ready before pairing.
init();
