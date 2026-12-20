use std::env;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Hub,
    Worker,
}

#[derive(Debug, Clone)]
pub struct Config {
    pub mode: Mode,
    pub port: u16,
    pub hub_secret: String,
    pub allowed_origins: Vec<String>,
    pub ip_hash_salt: String,

    // Hub-only
    pub turnstile_secret: String,
    pub turnstile_bypass: bool,
    pub wake_urls: Vec<String>,
    pub ban_duration_secs: u64,
    pub min_awake_workers: usize,
    pub keep_alive_interval_secs: u64,
    pub scale_up_threshold: u8,
    pub scale_down_threshold: u8,
    pub scale_down_cooldown_secs: u64,
    pub wake_cooldown_secs: u64,
    pub session_token_ttl_secs: u64,

    // Worker-only
    pub worker_id: String,
    pub hub_url: String,
    pub public_url: String,
    pub capacity: usize,
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let mode_raw = env::var("MODE").unwrap_or_else(|_| "hub".to_string());
        let mode = match mode_raw.trim().to_ascii_lowercase().as_str() {
            "hub" => Mode::Hub,
            "worker" => Mode::Worker,
            other => return Err(format!("Invalid MODE '{other}': expected 'hub' or 'worker'")),
        };

        let port: u16 = env::var("PORT")
            .unwrap_or_else(|_| "8080".to_string())
            .trim()
            .parse()
            .map_err(|_| "PORT must be a valid u16".to_string())?;

        let hub_secret = env::var("HUB_SECRET")
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        if hub_secret.len() < 16 {
            return Err("HUB_SECRET must be set and at least 16 characters long".to_string());
        }

        let allowed_origins = parse_csv(&env::var("ALLOWED_ORIGIN").unwrap_or_default())
            .into_iter()
            .map(|o| o.trim_end_matches('/').to_string())
            .collect::<Vec<_>>();
        if allowed_origins.is_empty() {
            return Err("ALLOWED_ORIGIN must list at least one allowed origin".to_string());
        }

        let ip_hash_salt = env::var("IP_HASH_SALT")
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        if ip_hash_salt.len() < 8 {
            return Err("IP_HASH_SALT must be set and at least 8 characters long".to_string());
        }

        let turnstile_bypass = parse_bool(&env::var("TURNSTILE_BYPASS").unwrap_or_default());
        let turnstile_secret = env::var("TURNSTILE_SECRET")
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        if mode == Mode::Hub && !turnstile_bypass && turnstile_secret.is_empty() {
            return Err(
                "TURNSTILE_SECRET is required in hub mode when TURNSTILE_BYPASS=false".to_string(),
            );
        }

        let wake_urls = parse_csv(&env::var("WAKE_URLS").unwrap_or_default());
        let ban_duration_secs: u64 = env::var("BAN_DURATION_SECS")
            .unwrap_or_else(|_| "3600".to_string())
            .trim()
            .parse()
            .map_err(|_| "BAN_DURATION_SECS must be a positive integer".to_string())?;
        let min_awake_workers: usize = env::var("MIN_AWAKE_WORKERS")
            .unwrap_or_else(|_| "2".to_string())
            .trim()
            .parse()
            .map_err(|_| "MIN_AWAKE_WORKERS must be a non-negative integer".to_string())?;
        let keep_alive_interval_secs: u64 = env::var("KEEP_ALIVE_INTERVAL_SECS")
            .unwrap_or_else(|_| "300".to_string())
            .trim()
            .parse()
            .map_err(|_| "KEEP_ALIVE_INTERVAL_SECS must be a positive integer".to_string())?;
        let scale_up_threshold: u8 = env::var("SCALE_UP_THRESHOLD")
            .unwrap_or_else(|_| "75".to_string())
            .trim()
            .parse::<u8>()
            .map_err(|_| "SCALE_UP_THRESHOLD must be an integer between 1 and 100".to_string())?
            .clamp(1, 100);
        let scale_down_threshold: u8 = env::var("SCALE_DOWN_THRESHOLD")
            .unwrap_or_else(|_| "35".to_string())
            .trim()
            .parse::<u8>()
            .map_err(|_| "SCALE_DOWN_THRESHOLD must be an integer between 0 and 100".to_string())?
            .clamp(0, 100);
        let scale_down_cooldown_secs: u64 = env::var("SCALE_DOWN_COOLDOWN_SECS")
            .unwrap_or_else(|_| "600".to_string())
            .trim()
            .parse()
            .map_err(|_| "SCALE_DOWN_COOLDOWN_SECS must be a non-negative integer".to_string())?;
        let wake_cooldown_secs: u64 = env::var("WAKE_COOLDOWN_SECS")
            .unwrap_or_else(|_| "45".to_string())
            .trim()
            .parse()
            .map_err(|_| "WAKE_COOLDOWN_SECS must be a non-negative integer".to_string())?;
        let session_token_ttl_secs: u64 = env::var("SESSION_TOKEN_TTL_SECS")
            .unwrap_or_else(|_| "43200".to_string())
            .trim()
            .parse()
            .map_err(|_| "SESSION_TOKEN_TTL_SECS must be a positive integer".to_string())?;

        let worker_id = env::var("WORKER_ID")
            .unwrap_or_else(|_| "worker-1".to_string())
            .trim()
            .to_string();
        let hub_url = env::var("HUB_URL")
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        let public_url = env::var("PUBLIC_URL")
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        let capacity: usize = env::var("CAPACITY")
            .unwrap_or_else(|_| "3000".to_string())
            .trim()
            .parse()
            .map_err(|_| "CAPACITY must be a valid integer".to_string())?;

        if mode == Mode::Worker {
            if hub_url.is_empty() {
                return Err("HUB_URL is required in worker mode".to_string());
            }
            if public_url.is_empty() {
                return Err("PUBLIC_URL is required in worker mode".to_string());
            }
            if capacity == 0 {
                return Err("CAPACITY must be greater than 0".to_string());
            }
        }

        Ok(Self {
            mode,
            port,
            hub_secret,
            allowed_origins,
            ip_hash_salt,
            turnstile_secret,
            turnstile_bypass,
            wake_urls,
            ban_duration_secs,
            min_awake_workers,
            keep_alive_interval_secs,
            scale_up_threshold,
            scale_down_threshold,
            scale_down_cooldown_secs,
            wake_cooldown_secs,
            session_token_ttl_secs,
            worker_id,
            hub_url,
            public_url,
            capacity,
        })
    }

    pub fn is_origin_allowed(&self, origin: &str) -> bool {
        let normalized = origin.trim().trim_end_matches('/');
        if normalized.is_empty() {
            return false;
        }
        self.allowed_origins
            .iter()
            .any(|allowed| allowed.eq_ignore_ascii_case(normalized))
    }
}

fn parse_csv(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn parse_bool(raw: &str) -> bool {
    matches!(
        raw.trim().to_ascii_lowercase().as_str(),
        "true" | "1" | "yes" | "on"
    )
}
