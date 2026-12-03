use crate::limits::TokenBucket;
use crate::log::{hid8, LogEvent};
use crate::metrics::{CounterName, PeakName};
use crate::server::{
    close_ws, read_first_message, send_text_ws, FirstMessage, RelayCtx, ServerWs, SocketCmd,
    SocketGuard, SplicedData,
};
use crate::splice::run_spliced_session;
use crate::token::verify_token;
use crate::wire::{
    close, encode_b64u, parse_admit, parse_auth, parse_data, parse_object, parse_phone_hello,
    sha256,
};
use futures_util::{SinkExt, StreamExt};
use rand::RngCore;
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

const DAY_S: i64 = 86_400;

pub enum SessionSlot {
    Pending {
        adm_hash: [u8; 32],
        splice_tx: Option<oneshot::Sender<SplicedData>>,
        cmd_tx: mpsc::UnboundedSender<SocketCmd>,
    },
    Spliced {
        adm_hash: [u8; 32],
        cmd_tx: mpsc::UnboundedSender<SocketCmd>,
    },
}

impl SessionSlot {
    pub fn adm_hash(&self) -> &[u8; 32] {
        match self {
            SessionSlot::Pending { adm_hash, .. } => adm_hash,
            SessionSlot::Spliced { adm_hash, .. } => adm_hash,
        }
    }

    pub fn cmd_tx(&self) -> &mpsc::UnboundedSender<SocketCmd> {
        match self {
            SessionSlot::Pending { cmd_tx, .. } => cmd_tx,
            SessionSlot::Spliced { cmd_tx, .. } => cmd_tx,
        }
    }

    pub fn is_spliced(&self) -> bool {
        matches!(self, SessionSlot::Spliced { .. })
    }
}

pub struct HostEntry {
    pub hid: [u8; 16],
    pub hid_text: String,
    pub hid8: String,
    pub control_id: Option<u64>,
    pub control_tx: Option<mpsc::UnboundedSender<SocketCmd>>,
    pub admission: Vec<[u8; 32]>,
    pub sessions: HashMap<String, SessionSlot>,
}

pub struct Hosts {
    by_hid: HashMap<String, HostEntry>,
    admission_max: usize,
    dummy_slot: [u8; 32],
}

impl Hosts {
    pub fn new(admission_max: usize) -> Self {
        Self {
            by_hid: HashMap::new(),
            admission_max,
            dummy_slot: [0u8; 32],
        }
    }

    pub fn entry_mut(&mut self, hid: [u8; 16], hid_text: &str) -> &mut HostEntry {
        self.by_hid
            .entry(hid_text.to_owned())
            .or_insert_with(|| HostEntry {
                hid,
                hid_text: hid_text.to_owned(),
                hid8: hid8(&hid),
                control_id: None,
                control_tx: None,
                admission: Vec::new(),
                sessions: HashMap::new(),
            })
    }

    pub fn get(&self, hid_text: &str) -> Option<&HostEntry> {
        self.by_hid.get(hid_text)
    }

    pub fn get_mut(&mut self, hid_text: &str) -> Option<&mut HostEntry> {
        self.by_hid.get_mut(hid_text)
    }

    pub fn release_if_empty(&mut self, hid_text: &str) {
        if let Some(entry) = self.by_hid.get(hid_text) {
            if entry.control_id.is_none() && entry.sessions.is_empty() {
                self.by_hid.remove(hid_text);
            }
        }
    }

    /// Constant-time membership check across all `admission_max` slots even when host is absent/offline.
    pub fn admitted(&self, hid_text: &str, hash: &[u8; 32]) -> bool {
        let entry = self.by_hid.get(hid_text);
        let online = entry.and_then(|e| e.control_id).is_some();
        let set_len = entry.map(|e| e.admission.len()).unwrap_or(0);
        let mut matched: u8 = 0;
        for i in 0..self.admission_max {
            let live = i < set_len;
            let slot = if live {
                &entry.unwrap().admission[i]
            } else {
                &self.dummy_slot
            };
            let eq: u8 = slot.ct_eq(hash).unwrap_u8();
            matched |= eq & (live as u8);
        }
        online && matched == 1
    }

    pub fn connected_count(&self) -> usize {
        self.by_hid.values().filter(|e| e.control_id.is_some()).count()
    }

    pub fn pending_count(&self) -> usize {
        self.by_hid
            .values()
            .map(|e| e.sessions.values().filter(|s| !s.is_spliced()).count())
            .sum()
    }

    pub fn spliced_count(&self) -> usize {
        self.by_hid
            .values()
            .map(|e| e.sessions.values().filter(|s| s.is_spliced()).count())
            .sum()
    }

    pub fn all_entries(&self) -> impl Iterator<Item = &HostEntry> {
        self.by_hid.values()
    }
}

struct BudgetEntry {
    day: i64,
    bytes: u64,
    exceeded: bool,
}

pub struct HostBudgets {
    per_host: HashMap<String, BudgetEntry>,
    limit_bytes: u64,
}

impl HostBudgets {
    pub fn new(limit_bytes: u64) -> Self {
        Self {
            per_host: HashMap::new(),
            limit_bytes,
        }
    }

    fn day(wall_seconds: f64) -> i64 {
        (wall_seconds.floor() as i64).div_euclid(DAY_S)
    }

    pub fn over(&self, hid_text: &str, wall_seconds: f64) -> bool {
        let today = Self::day(wall_seconds);
        self.per_host
            .get(hid_text)
            .map(|e| e.day == today && e.exceeded)
            .unwrap_or(false)
    }

    /// Returns true once when a host crosses its daily byte budget.
    pub fn add(&mut self, hid_text: &str, bytes: u64, wall_seconds: f64) -> bool {
        let today = Self::day(wall_seconds);
        let entry = self
            .per_host
            .entry(hid_text.to_owned())
            .or_insert(BudgetEntry {
                day: today,
                bytes: 0,
                exceeded: false,
            });
        if entry.day != today {
            entry.day = today;
            entry.bytes = 0;
            entry.exceeded = false;
        }
        entry.bytes = entry.bytes.saturating_add(bytes);
        if entry.exceeded || entry.bytes <= self.limit_bytes {
            return false;
        }
        entry.exceeded = true;
        true
    }

    pub fn sweep(&mut self, wall_seconds: f64) {
        let today = Self::day(wall_seconds);
        self.per_host.retain(|_, e| e.day == today);
    }
}

fn contains_hash(set: &[[u8; 32]], target: &[u8; 32]) -> bool {
    let mut found: u8 = 0;
    for slot in set {
        found |= slot.ct_eq(target).unwrap_u8();
    }
    found == 1
}

/// `/v1/host` — host control socket.
pub async fn handle_control(
    ctx: Arc<RelayCtx>,
    mut ws: ServerWs,
    socket_id: u64,
    mut idle_cmd_rx: mpsc::UnboundedReceiver<SocketCmd>,
    _guard: SocketGuard,
) {
    let first = match read_first_message(&mut ws, &ctx, &mut idle_cmd_rx).await {
        FirstMessage::Json(obj) => obj,
        FirstMessage::Oversized => {
            close_ws(&mut ws, &ctx, 1009, "").await;
            return;
        }
        FirstMessage::Invalid => {
            close_ws(&mut ws, &ctx, close::MALFORMED, "").await;
            return;
        }
        FirstMessage::ExternalClose { code, reason } => {
            close_ws(&mut ws, &ctx, code, &reason).await;
            return;
        }
        FirstMessage::Closed => return,
    };

    let Some(token_str) = parse_auth(&first) else {
        close_ws(&mut ws, &ctx, close::MALFORMED, "").await;
        return;
    };

    let claims = match verify_token(
        &token_str,
        &ctx.config.token_keys,
        ctx.wall_seconds(),
        None,
    ) {
        Ok(c) => c,
        Err(reason) => {
            ctx.metrics
                .inc(CounterName::RelayTokenRejectedTotal, Some(reason.as_str()), 1);
            close_ws(&mut ws, &ctx, close::TOKEN_INVALID, "").await;
            return;
        }
    };

    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<SocketCmd>();
    let hid_text = claims.hid_text.clone();
    let host_hid8 = hid8(&claims.hid);

    // Register control socket and replace any prior control socket with 4409.
    let (prev_tx, connected_now) = {
        let mut hosts = ctx.hosts.lock().unwrap();
        let entry = hosts.entry_mut(claims.hid, &hid_text);
        let prev = entry.control_tx.replace(cmd_tx.clone());
        entry.control_id = Some(socket_id);
        entry.admission.clear();
        let connected = hosts.connected_count() as u64;
        (prev, connected)
    };
    ctx.unregister_idle(socket_id);
    ctx.metrics
        .peak(PeakName::HostsConnected, connected_now, ctx.wall_seconds());

    if let Some(prev) = prev_tx {
        let _ = prev.send(SocketCmd::Close {
            code: close::REPLACED,
            reason: String::new(),
        });
    }

    let hello = json!({
        "t": "hello",
        "v": 1,
        "node": ctx.config.node,
        "sessionsMax": ctx.config.limits.host_sessions_max,
    })
    .to_string();
    if !send_text_ws(&mut ws, hello).await {
        cleanup_control(&ctx, &hid_text, socket_id, &host_hid8, Instant::now(), 1006);
        return;
    }

    let started = Instant::now();
    let mut bucket = TokenBucket::new(
        ctx.config.limits.control_burst,
        ctx.config.limits.control_per_second / 1000.0,
        ctx.now_ms(),
    );

    let mut admitted_once = false;
    let admit_sleep =
        tokio::time::sleep(Duration::from_millis(ctx.config.limits.admit_deadline_ms));
    tokio::pin!(admit_sleep);

    let mut exp_secs = claims.exp;
    let expiry_dur = expiry_duration(exp_secs, ctx.wall_seconds());
    let expiry_sleep = tokio::time::sleep(expiry_dur);
    tokio::pin!(expiry_sleep);

    let ping_interval = Duration::from_millis(ctx.config.limits.ping_interval_ms);
    let pong_timeout = Duration::from_millis(ctx.config.limits.pong_timeout_ms);
    let mut ping_ticker = tokio::time::interval_at(
        tokio::time::Instant::now() + ping_interval,
        ping_interval,
    );
    let mut awaiting_pong = false;
    let pong_sleep = tokio::time::sleep(Duration::from_secs(86_400 * 365));
    tokio::pin!(pong_sleep);

    let mut final_close: u16 = 1006;

    loop {
        tokio::select! {
            _ = &mut admit_sleep, if !admitted_once => {
                final_close = close::MALFORMED;
                close_ws(&mut ws, &ctx, close::MALFORMED, "").await;
                break;
            }
            _ = &mut expiry_sleep => {
                final_close = close::TOKEN_INVALID;
                close_ws(&mut ws, &ctx, close::TOKEN_INVALID, "").await;
                break;
            }
            _ = ping_ticker.tick() => {
                if !awaiting_pong {
                    if ws.send(Message::Ping(bytes::Bytes::new())).await.is_err() {
                        break;
                    }
                    awaiting_pong = true;
                    pong_sleep.as_mut().reset(tokio::time::Instant::now() + pong_timeout);
                }
            }
            _ = &mut pong_sleep, if awaiting_pong => {
                ctx.metrics.inc(CounterName::RelayPongTimeoutsTotal, None, 1);
                final_close = 1006;
                break;
            }
            cmd = cmd_rx.recv() => {
                match cmd {
                    Some(SocketCmd::Text(t)) => {
                        if !send_text_ws(&mut ws, t).await {
                            break;
                        }
                    }
                    Some(SocketCmd::Close { code, reason }) => {
                        final_close = code;
                        close_ws(&mut ws, &ctx, code, &reason).await;
                        break;
                    }
                    Some(SocketCmd::Terminate) => {
                        final_close = 1006;
                        break;
                    }
                    None => break,
                }
            }
            msg = ws.next() => {
                match msg {
                    Some(Ok(Message::Text(text))) => {
                        awaiting_pong = false;
                        if !bucket.take(1.0, ctx.now_ms()) {
                            final_close = close::LIMITED;
                            close_ws(&mut ws, &ctx, close::LIMITED, "").await;
                            break;
                        }
                        if text.len() > ctx.config.limits.auth_message_bytes {
                            final_close = close::MALFORMED;
                            close_ws(&mut ws, &ctx, close::MALFORMED, "").await;
                            break;
                        }
                        let Some(obj) = parse_object(&text) else {
                            final_close = close::MALFORMED;
                            close_ws(&mut ws, &ctx, close::MALFORMED, "").await;
                            break;
                        };
                        if let Some(refresh_token) = parse_auth(&obj) {
                            match verify_token(
                                &refresh_token,
                                &ctx.config.token_keys,
                                ctx.wall_seconds(),
                                Some(&hid_text),
                            ) {
                                Ok(refreshed) => {
                                    exp_secs = refreshed.exp;
                                    let d = expiry_duration(exp_secs, ctx.wall_seconds());
                                    expiry_sleep.as_mut().reset(tokio::time::Instant::now() + d);
                                    let reply = json!({
                                        "t": "hello",
                                        "v": 1,
                                        "node": ctx.config.node,
                                        "sessionsMax": ctx.config.limits.host_sessions_max,
                                    }).to_string();
                                    if !send_text_ws(&mut ws, reply).await {
                                        break;
                                    }
                                }
                                Err(reason) => {
                                    ctx.metrics.inc(CounterName::RelayTokenRejectedTotal, Some(reason.as_str()), 1);
                                    final_close = close::TOKEN_INVALID;
                                    close_ws(&mut ws, &ctx, close::TOKEN_INVALID, "").await;
                                    break;
                                }
                            }
                            continue;
                        }
                        if let Some(set) = parse_admit(&obj, ctx.config.limits.admission_max) {
                            admitted_once = true;
                            let to_close = {
                                let mut hosts = ctx.hosts.lock().unwrap();
                                let mut revoked = Vec::new();
                                if let Some(entry) = hosts.get_mut(&hid_text) {
                                    if entry.control_id == Some(socket_id) {
                                        entry.admission = set;
                                        for slot in entry.sessions.values() {
                                            if !contains_hash(&entry.admission, slot.adm_hash()) {
                                                revoked.push(slot.cmd_tx().clone());
                                            }
                                        }
                                    }
                                }
                                revoked
                            };
                            for tx in to_close {
                                let _ = tx.send(SocketCmd::Close {
                                    code: close::NOT_FOUND,
                                    reason: String::new(),
                                });
                            }
                            continue;
                        }
                        final_close = close::MALFORMED;
                        close_ws(&mut ws, &ctx, close::MALFORMED, "").await;
                        break;
                    }
                    Some(Ok(Message::Binary(_))) => {
                        final_close = close::MALFORMED;
                        close_ws(&mut ws, &ctx, close::MALFORMED, "").await;
                        break;
                    }
                    Some(Ok(Message::Ping(p))) => {
                        awaiting_pong = false;
                        if ws.send(Message::Pong(p)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {
                        awaiting_pong = false;
                    }
                    Some(Ok(Message::Close(frame))) => {
                        final_close = frame.as_ref().map(|f| u16::from(f.code)).unwrap_or(1005);
                        let _ = ws.close(None).await;
                        break;
                    }
                    Some(Ok(Message::Frame(_))) => {}
                    Some(Err(WsError::Capacity(_))) => {
                        final_close = 1009;
                        close_ws(&mut ws, &ctx, 1009, "").await;
                        break;
                    }
                    Some(Err(_)) | None => {
                        final_close = 1006;
                        break;
                    }
                }
            }
        }
    }

    cleanup_control(&ctx, &hid_text, socket_id, &host_hid8, started, final_close);
}

fn cleanup_control(
    ctx: &RelayCtx,
    hid_text: &str,
    socket_id: u64,
    host_hid8: &str,
    started: Instant,
    close_code: u16,
) {
    {
        let mut hosts = ctx.hosts.lock().unwrap();
        if let Some(entry) = hosts.get_mut(hid_text) {
            if entry.control_id == Some(socket_id) {
                entry.control_id = None;
                entry.control_tx = None;
                entry.admission.clear();
            }
        }
        hosts.release_if_empty(hid_text);
    }
    ctx.logger.emit(LogEvent::Host {
        hid8: host_hid8.to_owned(),
        dur_s: started.elapsed().as_secs(),
        close: close_code,
    });
}

fn expiry_duration(exp_secs: i64, now_secs: f64) -> Duration {
    let rem_ms = ((exp_secs as f64 - now_secs) * 1000.0).max(0.0);
    let clamped = rem_ms.min(2_000_000_000.0) as u64;
    Duration::from_millis(clamped)
}

/// `/v1/phone` — phone connection.
pub async fn handle_phone(
    ctx: Arc<RelayCtx>,
    mut ws: ServerWs,
    socket_id: u64,
    mut idle_cmd_rx: mpsc::UnboundedReceiver<SocketCmd>,
    _guard: SocketGuard,
) {
    let first = match read_first_message(&mut ws, &ctx, &mut idle_cmd_rx).await {
        FirstMessage::Json(obj) => obj,
        FirstMessage::Oversized => {
            close_ws(&mut ws, &ctx, 1009, "").await;
            return;
        }
        FirstMessage::Invalid => {
            close_ws(&mut ws, &ctx, close::MALFORMED, "").await;
            return;
        }
        FirstMessage::ExternalClose { code, reason } => {
            close_ws(&mut ws, &ctx, code, &reason).await;
            return;
        }
        FirstMessage::Closed => return,
    };

    let Some(hello) = parse_phone_hello(&first) else {
        close_ws(&mut ws, &ctx, close::MALFORMED, "").await;
        return;
    };

    let adm_hash = sha256(&hello.adm);
    let mut sid_bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut sid_bytes);
    let sid = encode_b64u(&sid_bytes);
    let host_hid8 = hid8(&hello.hid);

    let (splice_tx, mut splice_rx) = oneshot::channel::<SplicedData>();
    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<SocketCmd>();

    enum PhoneGate {
        NotFound,
        Limited,
        Open(mpsc::UnboundedSender<SocketCmd>),
    }

    let gate = {
        let over_budget = ctx
            .budgets
            .lock()
            .unwrap()
            .over(&hello.hid_text, ctx.wall_seconds());
        let mut hosts = ctx.hosts.lock().unwrap();
        if !hosts.admitted(&hello.hid_text, &adm_hash) {
            PhoneGate::NotFound
        } else {
            let entry = hosts.get_mut(&hello.hid_text).unwrap();
            if entry.sessions.len() >= ctx.config.limits.host_sessions_max || over_budget {
                PhoneGate::Limited
            } else if let Some(ctrl_tx) = entry.control_tx.clone() {
                entry.sessions.insert(
                    sid.clone(),
                    SessionSlot::Pending {
                        adm_hash,
                        splice_tx: Some(splice_tx),
                        cmd_tx: cmd_tx.clone(),
                    },
                );
                PhoneGate::Open(ctrl_tx)
            } else {
                PhoneGate::NotFound
            }
        }
    };

    match gate {
        PhoneGate::NotFound => {
            close_ws(&mut ws, &ctx, close::NOT_FOUND, "").await;
            return;
        }
        PhoneGate::Limited => {
            close_ws(&mut ws, &ctx, close::LIMITED, "").await;
            return;
        }
        PhoneGate::Open(ctrl_tx) => {
            ctx.unregister_idle(socket_id);
            let open_msg = json!({ "t": "open", "sid": sid }).to_string();
            let _ = ctrl_tx.send(SocketCmd::Text(open_msg));
        }
    }

    let open_sleep = tokio::time::sleep(Duration::from_millis(ctx.config.limits.open_deadline_ms));
    tokio::pin!(open_sleep);

    let spliced = loop {
        tokio::select! {
            res = &mut splice_rx => {
                match res {
                    Ok(d) => break Some(d),
                    Err(_) => break None,
                }
            }
            _ = &mut open_sleep => {
                ctx.remove_session(&hello.hid_text, &sid);
                close_ws(&mut ws, &ctx, close::NO_DATA_SOCKET, "").await;
                return;
            }
            cmd = cmd_rx.recv() => {
                match cmd {
                    Some(SocketCmd::Close { code, reason }) => {
                        ctx.remove_session(&hello.hid_text, &sid);
                        close_ws(&mut ws, &ctx, code, &reason).await;
                        return;
                    }
                    Some(SocketCmd::Terminate) => {
                        ctx.remove_session(&hello.hid_text, &sid);
                        return;
                    }
                    Some(SocketCmd::Text(_)) => {}
                    None => {
                        ctx.remove_session(&hello.hid_text, &sid);
                        return;
                    }
                }
            }
            msg = ws.next() => {
                match msg {
                    Some(Ok(Message::Ping(p))) => {
                        if ws.send(Message::Pong(p)).await.is_err() {
                            ctx.remove_session(&hello.hid_text, &sid);
                            return;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) | None | Some(Err(WsError::ConnectionClosed)) => {
                        ctx.remove_session(&hello.hid_text, &sid);
                        return;
                    }
                    Some(Err(WsError::Capacity(_))) => {
                        ctx.remove_session(&hello.hid_text, &sid);
                        close_ws(&mut ws, &ctx, 1009, "").await;
                        return;
                    }
                    Some(Ok(_)) | Some(Err(_)) => {
                        ctx.remove_session(&hello.hid_text, &sid);
                        close_ws(&mut ws, &ctx, close::MALFORMED, "").await;
                        return;
                    }
                }
            }
        }
    };

    let Some(SplicedData {
        ws: data_ws,
        _guard: _data_guard,
    }) = spliced
    else {
        ctx.remove_session(&hello.hid_text, &sid);
        return;
    };

    if !send_text_ws(&mut ws, r#"{"t":"ready"}"#.to_owned()).await {
        ctx.remove_session(&hello.hid_text, &sid);
        let mut dws = data_ws;
        close_ws(&mut dws, &ctx, 1001, "").await;
        return;
    }

    ctx.metrics.inc(CounterName::RelaySessionsTotal, None, 1);
    let spliced_now = ctx.hosts.lock().unwrap().spliced_count() as u64;
    ctx.metrics
        .peak(PeakName::SessionsSpliced, spliced_now, ctx.wall_seconds());

    run_spliced_session(ctx, hello.hid_text, host_hid8, sid, ws, data_ws, cmd_rx).await;
}

/// `/v1/host/data` — host data socket claiming a pending `sid`.
pub async fn handle_data(
    ctx: Arc<RelayCtx>,
    mut ws: ServerWs,
    socket_id: u64,
    mut idle_cmd_rx: mpsc::UnboundedReceiver<SocketCmd>,
    guard: SocketGuard,
) {
    let first = match read_first_message(&mut ws, &ctx, &mut idle_cmd_rx).await {
        FirstMessage::Json(obj) => obj,
        FirstMessage::Oversized => {
            close_ws(&mut ws, &ctx, 1009, "").await;
            return;
        }
        FirstMessage::Invalid => {
            close_ws(&mut ws, &ctx, close::MALFORMED, "").await;
            return;
        }
        FirstMessage::ExternalClose { code, reason } => {
            close_ws(&mut ws, &ctx, code, &reason).await;
            return;
        }
        FirstMessage::Closed => return,
    };

    let Some(claim) = parse_data(&first) else {
        close_ws(&mut ws, &ctx, close::MALFORMED, "").await;
        return;
    };

    let claims = match verify_token(
        &claim.token,
        &ctx.config.token_keys,
        ctx.wall_seconds(),
        None,
    ) {
        Ok(c) => c,
        Err(reason) => {
            ctx.metrics
                .inc(CounterName::RelayTokenRejectedTotal, Some(reason.as_str()), 1);
            close_ws(&mut ws, &ctx, close::TOKEN_INVALID, "").await;
            return;
        }
    };

    let splice_tx = {
        let mut hosts = ctx.hosts.lock().unwrap();
        let mut tx_out = None;
        if let Some(entry) = hosts.get_mut(&claims.hid_text) {
            if let Some(slot) = entry.sessions.get_mut(&claim.sid) {
                if let SessionSlot::Pending {
                    adm_hash,
                    splice_tx,
                    cmd_tx,
                } = slot
                {
                    if let Some(tx) = splice_tx.take() {
                        let hash = *adm_hash;
                        let cmd = cmd_tx.clone();
                        *slot = SessionSlot::Spliced {
                            adm_hash: hash,
                            cmd_tx: cmd,
                        };
                        tx_out = Some(tx);
                    }
                }
            }
        }
        tx_out
    };

    let Some(splice_tx) = splice_tx else {
        close_ws(&mut ws, &ctx, close::NOT_FOUND, "").await;
        return;
    };

    ctx.unregister_idle(socket_id);
    if let Err(mut returned) = splice_tx.send(SplicedData { ws, _guard: guard }) {
        ctx.remove_session(&claims.hid_text, &claim.sid);
        close_ws(&mut returned.ws, &ctx, close::NOT_FOUND, "").await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts_constant_time_admission() {
        let mut hosts = Hosts::new(32);
        let hid = [7u8; 16];
        let hid_text = encode_b64u(&hid);
        let adm = sha256(&[9u8; 32]);
        {
            let e = hosts.entry_mut(hid, &hid_text);
            e.admission = vec![sha256(&[1u8; 32]), adm];
        }
        assert!(!hosts.admitted(&hid_text, &adm), "no control socket");
        hosts.get_mut(&hid_text).unwrap().control_id = Some(1);
        assert!(hosts.admitted(&hid_text, &adm));
        assert!(!hosts.admitted(&hid_text, &sha256(&[2u8; 32])));
        assert!(!hosts.admitted("missing", &adm));
        hosts.get_mut(&hid_text).unwrap().admission.clear();
        assert!(!hosts.admitted(&hid_text, &[0u8; 32]));
    }

    #[test]
    fn host_budgets_roll_by_utc_day() {
        let mut budgets = HostBudgets::new(1000);
        let mut now = (86_400 * 20_000 + 100) as f64;
        assert!(!budgets.add("h", 999, now));
        assert!(!budgets.over("h", now));
        assert!(budgets.add("h", 2, now));
        assert!(budgets.over("h", now));
        assert!(!budgets.add("h", 2, now));
        now += 86_400.0;
        assert!(!budgets.over("h", now));
        assert!(!budgets.add("h", 1000, now));
    }
}
