# Kotha

**Instant, anonymous, zero-history 1-on-1 random text chat.**  
Engineered for extreme speed, privacy, and ultra-low-resource hosting (**0.1 vCPU & 512 MB RAM** per node).

🌐 **Live:** `https://kotha.dpdns.org` · **Hub:** `wss://hub.kotha.dpdns.org/ws` · **Workers:** `wss://w1.kotha.dpdns.org/ws`

---

## Highlights

- **Zero signup, zero database, zero logs** — No accounts, no profiles, no cookies, no server-side chat history. Messages exist strictly in active memory and vanish on exit.
- **Ultra-light Vanilla Frontend (`web/`)** — Pure HTML5, CSS3, and ES6+ with zero frameworks, zero build step, zero external fonts, and strict `textContent`-only rendering (zero `innerHTML`).
- **Hardened Rust Backend (`src/`)** — Single binary (`MODE=hub` / `MODE=worker`) built on `axum`, `tokio` (`current_thread`), `dashmap`, and `mimalloc`.
- **Resilient Real-Time Chat** — Optimistic delivery states (`Sending...` → `Sent` → `Seen` / `Failed · Tap to retry`), exponential-backoff retry outbox, `ack` dedup ring, 20s heartbeat, and a **12-second mobile tab-switch / screen-lock grace period** with IP-bound resume tokens.
- **Rich Minimal UX** — Swipe/hover **quote replies** with jump-to-message highlight, **emoji reactions**, organic typing indicator, **two-step `Next → Sure?`** skip confirmation, mobile bottom-sheet overflow menu, dark/light themes, Web Audio chimes, and haptics.

---

## Architecture

```text
Browser (Cloudflare Pages: https://kotha.dpdns.org)
   │
   ├── 1. wss://hub.kotha.dpdns.org/ws      (Turnstile verify · FIFO match · Ban registry)
   │       └─ returns { t: "match", worker, room, token }  (20s IP-bound HMAC-SHA256)
   │
   └── 2. wss://w1.kotha.dpdns.org/ws       (Zero-copy room relay · local_queue · 12s resume)
           └─ internal control socket ──► Hub /internal (register · 5s hb · ban_ip)
```

- **Local Queue Offload:** Skipping (`next` / `block`) checks the Worker's in-memory `local_queue` first, cutting Hub CPU load by 80–90%.
- **Zero-Copy Forwarding:** Hot relay frames (`msg`, `react`, `typing`, `seen`) forward as raw text frames; `ping`, `seen`, and `typing` bypass full `serde_json` parsing.
- **Sleeping Worker Wake-Up:** Hub sends cooldown-gated HTTP pings to `WAKE_URLS` when load reaches ≥ 80% capacity or queue wait exceeds 30s.

---

## Benchmark Summary (`0.1 vCPU` / `512 MB RAM` target)

Full methodology and Before vs. After data live in [`report.md`](report.md).

| Users | Rooms | Hub CPU (0.1 vCPU) | Worker CPU (0.1 vCPU) | Worker RAM | KB / Conn | Msg p95 | Match p95 | Error % |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **100** | 50 | 2.8% | 4.6% | 7.42 MB | 16.69 KB | 3.16 ms | 57.6 ms | **0.00%** |
| **500** | 250 | 10.2% | 22.0% | 13.50 MB | 15.79 KB | 2.85 ms | 125.7 ms | **0.00%** |
| **1,500** | 750 | 34.3% | 83.1% | 28.92 MB | 15.79 KB | 3.74 ms | 238.8 ms | **0.00%** |
| **2,500** | 1,250 | 48.5% | **92.9%** | **44.34 MB** | **15.79 KB** | **7.39 ms** | **398.9 ms** | **0.00%** |
| **3,500** | 1,750 | 59.4% | 129.5% | 59.95 MB | 15.85 KB | 26.90 ms | 571.7 ms | **0.00%** |

- **Release binary:** `4.58 MB` (stripped, `lto = "thin"`, `opt-level = 3`, `panic = "abort"`, `mimalloc`).
- **Safe 0%-error capacity per Worker:** ~2,500 concurrent users (1,250 rooms) using only **8.7%** of 512 MB RAM.
- **Estimated 5 Workers + 1 Hub:** ~10,000–12,500 concurrent users.

---

## Project Structure

```text
kotha/
├─ src/
│  ├─ main.rs         # mimalloc global allocator + current_thread Tokio runtime
│  ├─ config.rs       # Typed environment config & origin validator
│  ├─ proto.rs        # Protocol structs + pre-serialized &'static str constants
│  ├─ auth.rs         # IP-bound HMAC-SHA256 room & resume tokens (constant-time)
│  ├─ limits.rs       # SHA-256 IP hashing, rate limiters, fast-path filter, Turnstile
│  ├─ hub.rs          # Matchmaker, lazy queue pruning, bans, online count, wake-ups
│  └─ worker.rs       # Rooms, local_queue, ACK/dedup, 12s grace resume, Hub client
├─ web/
│  ├─ index.html      # Semantic SEO-ready HTML5 + async Cloudflare Turnstile
│  ├─ style.css       # Warm Carbon / Linen Stone theme + 60fps responsive layouts
│  ├─ config.js       # Production endpoints, limits & editable filter list
│  ├─ app.js          # Live WS transport, outbox retry, reply, reactions, audio/haptics
│  ├─ _headers        # Strict CSP, security headers & cache control
│  ├─ robots.txt      # Crawler rules
│  └─ sitemap.xml     # Starter sitemap
├─ bench/
│  ├─ load_test.mjs   # Zero-dependency RFC 6455 WebSocket load harness
│  └─ run_bench.ps1   # Progressive phase runner (CPU + RSS sampling)
├─ Cargo.toml
├─ Dockerfile         # Multi-stage slim release build (non-root user)
├─ .dockerignore
├─ .env.example
├─ render.yaml        # One-click Render Blueprint (Hub + Worker 1)
├─ deploy.ps1         # Verify Rust -> push GitHub -> deploy Cloudflare Pages
└─ report.md          # Full constrained load test report
```

---

## Security & Privacy

- **IP Privacy:** Reads `CF-Connecting-IP` (fallback to peer IP) and immediately hashes with `SHA256(ip + ":" + IP_HASH_SALT)` — raw IPs are never stored or logged.
- **CSWSH & CSP:** Strict `Origin` validation on every WebSocket upgrade; strict CSP in [`web/_headers`](web/_headers).
- **Token Security:** IP-bound HMAC-SHA256 room tokens (20s TTL) and resume tokens (1h TTL) verified in constant time.
- **Abuse Controls:** Cloudflare Turnstile server-side verification, 2 KB max frame size, bounded `mpsc::channel(16)` per socket, per-IP connection cap, sliding-window rate limits (5 msgs/s, 1 typing/2s, 2 skips/10s), fast-path URL/phone/profanity filter, and 3-strike IP-hash bans synced to Hub.
- **XSS Safety:** Zero `innerHTML`, `outerHTML`, or `document.write` anywhere in `web/`.

---

## Local Development & Testing

```powershell
# Run Rust unit tests
cargo test

# Terminal 1 — Hub (:8080)
$env:MODE="hub"; $env:PORT="8080"; $env:HUB_SECRET="change-me-at-least-16-chars"; $env:IP_HASH_SALT="change-salt"; $env:ALLOWED_ORIGIN="http://127.0.0.1:5500,http://localhost:5500"; $env:TURNSTILE_BYPASS="true"; cargo run --release

# Terminal 2 — Worker (:8081)
$env:MODE="worker"; $env:PORT="8081"; $env:WORKER_ID="worker-1"; $env:HUB_URL="ws://127.0.0.1:8080/internal"; $env:PUBLIC_URL="ws://127.0.0.1:8081/ws"; $env:HUB_SECRET="change-me-at-least-16-chars"; $env:IP_HASH_SALT="change-salt"; $env:ALLOWED_ORIGIN="http://127.0.0.1:5500,http://localhost:5500"; $env:CAPACITY="2200"; cargo run --release

# Terminal 3 — Re-run constrained benchmark
powershell -ExecutionPolicy Bypass -File bench\run_bench.ps1
```

---

## One-Click Production Deploy (`kotha.dpdns.org`)

1. **Backend (Render Blueprint):** In Render, choose **New → Blueprint**, select this repo (`render.yaml`), and set `TURNSTILE_SECRET`, `WAKE_URLS`, `HUB_URL`, `PUBLIC_URL`, plus matching `HUB_SECRET` / `IP_HASH_SALT` on `kotha-hub` and `kotha-worker-1`.
2. **Frontend (Cloudflare Pages):** Connect this repo with **Build output directory:** `web`, add custom domain `kotha.dpdns.org`, and put your Cloudflare Turnstile Site Key in [`web/config.js`](web/config.js).
3. **DNS:** Point `hub.kotha.dpdns.org` → Render Hub CNAME and `w1.kotha.dpdns.org` → Worker CNAME.
4. **Future updates:**
   ```powershell
   .\deploy.ps1 -Message "update: describe change"
   ```
