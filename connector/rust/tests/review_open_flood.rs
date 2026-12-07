//! Regression test from the review of the Rust connector: a Cloud that floods stream openings
//! (each answered with a refusal) and never reads the answers used to make the connector queue
//! them without limit. The answers' queue is bounded, and a full one ends the link.
mod support;

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use omb_connector::link::{ConnectorConfig, LINK_OVERFLOWED, run_once};
use omb_connector::sites::parse_network_site;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;

#[tokio::test(flavor = "multi_thread")]
async fn an_open_flood_that_is_never_read_ends_the_link() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        let ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
        let (mut sink, never_read) = ws.split();
        for i in 0..2_000_000usize {
            let id = (i % 1_000_000) + 1;
            let open = format!(r#"{{"t":"open","id":{id},"chrome":true}}"#);
            if sink.feed(Message::Text(open.into())).await.is_err() {
                break;
            }
            if i % 4096 == 0 && sink.flush().await.is_err() {
                break;
            }
        }
        let _ = sink.flush().await;
        tokio::time::sleep(Duration::from_secs(60)).await;
        drop(never_read);
    });
    let config = ConnectorConfig {
        cloud: format!("http://127.0.0.1:{port}"),
        id: "nc_aaaaaaaaaaaa".into(),
        secret: "s".into(),
        name: "open flood".into(),
        allow: vec![],
    };
    let before = support::rss_mb();
    let allow = vec![parse_network_site("127.0.0.1:9").unwrap()];
    let ended = tokio::time::timeout(Duration::from_secs(120), run_once(&config, allow))
        .await
        .expect("the link ends instead of queueing answers forever");
    let after = support::rss_mb();
    println!("open flood, never read: link ended {ended:?}; RSS {before:.0} MB -> {after:.0} MB");
    assert_eq!(ended.code, LINK_OVERFLOWED);
    assert!(ended.opened);
    assert!(
        after - before < 100.0,
        "memory grew {:.0} MB",
        after - before
    );
}
