use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::time::{SystemTime, UNIX_EPOCH};

type HmacSha256 = Hmac<Sha256>;

/// Room tokens expire after 20 seconds to prevent replay.
pub const TOKEN_TTL_SECS: u64 = 20;
/// Resume tokens stay valid for 1 hour so long chats survive mobile screen locks.
pub const RESUME_TOKEN_TTL_SECS: u64 = 3600;
/// Queue pass tokens allow a verified user to requeue without re-solving Turnstile.
pub const QUEUE_PASS_TTL_SECS: u64 = 1800;

/// Sign a long-lived Turnstile-verified session token (`<expiry_unix>.<hex_hmac>`).
/// Bound to `HUB_SECRET` + expiry (not raw IP) so IPv4/IPv6 & mobile CGNAT switches
/// never trigger surprise mid-chat Human Verification prompts.
pub fn sign_session_token(secret: &str, _ip_hash: &str, ttl_secs: u64) -> (String, u64) {
    let expiry_secs = now_unix_secs().saturating_add(ttl_secs.max(60));
    let payload = format!("tsess:{expiry_secs}");
    let mut mac =
        HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key length");
    mac.update(payload.as_bytes());
    let token = format!("{expiry_secs}.{}", hex::encode(mac.finalize().into_bytes()));
    (token, expiry_secs.saturating_mul(1000))
}

/// Constant-time verification of a Turnstile-verified session token.
pub fn verify_session_token(secret: &str, _ip_hash: &str, token: &str) -> bool {
    let Some((expiry_str, sig_hex)) = token.split_once('.') else {
        return false;
    };
    let Ok(expiry) = expiry_str.parse::<u64>() else {
        return false;
    };
    if now_unix_secs() > expiry {
        return false;
    }
    let Ok(sig_bytes) = hex::decode(sig_hex) else {
        return false;
    };
    let payload = format!("tsess:{expiry}");
    let Ok(mut mac) = HmacSha256::new_from_slice(secret.as_bytes()) else {
        return false;
    };
    mac.update(payload.as_bytes());
    mac.verify_slice(&sig_bytes).is_ok()
}

pub fn sign_queue_pass(secret: &str, _ip_hash: &str) -> String {
    let expiry = now_unix_secs() + QUEUE_PASS_TTL_SECS;
    let payload = format!("qpass:{expiry}");
    let mut mac =
        HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key length");
    mac.update(payload.as_bytes());
    format!("{expiry}.{}", hex::encode(mac.finalize().into_bytes()))
}

pub fn verify_queue_pass(secret: &str, _ip_hash: &str, token: &str) -> bool {
    let Some((expiry_str, sig_hex)) = token.split_once('.') else {
        return false;
    };
    let Ok(expiry) = expiry_str.parse::<u64>() else {
        return false;
    };
    if now_unix_secs() > expiry {
        return false;
    }
    let Ok(sig_bytes) = hex::decode(sig_hex) else {
        return false;
    };
    let payload = format!("qpass:{expiry}");
    let Ok(mut mac) = HmacSha256::new_from_slice(secret.as_bytes()) else {
        return false;
    };
    mac.update(payload.as_bytes());
    mac.verify_slice(&sig_bytes).is_ok()
}

/// Sign a slot-bound resume token: `<slot>.<expiry_unix>.<hex_hmac>` (`slot` is `'a'` or `'b'`).
/// Bound to room + slot + expiry (NOT raw IP) so Wi-Fi/4G/IPv4/IPv6 switches and half-open
/// sockets always reattach cleanly to the exact same peer slot.
pub fn sign_resume_token(secret: &str, room_id: &str, slot: &str) -> String {
    let expiry = now_unix_secs() + RESUME_TOKEN_TTL_SECS;
    let payload = format!("resume:{room_id}:{slot}:{expiry}");
    let mut mac =
        HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key length");
    mac.update(payload.as_bytes());
    format!("{slot}.{expiry}.{}", hex::encode(mac.finalize().into_bytes()))
}

/// Returns `Some('a')` or `Some('b')` when the slot-bound resume token is valid and unexpired.
pub fn verify_resume_token(secret: &str, room_id: &str, token: &str) -> Option<char> {
    let mut parts = token.splitn(3, '.');
    let slot_str = parts.next()?;
    let expiry_str = parts.next()?;
    let sig_hex = parts.next()?;
    let slot_ch = match slot_str {
        "a" => 'a',
        "b" => 'b',
        _ => return None,
    };
    let expiry = expiry_str.parse::<u64>().ok()?;
    if now_unix_secs() > expiry {
        return None;
    }
    let sig_bytes = hex::decode(sig_hex).ok()?;
    let payload = format!("resume:{room_id}:{slot_str}:{expiry}");
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).ok()?;
    mac.update(payload.as_bytes());
    mac.verify_slice(&sig_bytes).ok()?;
    Some(slot_ch)
}

pub fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn now_unix_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Format: `<expiry_unix>.<hex_hmac>`
/// HMAC-SHA256(secret, "room:<room_id>:<expiry>") — short 20s TTL, immune to IPv4/IPv6 switching.
pub fn sign_room_token(secret: &str, room_id: &str, _ip_hash: &str) -> String {
    let expiry = now_unix_secs() + TOKEN_TTL_SECS;
    let payload = format!("room:{room_id}:{expiry}");
    let mut mac =
        HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key length");
    mac.update(payload.as_bytes());
    let sig = hex::encode(mac.finalize().into_bytes());
    format!("{expiry}.{sig}")
}

/// Constant-time verification of HMAC room token.
pub fn verify_room_token(secret: &str, room_id: &str, _ip_hash: &str, token: &str) -> bool {
    let Some((expiry_str, sig_hex)) = token.split_once('.') else {
        return false;
    };
    let Ok(expiry) = expiry_str.parse::<u64>() else {
        return false;
    };
    if now_unix_secs() > expiry {
        return false;
    }
    let Ok(sig_bytes) = hex::decode(sig_hex) else {
        return false;
    };

    let payload = format!("room:{room_id}:{expiry}");
    let Ok(mut mac) = HmacSha256::new_from_slice(secret.as_bytes()) else {
        return false;
    };
    mac.update(payload.as_bytes());
    mac.verify_slice(&sig_bytes).is_ok()
}

/// Constant-time comparison for shared worker secret during Hub registration.
pub fn verify_secret(expected: &str, provided: &str) -> bool {
    let Ok(mut mac) = HmacSha256::new_from_slice(expected.as_bytes()) else {
        return false;
    };
    mac.update(b"kotha-worker-auth");
    let expected_tag = mac.finalize().into_bytes();

    let Ok(mut mac2) = HmacSha256::new_from_slice(provided.as_bytes()) else {
        return false;
    };
    mac2.update(b"kotha-worker-auth");
    mac2.verify_slice(&expected_tag).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sign_and_verify_valid_token() {
        let token = sign_room_token("super-secret-key-1234", "room_abc", "hash_xyz");
        assert!(verify_room_token("super-secret-key-1234", "room_abc", "hash_xyz", &token));
    }

    #[test]
    fn reject_wrong_ip_or_room_or_secret() {
        let token = sign_room_token("super-secret-key-1234", "room_abc", "hash_xyz");
        assert!(verify_room_token("super-secret-key-1234", "room_abc", "other_hash", &token));
        assert!(!verify_room_token("super-secret-key-1234", "other_room", "hash_xyz", &token));
        assert!(!verify_room_token("wrong-secret-key-1234", "room_abc", "hash_xyz", &token));
    }

    #[test]
    fn reject_expired_token() {
        let expiry = now_unix_secs().saturating_sub(5);
        let payload = format!("room:room_abc:{expiry}");
        let mut mac = HmacSha256::new_from_slice(b"super-secret-key-1234").unwrap();
        mac.update(payload.as_bytes());
        let token = format!("{expiry}.{}", hex::encode(mac.finalize().into_bytes()));
        assert!(!verify_room_token("super-secret-key-1234", "room_abc", "hash_xyz", &token));
    }

    #[test]
    fn constant_time_secret_check() {
        assert!(verify_secret("secret-value-12345", "secret-value-12345"));
        assert!(!verify_secret("secret-value-12345", "secret-value-12346"));
    }

    #[test]
    fn sign_and_verify_queue_pass() {
        let pass = sign_queue_pass("super-secret-key-1234", "hash_xyz");
        assert!(verify_queue_pass("super-secret-key-1234", "hash_xyz", &pass));
        assert!(verify_queue_pass("super-secret-key-1234", "other_hash", &pass));
        assert!(!verify_queue_pass("wrong-secret-key-1234", "hash_xyz", &pass));
    }

    #[test]
    fn sign_and_verify_session_token() {
        let (tok, exp_ms) = sign_session_token("super-secret-key-1234", "hash_xyz", 43200);
        assert!(exp_ms > now_unix_millis());
        assert!(verify_session_token("super-secret-key-1234", "hash_xyz", &tok));
        assert!(verify_session_token("super-secret-key-1234", "other_hash", &tok));
        assert!(!verify_session_token("wrong-secret-key-1234", "hash_xyz", &tok));
    }
}
