<div align="center">
  <img src="web/images/logo.png" alt="Kotha logo" width="76" />
  <h1>Kotha</h1>
  <p><strong>Just talk. Leave no trace.</strong><br/>
  Instant, anonymous, zero-history 1-on-1 random text chat engineered for speed, privacy, and ultra-low-resource hosting (<strong>0.1 vCPU &amp; 512 MB RAM</strong> per node).</p>

  <p>
    <a href="https://kotha.dpdns.org"><img alt="Live Demo" src="https://img.shields.io/badge/Live-kotha.dpdns.org-C98258?style=flat-square" /></a>
    <img alt="Rust" src="https://img.shields.io/badge/Backend-Rust%20%2B%20Tokio%20%2B%20Axum-1E1B18?style=flat-square&logo=rust&logoColor=white" />
    <img alt="Vanilla Web" src="https://img.shields.io/badge/Frontend-Vanilla%20HTML%2FCSS%2FJS-1E1B18?style=flat-square" />
    <img alt="Zero History" src="https://img.shields.io/badge/History-Zero%20Logs-52A678?style=flat-square" />
  </p>

  <p>
    <a href="https://kotha.dpdns.org"><strong>Live Site</strong></a> ·
    <a href="#screenshots"><strong>Screenshots</strong></a> ·
    <a href="#architecture"><strong>Architecture</strong></a> ·
    <a href="#benchmarks"><strong>Benchmarks</strong></a> ·
    <a href="#local-development"><strong>Local Setup</strong></a> ·
    <a href="SETUP.md"><strong>Full Setup Guide</strong></a>
  </p>
</div>

---

## Screenshots

<p align="center">
  <img src="docs/screenshots/hero-dark.png" alt="Kotha Landing Page — Dark Mode" width="100%" />
</p>

| Light Mode (Desktop) | Mobile View (Dark Mode) |
| :---: | :---: |
| <img src="docs/screenshots/hero-light.png" alt="Kotha Landing Page — Light Mode" width="100%" /> | <img src="docs/screenshots/mobile-dark.png" alt="Kotha Mobile View" width="240" /> |

<details>
  <summary><strong>View full landing page (Dark Mode)</strong></summary>
  <br/>
  <img src="docs/screenshots/landing-dark.png" alt="Kotha Full Landing Page" width="100%" />
</details>

---

## Highlights

- **Zero signup, zero database, zero logs** — No accounts, no profiles, no cookies, and no server-side chat history. Conversations live strictly in active memory and vanish on exit.
- **Browser-side QTala v0.11.0 E2E Encryption (Balanced · NIST Cat 5)** — Ephemeral `ML-KEM-1024 + X25519` + `ML-DSA-87 + Ed25519` `AuthSession` keys are generated inside your browser via self-hosted WASM (`web/vendor/qtala/`) and never leave your device. The Worker relays ciphertext only (`e2e_msg`), rejects plaintext `msg` frames, enforces strict size caps & handshake rate limits, and fails closed on auth failure or WASM load errors. *Honest note: QTala v0.11.0 is not yet independently audited and not 1.0 (OTF Security Lab #24988 under review).*
- **Hero-scoped ASCII / Braille signal field** — Zero-dependency Canvas 2D wave field (`web/field.js`) reacting smoothly to both mouse and scroll, automatically pausing off-screen and respecting `prefers-reduced-motion`.
- **Ultra-light Vanilla Frontend (`web/`)** — Pure HTML5, CSS3, and ES6+ with zero frameworks, zero build step, zero external fonts, and strict `textContent`-only rendering (zero `innerHTML`).
- **Hardened Rust Backend (`src/`)** — Single binary (`MODE=hub` / `MODE=worker`) built on `axum`, `tokio` (`current_thread`), `dashmap`, and `mimalloc`.
- **Resilient Real-Time Chat** — Optimistic delivery states (`Sending` → `Sent` → `Seen` / `Failed · Tap to retry`), exponential-backoff retry outbox, `ack` deduplication, 10s client heartbeat, slot-bound `resume_token` recovery across accidental `/chat` refreshes, and a **20-second mobile app-switch grace period**.
- **Clean Modern UX** — Swipe/hover **quote replies** with jump-to-message highlight, **emoji reactions**, typing indicators, Online / Away presence, two-step `Next → Sure?` skip confirmation, mobile bottom-sheet menu, Dark/Light themes, Web Audio chimes, and haptics.

---

## Architecture

```text
Browser (Cloudflare Workers Assets: https://kotha.dpdns.org)
   │
   ├── GET /stats                         (Instant cached online count)
   ├── 1. wss://hub.kotha.dpdns.org/ws    (Turnstile verify · 12h session · FIFO match · Bans)
   │       └─ returns { t: "match", worker, room, token }
   │
   └── 2. wss://w1|w2.kotha.dpdns.org/ws  (Zero-copy room relay · local_queue · 20s resume)
           └─ internal control socket ──► Hub /internal (register · 5s hb · ban_ip)
```

- **Local Queue Offload:** Skipping (`next` / `block`) checks the Worker's in-memory `local_queue` first, cutting Hub CPU load by 80–90%.
- **Zero-Copy Forwarding:** Hot relay frames (`msg`, `react`, `typing`, `seen`) forward as raw text frames; `ping`, `seen`, and `typing` bypass full `serde_json` parsing.
- **Built-in Auto-Scaler & Keep-Alive:** Hub keeps `MIN_AWAKE_WORKERS=2` warm via periodic `/health` pings, balances matches least-loaded across awake Workers, and wakes extra Workers from `WAKE_URLS` when load climbs.
- **Live Status Dashboard:** `GET /` on the Hub serves a zero-dependency live dashboard showing online users, queue length, awake workers, CPU/RAM usage, and per-worker load.

---

## Benchmarks

Target constraint: **`0.1 vCPU` & `512 MB RAM` per node**. Full methodology lives in [`report.md`](report.md).

| Users | Rooms | Hub CPU (0.1 vCPU) | Worker CPU (0.1 vCPU) | Worker RAM | KB / Conn | Msg p95 | Match p95 | Error % |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **100** | 50 | 2.8% | 4.6% | 7.42 MB | 16.69 KB | 3.16 ms | 57.6 ms | **0.00%** |
| **500** | 250 | 10.2% | 22.0% | 13.50 MB | 15.79 KB | 2.85 ms | 125.7 ms | **0.00%** |
| **1,500** | 750 | 34.3% | 83.1% | 28.92 MB | 15.79 KB | 3.74 ms | 238.8 ms | **0.00%** |
| **2,500** | 1,250 | 48.5% | **92.9%** | **44.34 MB** | **15.79 KB** | **7.39 ms** | **398.9 ms** | **0.00%** |
| **3,500** | 1,750 | 59.4% | 129.5% | 59.95 MB | 15.85 KB | 26.90 ms | 571.7 ms | **0.00%** |

- **Release binary:** `4.58 MB` (stripped, `lto = "thin"`, `opt-level = 3`, `panic = "abort"`, `mimalloc`).
- **Safe 0%-error capacity per Worker:** ~3,000–3,500 concurrent users (~45–50 MB RAM, under **10%** of 512 MB).
- **Verified 3-Worker sweet spot:** **9,000–10,500 concurrent users** (`0.00%` error, `msg p50` 3.3–4.0 ms); tested up to **14,000 VU** with `0.00%` errors.

---

## Project Structure

```text
kotha/
├─ src/
│  ├─ main.rs         # mimalloc global allocator + current_thread Tokio runtime
│  ├─ config.rs       # Typed environment config & origin validator
│  ├─ proto.rs        # Protocol structs + pre-serialized &'static str constants
│  ├─ auth.rs         # HMAC-SHA256 session, queue-pass, room & slot-bound resume tokens
│  ├─ limits.rs       # SHA-256 IP hashing, rate limiters, fast-path filter, Turnstile
│  ├─ hub.rs          # Instant matchmaker, auto-scaler, live status dashboard, bans
│  └─ worker.rs       # Rooms, local_queue, ACK/dedup, 20s grace resume, Hub client
├─ web/
│  ├─ index.html      # Semantic SEO-ready HTML5 + async Cloudflare Turnstile
│  ├─ style.css       # Warm Carbon / Linen Stone theme + responsive layouts
│  ├─ field.js        # Hero-scoped ASCII/Braille signal field + scroll reveal
│  ├─ config.js       # Production endpoints, limits & filter configuration
│  ├─ app.js          # Live WS transport, outbox retry, /chat SPA route, reply, reactions
│  ├─ images/         # Brand logo, icons, and 1200×630 Open Graph preview
│  ├─ _headers        # Strict CSP, security headers & cache control
│  ├─ manifest.webmanifest
│  ├─ robots.txt
│  └─ sitemap.xml
├─ docs/
│  └─ screenshots/    # README screenshots (excluded from Docker & web bundle)
├─ bench/             # WebSocket load-test & multi-worker benchmark harnesses
├─ Cargo.toml
├─ Dockerfile         # Multi-stage slim release build (non-root user)
├─ render.yaml        # Render Blueprint (Hub + Workers)
├─ wrangler.toml      # Cloudflare static asset deploy (SPA fallback)
└─ report.md          # Full constrained load test report
```

---

## Security & Privacy

- **IP Privacy:** Reads `CF-Connecting-IP` (with proxy header fallback) and hashes immediately with `SHA256(ip + ":" + IP_HASH_SALT)` — raw IPs are never stored or logged.
- **CSWSH & CSP:** Strict `Origin` validation on every WebSocket upgrade; strict Content Security Policy in [`web/_headers`](web/_headers).
- **Once-Per-Session Bot Protection:** Server-side Cloudflare Turnstile check issues a signed 12-hour `session` token so real users aren't repeatedly prompted across skips or reconnects.
- **Abuse Controls:** 2 KB max frame size, bounded `mpsc::channel(16)` per socket, per-IP connection cap, sliding-window rate limits, fast-path URL/phone/profanity filter, and 3-strike IP-hash bans synced to the Hub.
- **XSS Safety:** Zero `innerHTML`, `outerHTML`, or `document.write` anywhere in `web/`.

---

## Local Development

```powershell
# Run Rust unit tests
cargo test

# Terminal 1 — Hub (:8080)
$env:MODE="hub"; $env:PORT="8080"; $env:HUB_SECRET="change-me-at-least-16-chars"; $env:IP_HASH_SALT="change-salt"; $env:ALLOWED_ORIGIN="http://127.0.0.1:5500,http://localhost:5500"; $env:TURNSTILE_BYPASS="true"; cargo run --release

# Terminal 2 — Worker (:8081)
$env:MODE="worker"; $env:PORT="8081"; $env:WORKER_ID="worker-1"; $env:HUB_URL="ws://127.0.0.1:8080/internal"; $env:PUBLIC_URL="ws://127.0.0.1:8081/ws"; $env:HUB_SECRET="change-me-at-least-16-chars"; $env:IP_HASH_SALT="change-salt"; $env:ALLOWED_ORIGIN="http://127.0.0.1:5500,http://localhost:5500"; $env:CAPACITY="3000"; cargo run --release

# Terminal 3 — Re-run 2-worker benchmark
powershell -ExecutionPolicy Bypass -File bench\run_2worker_bench.ps1
```

---

## Production Deploy (`kotha.dpdns.org`)

- **Frontend (Cloudflare):** Configured via [`wrangler.toml`](wrangler.toml) (`directory = "./web"`, `not_found_handling = "single-page-application"`).
- **Backend (Render Blueprint):** Deploy [`render.yaml`](render.yaml) with matching `HUB_SECRET` / `IP_HASH_SALT`, plus `TURNSTILE_SECRET`, `WAKE_URLS`, `HUB_URL`, and `PUBLIC_URL`.
- **Custom Domains:** Map `kotha.dpdns.org` → Cloudflare, `hub.kotha.dpdns.org` → Hub, `w1.kotha.dpdns.org` / `w2.kotha.dpdns.org` → Workers.

---

## Author

Built and maintained by **Al A Min (Alaminnna)** — [alaminnna.ami.bd](https://alaminnna.ami.bd) · [GitHub (@alaminnnnna)](https://github.com/alaminnnnna)

<p align="center">
  Built with Rust, Axum, Tokio &amp; Vanilla Web · Live at <a href="https://kotha.dpdns.org"><strong>kotha.dpdns.org</strong></a>
</p>
