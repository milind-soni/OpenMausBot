use crate::config::RelayConfig;
use crate::hosts::{HostBudgets, Hosts, handle_control, handle_data, handle_phone};
use crate::limits::{IpLimiter, IpVerdict, client_key};
use crate::log::{LogEvent, Logger};
use crate::metrics::{CounterName, Gauge, Metrics, PeakName, bearer_matches};
use crate::wire::{SUBPROTOCOL, close, parse_object};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64_STD;
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Map, Value, json};
use sha1::{Digest, Sha1};
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Notify, broadcast, mpsc};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, Role, WebSocketConfig};
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_HTTP_HEADER_BYTES: usize = 16 * 1024;
const SWEEP_INTERVAL_MS: u64 = 60_000;
/// Time for one request head, counted from when the relay starts waiting for it (Node: headersTimeout and
/// keepAliveTimeout, both 5 s).
const HEADERS_TIMEOUT_MS: u64 = 5_000;

/// TcpStream wrapper that replays leftover bytes read past the HTTP upgrade header.
pub struct PrefixedStream {
    prefix: Vec<u8>,
    offset: usize,
    inner: TcpStream,
}

impl PrefixedStream {
    pub fn new(inner: TcpStream, prefix: Vec<u8>) -> Self {
        Self {
            prefix,
            offset: 0,
            inner,
        }
    }
}

impl AsyncRead for PrefixedStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        if self.offset < self.prefix.len() {
            let remaining = &self.prefix[self.offset..];
            let n = remaining.len().min(buf.remaining());
            buf.put_slice(&remaining[..n]);
            self.offset += n;
            if self.offset == self.prefix.len() {
                self.prefix = Vec::new();
                self.offset = 0;
            }
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl AsyncWrite for PrefixedStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

pub type ServerWs = WebSocketStream<PrefixedStream>;
pub type WsTx = SplitSink<ServerWs, Message>;
pub type WsRx = SplitStream<ServerWs>;

#[derive(Debug)]
pub enum SocketCmd {
    Text(String),
    Close { code: u16, reason: String },
    Terminate,
}

pub struct SplicedData {
    pub ws: ServerWs,
    pub _guard: SocketGuard,
}

pub struct RelayCtx {
    pub config: RelayConfig,
    pub metrics: Arc<Metrics>,
    pub logger: Arc<Logger>,
    pub hosts: Mutex<Hosts>,
    pub budgets: Mutex<HostBudgets>,
    pub ip_limiter: Mutex<IpLimiter>,
    pub idle_sockets: Mutex<HashMap<u64, mpsc::UnboundedSender<SocketCmd>>>,
    pub sockets_open: AtomicUsize,
    pub draining: AtomicBool,
    pub next_socket_id: AtomicU64,
    pub zero_sockets_notify: Notify,
    pub start_instant: Instant,
}

impl RelayCtx {
    pub fn now_ms(&self) -> f64 {
        self.start_instant.elapsed().as_secs_f64() * 1000.0
    }

    pub fn wall_seconds(&self) -> f64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs_f64())
            .unwrap_or(0.0)
    }

    pub fn register_idle(&self, id: u64, tx: mpsc::UnboundedSender<SocketCmd>) {
        self.idle_sockets.lock().unwrap().insert(id, tx);
    }

    pub fn unregister_idle(&self, id: u64) {
        self.idle_sockets.lock().unwrap().remove(&id);
    }

    pub fn remove_session(&self, hid_text: &str, sid: &str) {
        let mut hosts = self.hosts.lock().unwrap();
        if let Some(entry) = hosts.get_mut(hid_text) {
            entry.sessions.remove(sid);
        }
        hosts.release_if_empty(hid_text);
    }

    pub fn close_host_sessions(&self, hid_text: &str, code: u16, reason: &str) {
        let txs: Vec<mpsc::UnboundedSender<SocketCmd>> = {
            let hosts = self.hosts.lock().unwrap();
            hosts
                .get(hid_text)
                .map(|e| e.sessions.values().map(|s| s.cmd_tx().clone()).collect())
                .unwrap_or_default()
        };
        for tx in txs {
            let _ = tx.send(SocketCmd::Close {
                code,
                reason: reason.to_owned(),
            });
        }
    }
}

/// RAII guard that accounts for every admitted WebSocket socket until its handler ends.
pub struct SocketGuard {
    pub ctx: Arc<RelayCtx>,
    pub socket_id: u64,
    pub ip_key: Option<String>,
}

impl Drop for SocketGuard {
    fn drop(&mut self) {
        self.ctx.unregister_idle(self.socket_id);
        if let Some(ref key) = self.ip_key {
            self.ctx.ip_limiter.lock().unwrap().release(key);
        }
        let prev = self.ctx.sockets_open.fetch_sub(1, Ordering::AcqRel);
        if prev == 1 {
            self.ctx.zero_sockets_notify.notify_waiters();
        }
    }
}

pub fn close_code_from_u16(code: u16) -> CloseCode {
    CloseCode::from(code)
}

pub async fn send_text_ws(ws: &mut ServerWs, text: String) -> bool {
    ws.send(Message::Text(text.into())).await.is_ok()
}

pub async fn close_ws(ws: &mut ServerWs, ctx: &RelayCtx, code: u16, reason: &str) {
    ctx.metrics
        .inc(CounterName::RelayClosesTotal, Some(&code.to_string()), 1);
    let frame = CloseFrame {
        code: close_code_from_u16(code),
        reason: reason.to_owned().into(),
    };
    let grace = Duration::from_millis(ctx.config.limits.close_grace_ms);
    let started = Instant::now();
    if let Ok(Ok(())) = tokio::time::timeout(grace, ws.close(Some(frame))).await {
        linger(ws.get_mut(), grace.saturating_sub(started.elapsed())).await;
    }
}

/// After the relay's close frame has gone out: stop writing (FIN) and read and discard whatever the peer still sends
/// until it closes or `grace` runs out. Dropping a socket with unread bytes in it makes the kernel answer with a reset,
/// and a peer that is still sending then loses the close frame and sees 1006 instead of the code. The Node relay's `ws`
/// waits for the peer's close the same way (closeTimeout).
pub async fn linger(stream: &mut PrefixedStream, grace: Duration) {
    let _ = tokio::time::timeout(grace, async {
        let _ = stream.shutdown().await;
        let mut buf = [0u8; 8192];
        while let Ok(n) = stream.read(&mut buf).await {
            if n == 0 {
                break;
            }
        }
    })
    .await;
}

pub enum FirstMessage {
    Json(Map<String, Value>),
    Oversized,
    Invalid,
    ExternalClose { code: u16, reason: String },
    Closed,
}

/// Reads the first text JSON message within `auth_deadline_ms`.
pub async fn read_first_message(
    ws: &mut ServerWs,
    ctx: &RelayCtx,
    idle_cmd_rx: &mut mpsc::UnboundedReceiver<SocketCmd>,
) -> FirstMessage {
    let deadline = tokio::time::sleep(Duration::from_millis(ctx.config.limits.auth_deadline_ms));
    tokio::pin!(deadline);

    loop {
        tokio::select! {
            _ = &mut deadline => return FirstMessage::Invalid,
            cmd = idle_cmd_rx.recv() => {
                match cmd {
                    Some(SocketCmd::Close { code, reason }) => {
                        return FirstMessage::ExternalClose { code, reason };
                    }
                    Some(SocketCmd::Terminate) | None => return FirstMessage::Closed,
                    Some(SocketCmd::Text(_)) => {}
                }
            }
            msg = ws.next() => {
                match msg {
                    Some(Ok(Message::Text(text))) => {
                        if text.len() > ctx.config.limits.auth_message_bytes {
                            return FirstMessage::Invalid;
                        }
                        return match parse_object(&text) {
                            Some(obj) => FirstMessage::Json(obj),
                            None => FirstMessage::Invalid,
                        };
                    }
                    Some(Ok(Message::Binary(_))) => return FirstMessage::Invalid,
                    Some(Ok(Message::Ping(p))) => {
                        if ws.send(Message::Pong(p)).await.is_err() {
                            return FirstMessage::Closed;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) => {
                        let _ = ws.close(None).await;
                        return FirstMessage::Closed;
                    }
                    Some(Ok(Message::Frame(_))) => {}
                    Some(Err(WsError::Capacity(_))) => return FirstMessage::Oversized,
                    Some(Err(_)) | None => return FirstMessage::Closed,
                }
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Route {
    Host,
    Data,
    Phone,
}

impl Route {
    fn from_path(path: &str) -> Option<Self> {
        match path {
            "/v1/host" => Some(Self::Host),
            "/v1/host/data" => Some(Self::Data),
            "/v1/phone" => Some(Self::Phone),
            _ => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Host => "host",
            Self::Data => "data",
            Self::Phone => "phone",
        }
    }
}

pub struct RelayServer {
    pub port: u16,
    pub ctx: Arc<RelayCtx>,
    stop_tx: broadcast::Sender<()>,
    accept_handle: tokio::task::JoinHandle<()>,
    bg_handles: Vec<tokio::task::JoinHandle<()>>,
}

impl RelayServer {
    pub async fn start(config: RelayConfig) -> std::io::Result<Self> {
        let bind_addr = format!("{}:{}", config.host, config.port);
        let listener = TcpListener::bind(&bind_addr).await?;
        let port = listener.local_addr()?.port();

        let logger = Arc::new(Logger::new(config.node.clone()));
        let metrics = Arc::new(Metrics::new());
        let hosts = Mutex::new(Hosts::new(config.limits.admission_max));
        let budgets = Mutex::new(HostBudgets::new(config.limits.host_bytes_per_day));
        let ip_limiter = Mutex::new(IpLimiter::new(
            config.limits.ip_new_per_minute,
            config.limits.ip_open_max,
        ));

        let ctx = Arc::new(RelayCtx {
            config,
            metrics,
            logger,
            hosts,
            budgets,
            ip_limiter,
            idle_sockets: Mutex::new(HashMap::new()),
            sockets_open: AtomicUsize::new(0),
            draining: AtomicBool::new(false),
            next_socket_id: AtomicU64::new(1),
            zero_sockets_notify: Notify::new(),
            start_instant: Instant::now(),
        });

        let (stop_tx, mut stop_rx) = broadcast::channel::<()>(4);

        // Background sweeper (IP rate table + daily budgets).
        let sweep_ctx = ctx.clone();
        let sweep_handle = tokio::spawn(async move {
            let mut ticker = tokio::time::interval_at(
                tokio::time::Instant::now() + Duration::from_millis(SWEEP_INTERVAL_MS),
                Duration::from_millis(SWEEP_INTERVAL_MS),
            );
            loop {
                ticker.tick().await;
                let now_ms = sweep_ctx.now_ms();
                let wall_s = sweep_ctx.wall_seconds();
                sweep_ctx.ip_limiter.lock().unwrap().sweep(now_ms);
                sweep_ctx.budgets.lock().unwrap().sweep(wall_s);
            }
        });

        // Background scheduler lag sampler (20ms ticks, mirrors monitorEventLoopDelay).
        let lag_ctx = ctx.clone();
        let lag_handle = tokio::spawn(async move {
            let mut ticker = tokio::time::interval_at(
                tokio::time::Instant::now() + Duration::from_millis(100),
                Duration::from_millis(100),
            );
            loop {
                ticker.tick().await;
                lag_ctx.metrics.record_lag_tick();
            }
        });

        let accept_ctx = ctx.clone();
        let accept_handle = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = stop_rx.recv() => break,
                    res = listener.accept() => {
                        match res {
                            Ok((stream, peer)) => {
                                let _ = stream.set_nodelay(true);
                                let conn_ctx = accept_ctx.clone();
                                tokio::spawn(handle_tcp_connection(conn_ctx, stream, peer));
                            }
                            Err(_) => {
                                tokio::time::sleep(Duration::from_millis(10)).await;
                            }
                        }
                    }
                }
            }
        });

        ctx.logger.emit(LogEvent::Start { port });

        Ok(Self {
            port,
            ctx,
            stop_tx,
            accept_handle,
            bg_handles: vec![sweep_handle, lag_handle],
        })
    }

    pub async fn drain(self) {
        if self.ctx.draining.swap(true, Ordering::AcqRel) {
            return;
        }
        let _ = self.stop_tx.send(());

        let (host_txs, session_txs, hosts_count, sessions_count) = {
            let hosts = self.ctx.hosts.lock().unwrap();
            let mut h_txs = Vec::new();
            let mut s_txs = Vec::new();
            for entry in hosts.all_entries() {
                if let Some(ref tx) = entry.control_tx {
                    h_txs.push(tx.clone());
                }
                for slot in entry.sessions.values() {
                    s_txs.push(slot.cmd_tx().clone());
                }
            }
            (h_txs, s_txs, hosts.connected_count(), hosts.spliced_count())
        };
        let idle_txs: Vec<mpsc::UnboundedSender<SocketCmd>> = self
            .ctx
            .idle_sockets
            .lock()
            .unwrap()
            .values()
            .cloned()
            .collect();

        self.ctx.logger.emit(LogEvent::Drain {
            hosts: hosts_count,
            sessions: sessions_count,
        });

        let restarting = json!({
            "t": "restarting",
            "reconnectInMs": self.ctx.config.limits.restart_reconnect_in_ms,
            "tryForMs": self.ctx.config.limits.restart_try_for_ms,
        })
        .to_string();
        for tx in host_txs {
            let _ = tx.send(SocketCmd::Text(restarting.clone()));
            let _ = tx.send(SocketCmd::Close {
                code: 1001,
                reason: String::new(),
            });
        }

        let retry = json!({
            "retryInMs": self.ctx.config.limits.restart_phone_retry_ms,
        })
        .to_string();
        for tx in session_txs {
            let _ = tx.send(SocketCmd::Close {
                code: close::UNAVAILABLE,
                reason: retry.clone(),
            });
        }
        for tx in idle_txs {
            let _ = tx.send(SocketCmd::Close {
                code: close::UNAVAILABLE,
                reason: retry.clone(),
            });
        }

        let shutdown_budget = Duration::from_millis(self.ctx.config.limits.shutdown_ms);
        let _ = tokio::time::timeout(shutdown_budget, async {
            while self.ctx.sockets_open.load(Ordering::Acquire) > 0 {
                self.ctx.zero_sockets_notify.notified().await;
            }
        })
        .await;

        self.accept_handle.abort();
        for h in self.bg_handles {
            h.abort();
        }
        self.ctx.logger.emit(LogEvent::Stop);
    }
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|pos| pos + 4)
}

fn compute_ws_accept(sec_websocket_key: &str) -> String {
    let mut hasher = Sha1::new();
    hasher.update(sec_websocket_key.as_bytes());
    hasher.update(WS_GUID.as_bytes());
    B64_STD.encode(hasher.finalize())
}

fn ip_addr_to_remote_string(ip: IpAddr) -> String {
    match ip {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                format!("::ffff:{mapped}")
            } else {
                v6.to_string()
            }
        }
    }
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) -> std::io::Result<()> {
    let mut head = format!("HTTP/1.1 {status} {reason}\r\n");
    for (k, v) in extra_headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str(&format!(
        "Content-Length: {}\r\nConnection: keep-alive\r\n\r\n",
        body.len()
    ));
    stream.write_all(head.as_bytes()).await?;
    if !body.is_empty() {
        stream.write_all(body).await?;
    }
    stream.flush().await
}

struct ParsedUpgrade {
    route: Route,
    key: String,
    sec_key: String,
    leftover: Vec<u8>,
}

enum HttpAction {
    Upgrade(ParsedUpgrade),
    KeepAlive,
    Done,
}

async fn read_one_http_request(
    ctx: &RelayCtx,
    stream: &mut TcpStream,
    peer: SocketAddr,
    buf: &mut Vec<u8>,
) -> HttpAction {
    let mut tmp = [0u8; 2048];
    // The whole head must arrive within this, as the Node relay's headersTimeout: a per-read timeout alone lets a client
    // that sends one byte at a time hold the connection for hours.
    let deadline = tokio::time::Instant::now() + Duration::from_millis(HEADERS_TIMEOUT_MS);
    let header_end = loop {
        if let Some(end) = find_header_end(buf) {
            break end;
        }
        if buf.len() >= MAX_HTTP_HEADER_BYTES {
            let _ =
                write_http_response(stream, 431, "Request Header Fields Too Large", &[], b"").await;
            return HttpAction::Done;
        }
        let read_res = tokio::time::timeout_at(deadline, stream.read(&mut tmp)).await;
        match read_res {
            Ok(Ok(0)) | Ok(Err(_)) | Err(_) => return HttpAction::Done,
            Ok(Ok(n)) => buf.extend_from_slice(&tmp[..n]),
        }
    };

    let mut headers = [httparse::EMPTY_HEADER; 64];
    let mut req = httparse::Request::new(&mut headers);
    let status = match req.parse(&buf[..header_end]) {
        Ok(s) => s,
        Err(_) => {
            let _ = write_http_response(stream, 400, "Bad Request", &[], b"").await;
            return HttpAction::Done;
        }
    };
    if !status.is_complete() {
        let _ = write_http_response(stream, 400, "Bad Request", &[], b"").await;
        return HttpAction::Done;
    }

    let method = req.method.unwrap_or("").to_owned();
    let path = req.path.unwrap_or("").to_owned();

    let mut upgrade_ws = false;
    let mut ws_key: Option<String> = None;
    let mut origin: Option<String> = None;
    let mut origin_count = 0usize;
    let mut subprotocols: Vec<String> = Vec::new();
    let mut forwarded_for: Vec<String> = Vec::new();
    let mut authorization: Option<String> = None;
    let mut connection_close = false;

    for h in req.headers.iter() {
        let val = std::str::from_utf8(h.value).unwrap_or("").trim();
        if h.name.eq_ignore_ascii_case("upgrade") && val.eq_ignore_ascii_case("websocket") {
            upgrade_ws = true;
        } else if h.name.eq_ignore_ascii_case("sec-websocket-key") {
            ws_key = Some(val.to_owned());
        } else if h.name.eq_ignore_ascii_case("origin") {
            origin_count += 1;
            origin = Some(val.to_owned());
        } else if h.name.eq_ignore_ascii_case("sec-websocket-protocol") {
            for p in val.split(',') {
                let trimmed = p.trim();
                if !trimmed.is_empty() {
                    subprotocols.push(trimmed.to_owned());
                }
            }
        } else if h.name.eq_ignore_ascii_case("x-forwarded-for") {
            forwarded_for.push(val.to_owned());
        } else if h.name.eq_ignore_ascii_case("authorization") {
            authorization = Some(val.to_owned());
        } else if h.name.eq_ignore_ascii_case("connection")
            && val
                .split(',')
                .any(|p| p.trim().eq_ignore_ascii_case("close"))
        {
            connection_close = true;
        }
    }

    let leftover = buf.split_off(header_end);
    buf.clear();

    if upgrade_ws && method == "GET" {
        let Some(route) = Route::from_path(&path) else {
            ctx.metrics
                .inc(CounterName::RelayRefusedTotal, Some("path"), 1);
            let _ = write_http_response(stream, 404, "Not Found", &[], b"").await;
            return HttpAction::Done;
        };
        if origin_count > 0 {
            let allowed = origin_count == 1
                && route == Route::Phone
                && origin
                    .as_deref()
                    .map(|o| ctx.config.phone_origins.contains(o))
                    .unwrap_or(false);
            if !allowed {
                ctx.metrics
                    .inc(CounterName::RelayRefusedTotal, Some("origin"), 1);
                let _ = write_http_response(stream, 403, "Forbidden", &[], b"").await;
                return HttpAction::Done;
            }
        }
        if !subprotocols.iter().any(|p| p == SUBPROTOCOL) {
            ctx.metrics
                .inc(CounterName::RelayRefusedTotal, Some("subprotocol"), 1);
            let _ = write_http_response(stream, 400, "Bad Request", &[], b"").await;
            return HttpAction::Done;
        }
        let remote_str = ip_addr_to_remote_string(peer.ip());
        let xff_joined = if forwarded_for.is_empty() {
            None
        } else {
            Some(forwarded_for.join(","))
        };
        let Some(key) = client_key(Some(&remote_str), xff_joined.as_deref()) else {
            ctx.metrics
                .inc(CounterName::RelayRefusedTotal, Some("forwarded_for"), 1);
            let _ = write_http_response(stream, 400, "Bad Request", &[], b"").await;
            return HttpAction::Done;
        };
        let Some(sec_key) = ws_key else {
            let _ = write_http_response(stream, 400, "Bad Request", &[], b"").await;
            return HttpAction::Done;
        };
        return HttpAction::Upgrade(ParsedUpgrade {
            route,
            key,
            sec_key,
            leftover,
        });
    }

    // Plain HTTP routes: /healthz and /metrics, with the Node relay's headers.
    const NO_STORE: (&str, &str) = ("Cache-Control", "no-store");
    const NOSNIFF: (&str, &str) = ("X-Content-Type-Options", "nosniff");
    if method == "GET" && path == "/healthz" {
        let draining = ctx.draining.load(Ordering::Acquire);
        let body = json!({ "ok": !draining, "node": ctx.config.node }).to_string();
        let (status, text) = if draining {
            (503, "Service Unavailable")
        } else {
            (200, "OK")
        };
        let _ = write_http_response(
            stream,
            status,
            text,
            &[NO_STORE, NOSNIFF, ("Content-Type", "application/json")],
            body.as_bytes(),
        )
        .await;
    } else if method == "GET" && path == "/metrics" {
        let expected = ctx.config.metrics_token.as_deref();
        if let Some(expected_tok) = expected {
            if bearer_matches(authorization.as_deref(), expected_tok) {
                let (connected, pending, spliced) = {
                    let hosts = ctx.hosts.lock().unwrap();
                    (
                        hosts.connected_count(),
                        hosts.pending_count(),
                        hosts.spliced_count(),
                    )
                };
                let sockets_open = ctx.sockets_open.load(Ordering::Relaxed);
                let body = ctx.metrics.render(
                    vec![
                        Gauge {
                            name: "relay_hosts_connected",
                            help: "Host control sockets currently authenticated.",
                            value: connected as f64,
                        },
                        Gauge {
                            name: "relay_sessions_pending",
                            help: "Phone sessions waiting for a host data socket.",
                            value: pending as f64,
                        },
                        Gauge {
                            name: "relay_sessions_spliced",
                            help: "Active spliced phone-to-host sessions.",
                            value: spliced as f64,
                        },
                        Gauge {
                            name: "relay_sockets_open",
                            help: "Open WebSocket connections.",
                            value: sockets_open as f64,
                        },
                        Gauge {
                            name: "relay_sockets_max",
                            help: "WebSockets this node holds before answering 4503",
                            value: ctx.config.limits.sockets_max as f64,
                        },
                        Gauge {
                            name: "relay_ip_entries",
                            help: "Client keys with limiter state",
                            value: ctx.ip_limiter.lock().unwrap().len() as f64,
                        },
                        Gauge {
                            name: "relay_draining",
                            help: "1 while the node is shutting down",
                            value: if ctx.draining.load(Ordering::Acquire) {
                                1.0
                            } else {
                                0.0
                            },
                        },
                    ],
                    ctx.wall_seconds(),
                );
                let _ = write_http_response(
                    stream,
                    200,
                    "OK",
                    &[
                        NO_STORE,
                        NOSNIFF,
                        ("Content-Type", "text/plain; version=0.0.4; charset=utf-8"),
                    ],
                    body.as_bytes(),
                )
                .await;
            } else {
                let _ = write_http_response(
                    stream,
                    401,
                    "Unauthorized",
                    &[NO_STORE, NOSNIFF, ("WWW-Authenticate", "Bearer")],
                    b"",
                )
                .await;
            }
        } else {
            let _ = write_http_response(stream, 404, "Not Found", &[NO_STORE, NOSNIFF], b"").await;
        }
    } else {
        let _ = write_http_response(stream, 404, "Not Found", &[NO_STORE, NOSNIFF], b"").await;
    }

    if connection_close {
        return HttpAction::Done;
    }
    *buf = leftover;
    HttpAction::KeepAlive
}

async fn handle_tcp_connection(ctx: Arc<RelayCtx>, mut stream: TcpStream, peer: SocketAddr) {
    let upgrade = {
        let mut buf = Vec::with_capacity(1024);
        loop {
            match read_one_http_request(&ctx, &mut stream, peer, &mut buf).await {
                HttpAction::Upgrade(u) => break Some(u),
                HttpAction::KeepAlive => continue,
                HttpAction::Done => break None,
            }
        }
    };

    let Some(ParsedUpgrade {
        route,
        key,
        sec_key,
        leftover,
    }) = upgrade
    else {
        return;
    };

    let accept = compute_ws_accept(&sec_key);
    let resp = format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\nSec-WebSocket-Protocol: {SUBPROTOCOL}\r\n\r\n"
    );
    if stream.write_all(resp.as_bytes()).await.is_err() {
        return;
    }
    let _ = stream.flush().await;

    // Right-size per-socket buffers so 10k idle control sockets take tens of MB instead of GBs.
    let mut ws_config = WebSocketConfig::default();
    ws_config.read_buffer_size = match route {
        Route::Host => 4 * 1024,
        Route::Phone | Route::Data => 8 * 1024,
    };
    ws_config.write_buffer_size = 0;
    ws_config.max_write_buffer_size = 128 * 1024;
    ws_config.max_message_size = Some(ctx.config.limits.max_payload_bytes);
    ws_config.max_frame_size = Some(ctx.config.limits.max_payload_bytes);

    let prefixed = PrefixedStream::new(stream, leftover);
    let mut ws = WebSocketStream::from_raw_socket(prefixed, Role::Server, Some(ws_config)).await;

    if ctx.draining.load(Ordering::Acquire) {
        ctx.metrics
            .inc(CounterName::RelayRefusedTotal, Some("draining"), 1);
        let retry = json!({ "retryInMs": ctx.config.limits.restart_phone_retry_ms }).to_string();
        close_ws(&mut ws, &ctx, close::UNAVAILABLE, &retry).await;
        return;
    }

    let prev_open = ctx.sockets_open.fetch_add(1, Ordering::AcqRel);
    let socket_id = ctx.next_socket_id.fetch_add(1, Ordering::Relaxed);
    if prev_open >= ctx.config.limits.sockets_max {
        ctx.sockets_open.fetch_sub(1, Ordering::AcqRel);
        ctx.metrics
            .inc(CounterName::RelayRefusedTotal, Some("full"), 1);
        let retry = json!({ "retryInMs": ctx.config.limits.full_retry_ms }).to_string();
        close_ws(&mut ws, &ctx, close::UNAVAILABLE, &retry).await;
        return;
    }

    let verdict = ctx.ip_limiter.lock().unwrap().admit(&key, ctx.now_ms());
    if verdict != IpVerdict::Ok {
        ctx.sockets_open.fetch_sub(1, Ordering::AcqRel);
        let reason = match verdict {
            IpVerdict::Rate => "ip_rate",
            IpVerdict::Open => "ip_open",
            IpVerdict::Ok => unreachable!(),
        };
        ctx.metrics
            .inc(CounterName::RelayRefusedTotal, Some(reason), 1);
        close_ws(&mut ws, &ctx, close::LIMITED, "").await;
        return;
    }

    let guard = SocketGuard {
        ctx: ctx.clone(),
        socket_id,
        ip_key: Some(key),
    };
    let (idle_tx, idle_rx) = mpsc::unbounded_channel::<SocketCmd>();
    ctx.register_idle(socket_id, idle_tx);
    ctx.metrics
        .inc(CounterName::RelayUpgradesTotal, Some(route.as_str()), 1);
    ctx.metrics.peak(
        PeakName::SocketsOpen,
        (prev_open + 1) as u64,
        ctx.wall_seconds(),
    );

    match route {
        Route::Host => handle_control(ctx, ws, socket_id, idle_rx, guard).await,
        Route::Phone => handle_phone(ctx, ws, socket_id, idle_rx, guard).await,
        Route::Data => handle_data(ctx, ws, socket_id, idle_rx, guard).await,
    }
}

/// Built-in HTTP GET /healthz probe for distroless container HEALTHCHECK.
pub async fn run_healthcheck(port: u16) -> bool {
    let addr = format!("127.0.0.1:{port}");
    let Ok(Ok(mut stream)) =
        tokio::time::timeout(Duration::from_secs(2), TcpStream::connect(&addr)).await
    else {
        return false;
    };
    let req = b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";
    if stream.write_all(req).await.is_err() {
        return false;
    }
    let mut resp = [0u8; 64];
    let Ok(Ok(n)) = tokio::time::timeout(Duration::from_secs(2), stream.read(&mut resp)).await
    else {
        return false;
    };
    std::str::from_utf8(&resp[..n])
        .map(|s| s.starts_with("HTTP/1.1 200") || s.starts_with("HTTP/1.0 200"))
        .unwrap_or(false)
}
