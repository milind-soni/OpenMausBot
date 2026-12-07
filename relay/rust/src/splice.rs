use crate::limits::TokenBucket;
use crate::log::LogEvent;
use crate::metrics::CounterName;
use crate::server::{RelayCtx, SocketCmd, WsRx, WsTx, close_code_from_u16, linger};
use crate::wire::{close, is_pass_through_code};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{Notify, mpsc};
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

const HEAVY_SLOTS: usize = 30;
const THROTTLE_BURST_S: f64 = 0.25;

/// Sliding window byte counter for heavy-session detection.
pub struct HeavyMeter {
    slots: [f64; HEAVY_SLOTS],
    slot_ms: f64,
    window_ms: f64,
    threshold_bytes: f64,
    started_at_ms: f64,
    last_slot: i64,
    total: f64,
}

impl HeavyMeter {
    pub fn new(window_ms: u64, bits_per_second: f64, started_at_ms: f64) -> Self {
        let w = window_ms as f64;
        Self {
            slots: [0.0; HEAVY_SLOTS],
            slot_ms: w / HEAVY_SLOTS as f64,
            window_ms: w,
            threshold_bytes: (bits_per_second / 8.0) * (w / 1000.0),
            started_at_ms,
            last_slot: (started_at_ms / (w / HEAVY_SLOTS as f64)).floor() as i64,
            total: 0.0,
        }
    }

    pub fn add(&mut self, bytes: f64, now_ms: f64) -> bool {
        let slot = (now_ms / self.slot_ms).floor() as i64;
        if slot > self.last_slot {
            let steps = ((slot - self.last_slot) as usize).min(HEAVY_SLOTS);
            for i in 1..=steps {
                let idx = ((self.last_slot + i as i64).rem_euclid(HEAVY_SLOTS as i64)) as usize;
                self.total -= self.slots[idx];
                self.slots[idx] = 0.0;
            }
            self.last_slot = slot;
        }
        let idx = slot.rem_euclid(HEAVY_SLOTS as i64) as usize;
        self.slots[idx] += bytes;
        self.total += bytes;
        now_ms - self.started_at_ms >= self.window_ms && self.total > self.threshold_bytes
    }
}

struct DirQueueState {
    frames: VecDeque<Bytes>,
    queued_bytes: usize,
    last_progress: Instant,
    closed: bool,
}

struct DirQueue {
    state: Mutex<DirQueueState>,
    data_notify: Notify,
    space_notify: Notify,
}

impl DirQueue {
    fn new() -> Self {
        Self {
            state: Mutex::new(DirQueueState {
                frames: VecDeque::new(),
                queued_bytes: 0,
                last_progress: Instant::now(),
                closed: false,
            }),
            data_notify: Notify::new(),
            space_notify: Notify::new(),
        }
    }

    fn push(&self, data: Bytes) -> usize {
        let mut g = self.state.lock().unwrap();
        if g.closed {
            return 0;
        }
        g.queued_bytes += data.len();
        g.frames.push_back(data);
        let q = g.queued_bytes;
        drop(g);
        self.data_notify.notify_one();
        q
    }

    fn close(&self) {
        let mut g = self.state.lock().unwrap();
        g.closed = true;
        drop(g);
        self.data_notify.notify_waiters();
        self.space_notify.notify_waiters();
    }
}

#[derive(Clone)]
enum WriterOut {
    Pong(Bytes),
    Ping,
}

#[derive(Clone, Debug)]
struct EndPlan {
    phone_code: Option<(u16, String)>,
    data_code: Option<(u16, String)>,
    terminate_phone: bool,
    terminate_data: bool,
    log_close: u16,
    /// Set when the session ends because one end closed: true for the phone, false for the host's data socket.
    closed_by: Option<bool>,
}

struct SessionShared {
    ctx: Arc<RelayCtx>,
    hid_text: String,
    hid8: String,
    started_at: Instant,
    up: AtomicU64,
    down: AtomicU64,
    phone_alive: AtomicBool,
    data_alive: AtomicBool,
    phone_paused: AtomicBool,
    data_paused: AtomicBool,
    heavy: Mutex<HeavyState>,
    end: Mutex<Option<EndPlan>>,
    end_notify: Notify,
}

struct HeavyState {
    meter: HeavyMeter,
    throttle: Option<TokenBucket>,
}

impl SessionShared {
    fn trigger_end(&self, plan: EndPlan) -> bool {
        let mut g = self.end.lock().unwrap();
        if g.is_some() {
            return false;
        }
        *g = Some(plan);
        drop(g);
        self.end_notify.notify_waiters();
        true
    }

    fn is_ended(&self) -> bool {
        self.end.lock().unwrap().is_some()
    }

    fn end_plan(&self) -> Option<EndPlan> {
        self.end.lock().unwrap().clone()
    }

    fn record_bytes(&self, bytes: usize, is_up: bool) -> (bool, u64) {
        if is_up {
            self.up.fetch_add(bytes as u64, Ordering::Relaxed);
            self.ctx
                .metrics
                .inc(CounterName::RelayBytesTotal, Some("up"), bytes as u64);
        } else {
            self.down.fetch_add(bytes as u64, Ordering::Relaxed);
            self.ctx
                .metrics
                .inc(CounterName::RelayBytesTotal, Some("down"), bytes as u64);
        }

        let crossed = {
            let mut budgets = self.ctx.budgets.lock().unwrap();
            budgets.add(&self.hid_text, bytes as u64, self.ctx.wall_seconds())
        };
        if crossed {
            self.ctx
                .metrics
                .inc(CounterName::RelayHostBudgetExceededTotal, None, 1);
            self.ctx.logger.emit(LogEvent::Budget {
                hid8: self.hid8.clone(),
            });
            self.ctx
                .close_host_sessions(&self.hid_text, close::LIMITED, "");
            return (true, 0);
        }

        let now_ms = self.ctx.now_ms();
        let mut h = self.heavy.lock().unwrap();
        if h.throttle.is_none() && h.meter.add(bytes as f64, now_ms) {
            let bytes_per_s = self.ctx.config.limits.throttle_bits_per_second / 8.0;
            h.throttle = Some(TokenBucket::new(
                bytes_per_s * THROTTLE_BURST_S,
                bytes_per_s / 1000.0,
                now_ms,
            ));
            self.ctx
                .metrics
                .inc(CounterName::RelayThrottledSessionsTotal, None, 1);
            self.ctx.logger.emit(LogEvent::Throttle {
                hid8: self.hid8.clone(),
            });
        }
        let wait_ms = if let Some(ref mut bucket) = h.throttle {
            bucket.spend(bytes as f64, now_ms)
        } else {
            0
        };
        (false, wait_ms)
    }
}

pub async fn run_spliced_session(
    ctx: Arc<RelayCtx>,
    hid_text: String,
    hid8: String,
    sid: String,
    phone_ws: crate::server::ServerWs,
    data_ws: crate::server::ServerWs,
    mut cmd_rx: mpsc::UnboundedReceiver<SocketCmd>,
) {
    let (phone_tx, phone_rx) = phone_ws.split();
    let (data_tx, data_rx) = data_ws.split();

    let now_ms = ctx.now_ms();
    let shared = Arc::new(SessionShared {
        ctx: ctx.clone(),
        hid_text: hid_text.clone(),
        hid8: hid8.clone(),
        started_at: Instant::now(),
        up: AtomicU64::new(0),
        down: AtomicU64::new(0),
        phone_alive: AtomicBool::new(true),
        data_alive: AtomicBool::new(true),
        phone_paused: AtomicBool::new(false),
        data_paused: AtomicBool::new(false),
        heavy: Mutex::new(HeavyState {
            meter: HeavyMeter::new(
                ctx.config.limits.heavy_window_ms,
                ctx.config.limits.heavy_bits_per_second,
                now_ms,
            ),
            throttle: None,
        }),
        end: Mutex::new(None),
        end_notify: Notify::new(),
    });

    // Registered before any task can end the session, so the end is never missed (notify_waiters keeps no permit).
    let ended = shared.end_notify.notified();
    tokio::pin!(ended);
    ended.as_mut().enable();

    let p2d = Arc::new(DirQueue::new());
    let d2p = Arc::new(DirQueue::new());
    let (phone_ctrl_tx, phone_ctrl_rx) = mpsc::unbounded_channel::<WriterOut>();
    let (data_ctrl_tx, data_ctrl_rx) = mpsc::unbounded_channel::<WriterOut>();

    let w_phone = tokio::spawn(run_writer(
        phone_tx,
        d2p.clone(),
        phone_ctrl_rx,
        shared.clone(),
        true,
    ));
    let w_data = tokio::spawn(run_writer(
        data_tx,
        p2d.clone(),
        data_ctrl_rx,
        shared.clone(),
        false,
    ));
    let r_phone = tokio::spawn(run_reader(
        phone_rx,
        p2d.clone(),
        phone_ctrl_tx.clone(),
        shared.clone(),
        true,
    ));
    let r_data = tokio::spawn(run_reader(
        data_rx,
        d2p.clone(),
        data_ctrl_tx.clone(),
        shared.clone(),
        false,
    ));

    let ping_interval = Duration::from_millis(ctx.config.limits.ping_interval_ms);
    let pong_timeout = Duration::from_millis(ctx.config.limits.pong_timeout_ms);
    let hb_shared = shared.clone();
    let hb_phone_tx = phone_ctrl_tx.clone();
    let hb_data_tx = data_ctrl_tx.clone();
    let hb_task = tokio::spawn(async move {
        let mut ticker =
            tokio::time::interval_at(tokio::time::Instant::now() + ping_interval, ping_interval);
        loop {
            tokio::select! {
                _ = hb_shared.end_notify.notified() => break,
                _ = ticker.tick() => {
                    if hb_shared.is_ended() { break; }
                    if !hb_shared.phone_paused.load(Ordering::Relaxed) {
                        hb_shared.phone_alive.store(false, Ordering::Relaxed);
                        let _ = hb_phone_tx.send(WriterOut::Ping);
                    }
                    if !hb_shared.data_paused.load(Ordering::Relaxed) {
                        hb_shared.data_alive.store(false, Ordering::Relaxed);
                        let _ = hb_data_tx.send(WriterOut::Ping);
                    }
                    tokio::select! {
                        _ = hb_shared.end_notify.notified() => break,
                        _ = tokio::time::sleep(pong_timeout) => {}
                    }
                    if hb_shared.is_ended() { break; }
                    let phone_dead = !hb_shared.phone_alive.load(Ordering::Relaxed)
                        && !hb_shared.phone_paused.load(Ordering::Relaxed);
                    let data_dead = !hb_shared.data_alive.load(Ordering::Relaxed)
                        && !hb_shared.data_paused.load(Ordering::Relaxed);
                    if phone_dead {
                        hb_shared.ctx.metrics.inc(CounterName::RelayPongTimeoutsTotal, None, 1);
                        hb_shared.trigger_end(EndPlan {
                            phone_code: None,
                            data_code: Some((1001, String::new())),
                            terminate_phone: true,
                            terminate_data: false,
                            log_close: 1006,
                            closed_by: None,
                        });
                        break;
                    }
                    if data_dead {
                        hb_shared.ctx.metrics.inc(CounterName::RelayPongTimeoutsTotal, None, 1);
                        hb_shared.trigger_end(EndPlan {
                            phone_code: Some((1001, String::new())),
                            data_code: None,
                            terminate_phone: false,
                            terminate_data: true,
                            log_close: 1006,
                            closed_by: None,
                        });
                        break;
                    }
                }
            }
        }
    });

    // Wait for either an external command (drain / revoke / budget) or the session ending naturally.
    loop {
        if shared.is_ended() {
            break;
        }
        tokio::select! {
            _ = &mut ended => break,
            cmd = cmd_rx.recv() => {
                match cmd {
                    Some(SocketCmd::Close { code, reason }) => {
                        shared.trigger_end(EndPlan {
                            phone_code: Some((code, reason.clone())),
                            data_code: Some((code, reason)),
                            terminate_phone: false,
                            terminate_data: false,
                            log_close: code,
                            closed_by: None,
                        });
                        break;
                    }
                    Some(SocketCmd::Terminate) => {
                        shared.trigger_end(EndPlan {
                            phone_code: None,
                            data_code: None,
                            terminate_phone: true,
                            terminate_data: true,
                            log_close: 1006,
                            closed_by: None,
                        });
                        break;
                    }
                    Some(SocketCmd::Text(_)) => {}
                    None => {
                        (&mut ended).await;
                        break;
                    }
                }
            }
        }
    }

    p2d.close();
    d2p.close();
    hb_task.abort();

    // The session is over for the host's count and the log now; its sockets may take up to the close grace to finish.
    ctx.remove_session(&hid_text, &sid);
    let plan = shared.end_plan();
    ctx.logger.emit(LogEvent::Session {
        hid8,
        dur_s: shared.started_at.elapsed().as_secs(),
        up: shared.up.load(Ordering::Relaxed),
        down: shared.down.load(Ordering::Relaxed),
        close: plan.as_ref().map(|p| p.log_close).unwrap_or(1006),
    });

    // Readers stop on the end and hand back their half; writers send the close frame and hand back theirs. A side
    // that is not cut hard and whose peer has not closed yet then lingers, so the close frame is read before the socket
    // goes (see `linger`).
    let grace = Duration::from_millis(ctx.config.limits.close_grace_ms);
    let started = Instant::now();
    let handles = [
        r_phone.abort_handle(),
        r_data.abort_handle(),
        w_phone.abort_handle(),
        w_data.abort_handle(),
    ];
    let joined = tokio::time::timeout(grace, async {
        (r_phone.await, r_data.await, w_phone.await, w_data.await)
    })
    .await;
    let Ok((Ok(rp), Ok(rd), Ok(wp), Ok(wd))) = joined else {
        for h in handles {
            h.abort();
        }
        return;
    };
    let (terminate_phone, terminate_data) = plan
        .as_ref()
        .map(|p| (p.terminate_phone, p.terminate_data))
        .unwrap_or((true, true));
    let rest = grace.saturating_sub(started.elapsed());
    let side = |done: ReaderDone, tx: WsTx, terminate: bool| async move {
        if terminate || done.peer_gone {
            return;
        }
        if let Ok(mut ws) = done.rx.reunite(tx) {
            linger(ws.get_mut(), rest).await;
        }
    };
    tokio::join!(side(rp, wp, terminate_phone), side(rd, wd, terminate_data));
}

/// What a reader hands back when it stops: its half of the socket, and whether the peer already closed or failed (then
/// there is nothing to wait for).
struct ReaderDone {
    rx: WsRx,
    peer_gone: bool,
}

async fn run_reader(
    mut rx: WsRx,
    dst: Arc<DirQueue>,
    self_ctrl: mpsc::UnboundedSender<WriterOut>,
    shared: Arc<SessionShared>,
    is_phone: bool,
) -> ReaderDone {
    let high_water = shared.ctx.config.limits.high_water_bytes;
    let low_water = shared.ctx.config.limits.low_water_bytes;
    let wedge_dur = Duration::from_millis(shared.ctx.config.limits.wedge_ms);
    let mut peer_gone = false;
    let ended = shared.end_notify.notified();
    tokio::pin!(ended);
    ended.as_mut().enable();

    loop {
        if shared.is_ended() {
            break;
        }
        let next_msg = tokio::select! {
            _ = &mut ended => break,
            m = rx.next() => m,
        };
        if shared.is_ended() {
            break;
        }
        match next_msg {
            Some(Ok(Message::Binary(data))) => {
                if is_phone {
                    shared.phone_alive.store(true, Ordering::Relaxed);
                } else {
                    shared.data_alive.store(true, Ordering::Relaxed);
                }
                let (budget_hit, wait_ms) = shared.record_bytes(data.len(), is_phone);
                if budget_hit {
                    break;
                }
                let queued = dst.push(data);

                // Heavy-session throttle: pause reading before pulling the next frame.
                if wait_ms > 0 {
                    if is_phone {
                        shared.phone_paused.store(true, Ordering::Relaxed);
                    } else {
                        shared.data_paused.store(true, Ordering::Relaxed);
                    }
                    tokio::select! {
                        _ = &mut ended => break,
                        _ = tokio::time::sleep(Duration::from_millis(wait_ms)) => {}
                    }
                    if is_phone {
                        shared.phone_paused.store(false, Ordering::Relaxed);
                    } else {
                        shared.data_paused.store(false, Ordering::Relaxed);
                    }
                    if shared.is_ended() {
                        break;
                    }
                }

                // Backpressure: pause reading when destination queue exceeds high water.
                if queued > high_water {
                    shared
                        .ctx
                        .metrics
                        .inc(CounterName::RelayBackpressurePausesTotal, None, 1);
                    if is_phone {
                        shared.phone_paused.store(true, Ordering::Relaxed);
                    } else {
                        shared.data_paused.store(true, Ordering::Relaxed);
                    }
                    loop {
                        let space = dst.space_notify.notified();
                        tokio::pin!(space);
                        space.as_mut().enable();
                        let (still_high, last_progress) = {
                            let g = dst.state.lock().unwrap();
                            if g.closed {
                                (false, g.last_progress)
                            } else {
                                (g.queued_bytes > low_water, g.last_progress)
                            }
                        };
                        if !still_high || shared.is_ended() {
                            break;
                        }
                        let elapsed = last_progress.elapsed();
                        if elapsed >= wedge_dur {
                            shared.trigger_end(EndPlan {
                                phone_code: Some((close::LIMITED, String::new())),
                                data_code: Some((close::LIMITED, String::new())),
                                terminate_phone: false,
                                terminate_data: false,
                                log_close: close::LIMITED,
                                closed_by: None,
                            });
                            break;
                        }
                        let rem = wedge_dur - elapsed;
                        tokio::select! {
                            _ = &mut ended => break,
                            _ = &mut space => {}
                            _ = tokio::time::sleep(rem) => {}
                        }
                    }
                    if is_phone {
                        shared.phone_paused.store(false, Ordering::Relaxed);
                    } else {
                        shared.data_paused.store(false, Ordering::Relaxed);
                    }
                    if shared.is_ended() {
                        break;
                    }
                }
            }
            Some(Ok(Message::Text(_))) => {
                shared.trigger_end(EndPlan {
                    phone_code: Some((close::MALFORMED, String::new())),
                    data_code: Some((close::MALFORMED, String::new())),
                    terminate_phone: false,
                    terminate_data: false,
                    log_close: close::MALFORMED,
                    closed_by: None,
                });
                break;
            }
            Some(Ok(Message::Ping(payload))) => {
                if is_phone {
                    shared.phone_alive.store(true, Ordering::Relaxed);
                } else {
                    shared.data_alive.store(true, Ordering::Relaxed);
                }
                let _ = self_ctrl.send(WriterOut::Pong(payload));
            }
            Some(Ok(Message::Pong(_))) => {
                if is_phone {
                    shared.phone_alive.store(true, Ordering::Relaxed);
                } else {
                    shared.data_alive.store(true, Ordering::Relaxed);
                }
            }
            Some(Ok(Message::Close(frame))) => {
                peer_gone = true;
                let raw_code = frame.as_ref().map(|f| u16::from(f.code)).unwrap_or(1005);
                let forward = if is_pass_through_code(raw_code) {
                    raw_code
                } else {
                    1001
                };
                if is_phone {
                    shared.trigger_end(EndPlan {
                        phone_code: Some((raw_code, String::new())),
                        data_code: Some((forward, String::new())),
                        terminate_phone: false,
                        terminate_data: false,
                        log_close: raw_code,
                        closed_by: Some(is_phone),
                    });
                } else {
                    shared.trigger_end(EndPlan {
                        phone_code: Some((forward, String::new())),
                        data_code: Some((raw_code, String::new())),
                        terminate_phone: false,
                        terminate_data: false,
                        log_close: raw_code,
                        closed_by: Some(is_phone),
                    });
                }
                break;
            }
            Some(Ok(Message::Frame(_))) => {}
            Some(Err(WsError::Capacity(_))) => {
                if is_phone {
                    shared.trigger_end(EndPlan {
                        phone_code: Some((1009, String::new())),
                        data_code: Some((1001, String::new())),
                        terminate_phone: false,
                        terminate_data: false,
                        log_close: 1009,
                        closed_by: None,
                    });
                } else {
                    shared.trigger_end(EndPlan {
                        phone_code: Some((1001, String::new())),
                        data_code: Some((1009, String::new())),
                        terminate_phone: false,
                        terminate_data: false,
                        log_close: 1009,
                        closed_by: None,
                    });
                }
                break;
            }
            Some(Err(_)) | None => {
                peer_gone = true;
                if is_phone {
                    shared.trigger_end(EndPlan {
                        phone_code: None,
                        data_code: Some((1001, String::new())),
                        terminate_phone: true,
                        terminate_data: false,
                        log_close: 1006,
                        closed_by: None,
                    });
                } else {
                    shared.trigger_end(EndPlan {
                        phone_code: Some((1001, String::new())),
                        data_code: None,
                        terminate_phone: false,
                        terminate_data: true,
                        log_close: 1006,
                        closed_by: None,
                    });
                }
                break;
            }
        }
    }
    ReaderDone { rx, peer_gone }
}

async fn run_writer(
    mut tx: WsTx,
    queue: Arc<DirQueue>,
    mut ctrl_rx: mpsc::UnboundedReceiver<WriterOut>,
    shared: Arc<SessionShared>,
    is_phone: bool,
) -> WsTx {
    let low_water = shared.ctx.config.limits.low_water_bytes;
    let ended = shared.end_notify.notified();
    tokio::pin!(ended);
    ended.as_mut().enable();

    loop {
        // Drain any immediately available frames first.
        let mut batch = Vec::new();
        {
            let mut g = queue.state.lock().unwrap();
            while let Some(frame) = g.frames.pop_front() {
                batch.push(frame);
                if batch.len() >= 16 {
                    break;
                }
            }
        }

        if !batch.is_empty() {
            let mut total_bytes = 0usize;
            for frame in batch {
                let len = frame.len();
                if tx.feed(Message::Binary(frame)).await.is_err() {
                    let plan = if is_phone {
                        EndPlan {
                            phone_code: None,
                            data_code: Some((1001, String::new())),
                            terminate_phone: true,
                            terminate_data: false,
                            log_close: 1006,
                            closed_by: None,
                        }
                    } else {
                        EndPlan {
                            phone_code: Some((1001, String::new())),
                            data_code: None,
                            terminate_phone: false,
                            terminate_data: true,
                            log_close: 1006,
                            closed_by: None,
                        }
                    };
                    shared.trigger_end(plan);
                    return tx;
                }
                total_bytes += len;
            }
            if tx.flush().await.is_err() {
                let plan = if is_phone {
                    EndPlan {
                        phone_code: None,
                        data_code: Some((1001, String::new())),
                        terminate_phone: true,
                        terminate_data: false,
                        log_close: 1006,
                        closed_by: None,
                    }
                } else {
                    EndPlan {
                        phone_code: Some((1001, String::new())),
                        data_code: None,
                        terminate_phone: false,
                        terminate_data: true,
                        log_close: 1006,
                        closed_by: None,
                    }
                };
                shared.trigger_end(plan);
                return tx;
            }
            if is_phone {
                shared.phone_alive.store(true, Ordering::Relaxed);
            } else {
                shared.data_alive.store(true, Ordering::Relaxed);
            }
            let should_notify = {
                let mut g = queue.state.lock().unwrap();
                g.queued_bytes = g.queued_bytes.saturating_sub(total_bytes);
                g.last_progress = Instant::now();
                g.queued_bytes <= low_water
            };
            if should_notify {
                queue.space_notify.notify_waiters();
            }
            continue;
        }

        if shared.is_ended() {
            break;
        }

        tokio::select! {
            _ = &mut ended => break,
            _ = queue.data_notify.notified() => {}
            ctrl = ctrl_rx.recv() => {
                if let Some(msg) = ctrl {
                    let ws_msg = match msg {
                        WriterOut::Ping => Message::Ping(Bytes::new()),
                        WriterOut::Pong(p) => Message::Pong(p),
                    };
                    if tx.send(ws_msg).await.is_err() {
                        break;
                    }
                }
            }
        }
    }

    // Send final close frame if instructed and not hard-terminating.
    if let Some(plan) = shared.end_plan() {
        let (terminate, close_spec) = if is_phone {
            (plan.terminate_phone, plan.phone_code)
        } else {
            (plan.terminate_data, plan.data_code)
        };
        // Whatever the other end sent before the session ended goes out before the close, as on the Node relay (it
        // forwards each message as it arrives): a host's last record before its 4001 is how a phone learns it was
        // removed. Not to a side that closed itself: it is done reading, and only the close echo goes back.
        if !terminate && plan.closed_by != Some(is_phone) {
            let rest: Vec<Bytes> = queue.state.lock().unwrap().frames.drain(..).collect();
            for frame in rest {
                if tx.feed(Message::Binary(frame)).await.is_err() {
                    break;
                }
            }
            let _ = tx.flush().await;
        }
        if !terminate && let Some((code, reason)) = close_spec {
            // The side that closed gets its own code back, as the close handshake echo: not a close the relay made, so
            // not counted (the Node relay's ws library echoes it the same way). A close that carried no code (1005) is
            // echoed with none; 1006 is never sent.
            let echo = plan.closed_by == Some(is_phone);
            if code == 1005 {
                let _ = tx.send(Message::Close(None)).await;
            } else if code != 1006 {
                if !echo {
                    shared
                        .ctx
                        .metrics
                        .inc_code(CounterName::RelayClosesTotal, code);
                }
                let _ = tx
                    .send(Message::Close(Some(CloseFrame {
                        code: close_code_from_u16(code),
                        reason: reason.into(),
                    })))
                    .await;
            }
            let _ = tx.flush().await;
        }
    }
    tx
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn heavy_meter_behavior() {
        let window = 30 * 60_000;
        let per_ms = 50e6 / 8.0 / 1000.0;

        let mut meter = HeavyMeter::new(window, 50e6, 0.0);
        let mut heavy = false;
        let mut t = 0u64;
        while t <= window + 30_000 {
            heavy = meter.add(per_ms * 1000.0 * 1.1, t as f64);
            t += 1000;
        }
        assert!(heavy);

        let mut young = HeavyMeter::new(window, 50e6, 0.0);
        assert!(!young.add(1e12, (window - 1) as f64));

        let mut under = HeavyMeter::new(window, 50e6, 0.0);
        let mut h2 = false;
        let mut t2 = 1000u64;
        while t2 <= window + 60_000 {
            h2 = under.add(per_ms * 1000.0 * 0.95, t2 as f64);
            t2 += 1000;
        }
        assert!(!h2);

        let mut old = HeavyMeter::new(window, 50e6, 0.0);
        old.add(1e12, 0.0);
        assert!(!old.add(1.0, (window + window / 30) as f64));
    }
}
