use crate::log::iso_day;
use crate::wire::sha256;
use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;

const DAY_S: i64 = 86_400;
const LAG_TICK_MS: f64 = 100.0;
const LAG_SAMPLES_MAX: usize = 4_096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum CounterName {
    RelayUpgradesTotal,
    RelayRefusedTotal,
    RelayClosesTotal,
    RelayTokenRejectedTotal,
    RelayBytesTotal,
    RelaySessionsTotal,
    RelayBackpressurePausesTotal,
    RelayThrottledSessionsTotal,
    RelayHostBudgetExceededTotal,
    RelayPongTimeoutsTotal,
}

impl CounterName {
    pub const ALL: [CounterName; 10] = [
        CounterName::RelayUpgradesTotal,
        CounterName::RelayRefusedTotal,
        CounterName::RelayClosesTotal,
        CounterName::RelayTokenRejectedTotal,
        CounterName::RelayBytesTotal,
        CounterName::RelaySessionsTotal,
        CounterName::RelayBackpressurePausesTotal,
        CounterName::RelayThrottledSessionsTotal,
        CounterName::RelayHostBudgetExceededTotal,
        CounterName::RelayPongTimeoutsTotal,
    ];

    pub fn meta(self) -> (&'static str, &'static str, Option<&'static str>) {
        match self {
            CounterName::RelayUpgradesTotal => (
                "relay_upgrades_total",
                "WebSocket upgrades accepted, by route",
                Some("route"),
            ),
            CounterName::RelayRefusedTotal => (
                "relay_refused_total",
                "Connections refused before or at the upgrade, by reason",
                Some("reason"),
            ),
            CounterName::RelayClosesTotal => (
                "relay_closes_total",
                "Sockets the relay closed, by close code",
                Some("code"),
            ),
            CounterName::RelayTokenRejectedTotal => (
                "relay_token_rejected_total",
                "Host tokens rejected, by reason",
                Some("reason"),
            ),
            CounterName::RelayBytesTotal => (
                "relay_bytes_total",
                "Payload bytes forwarded, up = phone to host, down = host to phone",
                Some("dir"),
            ),
            CounterName::RelaySessionsTotal => (
                "relay_sessions_total",
                "Phone sessions spliced to a host",
                None,
            ),
            CounterName::RelayBackpressurePausesTotal => (
                "relay_backpressure_pauses_total",
                "Times a source was paused because its destination was behind",
                None,
            ),
            CounterName::RelayThrottledSessionsTotal => (
                "relay_throttled_sessions_total",
                "Sessions held to the heavy-session rate",
                None,
            ),
            CounterName::RelayHostBudgetExceededTotal => (
                "relay_host_budget_exceeded_total",
                "Hosts that used their daily byte budget",
                None,
            ),
            CounterName::RelayPongTimeoutsTotal => (
                "relay_pong_timeouts_total",
                "Sockets cut for not answering a ping",
                None,
            ),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum PeakName {
    HostsConnected,
    SessionsSpliced,
    SocketsOpen,
}

impl PeakName {
    pub const ALL: [PeakName; 3] = [
        PeakName::HostsConnected,
        PeakName::SessionsSpliced,
        PeakName::SocketsOpen,
    ];

    pub fn meta(self) -> (&'static str, &'static str) {
        match self {
            PeakName::HostsConnected => (
                "hosts_connected",
                "Most hosts with a control socket at once on this node, by UTC day (today and the day before)",
            ),
            PeakName::SessionsSpliced => (
                "sessions_spliced",
                "Most phone sessions spliced at once on this node, by UTC day (today and the day before)",
            ),
            PeakName::SocketsOpen => (
                "sockets_open",
                "Most WebSockets held at once on this node, by UTC day (today and the day before)",
            ),
        }
    }
}

pub struct Gauge {
    pub name: &'static str,
    pub help: &'static str,
    pub value: f64,
}

#[derive(Default)]
struct DailyPeak {
    day: i64,
    initialized: bool,
    today: u64,
    yesterday: Option<(i64, u64)>,
}

impl DailyPeak {
    fn see(&mut self, value: u64, day: i64) {
        self.roll(day);
        if value > self.today {
            self.today = value;
        }
    }

    fn values(&mut self, day: i64) -> Vec<(i64, u64)> {
        self.roll(day);
        let mut out = Vec::with_capacity(2);
        if let Some((y_day, y_val)) = self.yesterday
            && y_day == day - 1
        {
            out.push((y_day, y_val));
        }
        out.push((day, self.today));
        out
    }

    fn roll(&mut self, day: i64) {
        if self.initialized && self.day == day {
            return;
        }
        if self.initialized && self.day == day - 1 {
            self.yesterday = Some((self.day, self.today));
        } else {
            self.yesterday = None;
        }
        self.day = day;
        self.initialized = true;
        self.today = 0;
    }
}

struct MetricsInner {
    counts: BTreeMap<(CounterName, Option<String>), u64>,
    peaks: BTreeMap<PeakName, DailyPeak>,
    lag_samples_ms: Vec<f64>,
    last_lag_tick: Instant,
}

pub struct Metrics {
    inner: Mutex<MetricsInner>,
    start_time_secs: u64,
}

impl Default for Metrics {
    fn default() -> Self {
        Self::new()
    }
}

impl Metrics {
    pub fn new() -> Self {
        let start_time_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        Self {
            inner: Mutex::new(MetricsInner {
                counts: BTreeMap::new(),
                peaks: BTreeMap::new(),
                lag_samples_ms: Vec::with_capacity(256),
                last_lag_tick: Instant::now(),
            }),
            start_time_secs,
        }
    }

    pub fn inc(&self, name: CounterName, label: Option<&str>, by: u64) {
        let mut g = self.inner.lock().unwrap();
        let key = (name, label.map(str::to_owned));
        *g.counts.entry(key).or_insert(0) += by;
    }

    pub fn inc_code(&self, name: CounterName, code: u16) {
        self.inc(name, Some(&code.to_string()), 1);
    }

    pub fn peak(&self, name: PeakName, value: u64, wall_seconds: f64) {
        let day = (wall_seconds.floor() as i64).div_euclid(DAY_S);
        let mut g = self.inner.lock().unwrap();
        g.peaks.entry(name).or_default().see(value, day);
    }

    pub fn record_lag_tick(&self) {
        let mut g = self.inner.lock().unwrap();
        let now = Instant::now();
        let elapsed_ms = now.duration_since(g.last_lag_tick).as_secs_f64() * 1000.0;
        if g.lag_samples_ms.len() < LAG_SAMPLES_MAX {
            g.lag_samples_ms.push((elapsed_ms - LAG_TICK_MS).max(0.0));
        }
        g.last_lag_tick = now;
    }

    pub fn render(&self, gauges: Vec<Gauge>, wall_seconds: f64) -> String {
        let day = (wall_seconds.floor() as i64).div_euclid(DAY_S);
        let mut g = self.inner.lock().unwrap();
        let mut lines = Vec::with_capacity(96);

        for name in CounterName::ALL {
            let (metric_name, help, label_name) = name.meta();
            lines.push(format!("# HELP {metric_name} {help}"));
            lines.push(format!("# TYPE {metric_name} counter"));
            let mut found = false;
            for ((k_name, k_label), val) in &g.counts {
                if *k_name != name {
                    continue;
                }
                found = true;
                match (label_name, k_label) {
                    (Some(ln), Some(lv)) => {
                        lines.push(format!("{metric_name}{{{ln}=\"{lv}\"}} {val}"))
                    }
                    _ => lines.push(format!("{metric_name} {val}")),
                }
            }
            if !found && label_name.is_none() {
                lines.push(format!("{metric_name} 0"));
            }
        }

        for gauge in &gauges {
            let peak_name = match gauge.name {
                "relay_hosts_connected" => Some(PeakName::HostsConnected),
                "relay_sessions_spliced" => Some(PeakName::SessionsSpliced),
                "relay_sockets_open" => Some(PeakName::SocketsOpen),
                _ => None,
            };
            if let Some(p) = peak_name {
                g.peaks.entry(p).or_default().see(gauge.value as u64, day);
            }
        }

        for p in PeakName::ALL {
            let (suffix, help) = p.meta();
            lines.push(format!("# HELP relay_{suffix}_peak {help}"));
            lines.push(format!("# TYPE relay_{suffix}_peak gauge"));
            let vals = g.peaks.entry(p).or_default().values(day);
            for (d, v) in vals {
                lines.push(format!("relay_{suffix}_peak{{day=\"{}\"}} {v}", iso_day(d)));
            }
        }

        let (lag_p99, lag_max) = {
            let mut sorted = std::mem::take(&mut g.lag_samples_ms);
            if sorted.is_empty() {
                (0.0, 0.0)
            } else {
                sorted.sort_by(|a, b| a.total_cmp(b));
                let idx =
                    ((0.99 * (sorted.len() - 1) as f64).floor() as usize).min(sorted.len() - 1);
                (sorted[idx] / 1000.0, *sorted.last().unwrap() / 1000.0)
            }
        };
        drop(g);

        let (rss_bytes, cpu_seconds) = process_stats();

        let mut all = gauges;
        all.push(Gauge {
            name: "relay_event_loop_lag_p99_seconds",
            help: "Event-loop lag p99 since the last scrape",
            value: lag_p99,
        });
        all.push(Gauge {
            name: "relay_event_loop_lag_max_seconds",
            help: "Event-loop lag max since the last scrape",
            value: lag_max,
        });
        all.push(Gauge {
            name: "process_resident_memory_bytes",
            help: "Resident memory",
            value: rss_bytes as f64,
        });
        all.push(Gauge {
            name: "process_heap_used_bytes",
            help: "Heap in use",
            value: 0.0,
        });
        all.push(Gauge {
            name: "process_cpu_seconds_total",
            help: "User and system CPU time",
            value: cpu_seconds,
        });
        all.push(Gauge {
            name: "process_start_time_seconds",
            help: "Start time, Unix seconds",
            value: self.start_time_secs as f64,
        });

        for gauge in all {
            let ty = if gauge.name.ends_with("_total") {
                "counter"
            } else {
                "gauge"
            };
            let v = if gauge.value.is_finite() {
                gauge.value
            } else {
                0.0
            };
            lines.push(format!("# HELP {} {}", gauge.name, gauge.help));
            lines.push(format!("# TYPE {} {}", gauge.name, ty));
            lines.push(format!("{} {}", gauge.name, v));
        }

        let mut out = lines.join("\n");
        out.push('\n');
        out
    }
}

/// Compares a bearer header with the configured token in constant time; both sides are hashed first.
pub fn bearer_matches(header: Option<&str>, token: &str) -> bool {
    let presented = header.and_then(|h| h.strip_prefix("Bearer ")).unwrap_or("");
    let eq: bool = sha256(presented.as_bytes())
        .ct_eq(&sha256(token.as_bytes()))
        .into();
    eq && !presented.is_empty()
}

fn process_stats() -> (u64, f64) {
    let cpu_secs = unsafe {
        let mut usage: libc::rusage = std::mem::zeroed();
        if libc::getrusage(libc::RUSAGE_SELF, &mut usage) == 0 {
            let user = usage.ru_utime.tv_sec as f64 + (usage.ru_utime.tv_usec as f64) / 1e6;
            let sys = usage.ru_stime.tv_sec as f64 + (usage.ru_stime.tv_usec as f64) / 1e6;
            user + sys
        } else {
            0.0
        }
    };
    let rss = current_rss_bytes();
    (rss, cpu_secs)
}

#[cfg(target_os = "linux")]
fn current_rss_bytes() -> u64 {
    if let Ok(statm) = std::fs::read_to_string("/proc/self/statm") {
        if let Some(pages_str) = statm.split_whitespace().nth(1) {
            if let Ok(pages) = pages_str.parse::<u64>() {
                let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) } as u64;
                return pages.saturating_mul(page_size);
            }
        }
    }
    0
}

#[cfg(target_os = "macos")]
fn current_rss_bytes() -> u64 {
    unsafe {
        let mut info: libc::proc_taskinfo = std::mem::zeroed();
        let pid = libc::getpid();
        let size = std::mem::size_of::<libc::proc_taskinfo>() as libc::c_int;
        let ret = libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTASKINFO,
            0,
            &mut info as *mut _ as *mut libc::c_void,
            size,
        );
        if ret == size {
            return info.pti_resident_size;
        }
        let mut usage: libc::rusage = std::mem::zeroed();
        if libc::getrusage(libc::RUSAGE_SELF, &mut usage) == 0 {
            return usage.ru_maxrss as u64;
        }
        0
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn current_rss_bytes() -> u64 {
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bearer_matches_constant_time() {
        let token = "t".repeat(40);
        assert!(bearer_matches(Some(&format!("Bearer {token}")), &token));
        assert!(!bearer_matches(Some(&format!("Bearer {token}x")), &token));
        assert!(!bearer_matches(
            Some(&format!("Bearer {}", &token[1..])),
            &token
        ));
        assert!(!bearer_matches(Some(&token), &token));
        assert!(!bearer_matches(Some("Bearer "), &token));
        assert!(!bearer_matches(None, &token));
    }

    #[test]
    fn daily_peaks_roll_correctly() {
        let m = Metrics::new();
        let mut now = 1_793_923_140.0; // 2026-11-06T23:59:00Z? Let's verify via iso_day
        let d0 = (now as i64).div_euclid(DAY_S);
        m.peak(PeakName::HostsConnected, 3, now);
        m.peak(PeakName::HostsConnected, 7, now);
        m.peak(PeakName::HostsConnected, 5, now);
        let text = m.render(vec![], now);
        assert!(text.contains(&format!(
            "relay_hosts_connected_peak{{day=\"{}\"}} 7",
            iso_day(d0)
        )));
        now += 86_400.0;
        let d1 = (now as i64).div_euclid(DAY_S);
        m.peak(PeakName::HostsConnected, 2, now);
        let text = m.render(vec![], now);
        assert!(text.contains(&format!(
            "relay_hosts_connected_peak{{day=\"{}\"}} 7",
            iso_day(d0)
        )));
        assert!(text.contains(&format!(
            "relay_hosts_connected_peak{{day=\"{}\"}} 2",
            iso_day(d1)
        )));
    }
}
