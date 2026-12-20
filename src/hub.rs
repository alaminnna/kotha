use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::get;
use axum::Router;
use dashmap::DashMap;
use futures_util::{SinkExt, StreamExt};
use rand::RngCore;
use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, mpsc, Mutex};

use crate::auth::{
    now_unix_millis, sign_queue_pass, sign_room_token, sign_session_token, verify_queue_pass,
    verify_secret, verify_session_token,
};
use crate::config::Config;
use crate::limits::{extract_ip_hash, extract_origin, verify_turnstile, ConnLimiter};
use crate::proto::{
    ClientToHub, HubToClient, WorkerToHub, CHANNEL_BOUND, MAX_WS_BYTES, MSG_ERR_INVALID_FMT,
    MSG_ERR_TURNSTILE, MSG_ERR_UNAUTHORIZED, MSG_REGISTERED,
};

const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(15);
const QUEUE_WAKE_THRESHOLD: Duration = Duration::from_secs(10);
const WORKER_SOFT_CAP_RATIO: f64 = 0.95;
const IDLE_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Clone)]
struct WorkerInfo {
    url: String,
    capacity: usize,
    load: usize,
    last_hb: Instant,
    draining: bool,
}

#[derive(Clone, Copy)]
struct ClusterStats {
    awake: usize,
    total_load: usize,
    total_capacity: usize,
    util_pct: f64,
}

struct ScalerState {
    /// Indices into `config.wake_urls` currently kept awake by the built-in pinger.
    keep_alive: Vec<usize>,
    last_keep_alive: HashMap<usize, Instant>,
    last_wake: HashMap<usize, Instant>,
    low_load_since: Option<Instant>,
}

#[derive(Clone)]
struct BanEntry {
    until_ms: u64,
    reason: String,
}

struct QueueEntry {
    ip_hash: String,
    enqueued_at: Instant,
    tx: mpsc::Sender<Message>,
    done_tx: tokio::sync::oneshot::Sender<()>,
}

pub struct HubState {
    config: Config,
    http: reqwest::Client,
    workers: DashMap<String, WorkerInfo>,
    bans: DashMap<String, BanEntry>,
    conn_limiter: ConnLimiter,
    queue: Mutex<VecDeque<QueueEntry>>,
    scaler: Mutex<ScalerState>,
    online_tx: broadcast::Sender<String>,
    hub_clients: AtomicUsize,
    online_cached: AtomicUsize,
    last_broadcast_online: AtomicUsize,
}

impl HubState {
    pub fn new(config: Config) -> Result<Arc<Self>, String> {
        let (online_tx, _) = broadcast::channel(16);
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(|e| format!("Failed to build HTTP client: {e}"))?;

        let min_awake = config.min_awake_workers.min(config.wake_urls.len());
        let keep_alive: Vec<usize> = (0..min_awake).collect();

        Ok(Arc::new(Self {
            config,
            http,
            workers: DashMap::new(),
            bans: DashMap::new(),
            conn_limiter: ConnLimiter::new(),
            queue: Mutex::new(VecDeque::new()),
            scaler: Mutex::new(ScalerState {
                keep_alive,
                last_keep_alive: HashMap::new(),
                last_wake: HashMap::new(),
                low_load_since: None,
            }),
            online_tx,
            hub_clients: AtomicUsize::new(0),
            online_cached: AtomicUsize::new(0),
            last_broadcast_online: AtomicUsize::new(usize::MAX),
        }))
    }

    fn get_active_ban(&self, ip_hash: &str) -> Option<BanEntry> {
        let entry = self.bans.get(ip_hash)?;
        if now_unix_millis() >= entry.until_ms {
            drop(entry);
            self.bans.remove(ip_hash);
            return None;
        }
        Some(entry.clone())
    }

    fn cluster_stats(&self) -> ClusterStats {
        let mut awake = 0usize;
        let mut total_load = 0usize;
        let mut total_capacity = 0usize;
        for w in self.workers.iter() {
            if w.last_hb.elapsed() <= HEARTBEAT_TIMEOUT {
                awake += 1;
                total_load = total_load.saturating_add(w.load);
                total_capacity = total_capacity.saturating_add(w.capacity);
            }
        }
        let util_pct = if total_capacity > 0 {
            (total_load as f64 / total_capacity as f64) * 100.0
        } else {
            0.0
        };
        ClusterStats {
            awake,
            total_load,
            total_capacity,
            util_pct,
        }
    }

    fn pick_worker(&self) -> (Option<String>, bool) {
        pick_worker_from_map(&self.workers)
    }

    fn total_online(&self) -> usize {
        let worker_load: usize = self
            .workers
            .iter()
            .filter(|w| w.last_hb.elapsed() <= HEARTBEAT_TIMEOUT)
            .map(|w| w.load)
            .sum();
        let total = worker_load.saturating_add(self.hub_clients.load(Ordering::Relaxed));
        self.online_cached.store(total, Ordering::Relaxed);
        total
    }

    fn broadcast_online_if_changed(&self) {
        let count = self.total_online();
        let prev = self.last_broadcast_online.swap(count, Ordering::Relaxed);
        if prev != count {
            if let Ok(online_json) = serde_json::to_string(&HubToClient::Online { count }) {
                let _ = self.online_tx.send(online_json);
            }
        }
    }

    fn has_healthy_worker_for_url(&self, wake_url: &str) -> bool {
        let Some(target_host) = extract_host(wake_url) else {
            return false;
        };
        self.workers.iter().any(|w| {
            w.last_hb.elapsed() <= HEARTBEAT_TIMEOUT
                && extract_host(&w.url)
                    .map(|h| h.eq_ignore_ascii_case(target_host))
                    .unwrap_or(false)
        })
    }

    fn set_worker_draining_for_url(&self, wake_url: &str, draining: bool) {
        let Some(target_host) = extract_host(wake_url) else {
            return;
        };
        for mut w in self.workers.iter_mut() {
            if extract_host(&w.url)
                .map(|h| h.eq_ignore_ascii_case(target_host))
                .unwrap_or(false)
            {
                w.draining = draining;
            }
        }
    }

    fn fire_health_ping(&self, url: String) {
        let http = self.http.clone();
        tokio::spawn(async move {
            let _ = http.get(&url).send().await;
        });
    }

    fn wake_one_sleeper_async(self: &Arc<Self>) {
        if self.config.wake_urls.is_empty() {
            return;
        }
        let state = self.clone();
        tokio::spawn(async move {
            let stats = state.cluster_stats();
            let wake_cooldown = Duration::from_secs(state.config.wake_cooldown_secs);
            let mut to_ping: Option<(usize, String)> = None;
            {
                let mut scaler = state.scaler.lock().await;
                scaler.low_load_since = None;
                // Prefer waking the next sleeping URL outside the keep-alive set
                for (idx, url) in state.config.wake_urls.iter().enumerate() {
                    if scaler.keep_alive.contains(&idx) {
                        continue;
                    }
                    let cooled = scaler
                        .last_wake
                        .get(&idx)
                        .map(|t| t.elapsed() >= wake_cooldown)
                        .unwrap_or(true);
                    if !cooled {
                        continue;
                    }
                    scaler.keep_alive.push(idx);
                    scaler.last_wake.insert(idx, Instant::now());
                    scaler.last_keep_alive.insert(idx, Instant::now());
                    state.set_worker_draining_for_url(url, false);
                    to_ping = Some((idx, url.clone()));
                    break;
                }
            }
            if let Some((idx, url)) = to_ping {
                println!(
                    "scaler: waking {} (util {:.1}%)",
                    worker_label(&url, idx),
                    stats.util_pct
                );
                state.fire_health_ping(url);
            }
        });
    }

    async fn evaluate_scaler(self: &Arc<Self>, oldest_wait: Option<Duration>) {
        if self.config.wake_urls.is_empty() {
            return;
        }

        let stats = self.cluster_stats();
        let min_awake = self
            .config
            .min_awake_workers
            .min(self.config.wake_urls.len());
        let scale_up_pct = self.config.scale_up_threshold as f64;
        let scale_down_pct = self.config.scale_down_threshold as f64;
        let wake_cooldown = Duration::from_secs(self.config.wake_cooldown_secs);
        let keep_alive_interval = Duration::from_secs(self.config.keep_alive_interval_secs.max(30));
        let scale_down_cooldown = Duration::from_secs(self.config.scale_down_cooldown_secs);

        let queue_pressured = oldest_wait
            .map(|w| w >= QUEUE_WAKE_THRESHOLD)
            .unwrap_or(false);
        let load_high = stats.total_capacity > 0 && stats.util_pct >= scale_up_pct;
        let below_min = stats.awake < min_awake;
        let should_scale_up = below_min || load_high || queue_pressured;

        let mut pings: Vec<String> = Vec::new();
        let mut log_msg: Option<String> = None;

        {
            let mut scaler = self.scaler.lock().await;

            // Always ensure baseline min_awake slots are in the keep-alive set
            for idx in 0..min_awake {
                if !scaler.keep_alive.contains(&idx) {
                    scaler.keep_alive.push(idx);
                }
            }

            if should_scale_up {
                scaler.low_load_since = None;

                // 1) First wake any keep-alive slot that is not yet registered/healthy
                let mut woke = false;
                for &idx in &scaler.keep_alive {
                    let url = &self.config.wake_urls[idx];
                    if self.has_healthy_worker_for_url(url) {
                        continue;
                    }
                    let cooled = scaler
                        .last_wake
                        .get(&idx)
                        .map(|t| t.elapsed() >= wake_cooldown)
                        .unwrap_or(true);
                    if cooled {
                        scaler.last_wake.insert(idx, Instant::now());
                        scaler.last_keep_alive.insert(idx, Instant::now());
                        self.set_worker_draining_for_url(url, false);
                        pings.push(url.clone());
                        log_msg = Some(format!(
                            "scaler: waking {} (util {:.1}%)",
                            worker_label(url, idx),
                            stats.util_pct
                        ));
                        woke = true;
                        break;
                    }
                }

                // 2) If cluster is hot or queue is waiting, wake the next extra sleeping worker
                if !woke && (load_high || queue_pressured) {
                    for (idx, url) in self.config.wake_urls.iter().enumerate() {
                        if scaler.keep_alive.contains(&idx) {
                            continue;
                        }
                        let cooled = scaler
                            .last_wake
                            .get(&idx)
                            .map(|t| t.elapsed() >= wake_cooldown)
                            .unwrap_or(true);
                        if cooled {
                            scaler.keep_alive.push(idx);
                            scaler.last_wake.insert(idx, Instant::now());
                            scaler.last_keep_alive.insert(idx, Instant::now());
                            self.set_worker_draining_for_url(url, false);
                            pings.push(url.clone());
                            log_msg = Some(format!(
                                "scaler: waking {} (util {:.1}%)",
                                worker_label(url, idx),
                                stats.util_pct
                            ));
                            break;
                        }
                    }
                }
            } else if scaler.keep_alive.len() > min_awake
                && stats.total_capacity > 0
                && stats.util_pct <= scale_down_pct
                && !queue_pressured
            {
                let since = *scaler.low_load_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= scale_down_cooldown {
                    // Drop the highest-index extra worker so it naturally sleeps after soft drain
                    if let Some((pos, &drop_idx)) = scaler
                        .keep_alive
                        .iter()
                        .enumerate()
                        .filter(|(_, &idx)| idx >= min_awake)
                        .max_by_key(|(_, &idx)| idx)
                    {
                        scaler.keep_alive.remove(pos);
                        scaler.last_keep_alive.remove(&drop_idx);
                        scaler.low_load_since = None;
                        let url = &self.config.wake_urls[drop_idx];
                        self.set_worker_draining_for_url(url, true);
                        log_msg = Some(format!(
                            "scaler: cooling down {} (util {:.1}%)",
                            worker_label(url, drop_idx),
                            stats.util_pct
                        ));
                    }
                }
            } else {
                scaler.low_load_since = None;
            }

            // Built-in UptimeRobot keep-alive pinger for active keep-alive slots
            let now = Instant::now();
            let active_indices = scaler.keep_alive.clone();
            for idx in active_indices {
                let due = scaler
                    .last_keep_alive
                    .get(&idx)
                    .map(|t| t.elapsed() >= keep_alive_interval)
                    .unwrap_or(true);
                if due {
                    scaler.last_keep_alive.insert(idx, now);
                    pings.push(self.config.wake_urls[idx].clone());
                }
            }
        }

        if let Some(msg) = log_msg {
            println!("{msg}");
        }
        for url in pings {
            self.fire_health_ping(url);
        }
    }

    async fn try_match_pair(self: &Arc<Self>) {
        loop {
            let (worker_opt, needs_wake) = self.pick_worker();
            if needs_wake {
                self.wake_one_sleeper_async();
            }
            let Some(worker_url) = worker_opt else {
                return;
            };

            // Lazy O(1)-amortized pruning: skip closed entries during pop_front
            // Never block same-IP pairs (only skip matching the exact same socket channel).
            let (a, b) = {
                let mut q = self.queue.lock().await;
                let first = loop {
                    match q.pop_front() {
                        Some(e) if !e.tx.is_closed() => break e,
                        Some(_) => continue,
                        None => return,
                    }
                };
                let second = loop {
                    match q.pop_front() {
                        Some(e) if !e.tx.is_closed() && !e.tx.same_channel(&first.tx) => break e,
                        Some(_) => continue,
                        None => {
                            q.push_front(first);
                            return;
                        }
                    }
                };
                (first, second)
            };

            // Verify both channels are alive and have buffer capacity BEFORE sending either match frame
            // so we never emit a dangling `match` and push the same user back into the queue.
            let a_ready = !a.tx.is_closed() && a.tx.capacity() > 0;
            let b_ready = !b.tx.is_closed() && b.tx.capacity() > 0;
            if !a_ready || !b_ready {
                let mut q = self.queue.lock().await;
                if a_ready {
                    q.push_front(a);
                } else if b_ready {
                    q.push_front(b);
                }
                continue;
            }

            let room_id = gen_room_id();
            let token_a = sign_room_token(&self.config.hub_secret, &room_id, &a.ip_hash);
            let token_b = sign_room_token(&self.config.hub_secret, &room_id, &b.ip_hash);
            let pass_a = sign_queue_pass(&self.config.hub_secret, &a.ip_hash);
            let pass_b = sign_queue_pass(&self.config.hub_secret, &b.ip_hash);

            let payload_a = serde_json::to_string(&HubToClient::Match {
                worker: &worker_url,
                room: &room_id,
                token: &token_a,
                pass: &pass_a,
            })
            .unwrap_or_default();
            let payload_b = serde_json::to_string(&HubToClient::Match {
                worker: &worker_url,
                room: &room_id,
                token: &token_b,
                pass: &pass_b,
            })
            .unwrap_or_default();

            let sent_a = a.tx.try_send(Message::Text(payload_a)).is_ok();
            let sent_b = b.tx.try_send(Message::Text(payload_b)).is_ok();

            if sent_a {
                let _ = a.done_tx.send(());
            }
            if sent_b {
                let _ = b.done_tx.send(());
            }
            if sent_a && sent_b {
                // Optimistically bump matched Worker's load immediately so burst traffic
                // balances 50/50 across w1 & w2 before the next 5s heartbeat arrives.
                for mut w in self.workers.iter_mut() {
                    if w.url == worker_url {
                        w.load = w.load.saturating_add(2);
                        break;
                    }
                }
                return;
            }
        }
    }
}

fn pick_worker_from_map(workers: &DashMap<String, WorkerInfo>) -> (Option<String>, bool) {
    let mut best_preferred: Option<(String, f64)> = None;
    let mut best_fallback: Option<(String, f64)> = None;

    for entry in workers.iter() {
        let info = entry.value();
        if info.last_hb.elapsed() > HEARTBEAT_TIMEOUT || info.load >= info.capacity {
            continue;
        }
        let ratio = info.load as f64 / info.capacity.max(1) as f64;
        if !info.draining && ratio < WORKER_SOFT_CAP_RATIO {
            match &best_preferred {
                None => best_preferred = Some((info.url.clone(), ratio)),
                Some((_, best_ratio)) if ratio < *best_ratio => {
                    best_preferred = Some((info.url.clone(), ratio));
                }
                _ => {}
            }
        } else {
            match &best_fallback {
                None => best_fallback = Some((info.url.clone(), ratio)),
                Some((_, best_ratio)) if ratio < *best_ratio => {
                    best_fallback = Some((info.url.clone(), ratio));
                }
                _ => {}
            }
        }
    }

    if let Some((url, _)) = best_preferred {
        (Some(url), false)
    } else if let Some((url, _)) = best_fallback {
        (Some(url), true)
    } else {
        (None, true)
    }
}

fn extract_host(url: &str) -> Option<&str> {
    let rest = url
        .split_once("://")
        .map(|(_, r)| r)
        .unwrap_or(url);
    let host_port = rest.split('/').next()?;
    let host = host_port.split(':').next()?;
    if host.is_empty() {
        None
    } else {
        Some(host)
    }
}

fn worker_label(url: &str, idx: usize) -> String {
    if let Some(host) = extract_host(url) {
        if let Some(first) = host.split('.').next() {
            if !first.is_empty() {
                return first.to_string();
            }
        }
    }
    format!("w{}", idx + 1)
}

fn gen_room_id() -> String {
    let mut bytes = [0u8; 8];
    rand::thread_rng().fill_bytes(&mut bytes);
    format!("r_{}", hex::encode(bytes))
}

pub async fn run_hub(config: Config) -> Result<(), String> {
    let port = config.port;
    let state = HubState::new(config)?;

    // Background janitor: broadcast online count (2s, change-only), prune dead workers/bans, auto-scale
    let bg_state = state.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(2));
        let mut tick: u32 = 0;
        loop {
            interval.tick().await;
            tick = tick.wrapping_add(1);

            // Remove stale workers (>15s without heartbeat)
            bg_state
                .workers
                .retain(|_, info| info.last_hb.elapsed() <= HEARTBEAT_TIMEOUT);

            // Remove expired bans (every ~6s)
            if tick == 1 || tick % 3 == 0 {
                let now_ms = now_unix_millis();
                bg_state.bans.retain(|_, ban| ban.until_ms > now_ms);
            }

            // Broadcast online count only when it actually changes
            bg_state.broadcast_online_if_changed();

            // Lazy peek for oldest live waiter (avoids O(n) retain on every tick)
            let oldest_wait = {
                let mut q = bg_state.queue.lock().await;
                while let Some(front) = q.front() {
                    if front.tx.is_closed() {
                        q.pop_front();
                    } else {
                        break;
                    }
                }
                q.front().map(|e| e.enqueued_at.elapsed())
            };

            // Evaluate auto-scaler & keep-alive pinger immediately on tick 1, then every 16s
            if tick == 1 || tick % 8 == 0 {
                bg_state.evaluate_scaler(oldest_wait).await;
            }

            // Retry pairing in case a worker just woke up
            bg_state.try_match_pair().await;
        }
    });

    let app = Router::new()
        .route("/health", get(health_handler))
        .route("/stats", get(stats_handler))
        .route("/", get(client_ws_handler))
        .route("/ws", get(client_ws_handler))
        .route("/internal", get(worker_ws_handler))
        .with_state(state);

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    println!("kotha hub listening on http://{addr}");
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("Failed to bind {addr}: {e}"))?;

    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await
    .map_err(|e| format!("Hub server error: {e}"))?;

    Ok(())
}

async fn stats_handler(State(state): State<Arc<HubState>>) -> impl IntoResponse {
    let online = state.online_cached.load(Ordering::Relaxed);
    (
        StatusCode::OK,
        [
            (axum::http::header::CACHE_CONTROL, "no-store"),
            (axum::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
        ],
        axum::Json(serde_json::json!({ "online": online })),
    )
}

async fn health_handler(State(state): State<Arc<HubState>>) -> impl IntoResponse {
    let stats = state.cluster_stats();
    let online = state.online_cached.load(Ordering::Relaxed);
    let util_pct = (stats.util_pct * 10.0).round() / 10.0;
    let min_awake = state
        .config
        .min_awake_workers
        .min(state.config.wake_urls.len());
    let queue_len = state.queue.lock().await.len();
    (
        StatusCode::OK,
        [
            (axum::http::header::CACHE_CONTROL, "no-store"),
            (axum::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
        ],
        axum::Json(serde_json::json!({
            "ok": true,
            "online": online,
            "awake": stats.awake,
            "min_awake": min_awake,
            "total_load": stats.total_load,
            "capacity": stats.total_capacity,
            "util_pct": util_pct,
            "queue_len": queue_len,
        })),
    )
}

async fn client_ws_handler(
    ws: WebSocketUpgrade,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<Arc<HubState>>,
) -> impl IntoResponse {
    let origin = extract_origin(&headers);
    if !state.config.is_origin_allowed(origin) {
        return (StatusCode::FORBIDDEN, "origin not allowed").into_response();
    }

    let ip_hash = extract_ip_hash(&headers, peer, &state.config.ip_hash_salt);
    if !state.conn_limiter.try_acquire(&ip_hash) {
        return (StatusCode::TOO_MANY_REQUESTS, "too many connections").into_response();
    }

    ws.max_message_size(MAX_WS_BYTES)
        .max_frame_size(MAX_WS_BYTES)
        .on_upgrade(move |socket| handle_client_socket(socket, state, ip_hash))
        .into_response()
}

async fn handle_client_socket(socket: WebSocket, state: Arc<HubState>, ip_hash: String) {
    state.hub_clients.fetch_add(1, Ordering::Relaxed);
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (tx, mut rx) = mpsc::channel::<Message>(CHANNEL_BOUND);
    let mut online_rx = state.online_tx.subscribe();
    let (done_tx, mut done_rx) = tokio::sync::oneshot::channel::<()>();
    let mut done_tx_opt = Some(done_tx);

    // Writer task forwards outbound channel messages + periodic online counts.
    // When `rx` is closed (after a match frame is queued), it drains `rx` completely before exiting.
    let writer = tokio::spawn(async move {
        loop {
            tokio::select! {
                maybe_msg = rx.recv() => {
                    match maybe_msg {
                        Some(msg) => {
                            if ws_tx.send(msg).await.is_err() {
                                break;
                            }
                        }
                        None => break,
                    }
                }
                Ok(online_json) = online_rx.recv() => {
                    if ws_tx.send(Message::Text(online_json)).await.is_err() {
                        break;
                    }
                }
            }
        }
    });

    // Send initial online count immediately
    if let Ok(initial) = serde_json::to_string(&HubToClient::Online {
        count: state.total_online(),
    }) {
        let _ = tx.try_send(Message::Text(initial));
    }

    // Immediate ban check before accepting join
    if let Some(ban) = state.get_active_ban(&ip_hash) {
        if let Ok(payload) = serde_json::to_string(&HubToClient::Ban {
            until: ban.until_ms,
            reason: &ban.reason,
        }) {
            let _ = tx.try_send(Message::Text(payload));
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    } else {
        let mut joined = false;
        let mut matched = false;
        loop {
            tokio::select! {
                _ = &mut done_rx, if joined => {
                    matched = true;
                    break;
                }
                next_msg = tokio::time::timeout(IDLE_TIMEOUT, ws_rx.next()) => {
                    let Ok(Some(Ok(msg))) = next_msg else {
                        break;
                    };
                    let Message::Text(raw) = msg else {
                        if matches!(msg, Message::Close(_)) {
                            break;
                        }
                        continue;
                    };
                    if raw.len() > MAX_WS_BYTES {
                        break;
                    }

                    let Ok(parsed) = serde_json::from_str::<ClientToHub>(&raw) else {
                        let _ = tx.try_send(Message::Text(MSG_ERR_INVALID_FMT.to_string()));
                        continue;
                    };

                    match parsed {
                        ClientToHub::Join {
                            turnstile,
                            session,
                            pass,
                        } => {
                            if joined {
                                continue;
                            }
                            let session_ok = !session.trim().is_empty()
                                && verify_session_token(
                                    &state.config.hub_secret,
                                    &ip_hash,
                                    session.trim(),
                                );
                            let pass_ok = !session_ok
                                && !pass.trim().is_empty()
                                && verify_queue_pass(&state.config.hub_secret, &ip_hash, pass.trim());
                            let ok = if session_ok || pass_ok {
                                true
                            } else {
                                verify_turnstile(
                                    &state.http,
                                    &state.config.turnstile_secret,
                                    &turnstile,
                                    state.config.turnstile_bypass,
                                )
                                .await
                            };
                            if !ok {
                                let _ = tx.try_send(Message::Text(MSG_ERR_TURNSTILE.to_string()));
                                continue;
                            }

                            // Issue a fresh 12h Turnstile session token right after a real verification
                            if !session_ok {
                                let (sess_tok, exp_ms) = sign_session_token(
                                    &state.config.hub_secret,
                                    &ip_hash,
                                    state.config.session_token_ttl_secs,
                                );
                                if let Ok(json) = serde_json::to_string(&HubToClient::Session {
                                    token: &sess_tok,
                                    expires_at: exp_ms,
                                }) {
                                    let _ = tx.try_send(Message::Text(json));
                                }
                            }

                            joined = true;
                            if let Some(dtx) = done_tx_opt.take() {
                                let mut q = state.queue.lock().await;
                                q.push_back(QueueEntry {
                                    ip_hash: ip_hash.clone(),
                                    enqueued_at: Instant::now(),
                                    tx: tx.clone(),
                                    done_tx: dtx,
                                });
                            }
                            state.try_match_pair().await;
                        }
                    }
                }
            }
        }
        // Wait for writer to flush the queued match frame before releasing the socket
        drop(tx);
        state.hub_clients.fetch_sub(1, Ordering::Relaxed);
        state.conn_limiter.release(&ip_hash);
        if matched {
            let _ = tokio::time::timeout(Duration::from_secs(2), writer).await;
        } else {
            writer.abort();
        }
        return;
    }

    // Ban path cleanup
    drop(tx);
    state.hub_clients.fetch_sub(1, Ordering::Relaxed);
    state.conn_limiter.release(&ip_hash);
    writer.abort();
}

async fn worker_ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<HubState>>,
) -> impl IntoResponse {
    ws.max_message_size(MAX_WS_BYTES)
        .max_frame_size(MAX_WS_BYTES)
        .on_upgrade(move |socket| handle_worker_control(socket, state))
}

async fn handle_worker_control(socket: WebSocket, state: Arc<HubState>) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let mut registered_id: Option<String> = None;

    while let Ok(Some(Ok(msg))) = tokio::time::timeout(HEARTBEAT_TIMEOUT * 2, ws_rx.next()).await {
        let Message::Text(raw) = msg else {
            if matches!(msg, Message::Close(_)) {
                break;
            }
            continue;
        };

        let Ok(parsed) = serde_json::from_str::<WorkerToHub>(&raw) else {
            continue;
        };

        match parsed {
            WorkerToHub::Register {
                id,
                url,
                capacity,
                secret,
            } => {
                if !verify_secret(&state.config.hub_secret, &secret) {
                    let _ = ws_tx.send(Message::Text(MSG_ERR_UNAUTHORIZED.to_string())).await;
                    break;
                }
                state.workers.insert(
                    id.clone(),
                    WorkerInfo {
                        url,
                        capacity: capacity.max(1),
                        load: 0,
                        last_hb: Instant::now(),
                        draining: false,
                    },
                );
                println!("worker_reg: {id}");
                registered_id = Some(id);
                state.total_online();
                let _ = ws_tx.send(Message::Text(MSG_REGISTERED.to_string())).await;
                state.try_match_pair().await;
            }
            WorkerToHub::Heartbeat { load } => {
                if let Some(ref id) = registered_id {
                    if let Some(mut info) = state.workers.get_mut(id) {
                        info.load = load;
                        info.last_hb = Instant::now();
                    }
                    state.total_online();
                }
            }
            WorkerToHub::BanIp {
                ip_hash,
                until,
                reason,
            } => {
                if registered_id.is_some() && !ip_hash.is_empty() {
                    state.bans.insert(
                        ip_hash,
                        BanEntry {
                            until_ms: until,
                            reason,
                        },
                    );
                }
            }
        }
    }

    if let Some(id) = registered_id {
        state.workers.remove(&id);
    }
}

pub async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pick_worker_prefers_lowest_load_ratio() {
        let map = DashMap::new();
        map.insert(
            "w1".to_string(),
            WorkerInfo {
                url: "wss://w1.kotha.dpdns.org/ws".to_string(),
                capacity: 1000,
                load: 500, // 50%
                last_hb: Instant::now(),
                draining: false,
            },
        );
        map.insert(
            "w2".to_string(),
            WorkerInfo {
                url: "wss://w2.kotha.dpdns.org/ws".to_string(),
                capacity: 2000,
                load: 600, // 30% (higher raw load, lower ratio)
                last_hb: Instant::now(),
                draining: false,
            },
        );
        let (picked, needs_wake) = pick_worker_from_map(&map);
        assert_eq!(picked.as_deref(), Some("wss://w2.kotha.dpdns.org/ws"));
        assert!(!needs_wake);
    }

    #[test]
    fn pick_worker_skips_draining_and_falls_back() {
        let map = DashMap::new();
        map.insert(
            "w1".to_string(),
            WorkerInfo {
                url: "wss://w1.kotha.dpdns.org/ws".to_string(),
                capacity: 1000,
                load: 100,
                last_hb: Instant::now(),
                draining: true,
            },
        );
        map.insert(
            "w2".to_string(),
            WorkerInfo {
                url: "wss://w2.kotha.dpdns.org/ws".to_string(),
                capacity: 1000,
                load: 960, // >= 95%
                last_hb: Instant::now(),
                draining: false,
            },
        );
        let (picked, needs_wake) = pick_worker_from_map(&map);
        assert_eq!(picked.as_deref(), Some("wss://w1.kotha.dpdns.org/ws"));
        assert!(needs_wake);
    }

    #[test]
    fn extract_host_matches_https_and_wss() {
        assert_eq!(
            extract_host("https://w1.kotha.dpdns.org/health"),
            Some("w1.kotha.dpdns.org")
        );
        assert_eq!(
            extract_host("wss://w1.kotha.dpdns.org/ws"),
            Some("w1.kotha.dpdns.org")
        );
        assert_eq!(worker_label("https://w3.kotha.dpdns.org/health", 2), "w3");
    }
}
