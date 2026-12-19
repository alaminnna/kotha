# Kotha

Ultra-fast, anonymous, zero-history 1-on-1 random text chat platform (**`kotha.dpdns.org`**).

- **Frontend (`web/`):** Pure Vanilla HTML5, CSS3, ES6+ — deployed on Cloudflare Pages.
- **Backend (`src/`):** Hardened Rust (`axum`, `tokio`, `dashmap`, `mimalloc`) single binary (`MODE=hub` / `MODE=worker`) engineered for **0.1 vCPU & 512 MB RAM** per node.
- **Security:** IP-bound HMAC room tokens, Turnstile verification, strict Origin/CSP, zero `innerHTML`, zero database, zero chat logs.
- **Benchmark:** See [report.md](report.md) — ~2,500 concurrent users per 0.1 vCPU Worker at `15.79 KB/conn` and `0.00%` errors.

## One-Click Deploy
- **Hub + Worker:** Connect this repo to Render using [`render.yaml`](render.yaml).
- **Frontend:** Cloudflare Pages with build output directory `web`.
- **Updates:** Run `.\deploy.ps1` from PowerShell.
"# kotha" 
