/**
 * Kotha — Full End-to-End Real-Time Lifecycle Benchmark (Zero Dependencies)
 *
 * Measures exact latency (p50/p95/p99), delivery rates, throughput, and safety
 * across every event in `src/proto.rs`:
 *   connect -> session -> join -> match -> enter -> partner_joined
 *   -> typing -> msg -> reply -> react -> next/rematch -> safety
 */
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';

function parseArgs(argv) {
  const args = {
    mode: 'smoke', // smoke | load | churn | safety
    users: 2,
    duration: 12,
    hubHost: '127.0.0.1',
    hubPort: 9080,
    workerPort: 9081,
    origin: 'http://127.0.0.1:5500',
    rampMs: 2500,
    sameIp: false,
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
    else if (k === '--same-ip') { args.sameIp = true; }
    else if (k === '--out' && v) { args.outJson = v; i += 1; }
  }
  return args;
}

function stats(arr) {
  if (!arr.length) return { p50: 0, p95: 0, p99: 0, count: 0 };
  const s = [...arr].sort((a, b) => a - b);
  const pct = (p) => {
    const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
    return Number(s[idx].toFixed(2));
  };
  return { p50: pct(50), p95: pct(95), p99: pct(99), count: s.length };
}

function deliveryRate(received, sent) {
  if (sent <= 0) return 0;
  return Number(((received / sent) * 100).toFixed(2));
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
  const t0 = performance.now();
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
      const ms = performance.now() - t0;
      resolve(ok ? { ok: true, api, ms } : { ok: false, error: errMsg, ms });
    };

    const api = {
      sendJson(obj) {
        if (closed || sock.destroyed) return false;
        try { sock.write(makeWsFrame(JSON.stringify(obj))); return true; } catch { return false; }
      },
      sendRaw(str) {
        if (closed || sock.destroyed) return false;
        try { sock.write(makeWsFrame(str)); return true; } catch { return false; }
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
      sock.write([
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
      ].join('\r\n'));
    });

    sock.on('data', (chunk) => {
      raw = Buffer.concat([raw, chunk]);
      if (!upgraded) {
        const idx = raw.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const statusLine = raw.subarray(0, idx).toString('utf8').split('\r\n')[0] || '';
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
            try { onMessage(JSON.parse(f.text)); } catch {}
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
      if (!settled) { api.close(); finish(false, 'upgrade timeout'); }
    }, 8000);
  });
}

function ipForUser(idx, sameIp) {
  if (sameIp) return '198.51.100.42';
  const a = 10;
  const b = (idx >> 16) & 255;
  const c = (idx >> 8) & 255;
  const d = (idx & 255) || 1;
  return `${a}.${b}.${c}.${d}`;
}

async function runSafety(args) {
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
    results.malformedSurvived = hubRes.api.isOpen();
    hubRes.api.sendRaw(JSON.stringify({ t: 'join', turnstile: 'x'.repeat(3000) }));
    await new Promise((r) => setTimeout(r, 200));
    results.oversizedRejected = !hubRes.api.isOpen();
    hubRes.api.close();
  }
  const h = await fetch(`http://${args.hubHost}:${args.hubPort}/health`);
  const wh = await fetch(`http://${args.hubHost}:${args.workerPort}/health`);
  results.serverAliveAfter = h.ok && wh.ok;
  console.log(JSON.stringify({ mode: 'safety', ...results }, null, 2));
  if (args.outJson) fs.writeFileSync(args.outJson, JSON.stringify(results, null, 2));
}

async function runFullMode(args) {
  const isSmoke = args.mode === 'smoke';
  const isChurn = args.mode === 'churn';
  const totalUsers = args.users;

  const connectMs = [];
  const matchMs = [];
  const workerJoinMs = [];
  const typingMs = [];
  const msgMs = [];
  const replyMs = [];
  const reactMs = [];
  const rematchMs = [];

  const pendingMsg = new Map();
  const pendingReply = new Map();
  const pendingTyping = new Map(); // roomKey -> ts[]
  const pendingReact = new Map(); // `${msgId}:${emoji}` -> ts

  const counts = {
    handshakeFailures: 0,
    unexpectedDisconnects: 0,
    sessionsIssued: 0,
    matchedCount: 0,
    partnerJoinedCount: 0,
    typingSent: 0,
    typingRecv: 0,
    msgsSent: 0,
    msgsRecv: 0,
    repliesSent: 0,
    repliesRecv: 0,
    reactsSent: 0,
    reactsRecv: 0,
    nextSent: 0,
    rematchDone: 0,
  };

  const clients = [];
  let stopping = false;
  let seq = 0;

  async function launchUser(i) {
    const ip = ipForUser(i + 1, args.sameIp);
    let sessionToken = '';
    let workerApi = null;
    let hubApi = null;
    let currentRoom = '';
    let lastPartnerMsgId = null;
    let msgTimer = null;
    let nextTimer = null;
    let rematchStart = 0;
    let inNext = false;

    const clearLoops = () => {
      if (msgTimer) clearInterval(msgTimer);
      if (nextTimer) clearInterval(nextTimer);
      msgTimer = nextTimer = null;
    };

    const startLoops = () => {
      clearLoops();
      const sendBatch = () => {
        if (stopping || !workerApi || !workerApi.isOpen() || inNext) return;
        seq += 1;
        // Typing indicator (1st event or ~30% probability)
        if (isSmoke || seq % 3 === 0) {
          const tKey = `${currentRoom}:u`;
          const arr = pendingTyping.get(tKey) || [];
          arr.push(performance.now());
          pendingTyping.set(tKey, arr);
          workerApi.sendJson({ t: 'typing', active: true });
          counts.typingSent += 1;
        }
        // Standard msg
        const msgId = `m_${i}_${seq}`;
        pendingMsg.set(msgId, performance.now());
        workerApi.sendJson({ t: 'msg', id: msgId, text: `hello ${seq}`, replyTo: null });
        counts.msgsSent += 1;

        // Reply & React (once we have received at least one partner message ID)
        if (lastPartnerMsgId && (isSmoke || seq % 2 === 0)) {
          const rid = `r_${i}_${seq}`;
          pendingReply.set(rid, { ts: performance.now(), expectedReplyTo: lastPartnerMsgId });
          workerApi.sendJson({ t: 'msg', id: rid, text: `reply ${seq}`, replyTo: lastPartnerMsgId });
          counts.repliesSent += 1;

          const emoji = '❤️';
          pendingReact.set(`${lastPartnerMsgId}:${emoji}`, performance.now());
          workerApi.sendJson({ t: 'react', msgId: lastPartnerMsgId, emoji });
          counts.reactsSent += 1;
        }
      };

      if (isSmoke) {
        setTimeout(sendBatch, 60);
        setTimeout(sendBatch, 350);
        setTimeout(sendBatch, 750);
        return;
      }

      const msgEveryMs = isChurn ? 2200 : 4000 + Math.floor(Math.random() * 3000);
      msgTimer = setInterval(sendBatch, msgEveryMs);

      if (isChurn) {
        nextTimer = setInterval(() => {
          if (stopping || !workerApi || !workerApi.isOpen()) return;
          inNext = true;
          rematchStart = performance.now();
          counts.nextSent += 1;
          workerApi.sendJson({ t: 'next' });
        }, 4500 + Math.floor(Math.random() * 2500));
      }
    };

    const connectToHub = async (isRequeue = false) => {
      const joinSentAt = { t: 0 };
      const hubRes = await openWs({
        host: args.hubHost,
        port: args.hubPort,
        path: '/ws',
        origin: args.origin,
        ip,
        onMessage: async (msg) => {
          if (msg.t === 'session' && msg.token) {
            sessionToken = msg.token;
            counts.sessionsIssued += 1;
            return;
          }
          if (msg.t === 'match' && msg.worker && msg.room && msg.token) {
            if (joinSentAt.t > 0) matchMs.push(performance.now() - joinSentAt.t);
            counts.matchedCount += 1;
            currentRoom = msg.room;
            if (hubApi) hubApi.close();

            const wUrl = new URL(msg.worker);
            const wJoinStart = performance.now();
            const wRes = await openWs({
              host: wUrl.hostname,
              port: Number(wUrl.port) || args.workerPort,
              path: wUrl.pathname || '/ws',
              origin: args.origin,
              ip,
              onMessage: (wm) => {
                if (wm.t === 'partner_joined') {
                  counts.partnerJoinedCount += 1;
                  if (inNext && rematchStart > 0) {
                    rematchMs.push(performance.now() - rematchStart);
                    counts.rematchDone += 1;
                    inNext = false;
                  } else {
                    workerJoinMs.push(performance.now() - wJoinStart);
                  }
                  startLoops();
                } else if (wm.t === 'requeue') {
                  if (workerApi) workerApi.close();
                  connectToHub(true);
                } else if (wm.t === 'typing') {
                  counts.typingRecv += 1;
                  const tKey = `${currentRoom}:u`;
                  const arr = pendingTyping.get(tKey);
                  if (arr && arr.length > 0) {
                    typingMs.push(performance.now() - arr.shift());
                  }
                } else if (wm.t === 'msg') {
                  if (wm.replyTo && wm.id && pendingReply.has(wm.id)) {
                    const meta = pendingReply.get(wm.id);
                    pendingReply.delete(wm.id);
                    if (meta.expectedReplyTo === wm.replyTo) {
                      counts.repliesRecv += 1;
                      replyMs.push(performance.now() - meta.ts);
                    }
                  } else if (wm.id && pendingMsg.has(wm.id)) {
                    const ts = pendingMsg.get(wm.id);
                    pendingMsg.delete(wm.id);
                    counts.msgsRecv += 1;
                    msgMs.push(performance.now() - ts);
                  }
                  if (wm.id) lastPartnerMsgId = wm.id;
                } else if (wm.t === 'react' && wm.msgId && wm.emoji) {
                  const rKey = `${wm.msgId}:${wm.emoji}`;
                  if (pendingReact.has(rKey)) {
                    const ts = pendingReact.get(rKey);
                    pendingReact.delete(rKey);
                    counts.reactsRecv += 1;
                    reactMs.push(performance.now() - ts);
                  }
                } else if (wm.t === 'partner_left') {
                  clearLoops();
                }
              },
              onClose: () => {
                clearLoops();
                if (!stopping && !inNext) counts.unexpectedDisconnects += 1;
              },
            });

            if (!wRes.ok) {
              counts.handshakeFailures += 1;
              return;
            }
            workerApi = wRes.api;
            clients.push(workerApi);
            workerApi.sendJson({ t: 'enter', room: msg.room, token: msg.token });
          }
        },
        onClose: () => {
          if (!stopping && !isRequeue && currentRoom === '') counts.unexpectedDisconnects += 1;
        },
      });

      if (!hubRes.ok) {
        counts.handshakeFailures += 1;
        return;
      }
      hubApi = hubRes.api;
      clients.push(hubApi);
      connectMs.push(hubRes.ms);
      joinSentAt.t = performance.now();
      hubApi.sendJson({ t: 'join', turnstile: 'bench', session: sessionToken });
    };

    await connectToHub(false);
  }

  if (isSmoke) {
    await Promise.all([launchUser(0), launchUser(1)]);
  } else {
    const batchSize = Math.max(10, Math.ceil(totalUsers / 20));
    const stepDelay = Math.max(20, Math.floor(args.rampMs / Math.ceil(totalUsers / batchSize)));
    for (let i = 0; i < totalUsers; i += batchSize) {
      const slice = [];
      for (let j = i; j < Math.min(totalUsers, i + batchSize); j += 1) slice.push(launchUser(j));
      await Promise.all(slice);
      await new Promise((r) => setTimeout(r, stepDelay));
    }
  }

  const steadyStart = performance.now();
  await new Promise((r) => setTimeout(r, (isSmoke ? 2.5 : args.duration) * 1000));
  const steadySec = (performance.now() - steadyStart) / 1000;

  stopping = true;
  for (const c of clients) { try { c.close(); } catch {} }

  const summary = {
    mode: args.mode,
    targetUsers: totalUsers,
    targetRooms: Math.floor(totalUsers / 2),
    durationSec: Number(steadySec.toFixed(1)),
    sameIp: args.sameIp,
    connectMs: stats(connectMs),
    matchMs: stats(matchMs),
    workerJoinMs: stats(workerJoinMs),
    typingMs: stats(typingMs),
    msgMs: stats(msgMs),
    replyMs: stats(replyMs),
    reactMs: stats(reactMs),
    rematchMs: stats(rematchMs),
    deliveryPct: {
      typing: deliveryRate(counts.typingRecv, counts.typingSent),
      msg: deliveryRate(counts.msgsRecv, counts.msgsSent),
      reply: deliveryRate(counts.repliesRecv, counts.repliesSent),
      react: deliveryRate(counts.reactsRecv, counts.reactsSent),
    },
    msgsPerSec: Number(((counts.msgsRecv + counts.repliesRecv) / Math.max(1, steadySec)).toFixed(1)),
    counts,
    errorRatePct: Number(
      (((counts.handshakeFailures + counts.unexpectedDisconnects) / Math.max(1, totalUsers)) * 100).toFixed(2)
    ),
  };

  console.log(JSON.stringify(summary, null, 2));
  if (args.outJson) fs.writeFileSync(args.outJson, JSON.stringify(summary, null, 2));
}

const args = parseArgs(process.argv);
if (args.mode === 'safety') runSafety(args);
else runFullMode(args);
