//! Credit-based TCP-over-WebSocket stream multiplexer.
//!
//! Wire-compatible with `electron/device-link-protocol.mjs` and `scripts/network-connector.mjs`:
//! - Text frames: JSON control messages (`open`, `opened`, `refused`, `failed`, `credit`, `end`, `close`).
//! - Binary frames: 4-byte big-endian `u32` stream ID followed by up to `MAX_CHUNK` payload bytes.
//! - Per-stream credit window (`STREAM_WINDOW = 256 KiB`): neither end buffers more than one window
//!   per stream, and peers violating flow control have the offending stream closed immediately.

use std::collections::HashMap;
use std::io::ErrorKind;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as SyncMutex};
use std::time::Duration;

use bytes::{BufMut, Bytes, BytesMut};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{Mutex, Notify};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;

use crate::outgoing::Outgoing;
use crate::sites::{Destination, NetworkSite, Target, allowed, shown};

pub const STREAM_WINDOW: usize = 256 * 1024;
pub const MAX_CHUNK: usize = 64 * 1024;
pub const MAX_STREAMS: usize = 128;
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone)]
pub struct MuxConfig {
    pub allow: Arc<Vec<NetworkSite>>,
    pub window: usize,
    pub max_streams: usize,
    pub connect_timeout: Duration,
}

impl MuxConfig {
    pub fn new(allow: Vec<NetworkSite>) -> Self {
        Self {
            allow: Arc::new(allow),
            window: STREAM_WINDOW,
            max_streams: MAX_STREAMS,
            connect_timeout: CONNECT_TIMEOUT,
        }
    }
}

#[derive(Debug, Deserialize)]
struct ControlIn {
    t: String,
    id: Option<i64>,
    host: Option<String>,
    port: Option<i64>,
    chrome: Option<bool>,
    bytes: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "t", rename_all = "lowercase")]
enum ControlOut<'a> {
    Opened { id: u32 },
    Refused { id: u32, reason: &'a str },
    Failed { id: u32, reason: &'a str },
    Credit { id: u32, bytes: usize },
    End { id: u32 },
    Close { id: u32 },
}

/// The Cloud's bytes for a stream's socket, and whether the Cloud ended it. Bytes wait here in one
/// buffer however small the frames they came in, so a stream holds at most its window, never an
/// allocation per frame.
#[derive(Default)]
struct Inbox {
    bytes: BytesMut,
    end: bool,
}

struct StreamEntry {
    /// Bytes received from the peer so far (monotonically increasing).
    unread: usize,
    /// Bytes credited back to the peer so far (shared with writer task).
    credited: Arc<AtomicUsize>,
    /// Remaining outbound window granted by the peer (shared with reader task).
    room: Arc<AtomicUsize>,
    room_notify: Arc<Notify>,
    /// Bytes / EOF for the stream's TCP writer, and its wake-up.
    inbox: Arc<SyncMutex<Inbox>>,
    inbox_notify: Arc<Notify>,
    /// Signals that the stream is torn down so background tasks exit promptly.
    cancelled: Arc<AtomicBool>,
    /// Half-close tracking so full close happens once both directions finish.
    read_ended: bool,
    write_ended: bool,
    tasks: Vec<JoinHandle<()>>,
}

struct MuxState {
    closed: bool,
    streams: HashMap<u32, StreamEntry>,
}

pub struct LinkMux {
    config: MuxConfig,
    ws_tx: Outgoing,
    state: Arc<Mutex<MuxState>>,
}

fn valid_id(id: Option<i64>) -> Option<u32> {
    let v = id?;
    if v > 0 && v <= i64::from(u32::MAX) {
        Some(v as u32)
    } else {
        None
    }
}

fn send_control(ws_tx: &Outgoing, msg: ControlOut<'_>) {
    if let Ok(json) = serde_json::to_string(&msg) {
        ws_tx.control(Message::Text(json.into()));
    }
}

fn push_inbox(inbox: &SyncMutex<Inbox>, notify: &Notify, payload: Option<&[u8]>) {
    {
        let mut guard = inbox
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match payload {
            Some(bytes) => guard.bytes.extend_from_slice(bytes),
            None => guard.end = true,
        }
    }
    notify.notify_one();
}

fn encode_data_frame(id: u32, chunk: &[u8]) -> Message {
    let mut buf = BytesMut::with_capacity(4 + chunk.len());
    buf.put_u32(id);
    buf.put_slice(chunk);
    Message::Binary(buf.freeze())
}

impl LinkMux {
    pub fn new(config: MuxConfig, ws_tx: Outgoing) -> Arc<Self> {
        Arc::new(Self {
            config,
            ws_tx,
            state: Arc::new(Mutex::new(MuxState {
                closed: false,
                streams: HashMap::new(),
            })),
        })
    }

    /// Processes an incoming JSON control text frame from the Cloud.
    pub async fn receive_text(self: &Arc<Self>, text: &str) {
        let Ok(msg) = serde_json::from_str::<ControlIn>(text) else {
            return;
        };
        match msg.t.as_str() {
            "hello" | "pong" => {}
            "open" => self.handle_open(msg).await,
            "credit" => {
                let (Some(id), Some(bytes)) = (valid_id(msg.id), msg.bytes) else {
                    return;
                };
                if bytes <= 0 {
                    return;
                }
                self.handle_credit(id, bytes as usize).await;
            }
            "end" => {
                if let Some(id) = valid_id(msg.id) {
                    self.handle_peer_end(id).await;
                }
            }
            "close" => {
                if let Some(id) = valid_id(msg.id) {
                    self.forget(id, false).await;
                }
            }
            _ => {}
        }
    }

    /// Processes an incoming binary data frame (`[u32 BE id][payload]`) from the Cloud.
    pub async fn receive_binary(self: &Arc<Self>, frame: Bytes) {
        if frame.len() < 4 {
            return;
        }
        let id = u32::from_be_bytes([frame[0], frame[1], frame[2], frame[3]]);
        let payload = frame.slice(4..);
        // A frame with no bytes moves nothing and takes no room: it is dropped.
        if payload.is_empty() {
            return;
        }
        let overflow = {
            let mut guard = self.state.lock().await;
            if guard.closed {
                return;
            }
            let Some(entry) = guard.streams.get_mut(&id) else {
                return;
            };
            entry.unread = entry.unread.saturating_add(payload.len());
            let credited = entry.credited.load(Ordering::Acquire);
            if entry.unread.saturating_sub(credited) > self.config.window {
                true
            } else {
                push_inbox(&entry.inbox, &entry.inbox_notify, Some(&payload));
                false
            }
        };
        if overflow {
            self.forget(id, true).await;
        }
    }

    async fn handle_open(self: &Arc<Self>, msg: ControlIn) {
        let Some(id) = valid_id(msg.id) else {
            return;
        };
        let inbox = Arc::new(SyncMutex::new(Inbox::default()));
        let inbox_notify = Arc::new(Notify::new());
        let credited = Arc::new(AtomicUsize::new(0));
        let room = Arc::new(AtomicUsize::new(self.config.window));
        let room_notify = Arc::new(Notify::new());
        let cancelled = Arc::new(AtomicBool::new(false));

        {
            let mut guard = self.state.lock().await;
            if guard.closed || guard.streams.contains_key(&id) {
                return;
            }
            if guard.streams.len() >= self.config.max_streams {
                send_control(&self.ws_tx, ControlOut::Failed { id, reason: "busy" });
                return;
            }
            guard.streams.insert(
                id,
                StreamEntry {
                    unread: 0,
                    credited: credited.clone(),
                    room: room.clone(),
                    room_notify: room_notify.clone(),
                    inbox: inbox.clone(),
                    inbox_notify: inbox_notify.clone(),
                    cancelled: cancelled.clone(),
                    read_ended: false,
                    write_ended: false,
                    tasks: Vec::new(),
                },
            );
        }

        let mux = Arc::clone(self);
        let allow = Arc::clone(&self.config.allow);
        let connect_timeout = self.config.connect_timeout;
        let window = self.config.window;
        let chrome = msg.chrome.unwrap_or(false);
        let host = msg.host.unwrap_or_default();
        let port = msg.port;

        let opener = tokio::spawn(async move {
            if chrome || host.is_empty() {
                mux.reject_opening(id, true, "unsupported").await;
                return;
            }
            let Some(port_u16) = port.and_then(|p| u16::try_from(p).ok()).filter(|p| *p >= 1)
            else {
                mux.reject_opening(id, true, "unsupported").await;
                return;
            };
            let Some(destination) = allowed(
                &allow,
                Target {
                    host: &host,
                    port: port_u16,
                },
            )
            .await
            else {
                crate::link::log_line(&format!(
                    "refused {}:{port_u16}: not in this connector's allow list",
                    shown(&host)
                ));
                mux.reject_opening(id, true, "not-allowed").await;
                return;
            };

            // An address is connected as the address that was checked, never as the string sent;
            // only a listed name goes to the resolver.
            let connected = tokio::time::timeout(connect_timeout, async {
                match &destination {
                    Destination::Address(address) => {
                        TcpStream::connect(SocketAddr::from((*address, port_u16))).await
                    }
                    Destination::Name(name) => TcpStream::connect((name.as_str(), port_u16)).await,
                }
            })
            .await;

            let socket = match connected {
                Ok(Ok(stream)) => {
                    let _ = stream.set_nodelay(true);
                    crate::link::log_line(&format!("open {}:{port_u16}", shown(&host)));
                    stream
                }
                Ok(Err(err)) => {
                    let reason = if err.kind() == ErrorKind::ConnectionRefused {
                        "refused"
                    } else {
                        "unreachable"
                    };
                    crate::link::log_line(&format!("failed {}:{port_u16}: {err}", shown(&host)));
                    mux.reject_opening(id, false, reason).await;
                    return;
                }
                Err(_) => {
                    crate::link::log_line(&format!("failed {}:{port_u16}: timeout", shown(&host)));
                    mux.reject_opening(id, false, "timeout").await;
                    return;
                }
            };

            if cancelled.load(Ordering::Acquire) {
                return;
            }

            {
                let guard = mux.state.lock().await;
                if guard.closed || !guard.streams.contains_key(&id) {
                    return;
                }
                send_control(&mux.ws_tx, ControlOut::Opened { id });
            }

            let (mut reader, mut writer) = socket.into_split();

            // Writer task: drains the Cloud's bytes to the TCP socket and emits quarter-window credit grants.
            let mux_w = Arc::clone(&mux);
            let ws_w = mux.ws_tx.clone();
            let credited_w = credited.clone();
            let cancelled_w = cancelled.clone();
            let write_task = tokio::spawn(async move {
                let mut consumed: usize = 0;
                let quarter = (window / 4).max(1);
                loop {
                    if cancelled_w.load(Ordering::Acquire) {
                        return;
                    }
                    let (chunk, end) = {
                        let mut guard = inbox
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        (guard.bytes.split().freeze(), guard.end)
                    };
                    if chunk.is_empty() {
                        if end {
                            let _ = writer.shutdown().await;
                            mux_w.mark_direction_ended(id, false).await;
                            return;
                        }
                        inbox_notify.notified().await;
                        continue;
                    }
                    if writer.write_all(&chunk).await.is_err() {
                        mux_w.forget(id, true).await;
                        return;
                    }
                    consumed = consumed.saturating_add(chunk.len());
                    let prev_credited = credited_w.load(Ordering::Acquire);
                    if consumed.saturating_sub(prev_credited) >= quarter {
                        let grant = consumed - prev_credited;
                        credited_w.store(consumed, Ordering::Release);
                        if !cancelled_w.load(Ordering::Acquire) {
                            send_control(&ws_w, ControlOut::Credit { id, bytes: grant });
                        }
                    }
                }
            });

            // Reader task: reads from TCP socket only while outbound credit `room > 0`.
            let mux_r = Arc::clone(&mux);
            let ws_r = mux.ws_tx.clone();
            let room_r = room.clone();
            let notify_r = room_notify.clone();
            let cancelled_r = cancelled.clone();
            let read_task = tokio::spawn(async move {
                let mut buf = vec![0u8; MAX_CHUNK];
                loop {
                    if cancelled_r.load(Ordering::Acquire) {
                        return;
                    }
                    let available = room_r.load(Ordering::Acquire);
                    if available == 0 {
                        notify_r.notified().await;
                        continue;
                    }
                    let cap = available.min(MAX_CHUNK);
                    match reader.read(&mut buf[..cap]).await {
                        Ok(0) => {
                            if !cancelled_r.load(Ordering::Acquire) {
                                send_control(&ws_r, ControlOut::End { id });
                                mux_r.mark_direction_ended(id, true).await;
                            }
                            return;
                        }
                        Ok(n) => {
                            room_r.fetch_sub(n, Ordering::AcqRel);
                            if cancelled_r.load(Ordering::Acquire) {
                                return;
                            }
                            if !ws_r.data(encode_data_frame(id, &buf[..n])).await {
                                return;
                            }
                        }
                        Err(_) => {
                            mux_r.forget(id, true).await;
                            return;
                        }
                    }
                }
            });

            let mut guard = mux.state.lock().await;
            if let Some(entry) = guard.streams.get_mut(&id) {
                entry.tasks.push(write_task);
                entry.tasks.push(read_task);
            } else {
                write_task.abort();
                read_task.abort();
            }
        });

        let mut guard = self.state.lock().await;
        if let Some(entry) = guard.streams.get_mut(&id) {
            entry.tasks.push(opener);
        } else {
            opener.abort();
        }
    }

    async fn reject_opening(&self, id: u32, refused: bool, reason: &str) {
        let mut guard = self.state.lock().await;
        if guard.closed {
            return;
        }
        if let Some(entry) = guard.streams.remove(&id) {
            entry.cancelled.store(true, Ordering::Release);
            entry.room_notify.notify_waiters();
            if refused {
                send_control(&self.ws_tx, ControlOut::Refused { id, reason });
            } else {
                send_control(&self.ws_tx, ControlOut::Failed { id, reason });
            }
        }
    }

    async fn handle_credit(&self, id: u32, bytes: usize) {
        let overflow = {
            let guard = self.state.lock().await;
            if guard.closed {
                return;
            }
            let Some(entry) = guard.streams.get(&id) else {
                return;
            };
            let next = entry.room.fetch_add(bytes, Ordering::AcqRel) + bytes;
            if next > self.config.window {
                true
            } else {
                entry.room_notify.notify_one();
                false
            }
        };
        if overflow {
            self.forget(id, true).await;
        }
    }

    async fn handle_peer_end(&self, id: u32) {
        let guard = self.state.lock().await;
        if guard.closed {
            return;
        }
        if let Some(entry) = guard.streams.get(&id) {
            push_inbox(&entry.inbox, &entry.inbox_notify, None);
        }
    }

    async fn mark_direction_ended(&self, id: u32, is_read: bool) {
        let both_done = {
            let mut guard = self.state.lock().await;
            if guard.closed {
                return;
            }
            let Some(entry) = guard.streams.get_mut(&id) else {
                return;
            };
            if is_read {
                entry.read_ended = true;
            } else {
                entry.write_ended = true;
            }
            entry.read_ended && entry.write_ended
        };
        if both_done {
            self.forget(id, true).await;
        }
    }

    pub async fn forget(&self, id: u32, tell_peer: bool) {
        let removed = {
            let mut guard = self.state.lock().await;
            let entry = guard.streams.remove(&id);
            if entry.is_some() && tell_peer && !guard.closed {
                send_control(&self.ws_tx, ControlOut::Close { id });
            }
            entry
        };
        if let Some(entry) = removed {
            entry.cancelled.store(true, Ordering::Release);
            entry.room_notify.notify_waiters();
            for handle in entry.tasks {
                handle.abort();
            }
        }
    }

    pub async fn close(&self) {
        let entries: Vec<StreamEntry> = {
            let mut guard = self.state.lock().await;
            if guard.closed {
                return;
            }
            guard.closed = true;
            guard.streams.drain().map(|(_, e)| e).collect()
        };
        for entry in entries {
            entry.cancelled.store(true, Ordering::Release);
            entry.room_notify.notify_waiters();
            for handle in entry.tasks {
                handle.abort();
            }
        }
    }

    pub async fn stream_count(&self) -> usize {
        self.state.lock().await.streams.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::outgoing::OutgoingRx;
    use crate::sites::parse_network_site;
    use tokio::net::TcpListener;

    async fn next_json(rx: &mut OutgoingRx) -> serde_json::Value {
        loop {
            let msg = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .expect("timed out waiting for control frame")
                .expect("ws channel closed");
            if let Message::Text(txt) = msg {
                return serde_json::from_str(&txt).unwrap();
            }
        }
    }

    #[tokio::test]
    async fn opens_echo_stream_and_enforces_allowlist_and_flow_control() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    loop {
                        match sock.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                if sock.write_all(&buf[..n]).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                });
            }
        });

        let allow = vec![parse_network_site(&format!("127.0.0.1:{port}")).unwrap()];
        let (ws_tx, mut ws_rx) = Outgoing::channel();
        let mux = LinkMux::new(MuxConfig::new(allow), ws_tx);

        // 1. Disallowed target -> refused: not-allowed
        mux.receive_text(&format!(
            r#"{{"t":"open","id":1,"host":"127.0.0.1","port":{}}}"#,
            port.wrapping_add(1).max(1)
        ))
        .await;
        assert_eq!(
            next_json(&mut ws_rx).await,
            serde_json::json!({"t": "refused", "id": 1, "reason": "not-allowed"})
        );

        // 2. Chrome target -> refused: unsupported
        mux.receive_text(r#"{"t":"open","id":2,"chrome":true}"#)
            .await;
        assert_eq!(
            next_json(&mut ws_rx).await,
            serde_json::json!({"t": "refused", "id": 2, "reason": "unsupported"})
        );

        // 3. Allowed echo stream -> opened, echoes data, respects half-close
        mux.receive_text(&format!(
            r#"{{"t":"open","id":3,"host":"127.0.0.1","port":{port}}}"#
        ))
        .await;
        assert_eq!(
            next_json(&mut ws_rx).await,
            serde_json::json!({"t": "opened", "id": 3})
        );

        let payload = b"hello from rust connector";
        let mut frame = BytesMut::with_capacity(4 + payload.len());
        frame.put_u32(3);
        frame.put_slice(payload);
        mux.receive_binary(frame.freeze()).await;

        let echoed = tokio::time::timeout(Duration::from_secs(5), ws_rx.recv())
            .await
            .unwrap()
            .unwrap();
        match echoed {
            Message::Binary(bin) => {
                assert_eq!(u32::from_be_bytes([bin[0], bin[1], bin[2], bin[3]]), 3);
                assert_eq!(&bin[4..], payload);
            }
            other => panic!("expected binary frame, got {other:?}"),
        }

        // 4. Credit overflow -> closes stream immediately
        mux.receive_text(r#"{"t":"credit","id":3,"bytes":999999}"#)
            .await;
        assert_eq!(
            next_json(&mut ws_rx).await,
            serde_json::json!({"t": "close", "id": 3})
        );
        assert_eq!(mux.stream_count().await, 0);

        mux.close().await;
    }

    #[tokio::test]
    async fn enforces_window_overflow_on_inbound_binary() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (_sock, _) = listener.accept().await.unwrap();
            tokio::time::sleep(Duration::from_secs(5)).await;
        });

        let allow = vec![parse_network_site(&format!("127.0.0.1:{port}")).unwrap()];
        let (ws_tx, mut ws_rx) = Outgoing::channel();
        let mut cfg = MuxConfig::new(allow);
        cfg.window = 1024;
        let mux = LinkMux::new(cfg, ws_tx);

        mux.receive_text(&format!(
            r#"{{"t":"open","id":7,"host":"127.0.0.1","port":{port}}}"#
        ))
        .await;
        assert_eq!(
            next_json(&mut ws_rx).await,
            serde_json::json!({"t": "opened", "id": 7})
        );

        // Send 2048 bytes in one frame (> 1024 window) -> immediate close!
        let mut frame = BytesMut::with_capacity(4 + 2048);
        frame.put_u32(7);
        frame.put_slice(&vec![b'x'; 2048]);
        mux.receive_binary(frame.freeze()).await;

        assert_eq!(
            next_json(&mut ws_rx).await,
            serde_json::json!({"t": "close", "id": 7})
        );
        mux.close().await;
    }
}
