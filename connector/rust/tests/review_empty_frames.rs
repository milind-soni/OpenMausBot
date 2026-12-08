//! Regression test from the review of the Rust connector: frames that carry no bytes (or one byte
//! each) used to queue an allocation per frame behind a target that does not read, so a Cloud could
//! grow the connector's memory without limit. Empty frames are now dropped, and the bytes a stream
//! waits to write sit in one buffer bounded by its window.
mod support;

use std::time::Duration;

use bytes::{BufMut, Bytes, BytesMut};
use omb_connector::mux::{LinkMux, MuxConfig, STREAM_WINDOW};
use omb_connector::outgoing::{Outgoing, OutgoingRx};
use omb_connector::sites::parse_network_site;
use tokio::net::TcpSocket;
use tokio_tungstenite::tungstenite::Message;

fn frame(id: u32, payload: &[u8]) -> Bytes {
    let mut bytes = BytesMut::with_capacity(4 + payload.len());
    bytes.put_u32(id);
    bytes.put_slice(payload);
    bytes.freeze()
}

async fn next_json(rx: &mut OutgoingRx) -> serde_json::Value {
    loop {
        let message = tokio::time::timeout(Duration::from_secs(15), rx.recv())
            .await
            .unwrap()
            .unwrap();
        if let Message::Text(text) = message {
            return serde_json::from_str(&text).unwrap();
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn empty_and_one_byte_frames_never_grow_memory_behind_a_target_that_does_not_read() {
    let socket = TcpSocket::new_v4().unwrap();
    socket.set_recv_buffer_size(4096).unwrap();
    socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let listener = socket.listen(256).unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((socket, _)) = listener.accept().await {
            held.push(socket); // never read
        }
    });
    let allow = vec![parse_network_site(&format!("127.0.0.1:{port}")).unwrap()];
    let (out, mut rx) = Outgoing::channel();
    let mux = LinkMux::new(MuxConfig::new(allow), out);
    // Drain what the connector sends (credits, mostly) so its own queue never fills.
    const STREAMS: u32 = 16;
    for id in 1..=STREAMS {
        mux.receive_text(&format!(
            r#"{{"t":"open","id":{id},"host":"127.0.0.1","port":{port}}}"#
        ))
        .await;
        assert_eq!(next_json(&mut rx).await["t"], "opened");
    }
    tokio::spawn(async move { while rx.recv().await.is_some() {} });

    let before = support::rss_mb();
    let empty = frame(1, &[]);
    for _ in 0..2_000_000 {
        mux.receive_binary(empty.clone()).await;
    }
    // A window of one-byte frames on every stream: within flow control, so every stream stays open.
    for id in 1..=STREAMS {
        let one = frame(id, b"x");
        for _ in 0..STREAM_WINDOW {
            mux.receive_binary(one.clone()).await;
        }
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    let after = support::rss_mb();
    println!("RSS {before:.0} MB -> {after:.0} MB");
    assert_eq!(mux.stream_count().await, STREAMS as usize);
    assert!(
        after - before < 40.0,
        "memory grew {:.0} MB",
        after - before
    );
    mux.close().await;
}
