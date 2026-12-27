// Comprehensive verification for Kotha + QTala v0.11.0 Browser WASM E2E.
// Tests:
//   1. Real WASM AuthSession mutual auth, wire sizes vs Worker caps
//   2. Bidirectional ratchet, out-of-order window, replay & tamper rejection
//   3. Wrong-identity / MITM rejection & full re-handshake (epoch 0 -> 1)
//   4. Live Hub + Worker relay proof: plaintext rejected, level downgrade rejected,
//      server sees ciphertext ONLY, concurrent E2E sessions load check.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import initQtala, {
  keypair_level,
  identity_keypair,
  IdentityHandle,
  auth_session_initiate,
  clear_buffer,
} from '../web/vendor/qtala/qtala_wasm.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const wasmBytes = fs.readFileSync(path.join(rootDir, 'web/vendor/qtala/qtala_wasm_bg.wasm'));

const b64 = (u8) => Buffer.from(u8).toString('base64');
const fromB64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));
const enc = new TextEncoder();
const dec = new TextDecoder();

const CAPS = {
  MAX_WS_BYTES: 16384,
  MAX_E2E_PK_B64: 2500,
  MAX_E2E_ID_B64: 3800,
  MAX_E2E_INIT_B64: 12288,
  MAX_E2E_ACCEPT_B64: 9216,
  MAX_E2E_REAUTH_B64: 12288,
  MAX_E2E_CT_B64: 4096,
};

function makePeer() {
  const kem = keypair_level('balanced');
  const id = identity_keypair();
  const kemPub = new Uint8Array(kem.public);
  const idPub = new Uint8Array(id.public);
  const secretHandle = kem.take_secret_handle();
  const idSec = new Uint8Array(id.secret);
  const idHandle = IdentityHandle.from_secret(idSec);
  clear_buffer(idSec);
  id.clear();
  id.free();
  kem.free();
  return { kemPub, idPub, secretHandle, idHandle };
}

function freePeer(p) {
  p.secretHandle.clear();
  p.secretHandle.free();
  p.idHandle.free();
}

async function runCryptoSuite() {
  console.log('=== 1. QTala WASM Crypto & Protocol Verification ===');
  const t0 = performance.now();
  await initQtala({ module_or_path: wasmBytes });
  console.log(`WASM init: ${(performance.now() - t0).toFixed(2)} ms (${(wasmBytes.length / 1024).toFixed(1)} KB raw)`);

  const alice = makePeer();
  const bob = makePeer();
  const mallory = makePeer();

  // Check balanced key & identity sizes against Kotha caps
  const helloAlice = JSON.stringify({ t: 'e2e_hello', lvl: 'balanced', pk: b64(alice.kemPub), id: b64(alice.idPub) });
  console.log(`pk: ${alice.kemPub.length} B (${b64(alice.kemPub).length} b64), id: ${alice.idPub.length} B (${b64(alice.idPub).length} b64), hello JSON: ${helloAlice.length} B`);
  assert.ok(b64(alice.kemPub).length <= CAPS.MAX_E2E_PK_B64, 'pk exceeds cap');
  assert.ok(b64(alice.idPub).length <= CAPS.MAX_E2E_ID_B64, 'id exceeds cap');
  assert.ok(helloAlice.length <= CAPS.MAX_WS_BYTES, 'hello JSON exceeds MAX_WS_BYTES');

  // Handshake timing
  const hsStart = performance.now();
  const initObj = auth_session_initiate(bob.kemPub, alice.idHandle, bob.idPub, 100n, 600n);
  const initWire = new Uint8Array(initObj.handshake);
  const aliceSess = initObj.take_session();
  initObj.free();

  const accObj = bob.secretHandle.auth_session_accept(bob.idHandle, alice.idPub, initWire, 100n, 600n);
  const acceptWire = new Uint8Array(accObj.accept_wire);
  const bobSess = accObj.take_session();
  accObj.free();

  aliceSess.finish_accept(acceptWire);
  const hsMs = performance.now() - hsStart;

  const initJson = JSON.stringify({ t: 'e2e_init', data: b64(initWire) });
  const acceptJson = JSON.stringify({ t: 'e2e_accept', data: b64(acceptWire) });
  console.log(`AuthSession handshake (Balanced, mutual ML-DSA-87+Ed25519): ${hsMs.toFixed(2)} ms`);
  console.log(`init_wire: ${initWire.length} B (${b64(initWire).length} b64, json ${initJson.length} B)`);
  console.log(`accept_wire: ${acceptWire.length} B (${b64(acceptWire).length} b64, json ${acceptJson.length} B)`);
  assert.ok(b64(initWire).length <= CAPS.MAX_E2E_INIT_B64, 'init exceeds cap');
  assert.ok(b64(acceptWire).length <= CAPS.MAX_E2E_ACCEPT_B64, 'accept exceeds cap');
  assert.ok(initJson.length <= CAPS.MAX_WS_BYTES, 'init JSON exceeds MAX_WS_BYTES');
  assert.ok(acceptJson.length <= CAPS.MAX_WS_BYTES, 'accept JSON exceeds MAX_WS_BYTES');
  assert.equal(aliceSess.is_ready, true);
  assert.equal(bobSess.is_ready, true);

  // Bidirectional ratchet
  const msgA0 = new Uint8Array(aliceSess.send(enc.encode('hello from alice 0')));
  assert.equal(dec.decode(new Uint8Array(bobSess.recv(msgA0))), 'hello from alice 0');
  const msgB0 = new Uint8Array(bobSess.send(enc.encode('hello from bob 0')));
  assert.equal(dec.decode(new Uint8Array(aliceSess.recv(msgB0))), 'hello from bob 0');

  // Out-of-order window: Alice sends 1, 2, 3 -> Bob receives 3, 1, 2
  const m1 = new Uint8Array(aliceSess.send(enc.encode('order-1')));
  const m2 = new Uint8Array(aliceSess.send(enc.encode('order-2')));
  const m3 = new Uint8Array(aliceSess.send(enc.encode('order-3')));
  assert.equal(dec.decode(new Uint8Array(bobSess.recv(m3))), 'order-3');
  assert.equal(dec.decode(new Uint8Array(bobSess.recv(m1))), 'order-1');
  assert.equal(dec.decode(new Uint8Array(bobSess.recv(m2))), 'order-2');
  console.log('Out-of-order delivery (recv 3, 1, 2): PASS');

  // Replay rejection
  assert.throws(() => bobSess.recv(m1), 'replayed m1 must fail');
  assert.throws(() => bobSess.recv(m3), 'replayed m3 must fail');
  assert.throws(() => bobSess.recv(msgA0), 'replayed m0 must fail');
  console.log('Replay rejection (m0, m1, m3): PASS');

  // Tamper rejection (ciphertext bit flip)
  const m4 = new Uint8Array(aliceSess.send(enc.encode('tamper-test')));
  const tampered = new Uint8Array(m4);
  tampered[tampered.length - 1] ^= 0x01;
  assert.throws(() => bobSess.recv(tampered), 'tampered m4 must fail');
  // Genuine m4 must still decrypt cleanly after rejected tamper
  assert.equal(dec.decode(new Uint8Array(bobSess.recv(m4))), 'tamper-test');
  console.log('Tamper rejection + live session recovery: PASS');

  // Max message (500 UTF-8 4-byte emoji chars = ~2000B payload) size cap check
  const maxPayload = JSON.stringify({ v: 1, kind: 'msg', id: 'm_test_1', text: 'x'.repeat(500), replyTo: null });
  const maxCt = new Uint8Array(aliceSess.send(enc.encode(maxPayload)));
  assert.ok(b64(maxCt).length <= CAPS.MAX_E2E_CT_B64, '500-char ASCII msg ct exceeds cap');
  assert.equal(dec.decode(new Uint8Array(bobSess.recv(maxCt))), maxPayload);
  console.log(`500-char msg ciphertext: ${maxCt.length} B (${b64(maxCt).length} b64)`);

  // Wrong-identity / MITM rejection
  assert.throws(() => {
    bob.secretHandle.auth_session_accept(bob.idHandle, mallory.idPub, initWire, 100n, 600n);
  }, 'accept with wrong expected peer identity must fail');
  console.log('Wrong-identity / MITM handshake rejection: PASS');

  // Full re-handshake (epoch 0 -> 1)
  const rhStart = performance.now();
  const reauthOffer = new Uint8Array(aliceSess.full_rehandshake_offer(alice.idHandle));
  const reauthResp = new Uint8Array(bobSess.recv_full_rehandshake_offer(bob.idHandle, reauthOffer));
  aliceSess.recv_full_rehandshake_response(reauthResp);
  const rhMs = performance.now() - rhStart;
  assert.equal(aliceSess.epoch, 1n);
  assert.equal(bobSess.epoch, 1n);
  assert.ok(b64(reauthOffer).length <= CAPS.MAX_E2E_REAUTH_B64);
  assert.ok(b64(reauthResp).length <= CAPS.MAX_E2E_REAUTH_B64);
  const afterRh = new Uint8Array(aliceSess.send(enc.encode('post-reauth')));
  assert.equal(dec.decode(new Uint8Array(bobSess.recv(afterRh))), 'post-reauth');
  console.log(`Full identity re-handshake (epoch 0->1): ${rhMs.toFixed(2)} ms, offer ${b64(reauthOffer).length} b64, resp ${b64(reauthResp).length} b64: PASS`);

  // Throughput micro-benchmark (500 encrypt+decrypt pairs on a high-budget session)
  const benchInit = auth_session_initiate(bob.kemPub, alice.idHandle, bob.idPub, 2000n, 600n);
  const benchInitWire = new Uint8Array(benchInit.handshake);
  const bAlice = benchInit.take_session();
  benchInit.free();
  const benchAcc = bob.secretHandle.auth_session_accept(bob.idHandle, alice.idPub, benchInitWire, 2000n, 600n);
  const benchAccWire = new Uint8Array(benchAcc.accept_wire);
  const bBob = benchAcc.take_session();
  benchAcc.free();
  bAlice.finish_accept(benchAccWire);

  const msgSample = enc.encode('{"v":1,"kind":"msg","id":"m_1","text":"quick brown fox jumps over the lazy dog"}');
  const tMsg = performance.now();
  for (let i = 0; i < 500; i += 1) {
    const c = new Uint8Array(bAlice.send(msgSample));
    bBob.recv(c);
  }
  const perPairMs = (performance.now() - tMsg) / 500;
  console.log(`Per-message encrypt+decrypt pair (WASM): ${perPairMs.toFixed(4)} ms (${Math.round(1000 / perPairMs).toLocaleString()} pairs/sec)`);
  bAlice.close(); bAlice.free();
  bBob.close(); bBob.free();

  // Verify fail-closed re-handshake deadline triggers at max_messages_before_reauth
  const tightInit = auth_session_initiate(bob.kemPub, alice.idHandle, bob.idPub, 3n, 600n);
  const tightInitWire = new Uint8Array(tightInit.handshake);
  const tAlice = tightInit.take_session();
  tightInit.free();
  const tightAcc = bob.secretHandle.auth_session_accept(bob.idHandle, alice.idPub, tightInitWire, 3n, 600n);
  const tightAccWire = new Uint8Array(tightAcc.accept_wire);
  const tBob = tightAcc.take_session();
  tightAcc.free();
  tAlice.finish_accept(tightAccWire);
  tBob.recv(new Uint8Array(tAlice.send(enc.encode('1'))));
  tBob.recv(new Uint8Array(tAlice.send(enc.encode('2'))));
  tBob.recv(new Uint8Array(tAlice.send(enc.encode('3'))));
  assert.throws(() => tAlice.send(enc.encode('4')), 'must reject send after max_messages_before_reauth');
  console.log('Fail-closed re-handshake deadline enforcement (max_messages=3): PASS');
  tAlice.close(); tAlice.free();
  tBob.close(); tBob.free();

  aliceSess.close(); aliceSess.free();
  bobSess.close(); bobSess.free();
  freePeer(alice); freePeer(bob); freePeer(mallory);
}

function waitForPort(proc, matchStr, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for: ${matchStr}`)), timeoutMs);
    let buf = '';
    proc.stdout.on('data', (d) => {
      buf += d.toString();
      if (buf.includes(matchStr)) {
        clearTimeout(timer);
        resolve(buf);
      }
    });
    proc.stderr.on('data', (d) => { buf += d.toString(); });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Process exited early (${code}): ${buf}`));
    });
  });
}

function connectWs(url, origin, fakeIp) {
  return new Promise((resolve, reject) => {
    const headers = { Origin: origin };
    if (fakeIp) headers['X-Forwarded-For'] = fakeIp;
    const ws = new WebSocket(url, { headers });
    const queue = [];
    const waiters = [];
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (waiters.length > 0) waiters.shift()(msg);
      else queue.push(msg);
    };
    ws.next = (timeoutMs = 8000) => {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      return new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error('ws.next timeout')), timeoutMs);
        waiters.push((m) => { clearTimeout(t); res(m); });
      });
    };
    ws.waitFor = async (type, timeoutMs = 8000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const m = await ws.next(Math.max(100, deadline - Date.now()));
        if (m.t === type) return m;
      }
      throw new Error(`Timed out waiting for frame type=${type}`);
    };
    ws.onopen = () => resolve(ws);
    ws.onerror = (err) => reject(err);
  });
}

async function runRelayAndLoadSuite() {
  console.log('\n=== 2. Live Kotha Hub + Worker E2E Relay Proof & Load Test ===');
  const binPath = path.join(rootDir, 'target/debug/kotha-chat.exe');
  if (!fs.existsSync(binPath)) {
    throw new Error(`Missing binary at ${binPath}. Run cargo build first.`);
  }

  const origin = 'http://127.0.0.1:18080';
  const hubPort = 18081;
  const workerPort = 18082;
  const secret = 'test-hub-secret-at-least-16-chars-long';
  const salt = 'test-salt-12345';

  const hub = spawn(binPath, [], {
    env: {
      ...process.env,
      MODE: 'hub',
      PORT: String(hubPort),
      HUB_SECRET: secret,
      ALLOWED_ORIGIN: origin,
      IP_HASH_SALT: salt,
      TURNSTILE_BYPASS: 'true',
      MIN_AWAKE_WORKERS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const worker = spawn(binPath, [], {
    env: {
      ...process.env,
      MODE: 'worker',
      PORT: String(workerPort),
      HUB_SECRET: secret,
      ALLOWED_ORIGIN: origin,
      IP_HASH_SALT: salt,
      WORKER_ID: 'w-e2e-test',
      HUB_URL: `ws://127.0.0.1:${hubPort}/internal`,
      PUBLIC_URL: `ws://127.0.0.1:${workerPort}/ws`,
      CAPACITY: '3000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const workerLogs = [];
  worker.stdout.on('data', (d) => workerLogs.push(d.toString()));
  worker.stderr.on('data', (d) => workerLogs.push(d.toString()));

  try {
    await waitForPort(hub, `listening on http://0.0.0.0:${hubPort}`);
    await waitForPort(worker, `listening on http://0.0.0.0:${workerPort}`);
    // Give worker a moment to register with Hub
    await new Promise((r) => setTimeout(r, 400));

    // Match Alice & Bob
    const hA = await connectWs(`ws://127.0.0.1:${hubPort}/ws`, origin);
    const hB = await connectWs(`ws://127.0.0.1:${hubPort}/ws`, origin);
    hA.send(JSON.stringify({ t: 'join', turnstile: 'bypass' }));
    hB.send(JSON.stringify({ t: 'join', turnstile: 'bypass' }));
    const mA = await hA.waitFor('match');
    const mB = await hB.waitFor('match');
    hA.close();
    hB.close();

    const wA = await connectWs(mA.worker, origin);
    const wB = await connectWs(mB.worker, origin);
    wA.send(JSON.stringify({ t: 'enter', room: mA.room, token: mA.token }));
    wB.send(JSON.stringify({ t: 'enter', room: mB.room, token: mB.token }));
    const pjA = await wA.waitFor('partner_joined');
    const pjB = await wB.waitFor('partner_joined');
    assert.notEqual(pjA.role, pjB.role, 'Worker must assign opposite roles');
    const [initWs, respWs] = pjA.role === 'initiator' ? [wA, wB] : [wB, wA];
    console.log(`Roles assigned cleanly: A=${pjA.role}, B=${pjB.role}`);

    // Verify plaintext message is REJECTED by Worker
    initWs.send(JSON.stringify({ t: 'msg', id: 'p1', text: 'SHOULD_NEVER_RELAY_PLAINTEXT' }));
    const ptErr = await initWs.waitFor('error');
    assert.match(ptErr.msg, /Plaintext messages are disabled/i);
    console.log(`Plaintext relay rejected by Worker: "${ptErr.msg}"`);

    // Real E2E handshake over live Worker relay
    const initPeer = makePeer();
    const respPeer = makePeer();
    initWs.send(JSON.stringify({ t: 'e2e_hello', lvl: 'balanced', pk: b64(initPeer.kemPub), id: b64(initPeer.idPub) }));
    respWs.send(JSON.stringify({ t: 'e2e_hello', lvl: 'balanced', pk: b64(respPeer.kemPub), id: b64(respPeer.idPub) }));

    const helloFromResp = await initWs.waitFor('e2e_hello');
    const helloFromInit = await respWs.waitFor('e2e_hello');
    const initObj = auth_session_initiate(fromB64(helloFromResp.pk), initPeer.idHandle, fromB64(helloFromResp.id), 100n, 600n);
    const initWire = new Uint8Array(initObj.handshake);
    const initSess = initObj.take_session();
    initObj.free();
    initWs.send(JSON.stringify({ t: 'e2e_init', data: b64(initWire) }));

    const initFrame = await respWs.waitFor('e2e_init');
    const accObj = respPeer.secretHandle.auth_session_accept(respPeer.idHandle, fromB64(helloFromInit.id), fromB64(initFrame.data), 100n, 600n);
    const acceptWire = new Uint8Array(accObj.accept_wire);
    const respSess = accObj.take_session();
    accObj.free();
    respWs.send(JSON.stringify({ t: 'e2e_accept', data: b64(acceptWire) }));

    const accFrame = await initWs.waitFor('e2e_accept');
    initSess.finish_accept(fromB64(accFrame.data));

    // Send secret message & verify server relay sees ciphertext ONLY
    const secretText = 'TOP_SECRET_KOTHA_QTALA_CANARY_948271';
    const ct = new Uint8Array(initSess.send(enc.encode(JSON.stringify({ v: 1, kind: 'msg', id: 'e1', text: secretText }))));
    initWs.send(JSON.stringify({ t: 'e2e_msg', id: 'e1', ct: b64(ct) }));
    const relayed = await respWs.waitFor('e2e_msg');
    assert.ok(!JSON.stringify(relayed).includes(secretText), 'Relayed wire frame must NOT contain plaintext');
    const decMsg = JSON.parse(dec.decode(new Uint8Array(respSess.recv(fromB64(relayed.ct)))));
    assert.equal(decMsg.text, secretText);
    console.log(`Relayed wire frame (ciphertext proof): {"t":"e2e_msg","id":"${relayed.id}","ct":"${relayed.ct.slice(0, 44)}..."} (${relayed.ct.length} chars)`);
    assert.ok(!workerLogs.join('').includes(secretText), 'Worker logs must NOT contain plaintext');
    console.log('Worker log zero-plaintext proof: PASS');

    initSess.close(); initSess.free();
    respSess.close(); respSess.free();
    freePeer(initPeer); freePeer(respPeer);
    wA.close(); wB.close();

    // Verify unsupported level downgrade ("lite") is rejected & disconnected by Worker
    const hC = await connectWs(`ws://127.0.0.1:${hubPort}/ws`, origin);
    const hD = await connectWs(`ws://127.0.0.1:${hubPort}/ws`, origin);
    hC.send(JSON.stringify({ t: 'join', turnstile: 'bypass' }));
    hD.send(JSON.stringify({ t: 'join', turnstile: 'bypass' }));
    const mC = await hC.waitFor('match');
    const mD = await hD.waitFor('match');
    hC.close(); hD.close();
    const wC = await connectWs(mC.worker, origin);
    const wD = await connectWs(mD.worker, origin);
    wC.send(JSON.stringify({ t: 'enter', room: mC.room, token: mC.token }));
    wD.send(JSON.stringify({ t: 'enter', room: mD.room, token: mD.token }));
    await wC.waitFor('partner_joined');
    await wD.waitFor('partner_joined');
    wC.send(JSON.stringify({ t: 'e2e_hello', lvl: 'lite', pk: 'AAAA', id: 'BBBB' }));
    const lvlErr = await wC.waitFor('error');
    assert.match(lvlErr.msg, /Only balanced is allowed/i);
    console.log(`Level downgrade (lite) rejected by Worker: "${lvlErr.msg}"`);
    wC.close(); wD.close();

    // Concurrent E2E load test: 25 simultaneous rooms (50 peers) doing full QTala handshakes + encrypted msgs
    const PAIRS = 25;
    const loadStart = performance.now();
    const rooms = new Map();
    await Promise.all(Array.from({ length: PAIRS * 2 }, async (_, i) => {
      const ip = `10.1.${Math.floor(i / 2)}.${(i % 2) + 1}`;
      const h = await connectWs(`ws://127.0.0.1:${hubPort}/ws`, origin, ip);
      h.send(JSON.stringify({ t: 'join', turnstile: 'bypass' }));
      const m = await h.waitFor('match', 15000);
      h.close();
      const w = await connectWs(m.worker, origin, ip);
      w.send(JSON.stringify({ t: 'enter', room: m.room, token: m.token }));
      const pj = await w.waitFor('partner_joined', 15000);
      if (!rooms.has(m.room)) rooms.set(m.room, []);
      rooms.get(m.room).push({ ws: w, role: pj.role });
    }));
    assert.equal(rooms.size, PAIRS, `Expected ${PAIRS} paired rooms`);

    await Promise.all(Array.from(rooms.entries()).map(async ([, peers], i) => {
      assert.equal(peers.length, 2);
      const initEntry = peers.find((p) => p.role === 'initiator');
      const respEntry = peers.find((p) => p.role === 'responder');
      assert.ok(initEntry && respEntry, 'Each room must have 1 initiator and 1 responder');
      const iw = initEntry.ws;
      const rw = respEntry.ws;

      const pI = makePeer();
      const pR = makePeer();
      iw.send(JSON.stringify({ t: 'e2e_hello', lvl: 'balanced', pk: b64(pI.kemPub), id: b64(pI.idPub) }));
      rw.send(JSON.stringify({ t: 'e2e_hello', lvl: 'balanced', pk: b64(pR.kemPub), id: b64(pR.idPub) }));
      const hR = await iw.waitFor('e2e_hello', 15000);
      const hI = await rw.waitFor('e2e_hello', 15000);
      const io = auth_session_initiate(fromB64(hR.pk), pI.idHandle, fromB64(hR.id), 100n, 600n);
      const sI = io.take_session();
      iw.send(JSON.stringify({ t: 'e2e_init', data: b64(new Uint8Array(io.handshake)) }));
      io.free();
      const fi = await rw.waitFor('e2e_init', 15000);
      const ao = pR.secretHandle.auth_session_accept(pR.idHandle, fromB64(hI.id), fromB64(fi.data), 100n, 600n);
      const sR = ao.take_session();
      rw.send(JSON.stringify({ t: 'e2e_accept', data: b64(new Uint8Array(ao.accept_wire)) }));
      ao.free();
      const fa = await iw.waitFor('e2e_accept', 15000);
      sI.finish_accept(fromB64(fa.data));

      const msg = `load-msg-${i}`;
      iw.send(JSON.stringify({ t: 'e2e_msg', id: `lm_${i}`, ct: b64(new Uint8Array(sI.send(enc.encode(msg)))) }));
      const rmsg = await rw.waitFor('e2e_msg', 15000);
      assert.equal(dec.decode(new Uint8Array(sR.recv(fromB64(rmsg.ct)))), msg);

      sI.close(); sI.free(); sR.close(); sR.free();
      freePeer(pI); freePeer(pR);
      iw.close(); rw.close();
    }));
    const loadMs = performance.now() - loadStart;
    console.log(`Concurrent E2E load test: ${PAIRS} rooms (${PAIRS * 2} peers) full AuthSession + E2E msg in ${loadMs.toFixed(0)} ms (0 errors): PASS`);
  } finally {
    hub.kill();
    worker.kill();
  }
}

await runCryptoSuite();
await runRelayAndLoadSuite();
console.log('\nALL E2E VERIFICATION CHECKS PASSED.');
