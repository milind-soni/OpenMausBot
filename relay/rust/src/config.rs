use crate::token::parse_token_keys;
use ed25519_dalek::VerifyingKey;
use std::collections::{HashMap, HashSet};
use url::Url;

const MIB: usize = 1024 * 1024;
const MIN_METRICS_TOKEN: usize = 32;
const MAX_PHONE_ORIGINS: usize = 8;
const PHONE_ORIGINS_RULE: &str =
    "RELAY_PHONE_ORIGINS must list exact https:// origins, comma-separated, at most 8";

#[derive(Debug, Clone)]
pub struct Limits {
    pub auth_deadline_ms: u64,
    pub auth_message_bytes: usize,
    pub max_payload_bytes: usize,
    pub admit_deadline_ms: u64,
    pub admission_max: usize,
    pub open_deadline_ms: u64,
    pub control_burst: f64,
    pub control_per_second: f64,
    pub ping_interval_ms: u64,
    pub pong_timeout_ms: u64,
    pub ip_new_per_minute: f64,
    pub ip_open_max: usize,
    pub host_sessions_max: usize,
    pub sockets_max: usize,
    pub full_retry_ms: u64,
    pub high_water_bytes: usize,
    pub low_water_bytes: usize,
    pub wedge_ms: u64,
    pub heavy_window_ms: u64,
    pub heavy_bits_per_second: f64,
    pub throttle_bits_per_second: f64,
    pub host_bytes_per_day: u64,
    pub restart_reconnect_in_ms: u64,
    pub restart_try_for_ms: u64,
    pub restart_phone_retry_ms: u64,
    pub shutdown_ms: u64,
    pub close_grace_ms: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            auth_deadline_ms: 5_000,
            auth_message_bytes: 4 * 1024,
            max_payload_bytes: 70_000,
            admit_deadline_ms: 5_000,
            admission_max: 32,
            open_deadline_ms: 10_000,
            control_burst: 20.0,
            control_per_second: 2.0,
            ping_interval_ms: 20_000,
            pong_timeout_ms: 10_000,
            ip_new_per_minute: 60.0,
            ip_open_max: 256,
            host_sessions_max: 16,
            sockets_max: 30_000,
            full_retry_ms: 5_000,
            high_water_bytes: MIB,
            low_water_bytes: 256 * 1024,
            wedge_ms: 60_000,
            heavy_window_ms: 30 * 60_000,
            heavy_bits_per_second: 50e6,
            throttle_bits_per_second: 20e6,
            host_bytes_per_day: 50_000_000_000,
            restart_reconnect_in_ms: 0,
            restart_try_for_ms: 15_000,
            restart_phone_retry_ms: 1_000,
            shutdown_ms: 5_000,
            close_grace_ms: 2_000,
        }
    }
}

#[derive(Debug, Clone)]
pub struct RelayConfig {
    pub node: String,
    pub host: String,
    pub port: u16,
    pub token_keys: HashMap<String, VerifyingKey>,
    pub metrics_token: Option<String>,
    pub phone_origins: HashSet<String>,
    pub limits: Limits,
}

fn is_valid_node(node: &str) -> bool {
    let Some(rest) = node.strip_prefix("relay") else {
        return false;
    };
    let bytes = rest.as_bytes();
    match bytes.len() {
        1 => (b'1'..=b'9').contains(&bytes[0]),
        2 => (b'1'..=b'9').contains(&bytes[0]) && bytes[1].is_ascii_digit(),
        _ => false,
    }
}

/// Matches `^([a-z0-9-]+(\.[a-z0-9-]+)*\.?|\[[0-9a-f:]+\])$`
fn is_valid_hostname(host: &str) -> bool {
    if host.starts_with('[') && host.ends_with(']') {
        let inner = &host[1..host.len() - 1];
        return !inner.is_empty()
            && inner
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b':'));
    }
    let trimmed = host.strip_suffix('.').unwrap_or(host);
    if trimmed.is_empty() {
        return false;
    }
    trimmed.split('.').all(|label| {
        !label.is_empty()
            && label
                .bytes()
                .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-'))
    })
}

/// Exactly what a browser sends as Origin: `https://host[:port]`, lower case, no default port, path or credentials.
pub fn is_exact_https_origin(value: &str) -> bool {
    let Ok(url) = Url::parse(value) else {
        return false;
    };
    if url.scheme() != "https" {
        return false;
    }
    if url.origin().ascii_serialization() != value {
        return false;
    }
    let Some(host_str) = url.host_str() else {
        return false;
    };
    is_valid_hostname(host_str)
}

pub fn parse_phone_origins(value: Option<&str>) -> Result<HashSet<String>, String> {
    let raw = value.unwrap_or("");
    let origins: Vec<String> = raw
        .split(',')
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .collect();
    if origins.len() > MAX_PHONE_ORIGINS || !origins.iter().all(|o| is_exact_https_origin(o)) {
        return Err(PHONE_ORIGINS_RULE.to_owned());
    }
    Ok(origins.into_iter().collect())
}

pub fn load_config<F>(get_env: F) -> Result<RelayConfig, String>
where
    F: Fn(&str) -> Option<String>,
{
    let node = get_env("RELAY_NODE").unwrap_or_default();
    if !is_valid_node(&node) {
        return Err("RELAY_NODE must be relay1 … relay99".to_owned());
    }
    let token_keys_raw = get_env("RELAY_TOKEN_KEYS")
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "RELAY_TOKEN_KEYS is required".to_owned())?;
    let token_keys = parse_token_keys(&token_keys_raw)?;
    let metrics_token = get_env("RELAY_METRICS_TOKEN").filter(|s| !s.is_empty());
    if let Some(ref t) = metrics_token
        && t.len() < MIN_METRICS_TOKEN
    {
        return Err(format!(
            "RELAY_METRICS_TOKEN must be at least {MIN_METRICS_TOKEN} characters"
        ));
    }
    let port: u16 = match get_env("RELAY_PORT") {
        Some(p) => p
            .parse::<u16>()
            .map_err(|_| "RELAY_PORT must be a port number".to_owned())?,
        None => 8080,
    };
    let phone_origins_raw = get_env("RELAY_PHONE_ORIGINS");
    let phone_origins = parse_phone_origins(phone_origins_raw.as_deref())?;
    let host = get_env("RELAY_HOST").unwrap_or_else(|| "127.0.0.1".to_owned());
    Ok(RelayConfig {
        node,
        host,
        port,
        token_keys,
        metrics_token,
        phone_origins,
        limits: Limits::default(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phone_origins_validation_matches_spec() {
        assert!(parse_phone_origins(None).unwrap().is_empty());
        assert!(parse_phone_origins(Some(" ")).unwrap().is_empty());
        let ok = parse_phone_origins(Some(
            " https://app.example.com , https://web.example.org:8443,",
        ))
        .unwrap();
        assert!(ok.contains("https://app.example.com"));
        assert!(ok.contains("https://web.example.org:8443"));

        let ips = "https://[::1]:8443,https://[fd00::a:1],https://192.168.1.20:8443";
        let parsed = parse_phone_origins(Some(ips)).unwrap();
        assert_eq!(parsed.len(), 3);

        let dotted = parse_phone_origins(Some("https://app.example.com.")).unwrap();
        assert!(dotted.contains("https://app.example.com."));
        assert!(!dotted.contains("https://app.example.com"));

        let bad = [
            "http://app.example.com",
            "https://app.example.com/",
            "https://app.example.com/pair",
            "https://app.example.com?x=1",
            "https://app.example.com#x",
            "https://user@app.example.com",
            "https://App.example.com",
            "https://app.example.com:443",
            "https://*.example.com",
            "https://*",
            "https://[0:0::1]",
            "https://[::1]:443",
            "app.example.com",
            "null",
            "https://app.example.com,ftp://files.example.com",
        ];
        for v in bad {
            let err = parse_phone_origins(Some(v)).unwrap_err();
            assert!(err.starts_with("RELAY_PHONE_ORIGINS"), "{v}: {err}");
            assert!(!err.contains(v), "{v} leaked into {err}");
        }
    }
}
