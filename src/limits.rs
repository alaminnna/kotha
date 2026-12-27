use axum::http::HeaderMap;
use dashmap::DashMap;
use once_cell::sync::Lazy;
use regex::Regex;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::collections::VecDeque;
use std::net::SocketAddr;
use std::time::{Duration, Instant};

pub const MAX_CONNS_PER_IP: usize = 12;
pub const MAX_MSGS_PER_SECOND: usize = 5;
pub const TYPING_MIN_INTERVAL: Duration = Duration::from_secs(2);
pub const MAX_NEXT_PER_10S: usize = 2;
pub const MAX_E2E_HANDSHAKE_PER_30S: usize = 6;
pub const MAX_E2E_REAUTH_PER_30S: usize = 4;
pub const MAX_STRIKES_BEFORE_BAN: u8 = 3;

/// Editable profanity, slur & social solicitation list (English + transliterated Bengali).
const BLOCKED_TERMS: &[&str] = &[
    "idiot",
    "bastard",
    "bitch",
    "fuck",
    "shit",
    "asshole",
    "nude",
    "nudes",
    "sex",
    "porn",
    "scam",
    "crypto",
    "whatsapp",
    "telegram",
    "snapchat",
    "instagram",
    "insta",
    "facebook",
    "fb.com",
    "imo",
    "magi",
    "bokachoda",
    "khanki",
    "harami",
    "bal",
    "choda",
];

static URL_REGEX: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)(?:https?://|www\.)\S+|\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com|net|org|io|me|co|xyz|info|biz|tv|gg|bd|app|dev|link|ly|t\.me)(?:/\S*)?\b")
        .expect("valid URL regex")
});

static PHONE_REGEX: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?:\+?880|01[3-9]|\+?\d{1,3}[\s.-]?)?(?:\d[\s().-]*){8,14}")
        .expect("valid phone regex")
});

/// Extract client IP from proxy headers (`CF-Connecting-IP`, `X-Forwarded-For`, `X-Real-IP`),
/// falling back to peer socket IP. Immediately hashes with server salt so raw IPs are never stored or logged.
pub fn extract_ip_hash(headers: &HeaderMap, peer: SocketAddr, salt: &str) -> String {
    let raw_ip = headers
        .get("cf-connecting-ip")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            headers
                .get("x-forwarded-for")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.split(',').next())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            headers
                .get("x-real-ip")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .map(str::to_string)
        .unwrap_or_else(|| peer.ip().to_string());

    hash_ip(&raw_ip, salt)
}

pub fn hash_ip(ip: &str, salt: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(ip.as_bytes());
    hasher.update(b":");
    hasher.update(salt.as_bytes());
    hex::encode(hasher.finalize())
}

/// Extract Origin header for CSWSH protection.
pub fn extract_origin(headers: &HeaderMap) -> &str {
    headers
        .get("origin")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FilterVerdict {
    Allow,
    Strike(&'static str),
}

/// Zero-allocation fast path when text is already clean lowercase ASCII with no leetspeak chars.
fn normalize_leetspeak(input: &str) -> Cow<'_, str> {
    let needs_norm = input.bytes().any(|b| {
        b.is_ascii_uppercase() || matches!(b, b'@' | b'!' | b'1' | b'3' | b'0' | b'$' | b'5')
    });
    if !needs_norm {
        return Cow::Borrowed(input);
    }
    let normalized: String = input
        .chars()
        .map(|c| match c.to_ascii_lowercase() {
            '@' => 'a',
            '!' | '1' => 'i',
            '3' => 'e',
            '0' => 'o',
            '$' | '5' => 's',
            other => other,
        })
        .collect();
    Cow::Owned(normalized)
}

pub fn check_content(text: &str) -> FilterVerdict {
    // Fast-path 1: skip URL_REGEX unless text contains '.', '/', or ':'
    if text.bytes().any(|b| matches!(b, b'.' | b'/' | b':')) && URL_REGEX.is_match(text) {
        return FilterVerdict::Strike("Sharing links or websites is not allowed.");
    }

    // Fast-path 2: skip PHONE_REGEX unless text contains at least 8 ASCII digits
    let digit_count = text.bytes().filter(|b| b.is_ascii_digit()).count();
    if digit_count >= 8 {
        if let Some(m) = PHONE_REGEX.find(text) {
            let digits = m.as_str().bytes().filter(|b| b.is_ascii_digit()).count();
            if digits >= 8 {
                return FilterVerdict::Strike("Sharing phone numbers is not allowed.");
            }
        }
    }

    // Fast-path 3: zero-allocation leetspeak check when already clean lowercase
    let normalized = normalize_leetspeak(text);
    for word in normalized.split(|c: char| !c.is_alphanumeric() && c != '.') {
        let clean = word.trim_matches('.');
        if clean.is_empty() {
            continue;
        }
        if BLOCKED_TERMS.iter().any(|&t| t == clean) {
            return FilterVerdict::Strike("Message triggered the safety filter.");
        }
    }

    FilterVerdict::Allow
}

/// Lock-free connection counter per IP hash.
#[derive(Default)]
pub struct ConnLimiter {
    counts: DashMap<String, usize>,
}

impl ConnLimiter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn try_acquire(&self, ip_hash: &str) -> bool {
        let mut entry = self.counts.entry(ip_hash.to_string()).or_insert(0);
        if *entry >= MAX_CONNS_PER_IP {
            return false;
        }
        *entry += 1;
        true
    }

    pub fn release(&self, ip_hash: &str) {
        let should_remove = {
            if let Some(mut entry) = self.counts.get_mut(ip_hash) {
                if *entry > 1 {
                    *entry -= 1;
                    false
                } else {
                    true
                }
            } else {
                false
            }
        };
        if should_remove {
            self.counts.remove(ip_hash);
        }
    }
}

/// Per-connection sliding-window rate limiter (tiny memory footprint).
#[derive(Default)]
pub struct ConnRateLimiter {
    msg_times: VecDeque<Instant>,
    next_times: VecDeque<Instant>,
    e2e_hs_times: VecDeque<Instant>,
    e2e_reauth_times: VecDeque<Instant>,
    last_typing: Option<Instant>,
    pub strikes: u8,
}

impl ConnRateLimiter {
    pub fn allow_msg(&mut self) -> bool {
        let now = Instant::now();
        while let Some(&front) = self.msg_times.front() {
            if now.duration_since(front) >= Duration::from_secs(1) {
                self.msg_times.pop_front();
            } else {
                break;
            }
        }
        if self.msg_times.len() >= MAX_MSGS_PER_SECOND {
            return false;
        }
        self.msg_times.push_back(now);
        true
    }

    pub fn allow_typing(&mut self) -> bool {
        let now = Instant::now();
        if let Some(prev) = self.last_typing {
            if now.duration_since(prev) < TYPING_MIN_INTERVAL {
                return false;
            }
        }
        self.last_typing = Some(now);
        true
    }

    pub fn allow_next(&mut self) -> bool {
        let now = Instant::now();
        while let Some(&front) = self.next_times.front() {
            if now.duration_since(front) >= Duration::from_secs(10) {
                self.next_times.pop_front();
            } else {
                break;
            }
        }
        if self.next_times.len() >= MAX_NEXT_PER_10S {
            return false;
        }
        self.next_times.push_back(now);
        true
    }

    pub fn allow_e2e_handshake(&mut self) -> bool {
        let now = Instant::now();
        while let Some(&front) = self.e2e_hs_times.front() {
            if now.duration_since(front) >= Duration::from_secs(30) {
                self.e2e_hs_times.pop_front();
            } else {
                break;
            }
        }
        if self.e2e_hs_times.len() >= MAX_E2E_HANDSHAKE_PER_30S {
            return false;
        }
        self.e2e_hs_times.push_back(now);
        true
    }

    pub fn allow_e2e_reauth(&mut self) -> bool {
        let now = Instant::now();
        while let Some(&front) = self.e2e_reauth_times.front() {
            if now.duration_since(front) >= Duration::from_secs(30) {
                self.e2e_reauth_times.pop_front();
            } else {
                break;
            }
        }
        if self.e2e_reauth_times.len() >= MAX_E2E_REAUTH_PER_30S {
            return false;
        }
        self.e2e_reauth_times.push_back(now);
        true
    }

    /// Increments strike count and returns true if the user reached the ban threshold.
    pub fn add_strike(&mut self) -> bool {
        self.strikes = self.strikes.saturating_add(1);
        self.strikes >= MAX_STRIKES_BEFORE_BAN
    }
}

#[derive(Deserialize)]
struct TurnstileResp {
    success: bool,
}

/// Non-blocking Cloudflare Turnstile verification.
pub async fn verify_turnstile(
    client: &reqwest::Client,
    secret: &str,
    token: &str,
    bypass: bool,
) -> bool {
    if bypass {
        return true;
    }
    if token.trim().is_empty() {
        return false;
    }

    let form = [("secret", secret), ("response", token.trim())];
    let resp = client
        .post("https://challenges.cloudflare.com/turnstile/v0/siteverify")
        .form(&form)
        .timeout(Duration::from_secs(5))
        .send()
        .await;

    match resp {
        Ok(r) => r
            .json::<TurnstileResp>()
            .await
            .map(|body| body.success)
            .unwrap_or(false),
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_filter_blocks_links_phones_and_slurs() {
        assert_eq!(check_content("Hey how are you?"), FilterVerdict::Allow);
        assert!(matches!(
            check_content("check https://evil.com now"),
            FilterVerdict::Strike(_)
        ));
        assert!(matches!(
            check_content("join t.me/spam"),
            FilterVerdict::Strike(_)
        ));
        assert!(matches!(
            check_content("call me 01712345678"),
            FilterVerdict::Strike(_)
        ));
        assert!(matches!(
            check_content("dm me on whatsapp"),
            FilterVerdict::Strike(_)
        ));
        assert!(matches!(
            check_content("you are an !di0t"),
            FilterVerdict::Strike(_)
        ));
    }

    #[test]
    fn rate_limiter_enforces_limits() {
        let mut rl = ConnRateLimiter::default();
        for _ in 0..MAX_MSGS_PER_SECOND {
            assert!(rl.allow_msg());
        }
        assert!(!rl.allow_msg());

        assert!(rl.allow_typing());
        assert!(!rl.allow_typing());

        assert!(rl.allow_next());
        assert!(rl.allow_next());
        assert!(!rl.allow_next());
    }

    #[test]
    fn extract_ip_hash_prefers_proxy_headers() {
        let peer: SocketAddr = "127.0.0.1:12345".parse().unwrap();
        let salt = "test-salt";

        let mut h = HeaderMap::new();
        h.insert("x-forwarded-for", "203.0.113.9, 10.0.0.1".parse().unwrap());
        assert_eq!(extract_ip_hash(&h, peer, salt), hash_ip("203.0.113.9", salt));

        h.insert("cf-connecting-ip", "198.51.100.7".parse().unwrap());
        assert_eq!(extract_ip_hash(&h, peer, salt), hash_ip("198.51.100.7", salt));
    }
}
