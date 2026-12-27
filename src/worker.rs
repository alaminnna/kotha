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
use tokio::sync::{mpsc, Mutex};

use crate::auth::{
    sign_queue_pass, sign_resume_token, verify_resume_token, verify_room_token,
};
use crate::config::Config;
use crate::hub::shutdown_signal;
use crate::limits::{extract_ip_hash, extract_origin, ConnLimiter, ConnRateLimiter};
use crate::proto::{
    ClientToWorker, WorkerToClient, WorkerToHub, CHANNEL_BOUND, MAX_E2E_ACCEPT_B64,
    MAX_E2E_CT_B64, MAX_E2E_FAIL_REASON, MAX_E2E_ID_B64, MAX_E2E_INIT_B64, MAX_E2E_PK_B64,
    MAX_E2E_REAUTH_B64, MAX_WS_BYTES, MSG_ERR_E2E_LEVEL, MSG_ERR_E2E_RATE, MSG_ERR_E2E_SIZE,
    MSG_ERR_INVALID_TOKEN, MSG_ERR_NEXT_RATE, MSG_ERR_PLAINTEXT_DISABLED, MSG_ERR_RATE,
    MSG_ERR_RESUME_FAILED, MSG_PARTNER_JOINED_INIT, MSG_PARTNER_JOINED_RESP, MSG_PARTNER_LEFT,
    MSG_PARTNER_RECONNECTED, MSG_PARTNER_RECONNECTING, MSG_PONG, MSG_REQUEUE,
};

const PARTNER_WAIT_TIMEOUT: Duration = Duration::from_secs(6);
const LOCAL_QUEUE_TIMEOUT: Duration = Duration::from_secs(2);
const DISCONNECT_GRACE_PERIOD: Duration = Duration::from_secs(20);
const IDLE_TIMEOUT: Duration = Duration::from_secs(22);
const DEDUP_RING_CAP: usize = 16;

struct PeerSlot {
    id: u64,
    ip_hash: String,
    tx: mpsc::Sender<Message>,
    disconnected_at: Option<Instant>,
    recent_ids: VecDeque<String>,
}

impl PeerSlot {
    fn new(id: u64, ip_hash: String, tx: mpsc::Sender<Message>) -> Self {
        Self {
            id,
            ip_hash,
            tx,
            disconnected_at: None,
            recent_ids: VecDeque::with_capacity(DEDUP_RING_CAP),
        }
    }

    /// Returns true if this msg id was already seen recently (duplicate retry).
    fn check_and_record_id(&mut self, msg_id: &str) -> bool {
        if msg_id.is_empty() {
            return false;
        }
        if self.recent_ids.iter().any(|existing| existing == msg_id) {
            return true;
        }
        if self.recent_ids.len() >= DEDUP_RING_CAP {
            self.recent_ids.pop_front();
        }
        self.recent_ids.push_back(msg_id.to_string());
        false
    }
}

struct Room {
    a: Option<PeerSlot>,
    b: Option<PeerSlot>,
    paired: bool,
    created_at: Instant,
}

struct LocalWaiter {
    id: u64,
    ip_hash: String,
    enqueued_at: Instant,
    tx: mpsc::Sender<Message>,
    room_out: mpsc::Sender<String>,
}

pub struct WorkerState {
    config: Config,
    rooms: DashMap<String, Room>,
    local_queue: Mutex<VecDeque<LocalWaiter>>,
    conn_limiter: ConnLimiter,
    active_conns: AtomicUsize,
    peer_seq: AtomicUsize,
    hub_events_tx: mpsc::Sender<WorkerToHub>,
}

impl WorkerState {
    pub fn new(config: Config, hub_events_tx: mpsc::Sender<WorkerToHub>) -> Arc<Self> {
        Arc::new(Self {
            config,
            rooms: DashMap::new(),
            local_queue: Mutex::new(VecDeque::new()),
            conn_limiter: ConnLimiter::new(),
            active_conns: AtomicUsize::new(0),
            peer_seq: AtomicUsize::new(1),
            hub_events_tx,
        })
    }

    fn next_peer_id(&self) -> u64 {
        self.peer_seq.fetch_add(1, Ordering::Relaxed) as u64
    }

    fn partner_tx(&self, room_id: &str, my_id: u64) -> Option<mpsc::Sender<Message>> {
        let room = self.rooms.get(room_id)?;
        if let Some(ref a) = room.a {
            if a.id != my_id && a.disconnected_at.is_none() {
                return Some(a.tx.clone());
            }
        }
        if let Some(ref b) = room.b {
            if b.id != my_id && b.disconnected_at.is_none() {
                return Some(b.tx.clone());
            }
        }
        None
    }

    fn is_duplicate_msg(&self, room_id: &str, my_id: u64, msg_id: &str) -> bool {
        let Some(mut room) = self.rooms.get_mut(room_id) else {
            return false;
        };
        if let Some(ref mut a) = room.a {
            if a.id == my_id {
                return a.check_and_record_id(msg_id);
            }
        }
        if let Some(ref mut b) = room.b {
            if b.id == my_id {
                return b.check_and_record_id(msg_id);
            }
        }
        false
    }

    fn send_resume_token(&self, room_id: &str, slot: &str, tx: &mpsc::Sender<Message>) {
        let rtok = sign_resume_token(&self.config.hub_secret, room_id, slot);
        if let Ok(json) = serde_json::to_string(&WorkerToClient::ResumeToken {
            room: room_id,
            token: &rtok,
        }) {
            let _ = tx.try_send(Message::Text(json));
        }
    }

    fn send_requeue(&self, ip_hash: &str, tx: &mpsc::Sender<Message>) {
        let pass = sign_queue_pass(&self.config.hub_secret, ip_hash);
        if let Ok(json) = serde_json::to_string(&WorkerToClient::Requeue { pass: &pass }) {
            let _ = tx.try_send(Message::Text(json));
        } else {
            let _ = tx.try_send(Message::Text(MSG_REQUEUE.to_string()));
        }
    }

    /// Explicit leave (Next / Block / Leave / Ban) — immediately destroys room and notifies partner.
    fn leave_room(&self, room_id: &str, my_id: u64) {
        if let Some((_, mut room)) = self.rooms.remove(room_id) {
            let partner = if room.a.as_ref().map(|p| p.id) == Some(my_id) {
                room.b.take()
            } else {
                room.a.take()
            };
            if let Some(other) = partner {
                if other.disconnected_at.is_none() {
                    let _ = other.tx.try_send(Message::Text(MSG_PARTNER_LEFT.to_string()));
                }
            }
        }
    }

    /// Unexpected drop (mobile tab switch / screen lock / flaky network) — keep slot alive for 12s grace.
    fn mark_disconnected(&self, room_id: &str, my_id: u64) {
        let mut remove_immediately = false;
        let mut notify_partner: Option<mpsc::Sender<Message>> = None;

        if let Some(mut room) = self.rooms.get_mut(room_id) {
            if !room.paired {
                remove_immediately = true;
            } else {
                let mut partner_also_gone = false;
                if room.a.as_ref().map(|p| p.id) == Some(my_id) {
                    if let Some(ref mut a) = room.a {
                        a.disconnected_at = Some(Instant::now());
                    }
                    if let Some(ref b) = room.b {
                        if b.disconnected_at.is_some() {
                            partner_also_gone = true;
                        } else {
                            notify_partner = Some(b.tx.clone());
                        }
                    } else {
                        partner_also_gone = true;
                    }
                } else if room.b.as_ref().map(|p| p.id) == Some(my_id) {
                    if let Some(ref mut b) = room.b {
                        b.disconnected_at = Some(Instant::now());
                    }
                    if let Some(ref a) = room.a {
                        if a.disconnected_at.is_some() {
                            partner_also_gone = true;
                        } else {
                            notify_partner = Some(a.tx.clone());
                        }
                    } else {
                        partner_also_gone = true;
                    }
                }
                if partner_also_gone {
                    remove_immediately = true;
                }
            }
        }

        if remove_immediately {
            self.rooms.remove(room_id);
        } else if let Some(partner_tx) = notify_partner {
            let _ = partner_tx.try_send(Message::Text(MSG_PARTNER_RECONNECTING.to_string()));
        }
    }

    /// Attempts to pair instantly with an already-waiting local peer under a single lock.
    /// Returns `None` immediately without enqueuing when `local_queue` is empty.
    async fn try_pop_local_match(
        &self,
        my_id: u64,
        my_ip_hash: &str,
        my_tx: &mpsc::Sender<Message>,
    ) -> Option<String> {
        let other = {
            let mut q = self.local_queue.lock().await;
            loop {
                match q.pop_front() {
                    Some(w) if !w.tx.is_closed() && w.id != my_id => break Some(w),
                    Some(_) => continue,
                    None => return None,
                }
            }
        }?;

        let room_id = gen_local_room_id();
        self.rooms.insert(
            room_id.clone(),
            Room {
                a: Some(PeerSlot::new(other.id, other.ip_hash.clone(), other.tx.clone())),
                b: Some(PeerSlot::new(my_id, my_ip_hash.to_string(), my_tx.clone())),
                paired: true,
                created_at: Instant::now(),
            },
        );

        let _ = other.room_out.try_send(room_id.clone());
        self.send_resume_token(&room_id, "a", &other.tx);
        self.send_resume_token(&room_id, "b", my_tx);
        let _ = other
            .tx
            .try_send(Message::Text(MSG_PARTNER_JOINED_INIT.to_string()));
        let _ = my_tx.try_send(Message::Text(MSG_PARTNER_JOINED_RESP.to_string()));
        Some(room_id)
    }
}

/// Fast zero-serde ACK serializer for safe ASCII message IDs.
fn format_ack_json(id: &str) -> Option<String> {
    if id.is_empty() {
        return None;
    }
    if id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        let mut s = String::with_capacity(19 + id.len());
        s.push_str(r#"{"t":"ack","id":""#);
        s.push_str(id);
        s.push_str(r#""}"#);
        Some(s)
    } else {
        serde_json::to_string(&WorkerToClient::Ack { id }).ok()
    }
}

fn gen_local_room_id() -> String {
    let mut bytes = [0u8; 8];
    rand::thread_rng().fill_bytes(&mut bytes);
    format!("lr_{}", hex::encode(bytes))
}

pub async fn run_worker(config: Config) -> Result<(), String> {
    let port = config.port;
    let (hub_events_tx, hub_events_rx) = mpsc::channel::<WorkerToHub>(64);
    let state = WorkerState::new(config, hub_events_tx);

    tokio::spawn(hub_control_loop(state.clone(), hub_events_rx));

    // Room janitor: cleans orphaned rooms (6s), escalates lone local_queue waiters (2s), expires grace slots (12s)
    let janitor_state = state.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(1));
        loop {
            interval.tick().await;
            let mut requeue_rooms = Vec::new();
            let mut expired_grace = Vec::new();

            for entry in janitor_state.rooms.iter() {
                let r = entry.value();
                if !r.paired && r.created_at.elapsed() >= PARTNER_WAIT_TIMEOUT {
                    requeue_rooms.push(entry.key().clone());
                    continue;
                }
                let a_expired = r
                    .a
                    .as_ref()
                    .and_then(|p| p.disconnected_at)
                    .map(|t| t.elapsed() >= DISCONNECT_GRACE_PERIOD)
                    .unwrap_or(false);
                let b_expired = r
                    .b
                    .as_ref()
                    .and_then(|p| p.disconnected_at)
                    .map(|t| t.elapsed() >= DISCONNECT_GRACE_PERIOD)
                    .unwrap_or(false);
                if a_expired || b_expired {
                    expired_grace.push(entry.key().clone());
                }
            }

            for room_id in requeue_rooms {
                if let Some((_, room)) = janitor_state.rooms.remove(&room_id) {
                    if let Some(a) = room.a {
                        janitor_state.send_requeue(&a.ip_hash, &a.tx);
                    }
                    if let Some(b) = room.b {
                        janitor_state.send_requeue(&b.ip_hash, &b.tx);
                    }
                }
            }

            // Escalate stranded local_queue waiters back to the Hub so they can pair across Workers
            let mut expired_local = Vec::new();
            {
                let mut q = janitor_state.local_queue.lock().await;
                while let Some(front) = q.front() {
                    if front.tx.is_closed() {
                        q.pop_front();
                    } else if front.enqueued_at.elapsed() >= LOCAL_QUEUE_TIMEOUT {
                        if let Some(w) = q.pop_front() {
                            expired_local.push(w);
                        }
                    } else {
                        break;
                    }
                }
            }
            for w in expired_local {
                janitor_state.send_requeue(&w.ip_hash, &w.tx);
            }

            for room_id in expired_grace {
                if let Some((_, room)) = janitor_state.rooms.remove(&room_id) {
                    if let Some(a) = room.a {
                        if a.disconnected_at.is_none() {
                            let _ = a.tx.try_send(Message::Text(MSG_PARTNER_LEFT.to_string()));
                        }
                    }
                    if let Some(b) = room.b {
                        if b.disconnected_at.is_none() {
                            let _ = b.tx.try_send(Message::Text(MSG_PARTNER_LEFT.to_string()));
                        }
                    }
                }
            }
        }
    });

    let app = Router::new()
        .route("/health", get(health_handler))
        .route("/", get(client_ws_handler))
        .route("/ws", get(client_ws_handler))
        .with_state(state);

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    println!("kotha worker listening on http://{addr}");
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("Failed to bind {addr}: {e}"))?;

    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await
    .map_err(|e| format!("Worker server error: {e}"))?;

    Ok(())
}

async fn health_handler() -> impl IntoResponse {
    (StatusCode::OK, "ok")
}

async fn client_ws_handler(
    ws: WebSocketUpgrade,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<Arc<WorkerState>>,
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

async fn handle_client_socket(socket: WebSocket, state: Arc<WorkerState>, ip_hash: String) {
    let my_id = state.next_peer_id();
    state.active_conns.fetch_add(1, Ordering::Relaxed);

    let (mut ws_tx, mut ws_rx) = socket.split();
    let (tx, mut rx) = mpsc::channel::<Message>(CHANNEL_BOUND);

    let writer = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            if ws_tx.send(msg).await.is_err() {
                break;
            }
        }
    });

    let mut current_room: Option<String> = None;
    let mut explicit_exit = false;
    let mut rate = ConnRateLimiter::default();

    loop {
        let next_frame = tokio::time::timeout(IDLE_TIMEOUT, ws_rx.next()).await;
        let Ok(Some(Ok(msg))) = next_frame else {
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

                // Optimization 2: Pre-parse fast routing for lightweight hot events (no serde_json)
                if raw.len() < 48 && raw.contains("\"t\":\"ping\"") {
                    let _ = tx.try_send(Message::Text(MSG_PONG.to_string()));
                    continue;
                }
                if raw.len() < 48 && raw.contains("\"t\":\"seen\"") {
                    if let Some(ref room_id) = current_room {
                        if let Some(partner) = state.partner_tx(room_id, my_id) {
                            let _ = partner.try_send(Message::Text(raw));
                        }
                    }
                    continue;
                }
                if raw.len() < 64 && raw.contains("\"t\":\"typing\"") {
                    if rate.allow_typing() {
                        if let Some(ref room_id) = current_room {
                            if let Some(partner) = state.partner_tx(room_id, my_id) {
                                let _ = partner.try_send(Message::Text(raw));
                            }
                        }
                    }
                    continue;
                }

                let Ok(parsed) = serde_json::from_str::<ClientToWorker>(&raw) else {
                    continue;
                };

                match parsed {
                    ClientToWorker::Enter { room, token } => {
                        if !verify_room_token(&state.config.hub_secret, &room, &ip_hash, &token) {
                            let _ = tx.try_send(Message::Text(MSG_ERR_INVALID_TOKEN.to_string()));
                            tokio::time::sleep(Duration::from_millis(80)).await;
                            break;
                        }

                        if let Some(prev) = current_room.take() {
                            state.leave_room(&prev, my_id);
                        }

                        let mut notify_pair: Option<(mpsc::Sender<Message>, String)> = None;
                        let mut room_full = false;
                        {
                            let mut entry = state.rooms.entry(room.clone()).or_insert_with(|| Room {
                                a: None,
                                b: None,
                                paired: false,
                                created_at: Instant::now(),
                            });
                            if entry.a.is_none() {
                                entry.a = Some(PeerSlot::new(my_id, ip_hash.clone(), tx.clone()));
                            } else if entry.b.is_none() {
                                entry.b = Some(PeerSlot::new(my_id, ip_hash.clone(), tx.clone()));
                                entry.paired = true;
                                if let Some(ref a) = entry.a {
                                    notify_pair = Some((a.tx.clone(), a.ip_hash.clone()));
                                }
                            } else {
                                room_full = true;
                            }
                        }

                        if room_full {
                            state.send_requeue(&ip_hash, &tx);
                            continue;
                        }

                        current_room = Some(room.clone());

                        if let Some((partner_tx, _partner_ip)) = notify_pair {
                            state.send_resume_token(&room, "a", &partner_tx);
                            state.send_resume_token(&room, "b", &tx);
                            let _ = partner_tx
                                .try_send(Message::Text(MSG_PARTNER_JOINED_INIT.to_string()));
                            let _ = tx
                                .try_send(Message::Text(MSG_PARTNER_JOINED_RESP.to_string()));
                        }
                    }

                    ClientToWorker::Resume { room, token } => {
                        let Some(slot) =
                            verify_resume_token(&state.config.hub_secret, &room, &token)
                        else {
                            let _ = tx.try_send(Message::Text(MSG_ERR_RESUME_FAILED.to_string()));
                            continue;
                        };

                        let mut resumed = false;
                        let mut partner_tx: Option<mpsc::Sender<Message>> = None;
                        if let Some(mut entry) = state.rooms.get_mut(&room) {
                            if slot == 'a' {
                                if let Some(ref mut a) = entry.a {
                                    // Always take over slot 'a' even if the old half-open Wi-Fi socket
                                    // hasn't timed out yet; replacing `a.id` prevents the old socket's
                                    // eventual close from disturbing this live resumed connection.
                                    a.id = my_id;
                                    a.tx = tx.clone();
                                    a.disconnected_at = None;
                                    resumed = true;
                                }
                                if resumed {
                                    if let Some(ref b) = entry.b {
                                        if b.disconnected_at.is_none() {
                                            partner_tx = Some(b.tx.clone());
                                        }
                                    }
                                }
                            } else if slot == 'b' {
                                if let Some(ref mut b) = entry.b {
                                    b.id = my_id;
                                    b.tx = tx.clone();
                                    b.disconnected_at = None;
                                    resumed = true;
                                }
                                if resumed {
                                    if let Some(ref a) = entry.a {
                                        if a.disconnected_at.is_none() {
                                            partner_tx = Some(a.tx.clone());
                                        }
                                    }
                                }
                            }
                        }

                        if resumed {
                            current_room = Some(room.clone());
                            let _ = tx.try_send(Message::Text(MSG_PARTNER_RECONNECTED.to_string()));
                            if let Some(ptx) = partner_tx {
                                let _ = ptx.try_send(Message::Text(MSG_PARTNER_RECONNECTED.to_string()));
                            }
                        } else {
                            let _ = tx.try_send(Message::Text(MSG_ERR_RESUME_FAILED.to_string()));
                        }
                    }

                    ClientToWorker::Msg { .. } | ClientToWorker::React { .. } => {
                        // Fail-closed: plaintext chat messages and reactions are disabled.
                        // Clients must encrypt all content inside `e2e_msg` using QTala AuthSession.
                        let _ = tx.try_send(Message::Text(MSG_ERR_PLAINTEXT_DISABLED.to_string()));
                    }

                    ClientToWorker::E2eHello { lvl, pk, id } => {
                        if !rate.allow_e2e_handshake() {
                            let _ = tx.try_send(Message::Text(MSG_ERR_E2E_RATE.to_string()));
                            continue;
                        }
                        if lvl != "balanced" {
                            let _ = tx.try_send(Message::Text(MSG_ERR_E2E_LEVEL.to_string()));
                            explicit_exit = true;
                            tokio::time::sleep(Duration::from_millis(80)).await;
                            break;
                        }
                        if pk.is_empty()
                            || pk.len() > MAX_E2E_PK_B64
                            || id.is_empty()
                            || id.len() > MAX_E2E_ID_B64
                        {
                            let _ = tx.try_send(Message::Text(MSG_ERR_E2E_SIZE.to_string()));
                            explicit_exit = true;
                            tokio::time::sleep(Duration::from_millis(80)).await;
                            break;
                        }
                        if let Some(ref room_id) = current_room {
                            if let Some(partner) = state.partner_tx(room_id, my_id) {
                                let _ = partner.try_send(Message::Text(raw));
                            }
                        }
                    }

                    ClientToWorker::E2eInit { data } => {
                        if !rate.allow_e2e_handshake() {
                            let _ = tx.try_send(Message::Text(MSG_ERR_E2E_RATE.to_string()));
                            continue;
                        }
                        if data.is_empty() || data.len() > MAX_E2E_INIT_B64 {
                            let _ = tx.try_send(Message::Text(MSG_ERR_E2E_SIZE.to_string()));
                            explicit_exit = true;
                            tokio::time::sleep(Duration::from_millis(80)).await;
                            break;
                        }
                        if let Some(ref room_id) = current_room {
                            if let Some(partner) = state.partner_tx(room_id, my_id) {
                                let _ = partner.try_send(Message::Text(raw));
                            }
                        }
                    }

                    ClientToWorker::E2eAccept { data } => {
                        if !rate.allow_e2e_handshake() {
                            let _ = tx.try_send(Message::Text(MSG_ERR_E2E_RATE.to_string()));
                            continue;
                        }
                        if data.is_empty() || data.len() > MAX_E2E_ACCEPT_B64 {
                            let _ = tx.try_send(Message::Text(MSG_ERR_E2E_SIZE.to_string()));
                            explicit_exit = true;
                            tokio::time::sleep(Duration::from_millis(80)).await;
                            break;
                        }
                        if let Some(ref room_id) = current_room {
                            if let Some(partner) = state.partner_tx(room_id, my_id) {
                                let _ = partner.try_send(Message::Text(raw));
                            }
                        }
                    }

                    ClientToWorker::E2eReauthOffer { data }
                    | ClientToWorker::E2eReauthResp { data } => {
                        if !rate.allow_e2e_reauth() {
                            let _ = tx.try_send(Message::Text(MSG_ERR_E2E_RATE.to_string()));
                            continue;
                        }
                        if data.is_empty() || data.len() > MAX_E2E_REAUTH_B64 {
                            let _ = tx.try_send(Message::Text(MSG_ERR_E2E_SIZE.to_string()));
                            explicit_exit = true;
                            tokio::time::sleep(Duration::from_millis(80)).await;
                            break;
                        }
                        if let Some(ref room_id) = current_room {
                            if let Some(partner) = state.partner_tx(room_id, my_id) {
                                let _ = partner.try_send(Message::Text(raw));
                            }
                        }
                    }

                    ClientToWorker::E2eMsg { id, ct } => {
                        if !rate.allow_msg() {
                            let _ = tx.try_send(Message::Text(MSG_ERR_RATE.to_string()));
                            continue;
                        }
                        if ct.is_empty() || ct.len() > MAX_E2E_CT_B64 {
                            let _ = tx.try_send(Message::Text(MSG_ERR_E2E_SIZE.to_string()));
                            continue;
                        }

                        // Fast zero-serde ACK so sender transitions Sending -> Sent immediately
                        if let Some(ack_json) = format_ack_json(&id) {
                            let _ = tx.try_send(Message::Text(ack_json));
                        }

                        // Zero-copy raw ciphertext relay — server never reads or logs message content
                        if let Some(ref room_id) = current_room {
                            if !state.is_duplicate_msg(room_id, my_id, &id) {
                                if let Some(partner) = state.partner_tx(room_id, my_id) {
                                    let _ = partner.try_send(Message::Text(raw));
                                }
                            }
                        }
                    }

                    ClientToWorker::E2eFail { reason } => {
                        // Fail-closed: any peer E2E auth/crypto failure destroys the room immediately.
                        let _ = reason.len() <= MAX_E2E_FAIL_REASON;
                        explicit_exit = true;
                        if let Some(prev) = current_room.take() {
                            state.leave_room(&prev, my_id);
                        }
                        break;
                    }

                    ClientToWorker::Typing { .. } | ClientToWorker::Seen | ClientToWorker::Ping => {
                        // Already handled by fast-path above
                    }

                    ClientToWorker::Next | ClientToWorker::Block => {
                        if !rate.allow_next() {
                            let _ = tx.try_send(Message::Text(MSG_ERR_NEXT_RATE.to_string()));
                            continue;
                        }
                        if let Some(prev) = current_room.take() {
                            state.leave_room(&prev, my_id);
                        }
                        if let Some(new_room) = state.try_pop_local_match(my_id, &ip_hash, &tx).await {
                            current_room = Some(new_room);
                        } else {
                            // No instant local partner — immediately requeue to Hub under zero extra lock churn.
                            state.send_requeue(&ip_hash, &tx);
                        }
                    }

                    ClientToWorker::Leave => {
                        explicit_exit = true;
                        if let Some(prev) = current_room.take() {
                            state.leave_room(&prev, my_id);
                        }
                        break;
                    }

                    ClientToWorker::Report => {
                        // Zero-log privacy: accept report without persisting content
                    }
                }
    }

    // Cleanup: explicit leave destroys room immediately; unexpected drop starts 12s grace window
    if let Some(room_id) = current_room {
        if explicit_exit {
            state.leave_room(&room_id, my_id);
        } else {
            state.mark_disconnected(&room_id, my_id);
        }
    }
    drop(tx);
    state.active_conns.fetch_sub(1, Ordering::Relaxed);
    state.conn_limiter.release(&ip_hash);
    writer.abort();
}

/// Persistent internal control socket from Worker -> Hub.
async fn hub_control_loop(
    state: Arc<WorkerState>,
    mut hub_events_rx: mpsc::Receiver<WorkerToHub>,
) {
    use tokio_tungstenite::tungstenite::Message as TMsg;
    let mut attempt: u32 = 0;

    loop {
        match tokio_tungstenite::connect_async(&state.config.hub_url).await {
            Ok((stream, _)) => {
                attempt = 0;
                let (mut ws_tx, mut ws_rx) = stream.split();

                let register = WorkerToHub::Register {
                    id: state.config.worker_id.clone(),
                    url: state.config.public_url.clone(),
                    capacity: state.config.capacity,
                    secret: state.config.hub_secret.clone(),
                };
                if let Ok(json) = serde_json::to_string(&register) {
                    if ws_tx.send(TMsg::Text(json)).await.is_err() {
                        continue;
                    }
                }

                let mut hb_interval = tokio::time::interval(Duration::from_secs(5));
                loop {
                    tokio::select! {
                        _ = hb_interval.tick() => {
                            let hb = WorkerToHub::Heartbeat {
                                load: state.active_conns.load(Ordering::Relaxed),
                            };
                            if let Ok(json) = serde_json::to_string(&hb) {
                                if ws_tx.send(TMsg::Text(json)).await.is_err() {
                                    break;
                                }
                            }
                        }
                        Some(evt) = hub_events_rx.recv() => {
                            if let Ok(json) = serde_json::to_string(&evt) {
                                if ws_tx.send(TMsg::Text(json)).await.is_err() {
                                    break;
                                }
                            }
                        }
                        incoming = ws_rx.next() => {
                            if incoming.is_none() {
                                break;
                            }
                        }
                    }
                }
            }
            Err(_) => {
                attempt = attempt.saturating_add(1).min(5);
            }
        }

        let base_ms = 1000u64.saturating_mul(1u64 << attempt).min(15_000);
        let jitter_ms = (rand::random::<u8>() as u64) * 2;
        tokio::time::sleep(Duration::from_millis(base_ms + jitter_ms)).await;
    }
}
