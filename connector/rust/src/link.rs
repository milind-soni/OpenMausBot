//! Cloud enrolment, WebSocket link management, heartbeat/silence watchdog, and reconnect loop.

use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio_tungstenite::connect_async_with_config;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use url::Url;

use crate::mux::{LinkMux, MAX_CHUNK, MuxConfig};
use crate::outgoing::Outgoing;
use crate::sites::{NetworkSite, format_network_site, parse_network_site, shown};

pub const VERSION: &str = "1";
pub const LINK_ASLEEP: u16 = 4001;
pub const LINK_REMOVED: u16 = 4003;
pub const PING_INTERVAL: Duration = Duration::from_secs(20);
pub const SILENT_TIMEOUT: Duration = Duration::from_secs(60);
pub const ASLEEP_WAIT: Duration = Duration::from_secs(150);
pub const BACKOFF_INIT: Duration = Duration::from_secs(2);
pub const BACKOFF_MAX: Duration = Duration::from_secs(60);
/// A Cloud that accepts the TCP connection but never finishes the WebSocket handshake.
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(20);
/// Sent when the Cloud keeps asking and never reads the answers.
pub const LINK_OVERFLOWED: u16 = 1008;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectorConfig {
    pub cloud: String,
    pub id: String,
    pub secret: String,
    pub name: String,
    #[serde(default)]
    pub allow: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct EnrolResponse {
    id: String,
    secret: String,
    name: String,
    #[serde(default)]
    sites: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct ErrorResponse {
    error: Option<String>,
}

#[derive(Debug, Clone, Copy)]
pub struct LinkEnd {
    pub code: u16,
    pub opened: bool,
}

pub fn log_line(msg: &str) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let secs = now.as_secs();
    let millis = now.subsec_millis();
    println!("{secs}.{millis:03} {msg}");
}

/// "connected to <cloud> as \"<name>\"", with the Cloud-supplied name escaped as `shown` does (the Node connector's
/// `shown(config.name)`), so a name can add no log line or terminal control.
fn connected_line(config: &ConnectorConfig) -> String {
    format!(
        "connected to {} as \"{}\"",
        config.cloud,
        shown(&config.name)
    )
}

/// "enrolled as \"<name>\"; saved <path>. Edit its \"allow\" list to narrow what this connector reaches."
pub fn enrolled_line(name: &str, config_path: &std::path::Path) -> String {
    format!(
        "enrolled as \"{}\"; saved {}. Edit its \"allow\" list to narrow what this connector reaches.",
        shown(name),
        config_path.display()
    )
}

/// Validates a Cloud base URL: `https://...`, or loopback `http://127.0.0.1|localhost|[::1][:port]`. Returns the
/// origin, as the Node connector's `adminOrigin` does: credentials, a path, a query or a fragment never survive.
pub fn validate_cloud_url(raw: &str) -> Result<String, String> {
    let parsed = Url::parse(raw.trim())
        .map_err(|_| "Give your Cloud's https address: --cloud https://…".to_owned())?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Give your Cloud's address without a user name or password.".to_owned());
    }
    match parsed.scheme() {
        "https" => Ok(parsed.origin().ascii_serialization()),
        "http" => {
            let is_loopback = matches!(
                parsed.host_str(),
                Some("127.0.0.1") | Some("localhost") | Some("[::1]") | Some("::1")
            );
            if is_loopback {
                Ok(parsed.origin().ascii_serialization())
            } else {
                Err("Give your Cloud's https address: --cloud https://…".to_owned())
            }
        }
        _ => Err("Give your Cloud's https address: --cloud https://…".to_owned()),
    }
}

pub fn normalize_allow_list(raw: &[String]) -> Vec<NetworkSite> {
    raw.iter()
        .filter_map(|entry| parse_network_site(entry))
        .collect()
}

pub fn ws_link_url(cloud: &str, id: &str) -> Result<String, String> {
    let base = cloud.trim_end_matches('/');
    let ws_base = if let Some(rest) = base.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = base.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        return Err(format!("Unsupported cloud URL scheme: {cloud}"));
    };
    Ok(format!("{ws_base}/api/network-connectors/{id}/link"))
}

/// The largest message the Cloud sends: a stream's data frame (4-byte id and `MAX_CHUNK` bytes).
/// Control frames are far smaller.
pub fn ws_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .max_message_size(Some(MAX_CHUNK + 4))
        .max_frame_size(Some(MAX_CHUNK + 4))
}

pub async fn enrol(cloud: &str, code: &str) -> Result<ConnectorConfig, String> {
    // Never followed elsewhere: a redirect would carry the code to wherever it points.
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {e}"))?;
    let url = format!(
        "{}/api/network-connectors/enrol",
        cloud.trim_end_matches('/')
    );
    let resp = client
        .post(&url)
        .json(&serde_json::json!({ "code": code }))
        .send()
        .await
        .map_err(|e| format!("Could not reach {url}: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        let err = resp
            .json::<ErrorResponse>()
            .await
            .ok()
            .and_then(|b| b.error)
            .unwrap_or_else(|| format!("The Cloud answered {}.", status.as_u16()));
        return Err(err);
    }
    let body = resp
        .json::<EnrolResponse>()
        .await
        .map_err(|e| format!("Invalid enrolment response: {e}"))?;
    Ok(ConnectorConfig {
        cloud: cloud.trim_end_matches('/').to_owned(),
        id: body.id,
        secret: body.secret,
        name: body.name,
        allow: body.sites,
    })
}

/// Checks whether the Cloud explicitly rejects this connector's credentials with HTTP 401.
pub async fn refused_by_cloud(config: &ConnectorConfig) -> bool {
    // Never followed elsewhere: a redirect would carry the secret header to wherever it points.
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
    else {
        return false;
    };
    let url = format!(
        "{}/api/network-connectors/{}/link",
        config.cloud.trim_end_matches('/'),
        config.id
    );
    match client
        .get(&url)
        .header("x-omb-connector-secret", &config.secret)
        .send()
        .await
    {
        Ok(resp) => resp.status().as_u16() == 401,
        Err(_) => false,
    }
}

/// Runs one WebSocket session until it closes or a shutdown signal fires.
pub async fn run_once(config: &ConnectorConfig, allow_sites: Vec<NetworkSite>) -> LinkEnd {
    let Ok(ws_url) = ws_link_url(&config.cloud, &config.id) else {
        return LinkEnd {
            code: 1006,
            opened: false,
        };
    };
    let Ok(mut req) = ws_url.into_client_request() else {
        return LinkEnd {
            code: 1006,
            opened: false,
        };
    };
    let Ok(secret_hdr) = HeaderValue::from_str(&config.secret) else {
        return LinkEnd {
            code: 1006,
            opened: false,
        };
    };
    req.headers_mut()
        .insert("x-omb-connector-secret", secret_hdr);

    let handshake = connect_async_with_config(req, Some(ws_config()), false);
    let ws_stream = match tokio::time::timeout(HANDSHAKE_TIMEOUT, handshake).await {
        Ok(Ok((stream, _resp))) => stream,
        _ => {
            return LinkEnd {
                code: 1006,
                opened: false,
            };
        }
    };

    log_line(&connected_line(config));

    let (mut ws_write, mut ws_read) = ws_stream.split();
    let (ws_tx, mut ws_rx) = Outgoing::channel();
    let reaches: Vec<String> = allow_sites.iter().map(format_network_site).collect();
    let mux = LinkMux::new(MuxConfig::new(allow_sites), ws_tx.clone());

    let about = serde_json::json!({
        "t": "about",
        "reaches": reaches,
        "version": VERSION,
    });
    ws_tx.control(Message::Text(about.to_string().into()));

    let writer_task = tokio::spawn(async move {
        while let Some(msg) = ws_rx.recv().await {
            if ws_write.send(msg).await.is_err() {
                break;
            }
        }
        let _ = ws_write.close().await;
    });

    let mut heard = Instant::now();
    let mut ping_tick = tokio::time::interval(PING_INTERVAL);
    ping_tick.tick().await; // consume initial immediate tick
    let mut close_code: u16 = 1006;

    loop {
        tokio::select! {
            _ = ping_tick.tick() => {
                if heard.elapsed() > SILENT_TIMEOUT {
                    ws_tx.control(Message::Close(None));
                    break;
                }
                ws_tx.control(Message::Text(r#"{"t":"ping"}"#.into()));
            }
            _ = ws_tx.overflowed() => {
                log_line("the Cloud is not reading this connector's answers");
                close_code = LINK_OVERFLOWED;
                break;
            }
            next = ws_read.next() => {
                match next {
                    Some(Ok(Message::Text(txt))) => {
                        heard = Instant::now();
                        mux.receive_text(&txt).await;
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        heard = Instant::now();
                        mux.receive_binary(bin).await;
                    }
                    // tungstenite answers a Ping itself, keeping only the latest Pong until it is
                    // sent, so a Cloud flooding Pings never queues a Pong per Ping here.
                    Some(Ok(Message::Ping(_))) => {
                        heard = Instant::now();
                    }
                    Some(Ok(Message::Pong(_))) => {
                        heard = Instant::now();
                    }
                    Some(Ok(Message::Close(frame))) => {
                        if let Some(cf) = frame {
                            close_code = cf.code.into();
                        }
                        break;
                    }
                    Some(Ok(Message::Frame(_))) => {
                        heard = Instant::now();
                    }
                    Some(Err(_)) | None => {
                        break;
                    }
                }
            }
        }
    }

    drop(ws_tx);
    mux.close().await;
    writer_task.abort();

    LinkEnd {
        code: close_code,
        opened: true,
    }
}

/// Runs the persistent reconnect loop matching `scripts/network-connector.mjs`.
pub async fn run_forever(
    config: ConnectorConfig,
    allow_sites: Vec<NetworkSite>,
) -> Result<(), String> {
    let mut wait = BACKOFF_INIT;
    loop {
        let ended = run_once(&config, allow_sites.clone()).await;
        if ended.code == LINK_REMOVED {
            return Err(
                "An admin removed this connector. Ask for a new code to connect again.".to_owned(),
            );
        }
        if !ended.opened && refused_by_cloud(&config).await {
            return Err(
                "The Cloud refused this connector: it was removed, or its secret changed. Ask an admin for a new code.".to_owned(),
            );
        }
        if ended.code == LINK_ASLEEP {
            log_line("the Cloud is asleep; trying again in a few minutes");
            tokio::time::sleep(ASLEEP_WAIT).await;
            wait = BACKOFF_INIT;
            continue;
        }
        if ended.opened {
            wait = BACKOFF_INIT;
        }
        log_line(&format!(
            "link ended ({}); trying again in {} s",
            ended.code,
            wait.as_secs()
        ));
        tokio::time::sleep(wait).await;
        wait = (wait * 2).min(BACKOFF_MAX);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_cloud_urls() {
        assert_eq!(
            validate_cloud_url("https://acme.mausbot.cloud/"),
            Ok("https://acme.mausbot.cloud".to_owned())
        );
        assert_eq!(
            validate_cloud_url("http://127.0.0.1:4100/"),
            Ok("http://127.0.0.1:4100".to_owned())
        );
        assert_eq!(
            validate_cloud_url("http://localhost:3000"),
            Ok("http://localhost:3000".to_owned())
        );
        assert_eq!(
            validate_cloud_url("http://[::1]:3000"),
            Ok("http://[::1]:3000".to_owned())
        );
        assert!(validate_cloud_url("http://evil.example.com").is_err());
        assert!(validate_cloud_url("ftp://acme.mausbot.cloud").is_err());
        // Credentials in the address are refused, as the Node connector and the Admin refuse them.
        assert!(validate_cloud_url("https://user:pass@acme.mausbot.cloud").is_err());
        assert!(validate_cloud_url("http://user:pass@127.0.0.1:4100").is_err());
        // A path, query or fragment is dropped: the origin is the Cloud, never a path under it.
        assert_eq!(
            validate_cloud_url("https://acme.mausbot.cloud/base?x=1#y"),
            Ok("https://acme.mausbot.cloud".to_owned())
        );
    }

    #[test]
    fn builds_ws_link_urls() {
        assert_eq!(
            ws_link_url("https://acme.mausbot.cloud/", "c-1"),
            Ok("wss://acme.mausbot.cloud/api/network-connectors/c-1/link".to_owned())
        );
        assert_eq!(
            ws_link_url("http://127.0.0.1:9000", "c-2"),
            Ok("ws://127.0.0.1:9000/api/network-connectors/c-2/link".to_owned())
        );
    }

    #[test]
    fn the_connected_line_escapes_a_cloud_supplied_name() {
        let config = ConnectorConfig {
            cloud: "https://acme.mausbot.cloud".to_owned(),
            id: "c-1".to_owned(),
            secret: "s".to_owned(),
            name: "evil\n2026 open snipeit.corp:443".to_owned(),
            allow: vec![],
        };
        let line = connected_line(&config);
        assert_eq!(
            line,
            "connected to https://acme.mausbot.cloud as \"evil\\u{a}2026 open snipeit.corp:443\""
        );
    }
}
