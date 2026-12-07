# `omb-relay` (Rust)

Drop-in Rust implementation of the OpenMausBot phone relay (`relay/src/`), compiled into a static Linux binary (`relay/Dockerfile.rust`) and published to GHCR by `.github/workflows/relay-rust.yml`.

## Measured Load Comparison

Measured locally on macOS Apple Silicon (`1,000` host control sockets, `200` concurrent spliced sessions, `100 Mbps` target bidirectional 16 KiB binary traffic, `10 s` sustained, `0` errors) via `pnpm --dir relay load:compare -- --hosts 1000 --sessions 200 --mbps 100 --seconds 10 --gate`:

| Metric | Node relay | Rust `omb-relay` | Improvement |
|---|---:|---:|---|
| CPU cores | `0.146` | **`0.029`** | **5.0× less CPU** |
| Idle RSS | `115 MB` | **`29 MB`** | **4.0× less RAM** |
| Peak RSS | `115 MB` | **`31 MB`** | **3.7× less RAM** |
| Forward p50 latency | `0.72 ms` | **`0.28 ms`** | **2.6× lower p50** |
| Forward p99 latency | `3.32 ms` | **`3.28 ms`** | parity |
| Ramp time (1,000 hosts) | `0.5 s` | **`0.3 s`** | **1.7× faster** |
| Errors | `0` | **`0`** | clean |

## Running Locally

```bash
# Build, unit test, and run the Node blackbox suite against the Rust binary:
pnpm --dir relay test:rust

# Run a head-to-head Node vs Rust load test:
pnpm --dir relay load:compare -- --hosts 1000 --sessions 200 --mbps 100 --seconds 10 --gate
```

## Production Cutover (`relay/deploy/compose.yaml`)

`relay/deploy/compose.yaml` is already runtime-agnostic — both `relay/Dockerfile` (Node) and `relay/Dockerfile.rust` (Rust) expose the exact same endpoints (`/healthz`, `/readyz`, `/metrics`, `/host`, `/phone`), env vars, subprotocol (`openmausbot-relay-v1`), and image healthcheck (`--healthcheck`).

1. **Switch one canary node** by setting `RELAY_IMAGE` to the Rust GHCR digest or tag:
   ```bash
   export RELAY_IMAGE=ghcr.io/milind-soni/openmausbot-relay-rust:main
   docker compose -f relay/deploy/compose.yaml up -d relay
   ```
2. **Verify health and metrics** on the canary node:
   - `/healthz` and `/readyz` return `200`
   - `/metrics` reports `omb_relay_hosts`, `omb_relay_sessions`, `omb_relay_process_resident_bytes`, and `omb_relay_event_loop_lag_seconds`
   - Hosts reconnect cleanly after the `1012` graceful restart frame
3. **Instant rollback**: point `RELAY_IMAGE` back to the Node relay image and run `docker compose -f relay/deploy/compose.yaml up -d relay`. No state or wire migration is required.
