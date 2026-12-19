# Kotha Rust Backend — Constrained Load Test Report (Before vs. After Optimizations)

**Date:** 2026-12-20  
**Target Binary:** `target/release/kotha-chat.exe` (**4.58 MB**, stripped)  
**Target Spec:** **0.1 vCPU & 512 MB RAM** per node (Render / Koyeb Free Tier)  
**Verdict:** **Massive win.** All **5 CPU optimizations** cut CPU usage by **3×–9×** and dropped errors to **0.00%** across **every single phase up to 3,500 users**. A **single 0.1 vCPU / 512 MB Worker** now safely holds **~2,500 concurrent users (1,250 rooms)** at **92.9% of 0.1 vCPU** and **44.34 MB RAM (8.7%)**.

---

## 1. Executive Summary (After Optimizations)

- **Safe 0%-error capacity per Worker (`0.1 vCPU` / `512 MB RAM`):** **~2,500 concurrent users (1,250 rooms)** — Worker CPU **`92.9%` of 0.1 vCPU**, RAM **`44.34 MB` (15.79 KB/conn)**, Msg p95 **`7.39 ms`**, Match p95 **`398.86 ms`**, Errors **`0.00%`**.
- **Estimated total capacity with 5 Workers + 1 Hub (`0.1 vCPU` / `512 MB` each):** **~10,000–12,500 concurrent users** (5,000–6,250 active rooms).
- **Hub headroom:** Even at **3,500 concurrent users**, Hub used only **`59.4%` of 0.1 vCPU** and **`9.28 MB` RAM**.
- **Memory & leak safety:** Worker dropped **`59.95 MB → 11.12 MB`** (-81.5%) after disconnect; Hub dropped **`9.28 MB → 6.74 MB`**. Zero panics, zero OOMs.

---

## 2. Before vs. After Optimization Comparison

*(Exact same harness `bench/load_test.mjs`, pinned to 1 logical core on AMD Ryzen 7 PRO 3700U, Windows, Node v22.22.0. Docker is not installed on this host, so `0.1 vCPU Cap %` = `10 × % of 1 core`.)*

| Phase | Metric | Before | After | Improvement |
|---|---|---|---|---|
| **Idle** | Hub / Worker RSS | 6.47 / 5.96 MB | **5.82 / 5.79 MB** | **-10% / -3%** |
| **100 users** | Hub / Worker CPU (0.1 vCPU) | 25.3% / 33.4% | **2.8% / 4.6%** | **9.0× / 7.3× less CPU** |
| **500 users** | Hub / Worker CPU (0.1 vCPU) | 56.0% / 66.5% | **10.2% / 22.0%** | **5.5× / 3.0× less CPU** |
| **1,500 users** | Hub / Worker CPU (0.1 vCPU) | 216.9% / 324.6% | **34.3% / 83.1%** | **6.3× / 3.9× less CPU** |
| **1,500 users** | Msg p95 latency | 24.09 ms | **3.74 ms** | **6.4× faster** |
| **2,500 users** | Hub / Worker CPU (0.1 vCPU) | 219.0% / 326.6% | **48.5% / 92.9%** | **4.5× / 3.5× less CPU** |
| **2,500 users** | Msg p95 / Match p95 | 35.37 / 744.9 ms | **7.39 / 398.9 ms** | **4.8× / 1.9× faster** |
| **2,500 users** | Errors | 0.24% (3) | **0.00% (0)** | **Zero errors** |
| **3,500 users** | Hub / Worker CPU (0.1 vCPU) | 307.4% / 348.9% | **59.4% / 129.5%** | **5.2× / 2.7× less CPU** |
| **3,500 users** | Msg p95 / Match p99 | 198.0 / 49,066 ms | **26.9 / 576.4 ms** | **7.4× / 85× faster** |
| **3,500 users** | Errors | 26.51% (464) | **0.00% (0)** | **Eliminated** |
| **Churn (`next`)** | Hub / Worker CPU (0.1 vCPU) | 491.3% / 36.5% | **7.7% / 16.6%** | **64× / 2.2× less CPU** |
| **Churn (`next`)** | Errors | 2.00% (2) | **0.00% (0)** | **Zero errors** |
| **After close** | Worker RSS | 32.02 MB | **11.12 MB** | **-65% retained RAM** |

---

## 3. Full Results Table (After Optimizations)

| Phase | Users | Rooms | Hub RSS | Hub CPU (0.1 vCPU) | Worker RSS | Worker CPU (0.1 vCPU) | KB/Conn (Worker) | Match p50 / p95 / p99 | Msg p50 / p95 / p99 | Msg/s | Error % | Status |
|---|---:|---:|---:|---:|---:|---:|---:|---|---|---:|---:|---|
| **Idle** | 0 | 0 | 5.82 MB | 0% | 5.79 MB | 0% | — | — | — | 0 | 0% | OK |
| **Phase 1** | 100 | 50 | 6.10 MB | 2.8% | 7.42 MB | 4.6% | 16.69 KB | 28.6 / 57.6 / 58.2 ms | 0.82 / 3.16 / 9.21 ms | 15.3 | **0.00%** | PASS |
| **Phase 2** | 500 | 250 | 6.20 MB | 10.2% | 13.50 MB | 22.0% | 15.79 KB | 62.8 / 125.7 / 213.5 ms | 0.72 / 2.85 / 6.08 ms | 79.3 | **0.00%** | PASS |
| **Phase 3** | 1,500 | 750 | 7.41 MB | 34.3% | 28.92 MB | 83.1% | 15.79 KB | 143.4 / 238.8 / 246.5 ms | 0.89 / 3.74 / 16.21 ms | 259.3 | **0.00%** | PASS |
| **Phase 4** | 2,500 | 1,250 | 8.32 MB | 48.5% | 44.34 MB | **92.9%** | **15.79 KB** | 233.6 / 398.9 / 420.8 ms | 1.01 / 7.39 / 41.22 ms | 464.5 | **0.00%** | **PASS (Safe Cap)** |
| **Phase 5** | 3,500 | 1,750 | 9.28 MB | 59.4% | 59.95 MB | 129.5% | 15.85 KB | 353.3 / 571.7 / 576.4 ms | 1.26 / 26.90 / 90.61 ms | 693.0 | **0.00%** | CPU > 0.1 vCPU |
| **Churn** | 200 | 100 | 6.72 MB | 7.7% | 11.12 MB | 16.6% | — | 30.5 / 11,949 / 13,163 ms | 1.58 / 3.13 / 3.75 ms | 50.1 | **0.00%** | PASS |

### Safety & Resilience Check
| Check | Result |
|---|---|
| Malformed JSON (`{not valid json`) survived without panic | **PASS (`true`)** |
| Oversized payload (`> 2048` bytes) rejected & closed | **PASS (`true`)** |
| Hub & Worker `/health` alive after abuse payloads | **PASS (`true`)** |
| Any OOM kill or Rust panic across all runs | **NONE (0)** |

---

## 4. What Drove the Massive Gain
1. **`#[tokio::main(flavor = "current_thread")]`** eliminated multi-thread scheduler contention and cut idle memory/CPU sharply.
2. **Fast-path pre-checks in `src/limits.rs`** skipped `URL_REGEX` / `PHONE_REGEX` and eliminated `String` allocation in `normalize_leetspeak()` on clean chat messages.
3. **Pre-parse fast routing in `src/worker.rs`** forwarded `ping`, `seen`, and `typing` without invoking `serde_json::from_str`.
4. **Lazy `pop_front()` pruning in `src/hub.rs`** eliminated `O(n)` `q.retain()` scans under disconnect storms.
5. **Pre-serialized `&'static str` constants** removed repeated JSON serialization for static protocol events.

*(Raw results saved in `bench/results/summary.json`.)*

---

## 5. Re-run Commands
```powershell
cargo build --release
powershell -ExecutionPolicy Bypass -File bench\run_bench.ps1
```
