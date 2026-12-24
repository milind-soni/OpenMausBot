# `omb-connector` (Rust)

Standalone Rust replacement for the MausBot Office Network Connector (`scripts/network-connector.mjs`): one binary that needs no Node runtime on the office machine. It is built from about 160 crates (tokio, tungstenite, reqwest, rustls and what they pull in; see `Cargo.lock`), so it is not dependency-free. Runs inside a team's private network and dials out to Team Cloud over HTTPS/WSS so no inbound firewall ports are needed.

## Wire & Security Parity

- **CLI**: drop-in compatible with `scripts/network-connector.mjs`:
  - First run: `omb-connector --cloud https://<your-cloud> --code <one-time-code>`
  - Subsequent runs: `omb-connector` (reads `network-connector.json` beside the binary, or `--config <path>`)
- **Enrolment**: `POST /api/network-connectors/enrol` (redirects never followed, here or when asking whether the secret was refused), persists credentials with mode `0600` on Unix, also over a file that was already there.
- **Allowlist (`src/sites.rs`)**: exact parity with `shared/network-sites.ts` — DNS names, wildcard names (`*.corp.local`), IPv4 literals, and IPv4 CIDR ranges (`/8`..`/32`). An address is only ever the plain dotted quad: a host written like a number any other way (`10.1.010.3`, which glibc reads as octal, `0x0a.1.2.3`, `167838211`) matches nothing and is refused before anything is looked up, and an address that matched is connected as the checked `Ipv4Addr`, never as the string the Cloud sent. For a DNS name matched via a CIDR range, resolves all records and requires every resolved address to be inside an allowed CIDR range before connecting to the checked IP.
- **Multiplexer (`src/mux.rs`)**: exact wire parity with `electron/device-link-protocol.mjs` — JSON control frames (`open`, `opened`, `refused`, `failed`, `credit`, `end`, `close`, `about`, `ping`/`pong`), 4-byte big-endian stream ID binary framing, `256 KiB` credit window, `64 KiB` max chunk, `128` max concurrent streams, quarter-window credit grants, and immediate stream termination on flow-control overflow.
- **Bounded memory**: empty data frames are dropped, a stream's waiting bytes sit in one buffer bounded by its window, answers to the Cloud wait in a bounded queue (a full one ends the link), tungstenite answers Pings itself with one pending Pong, and a message from the Cloud is at most `4 + 64 KiB`.
- **Lifecycle (`src/link.rs`)**: `20 s` handshake limit, `20 s` heartbeat, `60 s` silence watchdog, `4001` sleep wait (`150 s`), `4003` / HTTP `401` revocation exit, exponential `2 s..60 s` reconnect backoff, and clean `SIGTERM`/`SIGINT` shutdown.

## Build & Test

```bash
# Unit tests (allowlist, CIDR DNS verification, TCP mux & window enforcement)
cargo test --manifest-path connector/rust/Cargo.toml --locked

# Format & lint
cargo fmt --manifest-path connector/rust/Cargo.toml --check
cargo clippy --manifest-path connector/rust/Cargo.toml --locked --all-targets -- -D warnings

# Release binary
cargo build --manifest-path connector/rust/Cargo.toml --release --locked

# Real end-to-end interop test against Node Team Cloud (NetworkLinks + BoxEgressGate)
npx vitest run connector/rust-interop.test.ts
```

## Container

```bash
docker build -f connector/Dockerfile.rust -t omb-connector connector/
docker run --rm -v "$PWD/connector-data:/data" omb-connector \
  --config /data/network-connector.json \
  --cloud https://team.example.com \
  --code <one-time-code>
```
