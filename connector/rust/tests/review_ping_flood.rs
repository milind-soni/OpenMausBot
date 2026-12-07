//! Regression test from the review of the Rust connector: a Cloud that sends WebSocket Pings and
//! never reads used to make the connector queue a Pong per Ping without limit. tungstenite answers
//! Pings itself and keeps only the latest Pong.
mod support;

use std::time::Duration;

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use omb_connector::link::{ConnectorConfig, run_once};
use omb_connector::sites::parse_network_site;
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

#[tokio::test(flavor = "multi_thread")]
async fn a_ping_flood_that_is_never_read_queues_nothing() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (done_tx, mut done_rx) = mpsc::unbounded_channel::<()>();
    let n = 2_000_000usize;
    tokio::spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        let ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
        let (mut sink, never_read) = ws.split();
        for i in 0..n {
            sink.feed(Message::Ping(Bytes::new())).await.unwrap();
            if i % 4096 == 0 {
                sink.flush().await.unwrap();
            }
        }
        sink.flush().await.unwrap();
        let _ = done_tx.send(());
        tokio::time::sleep(Duration::from_secs(30)).await;
        drop(never_read);
    });
    let config = ConnectorConfig {
        cloud: format!("http://127.0.0.1:{port}"),
        id: "nc_aaaaaaaaaaaa".into(),
        secret: "s".into(),
        name: "ping flood".into(),
        allow: vec!["127.0.0.1:9".into()],
    };
    let before = support::rss_mb();
    let allow = vec![parse_network_site("127.0.0.1:9").unwrap()];
    let link = tokio::spawn(async move { run_once(&config, allow).await });
    tokio::time::timeout(Duration::from_secs(120), done_rx.recv())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_secs(2)).await;
    let after = support::rss_mb();
    println!("{n} pings, never read: RSS {before:.0} MB -> {after:.0} MB");
    assert!(!link.is_finished(), "Pings alone don't end the link");
    assert!(
        after - before < 40.0,
        "memory grew {:.0} MB",
        after - before
    );
    link.abort();
}
