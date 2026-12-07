//! Regression tests from the review of the Rust connector: a leading-zero (octal to glibc) or
//! otherwise non-canonical IPv4 host never passes the allow list, and never reaches the address
//! the system resolver would read it as.
use omb_connector::sites::{Target, allowed, parse_network_site};

#[cfg(target_os = "linux")]
async fn next_json(rx: &mut omb_connector::outgoing::OutgoingRx) -> serde_json::Value {
    use tokio_tungstenite::tungstenite::Message;
    loop {
        let message = tokio::time::timeout(std::time::Duration::from_secs(15), rx.recv())
            .await
            .expect("timed out waiting for a control frame")
            .expect("link gone");
        if let Message::Text(text) = message {
            return serde_json::from_str(&text).unwrap();
        }
    }
}

/// The allow check used to pass `10.10.010.5` (decimal 010 = 10) and hand the unparsed string to
/// `TcpStream::connect`, which glibc resolves as 10.10.8.5.
#[tokio::test]
async fn a_leading_zero_host_never_passes_a_range() {
    let allow = vec![parse_network_site("10.10.10.0/24:80").unwrap()];
    for host in [
        "10.10.010.5",
        "010.10.10.5",
        "10.10.10.05",
        "0x0a.10.10.5",
        "10.10.10.5..",
    ] {
        assert_eq!(
            allowed(&allow, Target { host, port: 80 }).await,
            None,
            "{host}"
        );
    }
    assert_eq!(
        allowed(
            &allow,
            Target {
                host: "10.10.10.5.",
                port: 80
            }
        )
        .await
        .map(|destination| destination.to_string())
        .as_deref(),
        Some("10.10.10.5")
    );
}

/// Linux only (every 127/8 address answers there): allow 127.0.10.0/24 and ask for `127.0.010.1`,
/// which glibc reads as 127.0.8.1. It used to open; it must be refused and reach nothing.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn a_leading_zero_host_never_reaches_the_octal_address() {
    use std::time::Duration;

    use omb_connector::mux::{LinkMux, MuxConfig};
    use omb_connector::outgoing::Outgoing;
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;

    let listener = TcpListener::bind("127.0.8.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (hit_tx, mut hit_rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Ok((_socket, peer)) = listener.accept().await {
            let _ = hit_tx.send(peer);
        }
    });
    let allow = vec![parse_network_site(&format!("127.0.10.0/24:{port}")).unwrap()];
    let (out, mut rx) = Outgoing::channel();
    let mux = LinkMux::new(MuxConfig::new(allow), out);

    for (id, host) in ["127.0.8.1", "127.0.010.1", "127.0.010.1.", "0x7f.0.010.1"]
        .iter()
        .enumerate()
    {
        mux.receive_text(&format!(
            r#"{{"t":"open","id":{},"host":"{host}","port":{port}}}"#,
            id + 1
        ))
        .await;
        let answer = next_json(&mut rx).await;
        assert_eq!(answer["t"], "refused", "{host}: {answer}");
        assert_eq!(answer["reason"], "not-allowed", "{host}");
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(hit_rx.try_recv().is_err(), "something reached 127.0.8.1");

    // The listed address itself still opens.
    let inside = TcpListener::bind("127.0.10.1:0").await.unwrap();
    let inside_port = inside.local_addr().unwrap().port();
    let allow = vec![parse_network_site(&format!("127.0.10.0/24:{inside_port}")).unwrap()];
    let (out2, mut rx2) = Outgoing::channel();
    let mux2 = LinkMux::new(MuxConfig::new(allow), out2);
    mux2.receive_text(&format!(
        r#"{{"t":"open","id":9,"host":"127.0.10.1","port":{inside_port}}}"#
    ))
    .await;
    assert_eq!(next_json(&mut rx2).await["t"], "opened");
    let (_socket, _) = tokio::time::timeout(Duration::from_secs(5), inside.accept())
        .await
        .unwrap()
        .unwrap();
    mux.close().await;
    mux2.close().await;
}
