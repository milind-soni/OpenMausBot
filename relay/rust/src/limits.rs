use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

fn is_trusted_proxy(remote: &str) -> bool {
    remote == "127.0.0.1" || remote.eq_ignore_ascii_case("::ffff:127.0.0.1")
}

/// The key a client's per-IP limits are counted under, or None when a trusted proxy sent an
/// X-Forwarded-For that is not an IP address.
pub fn client_key(remote_address: Option<&str>, forwarded_for: Option<&str>) -> Option<String> {
    let remote = remote_address?;
    if !is_trusted_proxy(remote) {
        return Some(address_key(remote));
    }
    let Some(header) = forwarded_for else {
        return Some(address_key(remote));
    };
    let last = match header.rfind(',') {
        Some(idx) => header[idx + 1..].trim(),
        None => header.trim(),
    };
    if is_ip_str(last) {
        Some(address_key(last))
    } else {
        None
    }
}

fn strip_zone(s: &str) -> &str {
    match s.find('%') {
        Some(idx) => &s[..idx],
        None => s,
    }
}

fn is_ip_str(s: &str) -> bool {
    if s.parse::<Ipv4Addr>().is_ok() {
        return true;
    }
    strip_zone(s).parse::<Ipv6Addr>().is_ok()
}

/// IPv4 by address. IPv6 by /64, unwrapping IPv4-mapped `::ffff:a.b.c.d`.
pub fn address_key(address: &str) -> String {
    if address.len() > 7 && address[..7].eq_ignore_ascii_case("::ffff:") {
        let tail = &address[7..];
        if tail.parse::<Ipv4Addr>().is_ok() {
            return tail.to_owned();
        }
    }
    if address.parse::<Ipv4Addr>().is_ok() {
        return address.to_owned();
    }
    if let Ok(v6) = strip_zone(address).parse::<Ipv6Addr>() {
        let segs = v6.segments();
        return format!(
            "{:04x}:{:04x}:{:04x}:{:04x}::/64",
            segs[0], segs[1], segs[2], segs[3]
        );
    }
    address.to_owned()
}

pub fn ip_addr_to_remote_string(ip: IpAddr) -> String {
    match ip {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                format!("::ffff:{v4}")
            } else {
                v6.to_string()
            }
        }
    }
}

/// A token bucket that starts full: `capacity` tokens, refilled at `per_ms` tokens/ms.
#[derive(Debug, Clone)]
pub struct TokenBucket {
    capacity: f64,
    per_ms: f64,
    tokens: f64,
    last_ms: f64,
}

impl TokenBucket {
    pub fn new(capacity: f64, per_ms: f64, now_ms: f64) -> Self {
        Self {
            capacity,
            per_ms,
            tokens: capacity,
            last_ms: now_ms,
        }
    }

    pub fn take(&mut self, count: f64, now_ms: f64) -> bool {
        self.refill(now_ms);
        if self.tokens < count {
            return false;
        }
        self.tokens -= count;
        true
    }

    /// Takes `count` tokens even into debt, returning ms until out of debt (0 if not in debt).
    pub fn spend(&mut self, count: f64, now_ms: f64) -> u64 {
        self.refill(now_ms);
        self.tokens -= count;
        if self.tokens >= 0.0 {
            0
        } else {
            (-self.tokens / self.per_ms).ceil() as u64
        }
    }

    pub fn is_full(&mut self, now_ms: f64) -> bool {
        self.refill(now_ms);
        self.tokens >= self.capacity
    }

    fn refill(&mut self, now_ms: f64) {
        let dt = (now_ms - self.last_ms).max(0.0);
        self.tokens = (self.tokens + dt * self.per_ms).min(self.capacity);
        self.last_ms = now_ms;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IpVerdict {
    Ok,
    Rate,
    Open,
}

struct IpEntry {
    bucket: TokenBucket,
    open: usize,
}

pub struct IpLimiter {
    entries: HashMap<String, IpEntry>,
    new_per_minute: f64,
    open_max: usize,
}

impl IpLimiter {
    pub fn new(new_per_minute: f64, open_max: usize) -> Self {
        Self {
            entries: HashMap::new(),
            new_per_minute,
            open_max,
        }
    }

    pub fn admit(&mut self, key: &str, now_ms: f64) -> IpVerdict {
        let entry = self
            .entries
            .entry(key.to_owned())
            .or_insert_with(|| IpEntry {
                bucket: TokenBucket::new(
                    self.new_per_minute,
                    self.new_per_minute / 60_000.0,
                    now_ms,
                ),
                open: 0,
            });
        if entry.open >= self.open_max {
            return IpVerdict::Open;
        }
        if !entry.bucket.take(1.0, now_ms) {
            return IpVerdict::Rate;
        }
        entry.open += 1;
        IpVerdict::Ok
    }

    pub fn release(&mut self, key: &str) {
        if let Some(entry) = self.entries.get_mut(key)
            && entry.open > 0
        {
            entry.open -= 1;
        }
    }

    pub fn sweep(&mut self, now_ms: f64) {
        self.entries
            .retain(|_, entry| !(entry.open == 0 && entry.bucket.is_full(now_ms)));
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_key_rules() {
        assert_eq!(
            client_key(Some("203.0.113.9"), Some("198.51.100.1")).as_deref(),
            Some("203.0.113.9")
        );
        assert_eq!(
            client_key(Some("::1"), Some("198.51.100.1")).as_deref(),
            Some("0000:0000:0000:0000::/64")
        );
        assert_eq!(
            client_key(Some("127.0.0.1"), Some("198.51.100.1")).as_deref(),
            Some("198.51.100.1")
        );
        assert_eq!(
            client_key(Some("::ffff:127.0.0.1"), Some("198.51.100.1")).as_deref(),
            Some("198.51.100.1")
        );
        assert_eq!(
            client_key(Some("127.0.0.1"), Some("10.0.0.1, 198.51.100.1")).as_deref(),
            Some("198.51.100.1")
        );
        assert_eq!(
            client_key(Some("127.0.0.1"), None).as_deref(),
            Some("127.0.0.1")
        );
        assert_eq!(client_key(Some("127.0.0.1"), Some("not-an-address")), None);
        assert_eq!(client_key(Some("127.0.0.1"), Some("198.51.100.1, ")), None);
        assert_eq!(client_key(None, Some("198.51.100.1")), None);
    }

    #[test]
    fn address_key_v6_slash64() {
        let key = address_key("2001:db8:1:2:3:4:5:6");
        assert_eq!(key, "2001:0db8:0001:0002::/64");
        assert_eq!(address_key("2001:db8:1:2::9"), key);
        assert_eq!(address_key("2001:DB8:1:2:ffff::1%eth0"), key);
        assert_ne!(address_key("2001:db8:1:3::1"), key);
        assert_eq!(address_key("::"), "0000:0000:0000:0000::/64");
        assert_eq!(address_key("::ffff:192.0.2.7"), "192.0.2.7");
        assert_eq!(
            address_key("64:ff9b::192.0.2.7"),
            "0064:ff9b:0000:0000::/64"
        );
    }

    #[test]
    fn token_bucket_and_limiter() {
        let mut b = TokenBucket::new(100.0, 10.0 / 1000.0, 0.0);
        assert_eq!(b.spend(100.0, 0.0), 0);
        assert_eq!(b.spend(50.0, 0.0), 5000);
        assert_eq!(b.spend(0.0, 5000.0), 0);

        let mut lim = IpLimiter::new(60.0, 2);
        assert_eq!(lim.admit("a", 0.0), IpVerdict::Ok);
        assert_eq!(lim.admit("a", 0.0), IpVerdict::Ok);
        assert_eq!(lim.admit("a", 0.0), IpVerdict::Open);
        lim.release("a");
        assert_eq!(lim.admit("a", 0.0), IpVerdict::Ok);
    }
}
