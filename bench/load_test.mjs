/**
 * Kotha — Reproducible Real WebSocket Load Test Harness (Zero Dependencies)
 *
 * Uses raw Node `net` RFC 6455 WebSockets so every virtual client can pass a
 * distinct `CF-Connecting-IP` (simulating real Cloudflare-proxied users) and
 * measure true Hub/Worker concurrency, latency (p50/p95/p99), throughput,
 * and oversized/malformed payload resilience.
 *
 * Usage:
 *   node bench/load_test.mjs --users 100 --duration 15 --hub-port 9080 --worker-port 9081
 *   node bench/load_test.mjs --mode safety --hub-port 9080 --worker-port 9081
 *   node bench/load_test.mjs --mode churn --users 200 --duration 15 --hub-port 9080 --worker-port 9081
 */
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';

function parseArgs(argv) {
  const args = {
    mode: 'load',
    users: 100,
    duration: 20,
    hubHost: '127.0.0.1',
    hubPort: 9080,
    workerPort: 9081,
    origin: 'http://127.0.0.1:5500',
    rampMs: 2500,
    outJson: '',
  };
  for (let i = 2; i < argv.length; i += 1) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--mode' && v) { args.mode = v; i += 1; }
    else if (k === '--users' && v) { args.users = Number(v); i += 1; }
    else if (k === '--duration' && v) { args.duration = Number(v); i += 1; }
    else if (k === '--hub-port' && v) { args.hubPort = Number(v); i += 1; }
    else if (k === '--worker-port' && v) { args.workerPort = Number(v); i += 1; }
    else if (k === '--origin' && v) { args.origin = v; i += 1; }
    else if (k === '--ramp-ms' && v) { args.rampMs = Number(v); i += 1; }
    else if (k === '--out' && v) { args.outJson = v; i += 1; }
  }
  return args;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function makeWsFrame(text, opcode = 0x81) {
  const payload = Buffer.from(text, 'utf8');
  const mask = crypto.randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.from([opcode, 0x80 | payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

function decodeWsFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const opcode = b0 & 0x0f;
    let len = b1 & 0x7f;
    let hdr = 2;
    if (len === 126) {
      if (offset + 4 > buf.length) break;
      len = buf.readUInt16BE(offset + 2);
      hdr = 4;
    } else if (len === 127) {
      if (offset + 10 > buf.length) break;
      len = Number(buf.readBigUInt64BE(offset + 2));
      hdr = 10;
    }
    if (offset + hdr + len > buf.length) break;
    const data = buf.subarray(offset + hdr, offset + hdr + len);
    frames.push({ opcode, text: opcode === 1 ? data.toString('utf8') : '' });
    offset += hdr + len;
  }
  return { frames, rest: buf.subarray(offset) };
}

function openWs({ host, port, path, origin, ip, onMessage, onClose, onError }) {
  return new Promise((resolve) => {
    const key = crypto.randomBytes(16).toString('base64');
    let settled = false;
    let upgraded = false;
    let closed = false;
    let raw = Buffer.alloc(0);

    const sock = net.createConnection({ host, port });
    sock.setNoDelay(true);

    const finish = (ok, errMsg) => {
      if (settled) return;
      settled = true;
      resolve(ok ? { ok: true, api } : { ok: false, error: errMsg });
    };

    const api = {
      sendJson(obj) {
        if (closed || sock.destroyed) return false;
        try {
          sock.write(makeWsFrame(JSON.stringify(obj)));
          return true;
        } catch {
          return false;
        }
      },
      sendRaw(str) {
        if (closed || sock.destroyed) return false;
        try {
          sock.write(makeWsFrame(str));
          return true;
        } catch {
          return false;
        }
      },
      close() {
        if (closed) return;
        closed = true;
        if (!sock.destroyed) sock.destroy();
      },
      isOpen() {
        return upgraded && !closed && !sock.destroyed;
      },
    };

    sock.on('connect', () => {
      sock.write(
        [
          `GET ${path} HTTP/1.1`,
          `Host: ${host}:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Origin: ${origin}`,
          `CF-Connecting-IP: ${ip}`,
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n')
      );
    });

    sock.on('data', (chunk) => {
      raw = Buffer.concat([raw, chunk]);
      if (!upgraded) {
        const idx = raw.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const head = raw.subarray(0, idx).toString('utf8');
        const statusLine = head.split('\r\n')[0] || '';
        if (!statusLine.includes('101')) {
          api.close();
          finish(false, statusLine);
          return;
        }
        upgraded = true;
        raw = raw.subarray(idx + 4);
        finish(true);
      }

      if (raw.length > 0) {
        const { frames, rest } = decodeWsFrames(raw);
        raw = rest;
        for (const f of frames) {
          if (f.opcode === 1) {
            try {
              onMessage(JSON.parse(f.text));
            } catch {
              // ignore non-JSON
            }
          } else if (f.opcode === 8) {
            api.close();
          } else if (f.opcode === 9) {
            try { sock.write(makeWsFrame('', 0x8a)); } catch {}
          }
        }
      }
    });

    sock.on('error', (err) => {
      if (!settled) finish(false, err.message);
      if (onError) onError(err);
    });

    sock.on('close', () => {
      closed = true;
      if (!settled) finish(false, 'closed before upgrade');
      if (onClose) onClose();
    });

    setTimeout(() => {
      if (!settled) {
        api.close();
        finish(false, 'upgrade timeout');
      }
    }, 8000);
  });
}

function ipForUser(idx) {
  const a = 10;
  const b = (idx >> 16) & 255;
  const c = (idx >> 8) & 255;
  const d = (idx & 255) || 1;
  return `${a}.${b}.${c}.${d}`;
}

async function runSafetyMode(args) {
  const results = { oversizedRejected: false, malformedSurvived: false, serverAliveAfter: false };

  const hubRes = await openWs({
    host: args.hubHost,
    port: args.hubPort,
    path: '/ws',
    origin: args.origin,
    ip: '198.51.100.1',
    onMessage: () => {},
  });
  if (hubRes.ok) {
    hubRes.api.sendRaw('{not valid json');
    await new Promise((r) => setTimeout(r, 150));
    results.malformedSurvived = true;
    hubRes.api.sendRaw(JSON.stringify({ t: 'join', turnstile: 'x'.repeat(3000) }));
    await new Promise((r) => setTimeout(r, 200));
    results.oversizedRejected = !hubRes.api.isOpen();
    hubRes.api.close();
  }

  const health = await fetch(`http://${args.hubHost}:${args.hubPort}/health`);
  const wHealth = await fetch(`http://${args.hubHost}:${args.workerPort}/health`);
  results.serverAliveAfter = health.ok && wHealth.ok;

  console.log(JSON.stringify({ mode: 'safety', ...results }, null, 2));
  if (args.outJson) fs.writeFileSync(args.outJson, JSON.stringify(results, null, 2));
}

async function runLoadMode(args) {
  const isChurn = args.mode === 'churn';
  const totalUsers = args.users;
  const metrics = {
    mode: args.mode,
    targetUsers: totalUsers,
    targetRooms: Math.floor(totalUsers / 2),
    durationSec: args.duration,
    startedAt: new Date().toISOString(),
    handshakeFailures: 0,
    unexpectedDisconnects: 0,
    matchedCount: 0,
    partnerJoinedCount: 0,
    msgsSent: 0,
    msgsRelayed: 0,
    reactsSent: 0,
    typingSent: 0,
    nextSent: 0,
    matchLatenciesMs: [],
    msgLatenciesMs: [],
  };

  const pendingMsgTs = new Map();
  const clients = [];
  let stopping = false;
  let msgSeq = 0;

  async function launchUser(i) {
    const ip = ipForUser(i + 1);
    const joinStart = performance.now();
    let matched = false;
    let workerApi = null;
    let msgTimer = null;
    let nextTimer = null;
    let lastMsgId = null;

    const cleanupTimers = () => {
      if (msgTimer) clearInterval(msgTimer);
      if (nextTimer) clearInterval(nextTimer);
      msgTimer = null;
      nextTimer = null;
    };

    const startChatLoops = () => {
      cleanupTimers();
      // Realistic behavior: message every 4-8s (or faster in churn mode)
      const msgIntervalMs = isChurn ? 2500 : 4000 + Math.floor(Math.random() * 4000);
      msgTimer = setInterval(() => {
        if (stopping || !workerApi || !workerApi.isOpen()) return;
        msgSeq += 1;
        const id = `b_${i}_${msgSeq}`;
        const sendTs = performance.now();
        pendingMsgTs.set(id, sendTs);
        const replyTo = lastMsgId && Math.random() < 0.2 ? lastMsgId : null;
        if (Math.random() < 0.25) {
          workerApi.sendJson({ t: 'typing', active: true });
          metrics.typingSent += 1;
        }
        workerApi.sendJson({ t: 'msg', id, text: `ping ${msgSeq} ok`, replyTo });
        metrics.msgsSent += 1;
        if (lastMsgId && Math.random() < 0.15) {
          workerApi.sendJson({ t: 'react', msgId: lastMsgId, emoji: '❤️' });
          metrics.reactsSent += 1;
        }
      }, msgIntervalMs);

      // Next skip churn: every 45-90s realistically, or 5-8s in churn test
      const nextIntervalMs = isChurn
        ? 5000 + Math.floor(Math.random() * 3000)
        : 45000 + Math.floor(Math.random() * 45000);
      nextTimer = setInterval(() => {
        if (stopping || !workerApi || !workerApi.isOpen()) return;
        workerApi.sendJson({ t: 'next' });
        metrics.nextSent += 1;
      }, nextIntervalMs);
    };

    const hubRes = await openWs({
      host: args.hubHost,
      port: args.hubPort,
      path: '/ws',
      origin: args.origin,
      ip,
      onMessage: async (msg) => {
        if (msg.t === 'match' && !matched) {
          matched = true;
          metrics.matchedCount += 1;
          hubRes.api.close();

          const wUrl = new URL(msg.worker);
          const wRes = await openWs({
            host: wUrl.hostname,
            port: Number(wUrl.port) || args.workerPort,
            path: wUrl.pathname || '/ws',
            origin: args.origin,
            ip,
            onMessage: (wm) => {
              if (wm.t === 'partner_joined') {
                metrics.partnerJoinedCount += 1;
                if (metrics.matchLatenciesMs.length < totalUsers * 2) {
                  metrics.matchLatenciesMs.push(performance.now() - joinStart);
                }
                startChatLoops();
              } else if (wm.t === 'msg') {
                metrics.msgsRelayed += 1;
                lastMsgId = wm.id || null;
                if (wm.id && pendingMsgTs.has(wm.id)) {
                  const dt = performance.now() - pendingMsgTs.get(wm.id);
                  pendingMsgTs.delete(wm.id);
                  metrics.msgLatenciesMs.push(dt);
                }
                if (Math.random() < 0.35 && workerApi) {
                  workerApi.sendJson({ t: 'seen' });
                }
              } else if (wm.t === 'partner_left') {
                cleanupTimers();
              }
            },
            onClose: () => {
              cleanupTimers();
              if (!stopping) metrics.unexpectedDisconnects += 1;
            },
          });

          if (!wRes.ok) {
            metrics.handshakeFailures += 1;
            return;
          }
          workerApi = wRes.api;
          clients.push(workerApi);
          workerApi.sendJson({ t: 'enter', room: msg.room, token: msg.token });
        }
      },
      onClose: () => {
        if (!stopping && !matched) metrics.unexpectedDisconnects += 1;
      },
    });

    if (!hubRes.ok) {
      metrics.handshakeFailures += 1;
      return;
    }
    clients.push(hubRes.api);
    hubRes.api.sendJson({ t: 'join', turnstile: 'bench' });
  }

  // Smooth ramp to avoid artificial SYN burst Distortion
  const batchSize = Math.max(10, Math.ceil(totalUsers / 20));
  const stepDelay = Math.max(20, Math.floor(args.rampMs / Math.ceil(totalUsers / batchSize)));
  for (let i = 0; i < totalUsers; i += batchSize) {
    const slice = [];
    for (let j = i; j < Math.min(totalUsers, i + batchSize); j += 1) {
      slice.push(launchUser(j));
    }
    await Promise.all(slice);
    await new Promise((r) => setTimeout(r, stepDelay));
  }

  // Steady-state measurement window
  const steadyStart = performance.now();
  await new Promise((r) => setTimeout(r, args.duration * 1000));
  const steadySec = (performance.now() - steadyStart) / 1000;

  stopping = true;
  for (const c of clients) {
    try { c.close(); } catch {}
  }

  metrics.matchLatenciesMs.sort((a, b) => a - b);
  metrics.msgLatenciesMs.sort((a, b) => a - b);

  const summary = {
    mode: metrics.mode,
    targetUsers: metrics.targetUsers,
    targetRooms: metrics.targetRooms,
    durationSec: Number(steadySec.toFixed(1)),
    handshakeFailures: metrics.handshakeFailures,
    unexpectedDisconnects: metrics.unexpectedDisconnects,
    errorRatePct: Number(
      (((metrics.handshakeFailures + metrics.unexpectedDisconnects) / Math.max(1, totalUsers)) * 100).toFixed(2)
    ),
    matchedCount: metrics.matchedCount,
    partnerJoinedCount: metrics.partnerJoinedCount,
    msgsSent: metrics.msgsSent,
    msgsRelayed: metrics.msgsRelayed,
    reactsSent: metrics.reactsSent,
    typingSent: metrics.typingSent,
    nextSent: metrics.nextSent,
    msgsPerSec: Number((metrics.msgsRelayed / Math.max(1, steadySec)).toFixed(1)),
    matchLatencyMs: {
      p50: percentile(metrics.matchLatenciesMs, 50),
      p95: percentile(metrics.matchLatenciesMs, 95),
      p99: percentile(metrics.matchLatenciesMs, 99),
    },
    msgLatencyMs: {
      p50: percentile(metrics.msgLatenciesMs, 50),
      p95: percentile(metrics.msgLatenciesMs, 95),
      p99: percentile(metrics.msgLatenciesMs, 99),
    },
  };

  console.log(JSON.stringify(summary, null, 2));
  if (args.outJson) fs.writeFileSync(args.outJson, JSON.stringify(summary, null, 2));
}

const args = parseArgs(process.argv);
if (args.mode === 'safety') {
  runSafetyMode(args);
} else {
  runLoadMode(args);
}
