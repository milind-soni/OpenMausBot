# Running this checkout on one Linux machine

A source install with the data folder, agents and service unit kept off the home
partition. Written from one Ubuntu/GNOME machine; paths are the ones that install
uses, change them if yours differ.

## What it ends up looking like

| Piece | Where |
|---|---|
| Checkout | `/media/kourosh/DEVNVME/tools/OpenMausBot` |
| Data (transcripts, configs, logs) | `/media/kourosh/DEVNVME/tools/openmausbot-data` |
| Launcher | `/media/kourosh/DEVNVME/tools/start-mausbot.sh` |
| Desktop shortcut | `~/.local/share/applications/openmausbot.desktop` |
| Service | `openmausbot.service`, enabled at boot |

## Node

`package.json` needs Node 24 or newer; the pnpm scripts refuse to run on 22.
With nvm, install once and let the launcher name the toolchain explicitly rather
than relying on `PATH`:

```sh
nvm install 24
```

## Data folder

```sh
mkdir -p /media/kourosh/DEVNVME/tools/openmausbot-data
chmod 700 /media/kourosh/DEVNVME/tools/openmausbot-data
```

`serve --data-dir` writes `config.json` with mode 0600 itself. Everything the
server keeps (bots, messages, engine status, the agents' browser) stays inside
this folder, so the home partition never fills with transcripts.

## Engines

Most agent CLIs already have a first-class driver, so the usual case needs no
`customAcp` entry — only a CLI path when the binary is not on the server's
`PATH`. `config.json`:

```json
{
  "instances": {
    "claude": { "driver": "claudeAgent", "config": { "cli": "/home/you/.local/bin/claude" } },
    "opencodeGo": { "driver": "opencodeGo", "config": { "cli": "/path/to/bin/opencode" } },
    "deepseek": { "driver": "deepseekAgent", "config": { "cli": "/home/you/.local/bin/dsh" } }
  }
}
```

Driver kinds that need something else: `customAcp` for any CLI that speaks ACP
over stdio, `openai-compat` for a plain OpenAI-compatible endpoint. Both take a
`config.cli` / `config.url`; see [custom-engines.md](custom-engines.md).

`config.cli` is split like a shell word list, so a wrapper works:
`"cli": "/path/bin/my-opencode-wrapper"` may `exec bun run src/index.ts "$@"`.

### When a CLI is broken before OpenMausBot is involved

Two separate faults looked alike during this install and are worth naming:

- **A launcher pointing at a moved checkout.** `~/.local/bin/opencode` exec'd a
  bun checkout under a `dependencies/` folder that had been deleted. The fix is a
  replacement wrapper, not a driver change.
- **A global config the CLI rejects.** OpenCode refused to start with
  `Configuration is invalid … Unrecognized key: "providers"` at
  `~/.config/opencode/opencode.json`. That file is shared with the desktop app,
  so the wrapper points `XDG_CONFIG_HOME` at a corrected copy inside the data
  folder instead of editing the shared file. Re-seed it after changing providers.

`dsh --profile acp` is the DeepSeek Harness entry point, and the driver spawns it
with those arguments itself — `config.cli` names `dsh` alone.

## Ways in

`serve` reaches the network in one of these ways; `--local` is the default and
cannot be combined with any of them.

```sh
./start-mausbot.sh              # this computer only
./start-mausbot.sh --lan        # every private address, plain http
./start-mausbot.sh --tailscale  # your tailnet
./start-mausbot.sh --tunnel     # a public https address (sign in first)
```

A launcher that defaults to `--local` has to drop it when the caller asks for a
remote way in, or `serve` refuses the combination:

```sh
extra=(--local)
for arg in "$@"; do
  case "$arg" in
    --tunnel|--tailscale|--relay|--lan|--domain*|--public-url*) extra=() ;;
  esac
done
```

### `--lan`

Binds `0.0.0.0`, so every device on the network reaches it, and nothing outside
it does. Plain HTTP: use it on a network you trust and not on a shared one. A
request from a non-loopback address is refused until the device pairs —
`forbidden: this request came through a proxy (pair this device to use the
server remotely)`. Loopback keeps owner trust, so a browser on the same machine
needs no code.

### `--tailscale`

Needs a running `tailscaled`. A rootless daemon listens on its own socket, and
the CLI only honours that socket through `--socket` — there is no environment
variable — so OpenMausBot cannot see it. A `tailscale` wrapper on `PATH` that
adds the flag fixes detection, because the driver reuses the same command for
`tailscale serve`:

```sh
exec /path/to/tailscale --socket="$HOME/.local/share/tailscale-state/tailscaled.sock" "$@"
```

`serve` also needs port 443 on the tailnet name. A Funnel already holding it
fails with `listener already exists for port 443`, and userspace networking
(`--tun=userspace-networking`) leaves no tailnet interface address for the
fallback, so that case cannot self-recover.

### `--tunnel`

Two independent problems, both outside the app:

1. **UDP 7844 blocked.** cloudflared defaults to QUIC and never registers; its
   precheck reports `UDP Connectivity FAIL` and `suggested_protocol=http2` while
   TCP passes. A wrapper on `PATH` fixes it:

   ```sh
   exec /path/to/cloudflared --protocol http2 "$@"
   ```

2. **TLS interception of the connector.** If `openssl s_client` against an edge
   address with `-servername region1.v2.argotunnel.com` returns
   `alert handshake failure` while the same address with
   `-servername cloudflare.com` succeeds, the network is filtering the connector
   hostname, and no client-side setting gets around it. Check before spending
   time on the tunnel:

   ```sh
   openssl s_client -connect 198.41.192.77:443 -servername region1.v2.argotunnel.com </dev/null
   ```

   The inbound hostname (`<id>.openmausbot.com`) is not affected. A VPS with its
   own HTTPS front and `--public-url` is the way through.

The binary is resolved `OMB_CLOUDFLARED_PATH`, then the staged copy under
`<data-dir>/dist-native/cloudflared/…`, then `PATH`. A wrapper only takes effect
while no staged copy exists.

### Proxy variables

cloudflared runs with `PATH` only, so an `http_proxy` in the service environment
does not reach it. Node's own outbound fetches to the tunnel address do honour
the proxy; strip the variables for the server when the proxy cannot carry that
traffic.

## Running it as a service

```sh
node --experimental-strip-types server/openmausbot.ts service install \
  --lan --port 18799 --data-dir /media/kourosh/DEVNVME/tools/openmausbot-data
sudo install -m 644 <data-dir>/openmausbot.service /etc/systemd/system/openmausbot.service
sudo systemctl daemon-reload && sudo systemctl enable --now openmausbot
```

Two edits the generated unit needs, because systemd gives a program much less
than a login shell does:

- **`PATH`.** The default is `/usr/local/bin:/usr/bin:/bin`, which has no nvm,
  no `~/.local/bin` and no bun, so `claude` and `dsh` resolve to nothing or to
  an old Node. Set it to the same order the launcher uses, data-folder shims
  first. Symptom without it: the server answers, every engine is unavailable.
  Re-running `service install` overwrites the unit in the data folder, not the
  installed copy, so a later copy over loses this edit.
- **`KillMode`.** The generated `mixed` sends SIGTERM only to the top process;
  the child holding the listening socket ignores it, so `systemctl restart`
  waits the full timeout and leaves the old server running. `control-group`
  stops the whole unit and makes a plain `restart` work.

A process left `Tl+` (suspended, e.g. after Ctrl-Z in the terminal that started
it) keeps the port bound while serving nothing: the new server exits with
`something already answers on http://127.0.0.1:<port>` and systemd restarts it
without end. Check with `ps -o stat= -p <pid>` before assuming a port conflict.

## Agents' browser

Installed into the data folder, which is where the server looks
(`<data-dir>/tools/agent-browser/<version>/`). Running it without `--data-dir`
puts the binary under `~/.openmausbot` instead and the server never finds it:

```sh
node --experimental-strip-types server/openmausbot.ts browser install \
  --data-dir /media/kourosh/DEVNVME/tools/openmausbot-data
```

## Checking it

```sh
curl -s http://127.0.0.1:<port>/api/health/engines     # {"app":"openmausbot","engines":N}
curl -s http://127.0.0.1:<port>/api/health             # server identity, box state
journalctl -u openmausbot -f                           # boots, engine probes, browser
```

`/api/health/engines` counts engines that are ready, not the ones configured; a
number below your `config.json` means a CLI or a key is missing. `serve` also
prints the browser it found at boot, and pairing codes come from `pair` whenever
one expires.
