# Browser WebSocket delivery

A paired or signed-in direct browser receives live chat updates over a WebSocket
on `/api/events`; commands still go over HTTP. The socket becomes live after a
valid hello. After three seconds visible and online without a hello, or after a
disconnect, the browser reconnects with backoff and resumes from its last
committed cursor.

The event stream (SSE) on the same path stays the fallback. A browser whose first
socket never says hello (a proxy that blocks upgrades, or a browser this server
keeps on the event stream, such as one on this computer that is not paired)
switches to the event stream for the rest of the page's life. A browser whose
socket has worked before switches after three failed handshakes in a row.
Desktop and encrypted phone relay clients keep their existing transports.

The server keeps the last 10,000 frames, up to 8 million characters, for a client
that reconnects. A gap of up to 500 frames is always replayed; a longer one only
when what it missed comes to 512 KB or less. Otherwise `hello` says
`resumed: false` and the client loads a snapshot. In a replay, text deltas that
followed each other arrive as one. A client that opens the stream with
`?replay=merged` gets one delta for each of several replies written at the same
time, and must resume from the last event id exactly as it came.

The server authorization, heartbeat and revocation check:

```sh
OMB_CDP_CHROME=/usr/bin/chromium node scripts/verify-websocket-feed.ts
```
