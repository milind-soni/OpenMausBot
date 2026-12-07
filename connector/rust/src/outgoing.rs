//! What the connector sends the Cloud, bounded.
//!
//! Streams' bytes wait for room in a small queue (their reader stops until there is room, and the
//! credit window already bounds them). Control frames (answers to what the Cloud asked) never wait:
//! when their queue is full the Cloud is asking and not reading the answers, so the link ends
//! instead of holding them all.

use std::sync::Arc;

use tokio::sync::{Notify, mpsc};
use tokio_tungstenite::tungstenite::Message;

/// Control frames that may wait for the Cloud to read them before the link ends.
pub const CONTROL_QUEUE: usize = 4096;
/// Stream data frames (up to `MAX_CHUNK` bytes each) that may wait to be sent.
pub const DATA_QUEUE: usize = 64;

#[derive(Clone)]
pub struct Outgoing {
    control: mpsc::Sender<Message>,
    data: mpsc::Sender<Message>,
    overflow: Arc<Notify>,
}

pub struct OutgoingRx {
    control: mpsc::Receiver<Message>,
    data: mpsc::Receiver<Message>,
}

impl Outgoing {
    /// A bounded pair with the default queue sizes.
    pub fn channel() -> (Outgoing, OutgoingRx) {
        Self::channel_with(CONTROL_QUEUE, DATA_QUEUE)
    }

    pub fn channel_with(control: usize, data: usize) -> (Outgoing, OutgoingRx) {
        let (control_tx, control_rx) = mpsc::channel(control);
        let (data_tx, data_rx) = mpsc::channel(data);
        (
            Outgoing {
                control: control_tx,
                data: data_tx,
                overflow: Arc::new(Notify::new()),
            },
            OutgoingRx {
                control: control_rx,
                data: data_rx,
            },
        )
    }

    /// Queues a control frame without waiting. A full queue marks the link overflowed.
    pub fn control(&self, message: Message) -> bool {
        match self.control.try_send(message) {
            Ok(()) => true,
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.overflow.notify_one();
                false
            }
            Err(mpsc::error::TrySendError::Closed(_)) => false,
        }
    }

    /// Queues a stream's data frame, waiting for room. False once the link is gone.
    pub async fn data(&self, message: Message) -> bool {
        self.data.send(message).await.is_ok()
    }

    /// Resolves once a control frame found its queue full.
    pub async fn overflowed(&self) {
        self.overflow.notified().await;
    }
}

impl OutgoingRx {
    /// The next frame to send, control frames first; `None` once every sender is gone.
    pub async fn recv(&mut self) -> Option<Message> {
        tokio::select! {
            biased;
            Some(message) = self.control.recv() => Some(message),
            Some(message) = self.data.recv() => Some(message),
            else => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_full_control_queue_marks_the_link_overflowed_and_never_waits() {
        let (out, mut rx) = Outgoing::channel_with(2, 1);
        assert!(out.control(Message::Text("a".into())));
        assert!(out.control(Message::Text("b".into())));
        assert!(!out.control(Message::Text("c".into())));
        tokio::time::timeout(std::time::Duration::from_secs(1), out.overflowed())
            .await
            .expect("overflow is signalled");
        assert!(out.data(Message::Binary(vec![1].into())).await);
        assert_eq!(rx.recv().await, Some(Message::Text("a".into())));
        assert_eq!(rx.recv().await, Some(Message::Text("b".into())));
        assert_eq!(rx.recv().await, Some(Message::Binary(vec![1].into())));
        drop(out);
        assert_eq!(rx.recv().await, None);
    }
}
