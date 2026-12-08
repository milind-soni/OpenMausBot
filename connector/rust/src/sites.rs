//! Allowlist parsing and matching for the MausBot office network connector.
//!
//! Matches `shared/network-sites.ts` and `allowed()` in `scripts/network-connector.mjs`:
//! a site is `host:port`, where `host` is a DNS name (`snipeit.corp`), a wildcard name
//! (`*.corp.local`), an IPv4 address (`10.1.2.3`), or an IPv4 CIDR range (`10.1.2.0/24`, `/8`..`/32`).
//!
//! Security: an address is only ever its plain dotted-quad form. The system resolver reads other
//! forms its own way (`10.1.010.3` is 10.1.8.3 to glibc, `0x0a.1.2.3` is 10.1.2.3), so a host
//! written like a number in any other form matches nothing, and an address that matched is
//! connected as the `Ipv4Addr` that was checked, never as the string the Cloud sent.

use std::fmt;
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

/// Where an allowed connection goes: the checked address, or a listed name (connected by name).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Destination {
    Address(Ipv4Addr),
    Name(String),
}

impl fmt::Display for Destination {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Destination::Address(address) => write!(f, "{address}"),
            Destination::Name(name) => f.write_str(name),
        }
    }
}

/// Four decimal octets, each 0..=255 with no leading zero: the only way an address is written here.
pub fn parse_ipv4_u32(value: &str) -> Option<u32> {
    let mut octets = [0u8; 4];
    let mut parts = value.split('.');
    for slot in &mut octets {
        let part = parts.next()?;
        if part.is_empty()
            || part.len() > 3
            || (part.len() > 1 && part.starts_with('0'))
            || !part.bytes().all(|b| b.is_ascii_digit())
        {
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

/// Whether a resolver may read `host` as a number: every label decimal (any zeros) or `0x` hex.
fn looks_numeric(host: &str) -> bool {
    host.split('.').all(|label| {
        let hex = label
            .strip_prefix("0x")
            .is_some_and(|digits| digits.bytes().all(|b| b.is_ascii_hexdigit()));
        hex || (!label.is_empty() && label.bytes().all(|b| b.is_ascii_digit()))
    })
}

/// A host a connection asks for, as it is matched and connected: lower case, one trailing dot
/// dropped. An address only in its plain dotted-quad form; a host written like a number any
/// other way, IPv6, or anything that can't be a name is `None`.
pub fn network_host(raw: &str) -> Option<Destination> {
    let lowered = raw.to_ascii_lowercase();
    let host = lowered.strip_suffix('.').unwrap_or(&lowered);
    let labels_ok = host.split('.').all(|label| {
        !label.is_empty()
            && label
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
    });
    if !labels_ok {
        return None;
    }
    if let Some(address) = parse_ipv4_u32(host) {
        return Some(Destination::Address(Ipv4Addr::from(address)));
    }
    if looks_numeric(host) {
        return None;
    }
    Some(Destination::Name(host.to_owned()))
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
    // A name a resolver would read as a number (decimal or hex labels) is not a name.
    !looks_numeric(rest)
}

fn parse_cidr(host: &str) -> Option<(u32, u8)> {
    let (addr_str, bits_str) = host.split_once('/')?;
    if bits_str.is_empty()
        || bits_str.len() > 2
        || bits_str.starts_with('0')
        || !bits_str.bytes().all(|b| b.is_ascii_digit())
    {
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

fn destination_matches(site: &NetworkSite, wanted: &Destination) -> bool {
    match wanted {
        Destination::Address(address) => {
            let address = u32::from(*address);
            if let Some((base, bits)) = parse_cidr(&site.host) {
                let mask = u32::MAX << (32 - u32::from(bits));
                return (address & mask) == (base & mask);
            }
            parse_ipv4_u32(&site.host) == Some(address)
        }
        Destination::Name(host) => {
            if let Some(suffix) = site.host.strip_prefix('*') {
                // site.host is "*.foo.local", suffix is ".foo.local"
                return host.ends_with(suffix) && host.len() > suffix.len();
            }
            !site.host.contains('/') && *host == site.host
        }
    }
}

/// Whether `target` directly matches `site` without DNS resolution.
pub fn site_matches(site: &NetworkSite, target: Target<'_>) -> bool {
    site.port == target.port
        && network_host(target.host).is_some_and(|wanted| destination_matches(site, &wanted))
}

/// Resolves whether `target` may be connected under `allow`:
/// - a host written like a number in any form but the plain dotted quad is refused first, before
///   anything is looked up,
/// - a direct match gives the checked address, or the listed name (connected by name),
/// - for a DNS name when CIDR ranges exist for `target.port`, resolves all addresses and returns
///   the first resolved IPv4 address iff every resolved address falls inside an allowed CIDR range,
/// - otherwise returns `None`.
pub async fn allowed_with_resolver<F, Fut>(
    allow: &[NetworkSite],
    target: Target<'_>,
    resolve: F,
) -> Option<Destination>
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = Vec<IpAddr>>,
{
    let wanted = network_host(target.host)?;
    if allow
        .iter()
        .any(|site| site.port == target.port && destination_matches(site, &wanted))
    {
        return Some(wanted);
    }
    let Destination::Name(name) = wanted else {
        return None;
    };
    let ranges: Vec<&NetworkSite> = allow
        .iter()
        .filter(|site| site.host.contains('/') && site.port == target.port)
        .collect();
    if ranges.is_empty() {
        return None;
    }
    let addresses = resolve(name).await;
    let mut checked = Vec::with_capacity(addresses.len());
    for address in &addresses {
        let IpAddr::V4(v4) = address else {
            return None;
        };
        let destination = Destination::Address(*v4);
        if !ranges
            .iter()
            .any(|site| destination_matches(site, &destination))
        {
            return None;
        }
        checked.push(destination);
    }
    checked.into_iter().next()
}

pub async fn allowed(allow: &[NetworkSite], target: Target<'_>) -> Option<Destination> {
    let port = target.port;
    allowed_with_resolver(allow, target, move |host| async move {
        tokio::net::lookup_host((host.as_str(), port))
            .await
            .map(|iter| iter.map(|sa| sa.ip()).collect())
            .unwrap_or_default()
    })
    .await
}

/// A host the Cloud sent, safe to print: control and non-ASCII characters escaped, and never
/// longer than a name.
pub fn shown(text: &str) -> String {
    let mut out = String::with_capacity(text.len().min(253));
    for c in text.chars().take(253) {
        if c == ' ' || c.is_ascii_graphic() {
            out.push(c);
        } else {
            out.push_str(&format!("\\u{{{:x}}}", u32::from(c)));
        }
    }
    out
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
        assert_eq!(ok, Some(Destination::Address(Ipv4Addr::new(10, 1, 2, 10))));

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

    const NOT_CANONICAL: &[&str] = &[
        "10.10.010.5",
        "127.0.010.1",
        "010.10.10.5",
        "0x0a.10.10.5",
        "10.10.10.05",
        "0xa0a0a05",
        "168430085",
        "10.10.10.5..",
        "10.10.10.5 x",
        "::1",
    ];

    #[test]
    fn takes_an_address_only_in_its_plain_dotted_quad_form() {
        for bad in [
            "10.10.010.0/24:80",
            "010.10.10.5:80",
            "10.10.10.05:80",
            "0x0a.10.10.5:80",
            "*.0x0a.10:80",
            "10.1.2.0/08:443",
            "167772165:80",
            "0x0a:80",
        ] {
            assert_eq!(parse_network_site(bad), None, "{bad}");
        }
        assert_eq!(
            parse_network_site("0x0a.corp:80"),
            Some(NetworkSite {
                host: "0x0a.corp".into(),
                port: 80
            })
        );
        assert!(parse_network_site("0.0.0.0/8:80").is_some());
    }

    #[test]
    fn matches_nothing_for_a_host_written_like_a_number_any_other_way() {
        let sites: Vec<NetworkSite> = [
            "10.10.10.0/24:80",
            "127.0.10.0/24:80",
            "10.10.10.5:80",
            "*.corp:80",
        ]
        .iter()
        .map(|raw| parse_network_site(raw).unwrap())
        .collect();
        for host in NOT_CANONICAL {
            assert!(
                !sites
                    .iter()
                    .any(|site| site_matches(site, Target { host, port: 80 })),
                "{host}"
            );
            assert_eq!(network_host(host), None, "{host}");
        }
        assert_eq!(
            network_host("10.10.10.5."),
            Some(Destination::Address(Ipv4Addr::new(10, 10, 10, 5)))
        );
        assert_eq!(
            network_host("SnipeIT.corp."),
            Some(Destination::Name("snipeit.corp".into()))
        );
        for host in ["10.10.10.5", "10.10.10.5.", "10.10.10.200", "127.0.10.1"] {
            assert!(
                sites
                    .iter()
                    .any(|site| site_matches(site, Target { host, port: 80 })),
                "{host}"
            );
        }
    }

    #[tokio::test]
    async fn refuses_a_non_canonical_number_before_looking_anything_up() {
        let allow: Vec<NetworkSite> = [
            "10.10.10.0/24:80",
            "127.0.10.0/24:80",
            "10.10.10.5:80",
            "*.corp:80",
        ]
        .iter()
        .map(|raw| parse_network_site(raw).unwrap())
        .collect();
        for host in NOT_CANONICAL {
            let got = allowed_with_resolver(&allow, Target { host, port: 80 }, |name| async move {
                panic!("looked up {name}")
            })
            .await;
            assert_eq!(got, None, "{host}");
        }
        let addr = |a, b, c, d| Some(Destination::Address(Ipv4Addr::new(a, b, c, d)));
        let no_lookup = |name: String| async move { panic!("looked up {name}") };
        assert_eq!(
            allowed_with_resolver(
                &allow,
                Target {
                    host: "10.10.10.5.",
                    port: 80
                },
                no_lookup
            )
            .await,
            addr(10, 10, 10, 5)
        );
        assert_eq!(
            allowed_with_resolver(
                &allow,
                Target {
                    host: "127.0.10.1",
                    port: 80
                },
                no_lookup
            )
            .await,
            addr(127, 0, 10, 1)
        );
        assert_eq!(
            allowed_with_resolver(
                &allow,
                Target {
                    host: "Help.Corp.",
                    port: 80
                },
                no_lookup
            )
            .await,
            Some(Destination::Name("help.corp".into()))
        );
    }

    #[test]
    fn shows_a_cloud_host_with_control_characters_escaped() {
        assert_eq!(
            shown("evil\n2026 open snipeit.corp:443"),
            "evil\\u{a}2026 open snipeit.corp:443"
        );
        assert_eq!(shown("\u{1b}[31m"), "\\u{1b}[31m");
        assert_eq!(shown(&"x".repeat(400)).len(), 253);
    }
}
