use crate::wire::sha256;
use serde::Serialize;
use std::io::Write;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "ev", rename_all = "lowercase")]
pub enum LogEvent {
    Start {
        port: u16,
    },
    Session {
        hid8: String,
        dur_s: u64,
        up: u64,
        down: u64,
        close: u16,
    },
    Host {
        hid8: String,
        dur_s: u64,
        close: u16,
    },
    Throttle {
        hid8: String,
    },
    Budget {
        hid8: String,
    },
    Drain {
        hosts: usize,
        sessions: usize,
    },
    Stop,
}

#[derive(Serialize)]
struct LogLine<'a> {
    ts: String,
    node: &'a str,
    #[serde(flatten)]
    event: LogEvent,
}

/// First 8 hex chars of SHA256(hostId).
pub fn hid8(host_id: &[u8]) -> String {
    let hash = sha256(host_id);
    format!(
        "{:02x}{:02x}{:02x}{:02x}",
        hash[0], hash[1], hash[2], hash[3]
    )
}

/// Howard Hinnant's civil_from_days algorithm for exact UTC ISO-8601 date formatting.
pub fn iso_day(days_since_epoch: i64) -> String {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}")
}

pub fn iso_now() -> String {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let secs = dur.as_secs() as i64;
    let millis = dur.subsec_millis();
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let h = rem / 3600;
    let m = (rem % 3600) / 60;
    let s = rem % 60;
    format!(
        "{}T{:02}:{:02}:{:02}.{:03}Z",
        iso_day(days),
        h,
        m,
        s,
        millis
    )
}

pub struct Logger {
    node: String,
}

impl Logger {
    pub fn new(node: String) -> Self {
        Self { node }
    }

    pub fn emit(&self, event: LogEvent) {
        let line = LogLine {
            ts: iso_now(),
            node: &self.node,
            event,
        };
        if let Ok(mut json) = serde_json::to_string(&line) {
            json.push('\n');
            let mut out = std::io::stdout().lock();
            let _ = out.write_all(json.as_bytes());
            let _ = out.flush();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_day_matches_known_dates() {
        assert_eq!(iso_day(0), "1970-01-01");
        assert_eq!(iso_day(20_763), "2026-11-06");
    }
}
