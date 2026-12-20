# Setup & Installation

How to get **Kotha** running on your own machine or deploy it for real, without wrestling with bloated docs.

The whole thing is just one Rust binary (run in `hub` or `worker` mode) and a folder of plain HTML/CSS/JS files (`web/`). No database, no Redis, no Node build step.

---

## What you need

- **Rust toolchain** (stable 1.x — `cargo` and `rustc`) for building the backend
- **Git**
- **A simple static server** for `web/` (Python, `npx serve`, VS Code Live Server — whatever you already have)
- **Node.js 20+** *(optional)* — only if you want to run the load test scripts in `bench/`

---

## 1. Clone the repo

```bash
git clone https://github.com/alaminnna/kotha.git
cd kotha
```

Check that the Rust backend compiles cleanly first:

```bash
cargo test
```

---

## 2. How the pieces fit

- **Hub (`MODE=hub`)** — handles matchmaking, online count, Cloudflare Turnstile check (issues a 12h session token), bans, and keeps Workers warm.
- **Worker (`MODE=worker`)** — holds live 1-on-1 chat rooms, forwards messages with zero DB, handles `local_queue` rematches on `Next`, and holds disconnected slots for 20 seconds.
- **Frontend (`web/`)** — talks to the Hub first to get matched, then connects straight to the assigned Worker.

For local testing, you just run one Hub on `:8080`, one Worker on `:8081`, and serve `web/` on `:5500`.

---

## 3. Run locally

Open **three terminals** inside the `kotha` folder.

### Terminal 1 — Start the Hub (`:8080`)

**PowerShell (Windows):**

```powershell
$env:MODE="hub"
$env:PORT="8080"
$env:HUB_SECRET="local-dev-secret-change-this-16chars"
$env:IP_HASH_SALT="local-dev-salt"
$env:ALLOWED_ORIGIN="http://127.0.0.1:5500,http://localhost:5500"
$env:TURNSTILE_BYPASS="true"
cargo run --release
```

**Bash (Linux / macOS):**

```bash
MODE=hub PORT=8080 \
HUB_SECRET=local-dev-secret-change-this-16chars \
IP_HASH_SALT=local-dev-salt \
ALLOWED_ORIGIN=http://127.0.0.1:5500,http://localhost:5500 \
TURNSTILE_BYPASS=true \
cargo run --release
```

Open `http://127.0.0.1:8080/` in your browser — you should see the live Hub status dashboard. `http://127.0.0.1:8080/health` returns JSON.

### Terminal 2 — Start a Worker (`:8081`)

Make sure `HUB_SECRET` and `IP_HASH_SALT` match the Hub exactly.

**PowerShell (Windows):**

```powershell
$env:MODE="worker"
$env:PORT="8081"
$env:WORKER_ID="worker-1"
$env:HUB_URL="ws://127.0.0.1:8080/internal"
$env:PUBLIC_URL="ws://127.0.0.1:8081/ws"
$env:HUB_SECRET="local-dev-secret-change-this-16chars"
$env:IP_HASH_SALT="local-dev-salt"
$env:ALLOWED_ORIGIN="http://127.0.0.1:5500,http://localhost:5500"
$env:CAPACITY="3000"
cargo run --release
```

**Bash (Linux / macOS):**

```bash
MODE=worker PORT=8081 WORKER_ID=worker-1 \
HUB_URL=ws://127.0.0.1:8080/internal \
PUBLIC_URL=ws://127.0.0.1:8081/ws \
HUB_SECRET=local-dev-secret-change-this-16chars \
IP_HASH_SALT=local-dev-salt \
ALLOWED_ORIGIN=http://127.0.0.1:5500,http://localhost:5500 \
CAPACITY=3000 \
cargo run --release
```

Refresh `http://127.0.0.1:8080/health` — it should now show `worker-1` connected.

### Terminal 3 — Point the frontend at local & serve `web/`

Temporarily edit `web/config.js` to point to your local Hub:

```js
HUB_URL: 'ws://127.0.0.1:8080/ws',
STATS_URL: 'http://127.0.0.1:8080/stats',
```

Then serve `web/` on port `5500`:

```bash
python -m http.server 5500 --directory web
```

Open `http://127.0.0.1:5500` in **two browser tabs** (or a normal tab + incognito window) to test real matching, replies, reactions, typing, `Next`, and refresh recovery.

> Remember to switch `web/config.js` back to your production URLs before pushing to GitHub.

---

## 4. Environment variables

Full template lives in [`.env.example`](.env.example). Never commit a real `.env` file.

| Variable | Where | What it does |
| --- | --- | --- |
| `PORT` | Hub & Worker | Port to listen on (`8080` default) |
| `HUB_SECRET` | Both (must match) | Signs internal auth and session/room/resume HMAC tokens |
| `IP_HASH_SALT` | Both (must match) | Salts the SHA-256 hash used for rate limits and bans |
| `ALLOWED_ORIGIN` | Both | Comma-separated frontend origins allowed to open WebSockets |
| `MODE` | Both | `hub` or `worker` |
| `TURNSTILE_SECRET` | Hub | Cloudflare Turnstile secret key (leave blank only when bypassing locally) |
| `TURNSTILE_BYPASS` | Hub | `true` for local testing, **`false`** in production |
| `SESSION_TOKEN_TTL_SECS` | Hub | How long a verified Turnstile session stays valid (`43200` = 12 hours) |
| `BAN_DURATION_SECS` | Hub | Temporary IP-hash ban duration (`3600` = 1 hour) |
| `WAKE_URLS` | Hub | Comma-separated Worker `/health` URLs the Hub pings to wake/keep alive |
| `MIN_AWAKE_WORKERS` | Hub | Minimum Workers kept awake (`2` default) |
| `KEEP_ALIVE_INTERVAL_SECS` | Hub | How often the Hub pings awake Workers (`300` = 5 min) |
| `SCALE_UP_THRESHOLD` | Hub | Average load % that wakes the next sleeping Worker (`75`) |
| `SCALE_DOWN_THRESHOLD` | Hub | Average load % below which extra Workers can sleep (`35`) |
| `SCALE_DOWN_COOLDOWN_SECS` | Hub | Low-load wait window before dropping extra Workers (`600`) |
| `WAKE_COOLDOWN_SECS` | Hub | Minimum gap between wake pings to a sleeping Worker (`45`) |
| `WORKER_ID` | Worker | Unique label shown on the Hub dashboard (e.g. `worker-1`) |
| `HUB_URL` | Worker | Internal Hub socket URL (`wss://hub.example.com/internal`) |
| `PUBLIC_URL` | Worker | Public Worker WebSocket URL returned to clients (`wss://w1.example.com/ws`) |
| `CAPACITY` | Worker | Max users this Worker advertises to the Hub (`3000` recommended) |

---

## 5. Run with Docker

The [`Dockerfile`](Dockerfile) builds a small multi-stage release image (`rust:1-bookworm` builder → slim runtime, non-root user).

```bash
docker build -t kotha .

# Hub
docker run -p 8080:8080 \
  -e MODE=hub \
  -e HUB_SECRET=replace-with-random-secret \
  -e IP_HASH_SALT=replace-with-random-salt \
  -e ALLOWED_ORIGIN=https://your-domain.com \
  -e TURNSTILE_BYPASS=false \
  -e TURNSTILE_SECRET=your-turnstile-secret \
  kotha
```

Run a Worker with the exact same image, just swap `MODE=worker`, `WORKER_ID`, `HUB_URL`, `PUBLIC_URL`, and `CAPACITY`.

---

## 6. Production deploy (`kotha.dpdns.org` style)

### Backend — Render Blueprint (`render.yaml`)

1. Push your fork to GitHub.
2. In Render, go to **New → Blueprint** and select the repo. It picks up [`render.yaml`](render.yaml).
3. Fill in the real secrets on the Hub and every Worker:
   - Matching `HUB_SECRET` and `IP_HASH_SALT`
   - `TURNSTILE_SECRET` (with `TURNSTILE_BYPASS=false`)
   - `ALLOWED_ORIGIN` pointing to your frontend URL
   - `WAKE_URLS` on the Hub listing every Worker's `/health` URL
   - `HUB_URL` (`wss://hub.../internal`) and `PUBLIC_URL` (`wss://w1.../ws`) on each Worker
4. Point **UptimeRobot only at the Hub's `/health`**. The Hub itself pings and wakes Workers as needed.

### Frontend — Cloudflare (`wrangler.toml`)

1. Put your real Cloudflare Turnstile **Site Key** and production `HUB_URL` / `STATS_URL` inside [`web/config.js`](web/config.js).
2. Update the allowed domains inside [`web/_headers`](web/_headers) (`connect-src`) if you are using your own domain.
3. Deploy the static files in `web/`:

```bash
npx wrangler deploy
```

[`wrangler.toml`](wrangler.toml) already sets `not_found_handling = "single-page-application"` so refreshing `/chat` never hits a 404.

---

## 7. Run local benchmarks

Make sure Hub and Worker(s) are running locally with `TURNSTILE_BYPASS=true`, then run:

```powershell
# Multi-worker benchmark (2 workers)
powershell -ExecutionPolicy Bypass -File bench\run_2worker_bench.ps1
```

Results stay inside `bench/results/` (gitignored).

---

## Quick troubleshooting

- **Frontend won't connect to local Hub** — double-check `ALLOWED_ORIGIN` includes the exact scheme + port (`http://127.0.0.1:5500` and `http://localhost:5500` are different origins).
- **Hub says `worker` isn't registered** — verify `HUB_SECRET` matches character-for-character on Hub and Worker, and `HUB_URL` ends with `/internal`.
- **Changes aren't showing after deploy** — `web/_headers` caches `style.css` and `app.js` for 1 hour. Hit **`Ctrl + Shift + R`** in the browser to pull the latest version.
- **Turnstile keeps failing locally** — make sure `TURNSTILE_BYPASS=true` is set on the Hub while developing.
- **Scaling past ~4,400 concurrent users** — add another Worker service (`w3`) using the same image and append its `/health` URL to `WAKE_URLS` on the Hub.

If you hit something weird while setting it up, check the Hub's live dashboard at `/` first — it usually tells you in a few seconds whether the issue is a missing Worker or load.
