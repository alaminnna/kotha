use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::get;
use axum::Router;
use dashmap::DashMap;
use futures_util::{SinkExt, StreamExt};
use rand::RngCore;
use std::collections::VecDeque;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, mpsc, Mutex};

use crate::auth::{now_unix_millis, sign_room_token, verify_secret};
use crate::config::Config;
use crate::limits::{extract_ip_hash, extract_origin, verify_turnstile, ConnLimiter};
use crate::proto::{
    ClientToHub, HubToClient, WorkerToHub, CHANNEL_BOUND, MAX_WS_BYTES, MSG_ERR_INVALID_FMT,
    MSG_ERR_TURNSTILE, MSG_ERR_UNAUTHORIZED, MSG_REGISTERED,
};

const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(15);
const QUEUE_WAKE_THRESHOLD: Duration = Duration::from_secs(30);
const WAKE_COOLDOWN: Duration = Duration::from_secs(60);
const IDLE_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Clone)]
struct WorkerInfo {
    url: String,
    capacity: usize,
    load: usize,
    last_hb: Instant,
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
    wake_last_sent: DashMap<String, Instant>,
    online_tx: broadcast::Sender<String>,
    hub_clients: AtomicUsize,
}

impl HubState {
    pub fn new(config: Config) -> Result<Arc<Self>, String> {
        let (online_tx, _) = broadcast::channel(16);
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(6))
            .build()
            .map_err(|e| format!("Failed to build HTTP client: {e}"))?;

        Ok(Arc::new(Self {
            config,
            http,
            workers: DashMap::new(),
            bans: DashMap::new(),
            conn_limiter: ConnLimiter::new(),
            queue: Mutex::new(VecDeque::new()),
            wake_last_sent: DashMap::new(),
            online_tx,
            hub_clients: AtomicUsize::new(0),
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

    fn pick_worker(&self) -> Option<String> {
        let mut best: Option<(String, usize, usize)> = None;
        for entry in self.workers.iter() {
            let info = entry.value();
            if info.last_hb.elapsed() > HEARTBEAT_TIMEOUT {
                continue;
            }
            if info.load >= info.capacity {
                continue;
            }
            match &best {
                None => best = Some((info.url.clone(), info.load, info.capacity)),
                Some((_, best_load, _)) if info.load < *best_load => {
                    best = Some((info.url.clone(), info.load, info.capacity));
                }
                _ => {}
            }
        }
        best.map(|(url, _, _)| url)
    }

    fn total_online(&self) -> usize {
        let worker_load: usize = self
            .workers
            .iter()
            .filter(|w| w.last_hb.elapsed() <= HEARTBEAT_TIMEOUT)
            .map(|w| w.load)
            .sum();
        worker_load.saturating_add(self.hub_clients.load(Ordering::Relaxed))
    }

    fn should_wake_sleeping_worker(&self, oldest_wait: Option<Duration>) -> bool {
        if self.config.wake_urls.is_empty() {
            return false;
        }
        if let Some(wait) = oldest_wait {
            if wait >= QUEUE_WAKE_THRESHOLD {
                return true;
            }
        }
        let mut total_load = 0usize;
        let mut total_cap = 0usize;
        for w in self.workers.iter() {
            if w.last_hb.elapsed() <= HEARTBEAT_TIMEOUT {
                total_load += w.load;
                total_cap += w.capacity;
            }
        }
        if total_cap == 0 {
            return oldest_wait.is_some();
        }
        total_load * 10 >= total_cap * 8 // >= 80% capacity
    }

    fn trigger_wake_pings(self: &Arc<Self>) {
        for url in &self.config.wake_urls {
            let can_ping = match self.wake_last_sent.get(url) {
                Some(last) => last.elapsed() >= WAKE_COOLDOWN,
                None => true,
            };
            if !can_ping {
                continue;
            }
            self.wake_last_sent.insert(url.clone(), Instant::now());
            let http = self.http.clone();
            let target = url.clone();
            tokio::spawn(async move {
                let _ = http.get(&target).send().await;
            });
        }
    }

    async fn try_match_pair(self: &Arc<Self>) {
        let Some(worker_url) = self.pick_worker() else {
            return;
        };

        // Lazy O(1)-amortized pruning: skip closed entries during pop_front instead of O(n) retain()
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
                    Some(e) if !e.tx.is_closed() => break e,
                    Some(_) => continue,
                    None => {
                        q.push_front(first);
                        return;
                    }
                }
            };
            (first, second)
        };

        let room_id = gen_room_id();
        let token_a = sign_room_token(&self.config.hub_secret, &room_id, &a.ip_hash);
        let token_b = sign_room_token(&self.config.hub_secret, &room_id, &b.ip_hash);

        let payload_a = serde_json::to_string(&HubToClient::Match {
            worker: &worker_url,
            room: &room_id,
            token: &token_a,
        })
        .unwrap_or_default();
        let payload_b = serde_json::to_string(&HubToClient::Match {
            worker: &worker_url,
            room: &room_id,
            token: &token_b,
        })
        .unwrap_or_default();

        let sent_a = a.tx.try_send(Message::Text(payload_a)).is_ok();
        let sent_b = b.tx.try_send(Message::Text(payload_b)).is_ok();

        if sent_a && sent_b {
            // Signal both Hub sockets to flush the match frame and close cleanly
            let _ = a.done_tx.send(());
            let _ = b.done_tx.send(());
        } else if sent_a && !sent_b {
            let mut q = self.queue.lock().await;
            q.push_front(a);
        } else if sent_b && !sent_a {
            let mut q = self.queue.lock().await;
            q.push_front(b);
        }
    }
}

fn gen_room_id() -> String {
    let mut bytes = [0u8; 8];
    rand::thread_rng().fill_bytes(&mut bytes);
    format!("r_{}", hex::encode(bytes))
}

pub async fn run_hub(config: Config) -> Result<(), String> {
    let port = config.port;
    let state = HubState::new(config)?;

    // Background janitor: prune dead workers, expired bans, broadcast online count, wake sleepers
    let bg_state = state.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(5));
        loop {
            interval.tick().await;

            // Remove stale workers (>15s without heartbeat)
            bg_state
                .workers
                .retain(|_, info| info.last_hb.elapsed() <= HEARTBEAT_TIMEOUT);

            // Remove expired bans
            let now_ms = now_unix_millis();
            bg_state.bans.retain(|_, ban| ban.until_ms > now_ms);

            // Broadcast online count
            let online_json = serde_json::to_string(&HubToClient::Online {
                count: bg_state.total_online(),
            })
            .unwrap_or_default();
            let _ = bg_state.online_tx.send(online_json);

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
            if bg_state.should_wake_sleeping_worker(oldest_wait) {
                bg_state.trigger_wake_pings();
            }

            // Retry pairing in case a worker just woke up
            bg_state.try_match_pair().await;
        }
    });

    let app = Router::new()
        .route("/health", get(health_handler))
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

async fn health_handler() -> impl IntoResponse {
    (StatusCode::OK, "ok")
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

    // Writer task forwards outbound channel messages + periodic online counts
    let writer = tokio::spawn(async move {
        loop {
            tokio::select! {
                Some(msg) = rx.recv() => {
                    if ws_tx.send(msg).await.is_err() {
                        break;
                    }
                }
                Ok(online_json) = online_rx.recv() => {
                    if ws_tx.send(Message::Text(online_json)).await.is_err() {
                        break;
                    }
                }
                else => break,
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
        loop {
            tokio::select! {
                _ = &mut done_rx, if joined => {
                    // Match frame queued — give writer a brief moment to flush then release Hub slot
                    tokio::time::sleep(Duration::from_millis(60)).await;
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
                        ClientToHub::Join { turnstile } => {
                            if joined {
                                continue;
                            }
                            let ok = verify_turnstile(
                                &state.http,
                                &state.config.turnstile_secret,
                                &turnstile,
                                state.config.turnstile_bypass,
                            )
                            .await;
                            if !ok {
                                let _ = tx.try_send(Message::Text(MSG_ERR_TURNSTILE.to_string()));
                                continue;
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
    }

    // Disconnect cleanup: drop tx automatically marks entry closed for lazy pruning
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
                    },
                );
                registered_id = Some(id);
                let _ = ws_tx.send(Message::Text(MSG_REGISTERED.to_string())).await;
                state.try_match_pair().await;
            }
            WorkerToHub::Heartbeat { load } => {
                if let Some(ref id) = registered_id {
                    if let Some(mut info) = state.workers.get_mut(id) {
                        info.load = load;
                        info.last_hb = Instant::now();
                    }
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
