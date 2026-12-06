//! Allowlist parsing and matching for the MausBot office network connector.
//!
//! Matches `shared/network-sites.ts` and `allowed()` in `scripts/network-connector.mjs`:
//! a site is `host:port`, where `host` is a DNS name (`snipeit.corp`), a wildcard name
//! (`*.corp.local`), an IPv4 address (`10.1.2.3`), or an IPv4 CIDR range (`10.1.2.0/24`, `/8`..`/32`).

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NetworkSite {
    pub host: String,
    pub port: u16,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Target<'a> {
    pub host: &'a str,
    pub port: u16,
}

pub fn parse_ipv4_u32(value: &str) -> Option<u32> {
    let mut octets = [0u8; 4];
    let mut parts = value.split('.');
    for slot in &mut octets {
        let part = parts.next()?;
        if part.is_empty() || part.len() > 3 || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let n: u16 = part.parse().ok()?;
        if n > 255 {
            return None;
        }
        *slot = n as u8;
    }
    if parts.next().is_some() {
        return None;
    }
    Some(u32::from_be_bytes(octets))
}

fn is_valid_dns_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    if bytes.is_empty() || bytes.len() > 63 {
        return false;
    }
    let first = bytes[0];
    let last = bytes[bytes.len() - 1];
    if !first.is_ascii_lowercase() && !first.is_ascii_digit() {
        return false;
    }
    if !last.is_ascii_lowercase() && !last.is_ascii_digit() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

fn is_valid_name(host: &str) -> bool {
    let rest = host.strip_prefix("*.").unwrap_or(host);
    if rest.is_empty() || rest.len() > 253 {
        return false;
    }
    if !rest.split('.').all(is_valid_dns_label) {
        return false;
    }
    // Matches `!/^\d+(?:\.\d+)*$/` in shared/network-sites.ts
    let all_numeric = host
        .split('.')
        .all(|seg| !seg.is_empty() && seg.bytes().all(|b| b.is_ascii_digit()));
    !all_numeric
}

fn parse_cidr(host: &str) -> Option<(u32, u8)> {
    let (addr_str, bits_str) = host.split_once('/')?;
    if bits_str.is_empty() || bits_str.len() > 2 || !bits_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let addr = parse_ipv4_u32(addr_str)?;
    let bits: u8 = bits_str.parse().ok()?;
    if !(8..=32).contains(&bits) {
        return None;
    }
    Some((addr, bits))
}

/// Parses and normalizes one `host:port` site entry, or returns `None` if invalid.
pub fn parse_network_site(raw: &str) -> Option<NetworkSite> {
    let normalized = raw.trim().to_ascii_lowercase();
    let (host, port_str) = normalized.split_once(':')?;
    if host.is_empty()
        || host.contains(':')
        || host.bytes().any(|b| b.is_ascii_whitespace())
        || port_str.is_empty()
        || port_str.len() > 5
        || !port_str.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let port_u32: u32 = port_str.parse().ok()?;
    if !(1..=65_535).contains(&port_u32) {
        return None;
    }
    let port = port_u32 as u16;
    if host.contains('/') {
        return parse_cidr(host).map(|_| NetworkSite {
            host: host.to_owned(),
            port,
        });
    }
    if parse_ipv4_u32(host).is_some() || is_valid_name(host) {
        return Some(NetworkSite {
            host: host.to_owned(),
            port,
        });
    }
    None
}

pub fn format_network_site(site: &NetworkSite) -> String {
    format!("{}:{}", site.host, site.port)
}

/// Whether `target` directly matches `site` without DNS resolution.
pub fn site_matches(site: &NetworkSite, target: Target<'_>) -> bool {
    if site.port != target.port {
        return false;
    }
    let lowered = target.host.to_ascii_lowercase();
    let host = lowered.strip_suffix('.').unwrap_or(&lowered);
    if let Some(suffix) = site.host.strip_prefix('*') {
        // site.host is "*.foo.local", suffix is ".foo.local"
        return host.ends_with(suffix) && host.len() > suffix.len();
    }
    if let Some((base, bits)) = parse_cidr(&site.host) {
        let Some(address) = parse_ipv4_u32(host) else {
            return false;
        };
        let mask = if bits == 0 {
            0u32
        } else {
            u32::MAX << (32 - bits)
        };
        return (address & mask) == (base & mask);
    }
    host == site.host
}

fn is_ip_literal(host: &str) -> bool {
    let trimmed = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    trimmed.parse::<IpAddr>().is_ok()
}

/// Resolves whether `target` may be connected under `allow`:
/// - returns `Some(target.host)` for a direct match (name, wildcard, IPv4, or IPv4 inside CIDR),
/// - for a DNS name when CIDR ranges exist for `target.port`, resolves all addresses and returns
///   the first resolved IPv4 address iff every resolved address falls inside an allowed CIDR range,
/// - otherwise returns `None`.
pub async fn allowed_with_resolver<F, Fut>(
    allow: &[NetworkSite],
    target: Target<'_>,
    resolve: F,
) -> Option<String>
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = Vec<IpAddr>>,
{
    if allow.iter().any(|site| site_matches(site, target)) {
        return Some(target.host.to_owned());
    }
    let ranges: Vec<&NetworkSite> = allow
        .iter()
        .filter(|site| site.host.contains('/') && site.port == target.port)
        .collect();
    if ranges.is_empty() || is_ip_literal(target.host) {
        return None;
    }
    let addresses = resolve(target.host.to_owned()).await;
    if addresses.is_empty() {
        return None;
    }
    let all_allowed = addresses.iter().all(|addr| {
        let addr_str = addr.to_string();
        ranges.iter().any(|site| {
            site_matches(
                site,
                Target {
                    host: &addr_str,
                    port: target.port,
                },
            )
        })
    });
    if all_allowed {
        Some(addresses[0].to_string())
    } else {
        None
    }
}

pub async fn allowed(allow: &[NetworkSite], target: Target<'_>) -> Option<String> {
    let port = target.port;
    allowed_with_resolver(allow, target, move |host| async move {
        tokio::net::lookup_host((host.as_str(), port))
            .await
            .map(|iter| iter.map(|sa| sa.ip()).collect())
            .unwrap_or_default()
    })
    .await
}

/// Helper for tests and direct callers needing normalized IPv4 formatting.
#[allow(dead_code)]
pub fn ipv4_from_u32(v: u32) -> Ipv4Addr {
    Ipv4Addr::from(v)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv6Addr;

    #[test]
    fn parses_valid_and_rejects_invalid_sites() {
        assert_eq!(
            parse_network_site(" SnipeIT.Corp:443 "),
            Some(NetworkSite {
                host: "snipeit.corp".into(),
                port: 443
            })
        );
        assert_eq!(
            parse_network_site("*.corp.local:8443"),
            Some(NetworkSite {
                host: "*.corp.local".into(),
                port: 8443
            })
        );
        assert_eq!(
            parse_network_site("10.1.2.3:80"),
            Some(NetworkSite {
                host: "10.1.2.3".into(),
                port: 80
            })
        );
        assert_eq!(
            parse_network_site("10.1.2.0/24:8080"),
            Some(NetworkSite {
                host: "10.1.2.0/24".into(),
                port: 8080
            })
        );
        assert_eq!(parse_network_site("10.0.0.0/7:80"), None);
        assert_eq!(parse_network_site("10.0.0.0/33:80"), None);
        assert_eq!(parse_network_site("10.0.0.256:80"), None);
        assert_eq!(parse_network_site("foo:0"), None);
        assert_eq!(parse_network_site("foo:65536"), None);
        assert_eq!(parse_network_site("123:80"), None);
        assert_eq!(parse_network_site("1.2.3:80"), None);
        assert_eq!(parse_network_site("-bad.local:80"), None);
        assert_eq!(parse_network_site("bad-.local:80"), None);
        assert_eq!(parse_network_site("foo:80:90"), None);
    }

    #[test]
    fn matches_names_wildcards_and_cidrs() {
        let exact = parse_network_site("snipeit.corp:443").unwrap();
        assert!(site_matches(
            &exact,
            Target {
                host: "SNIPEIT.CORP.",
                port: 443
            }
        ));
        assert!(!site_matches(
            &exact,
            Target {
                host: "snipeit.corp",
                port: 80
            }
        ));

        let wild = parse_network_site("*.corp.local:443").unwrap();
        assert!(site_matches(
            &wild,
            Target {
                host: "api.corp.local",
                port: 443
            }
        ));
        assert!(site_matches(
            &wild,
            Target {
                host: "a.b.corp.local",
                port: 443
            }
        ));
        assert!(!site_matches(
            &wild,
            Target {
                host: "corp.local",
                port: 443
            }
        ));
        assert!(!site_matches(
            &wild,
            Target {
                host: "evilcorp.local",
                port: 443
            }
        ));

        let cidr = parse_network_site("10.1.2.0/24:8080").unwrap();
        assert!(site_matches(
            &cidr,
            Target {
                host: "10.1.2.42",
                port: 8080
            }
        ));
        assert!(!site_matches(
            &cidr,
            Target {
                host: "10.1.3.1",
                port: 8080
            }
        ));
        assert!(!site_matches(
            &cidr,
            Target {
                host: "app.corp.local",
                port: 8080
            }
        ));
    }

    #[tokio::test]
    async fn allowed_checks_every_resolved_address_for_cidr_ranges() {
        let allow = vec![parse_network_site("10.1.2.0/24:8080").unwrap()];

        // All resolved addresses inside CIDR -> returns first resolved address.
        let ok = allowed_with_resolver(
            &allow,
            Target {
                host: "printer.corp",
                port: 8080,
            },
            |_| async {
                vec![
                    IpAddr::V4(Ipv4Addr::new(10, 1, 2, 10)),
                    IpAddr::V4(Ipv4Addr::new(10, 1, 2, 11)),
                ]
            },
        )
        .await;
        assert_eq!(ok.as_deref(), Some("10.1.2.10"));

        // Any address outside CIDR (e.g. dual-homed public IP or IPv6) -> refused!
        let mixed = allowed_with_resolver(
            &allow,
            Target {
                host: "dual.corp",
                port: 8080,
            },
            |_| async {
                vec![
                    IpAddr::V4(Ipv4Addr::new(10, 1, 2, 10)),
                    IpAddr::V4(Ipv4Addr::new(192, 168, 1, 1)),
                ]
            },
        )
        .await;
        assert_eq!(mixed, None);

        let with_v6 = allowed_with_resolver(
            &allow,
            Target {
                host: "v6.corp",
                port: 8080,
            },
            |_| async {
                vec![
                    IpAddr::V4(Ipv4Addr::new(10, 1, 2, 10)),
                    IpAddr::V6(Ipv6Addr::LOCALHOST),
                ]
            },
        )
        .await;
        assert_eq!(with_v6, None);

        // Literal IP outside CIDR is never DNS-resolved.
        let lit = allowed_with_resolver(
            &allow,
            Target {
                host: "10.9.9.9",
                port: 8080,
            },
            |_| async { panic!("must not resolve IP literal") },
        )
        .await;
        assert_eq!(lit, None);
    }
}
