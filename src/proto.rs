use serde::{Deserialize, Serialize};

/// Hard protocol & safety constants tuned for 0.1 vCPU / 512 MB RAM nodes.
/// Sized to relay QTala v0.11.0 Balanced AuthSession handshakes (~9 KB base64)
/// while enforcing strict per-frame caps on every message type.
pub const MAX_WS_BYTES: usize = 16384;
pub const MAX_MSG_CHARS: usize = 500;
pub const CHANNEL_BOUND: usize = 16;

// Strict E2E frame size caps (base64 character lengths)
pub const MAX_E2E_PK_B64: usize = 2500;
pub const MAX_E2E_ID_B64: usize = 3800;
pub const MAX_E2E_INIT_B64: usize = 12288;
pub const MAX_E2E_ACCEPT_B64: usize = 9216;
pub const MAX_E2E_REAUTH_B64: usize = 12288;
pub const MAX_E2E_CT_B64: usize = 4096;
pub const MAX_E2E_FAIL_REASON: usize = 128;

// Pre-serialized static JSON payloads (zero heap/serde overhead on hot paths)
pub const MSG_PARTNER_JOINED_INIT: &str = r#"{"t":"partner_joined","role":"initiator"}"#;
pub const MSG_PARTNER_JOINED_RESP: &str = r#"{"t":"partner_joined","role":"responder"}"#;
pub const MSG_PARTNER_LEFT: &str = r#"{"t":"partner_left"}"#;
pub const MSG_PARTNER_RECONNECTING: &str = r#"{"t":"partner_reconnecting"}"#;
pub const MSG_PARTNER_RECONNECTED: &str = r#"{"t":"partner_reconnected"}"#;
pub const MSG_REQUEUE: &str = r#"{"t":"requeue"}"#;
pub const MSG_PONG: &str = r#"{"t":"pong"}"#;
pub const MSG_REGISTERED: &str = r#"{"t":"registered"}"#;
pub const MSG_ERR_INVALID_FMT: &str = r#"{"t":"error","msg":"Invalid message format."}"#;
pub const MSG_ERR_INVALID_TOKEN: &str = r#"{"t":"error","msg":"Invalid or expired match token."}"#;
pub const MSG_ERR_TURNSTILE: &str = r#"{"t":"error","msg":"Human verification failed. Please retry."}"#;
pub const MSG_ERR_RATE: &str = r#"{"t":"error","msg":"Slow down — max 5 messages per second."}"#;
pub const MSG_ERR_NEXT_RATE: &str = r#"{"t":"error","msg":"Please wait a moment before skipping again."}"#;
pub const MSG_ERR_RESUME_FAILED: &str = r#"{"t":"error","msg":"Chat session expired."}"#;
pub const MSG_ERR_UNAUTHORIZED: &str = r#"{"t":"error","msg":"unauthorized"}"#;
pub const MSG_ERR_PLAINTEXT_DISABLED: &str = r#"{"t":"error","msg":"Plaintext messages are disabled. Use E2E encryption."}"#;
pub const MSG_ERR_E2E_RATE: &str = r#"{"t":"error","msg":"Too many E2E handshake frames."}"#;
pub const MSG_ERR_E2E_SIZE: &str = r#"{"t":"error","msg":"E2E frame exceeded size limit."}"#;
pub const MSG_ERR_E2E_LEVEL: &str = r#"{"t":"error","msg":"Unsupported E2E level. Only balanced is allowed."}"#;

// Client -> Hub
#[derive(Debug, Deserialize)]
#[serde(tag = "t")]
pub enum ClientToHub {
    #[serde(rename = "join")]
    Join {
        #[serde(default)]
        turnstile: String,
        #[serde(default)]
        session: String,
        #[serde(default)]
        pass: String,
    },
}

// Hub -> Client
#[derive(Debug, Serialize)]
#[serde(tag = "t")]
pub enum HubToClient<'a> {
    #[serde(rename = "online")]
    Online { count: usize },
    #[serde(rename = "session")]
    Session { token: &'a str, expires_at: u64 },
    #[serde(rename = "match")]
    Match {
        worker: &'a str,
        room: &'a str,
        token: &'a str,
        pass: &'a str,
    },
    #[serde(rename = "ban")]
    Ban { until: u64, reason: &'a str },
}

// Client -> Worker
// Fields validated during deserialization before zero-copy raw Message::Text forwarding.
#[derive(Debug, Deserialize)]
#[serde(tag = "t")]
#[allow(dead_code)]
pub enum ClientToWorker {
    #[serde(rename = "enter")]
    Enter { room: String, token: String },
    #[serde(rename = "resume")]
    Resume { room: String, token: String },
    #[serde(rename = "msg")]
    Msg {
        #[serde(default)]
        id: String,
        text: String,
        #[serde(rename = "replyTo", default)]
        reply_to: Option<String>,
    },
    #[serde(rename = "react")]
    React {
        #[serde(rename = "msgId")]
        msg_id: String,
        emoji: String,
    },
    #[serde(rename = "e2e_hello")]
    E2eHello {
        lvl: String,
        pk: String,
        id: String,
    },
    #[serde(rename = "e2e_init")]
    E2eInit {
        data: String,
    },
    #[serde(rename = "e2e_accept")]
    E2eAccept {
        data: String,
    },
    #[serde(rename = "e2e_msg")]
    E2eMsg {
        #[serde(default)]
        id: String,
        ct: String,
    },
    #[serde(rename = "e2e_reauth_offer")]
    E2eReauthOffer {
        data: String,
    },
    #[serde(rename = "e2e_reauth_resp")]
    E2eReauthResp {
        data: String,
    },
    #[serde(rename = "e2e_fail")]
    E2eFail {
        #[serde(default)]
        reason: String,
    },
    #[serde(rename = "typing")]
    Typing { active: bool },
    #[serde(rename = "seen")]
    Seen,
    #[serde(rename = "ping")]
    Ping,
    #[serde(rename = "next")]
    Next,
    #[serde(rename = "leave")]
    Leave,
    #[serde(rename = "report")]
    Report,
    #[serde(rename = "block")]
    Block,
}

// Worker -> Client (dynamic payloads only; static events use MSG_* constants above)
#[derive(Debug, Serialize)]
#[serde(tag = "t")]
pub enum WorkerToClient<'a> {
    #[serde(rename = "ack")]
    Ack { id: &'a str },
    #[serde(rename = "resume_token")]
    ResumeToken { room: &'a str, token: &'a str },
    #[serde(rename = "requeue")]
    Requeue { pass: &'a str },
    #[serde(rename = "ban")]
    Ban { until: u64, reason: &'a str },
    #[serde(rename = "error")]
    Error { msg: &'a str },
}

// Worker -> Hub (Internal Control Socket)
#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "t")]
pub enum WorkerToHub {
    #[serde(rename = "register")]
    Register {
        id: String,
        url: String,
        capacity: usize,
        secret: String,
    },
    #[serde(rename = "hb")]
    Heartbeat { load: usize },
    #[serde(rename = "ban_ip")]
    BanIp {
        ip_hash: String,
        until: u64,
        reason: String,
    },
}
