//! MausBot Office Network Connector (`omb-connector`).
//!
//! Drop-in standalone Rust replacement for `scripts/network-connector.mjs`:
//!   First run:  omb-connector --cloud https://<your cloud> --code <one-time code>
//!   After that: omb-connector  (reads network-connector.json beside it, or --config <path>)

use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process;

use omb_connector::link::{
    ConnectorConfig, enrol, log_line, normalize_allow_list, run_forever, validate_cloud_url,
};
use omb_connector::sites::format_network_site;

#[derive(Default)]
struct Args {
    cloud: Option<String>,
    code: Option<String>,
    config: Option<PathBuf>,
    show_version: bool,
    show_help: bool,
}

fn parse_args<I: IntoIterator<Item = String>>(iter: I) -> Result<Args, String> {
    let mut args = Args::default();
    let mut it = iter.into_iter();
    while let Some(flag) = it.next() {
        match flag.as_str() {
            "--cloud" => {
                args.cloud = Some(it.next().ok_or("Missing value for --cloud")?);
            }
            "--code" => {
                args.code = Some(it.next().ok_or("Missing value for --code")?);
            }
            "--config" => {
                args.config = Some(PathBuf::from(
                    it.next().ok_or("Missing value for --config")?,
                ));
            }
            "--version" | "-V" => args.show_version = true,
            "--help" | "-h" => args.show_help = true,
            other => {
                if let Some(v) = other.strip_prefix("--cloud=") {
                    args.cloud = Some(v.to_owned());
                } else if let Some(v) = other.strip_prefix("--code=") {
                    args.code = Some(v.to_owned());
                } else if let Some(v) = other.strip_prefix("--config=") {
                    args.config = Some(PathBuf::from(v));
                } else {
                    return Err(format!("Unknown argument: {other}"));
                }
            }
        }
    }
    Ok(args)
}

fn default_config_path() -> PathBuf {
    env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.join("network-connector.json")))
        .unwrap_or_else(|| PathBuf::from("network-connector.json"))
}

fn write_config_0600(path: &Path, config: &ConnectorConfig) -> Result<(), String> {
    use std::io::Write;
    let json = serde_json::to_string_pretty(config)
        .map_err(|e| format!("Failed to serialize config: {e}"))?;
    let payload = format!("{json}\n");
    // A new file beside the target holds the secret from the start (0600 on Unix), then replaces the path in one rename:
    // an older file's mode never covers the secret, and a link at the path is replaced, not written through.
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("network-connector.json");
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut tmp = None;
    for attempt in 0..16 {
        let candidate = dir.join(format!(".{name}.{}.{attempt}.tmp", process::id()));
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&candidate) {
            Ok(file) => {
                tmp = Some((candidate, file));
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("Failed to write {}: {e}", path.display())),
        }
    }
    let Some((tmp_path, mut file)) = tmp else {
        return Err(format!(
            "Failed to write {}: no temporary file could be made",
            path.display()
        ));
    };
    let written = (|| -> std::io::Result<()> {
        file.write_all(payload.as_bytes())?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp_path, path)
    })();
    if let Err(e) = written {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to write {}: {e}", path.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("Failed to restrict {}: {e}", path.display()))?;
    }
    Ok(())
}

fn stop(msg: &str) -> ! {
    eprintln!("{msg}");
    process::exit(1);
}

#[tokio::main]
async fn main() {
    let args = match parse_args(env::args().skip(1)) {
        Ok(a) => a,
        Err(e) => stop(&e),
    };
    if args.show_version {
        println!("omb-connector {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    if args.show_help {
        println!(
            "Usage: omb-connector [--cloud https://<cloud>] [--code <one-time-code>] [--config <path>]"
        );
        return;
    }

    let config_path = args.config.unwrap_or_else(default_config_path);
    let mut config: Option<ConnectorConfig> = fs::read_to_string(&config_path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok());

    if let Some(code) = args.code {
        let raw_cloud = args
            .cloud
            .or_else(|| config.as_ref().map(|c| c.cloud.clone()))
            .unwrap_or_default();
        let cloud = match validate_cloud_url(&raw_cloud) {
            Ok(c) => c,
            Err(e) => stop(&e),
        };
        let enrolled = match enrol(&cloud, &code).await {
            Ok(cfg) => cfg,
            Err(e) => stop(&e),
        };
        if let Err(e) = write_config_0600(&config_path, &enrolled) {
            stop(&e);
        }
        log_line(&format!(
            "enrolled as \"{}\"; saved {}. Edit its \"allow\" list to narrow what this connector reaches.",
            enrolled.name,
            config_path.display()
        ));
        config = Some(enrolled);
    }

    let Some(mut cfg) = config else {
        stop("Not enrolled yet: run with --cloud and --code from Team admin.");
    };
    if cfg.id.is_empty() || cfg.secret.is_empty() {
        stop("Not enrolled yet: run with --cloud and --code from Team admin.");
    }

    let allow_sites = normalize_allow_list(&cfg.allow);
    if allow_sites.is_empty() {
        stop(&format!(
            "\"allow\" in {} lists no site this connector may reach.",
            config_path.display()
        ));
    }
    cfg.allow = allow_sites.iter().map(format_network_site).collect();
    log_line(&format!("reaches: {}", cfg.allow.join(", ")));

    tokio::select! {
        res = run_forever(cfg, allow_sites) => {
            if let Err(err) = res {
                stop(&err);
            }
        }
        _ = shutdown_signal() => {
            log_line("shutting down");
        }
    }
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigterm = signal(SignalKind::terminate()).expect("install SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = sigterm.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn narrows_an_existing_config_file_to_its_owner() {
        let dir = env::temp_dir().join(format!("omb-connector-0600-{}", process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("network-connector.json");
        fs::write(&path, "{}\n").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        let config = ConnectorConfig {
            cloud: "https://cloud.example".into(),
            id: "nc_aaaaaaaaaaaa".into(),
            secret: "fresh-secret".into(),
            name: "Head office".into(),
            allow: vec!["10.1.2.0/24:443".into()],
        };
        write_config_0600(&path, &config).unwrap();
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        let saved = fs::read_to_string(&path).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(mode, 0o600);
        assert!(saved.contains("fresh-secret"));
    }

    #[test]
    fn replaces_a_link_at_the_config_path_without_writing_through_it() {
        use std::os::unix::fs::symlink;
        let dir = env::temp_dir().join(format!("omb-connector-link-{}", process::id()));
        fs::create_dir_all(&dir).unwrap();
        let victim = dir.join("victim.txt");
        fs::write(&victim, "untouched").unwrap();
        let path = dir.join("network-connector.json");
        symlink(&victim, &path).unwrap();
        let config = ConnectorConfig {
            cloud: "https://cloud.example".into(),
            id: "nc_aaaaaaaaaaaa".into(),
            secret: "fresh-secret".into(),
            name: "Head office".into(),
            allow: vec![],
        };
        write_config_0600(&path, &config).unwrap();
        let link_meta = fs::symlink_metadata(&path).unwrap();
        let victim_text = fs::read_to_string(&victim).unwrap();
        let saved = fs::read_to_string(&path).unwrap();
        let mode = link_meta.permissions().mode() & 0o777;
        fs::remove_dir_all(&dir).unwrap();
        assert!(
            link_meta.file_type().is_file(),
            "the link is replaced by a regular file"
        );
        assert_eq!(victim_text, "untouched");
        assert_eq!(mode, 0o600);
        assert!(saved.contains("fresh-secret"));
    }
}
