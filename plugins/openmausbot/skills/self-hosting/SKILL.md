---
name: openmausbot-self-hosting
description: "Run OpenMausBot's harness server on a machine you control (this computer, a VPS, Docker, or a home server) and connect the desktop app, browsers, or phones with a pairing link. Use when self-hosting MausBot/OpenMausBot, deploying serve, choosing --public-url/--domain/--tailscale/--lan/--tunnel/--relay, or connecting to another computer."
---

# Self-host OpenMausBot

OpenMausBot's harness owns every agent process. Self-hosting means running that
server on a machine you control, then pasting the **one pairing link** it prints
into the desktop app under **＋ → Connect to another computer**.

Canonical docs in a checkout: `docs/self-hosting.md`, `docs/deploy-vps.md`,
`docs/byo-vps.md`, `docs/cli-onboarding.md`. Published setup:
https://docs.openmausbot.com

## Security

- The server listens on `127.0.0.1:8799`. Never forward that port yourself.
- Reach it only through a documented way in: `--public-url`, `--domain`,
  `--tunnel`, `--tailscale`, or `--lan`. Every device that comes in that way
  must pair.
- Shared servers: read loopback trust in `docs/self-hosting.md` before exposing
  the process to more than one person.

## Golden path (Node 24+)

```sh
npx openmausbot setup
npx openmausbot serve --public-url https://maus.example.com
```

Or: `--domain maus.example.com`, `--tailscale`, `--lan`, or
`npx openmausbot account login` then `npx openmausbot serve --tunnel`.

`serve` prints a Reach line, a one-time pairing code, a link, and a QR. Paste
the link into the desktop app. `serve` with no way in prints the choices and
mints no code. Without a TTY (service unit, `docker compose logs`), non-relay
owner trust does not print the code; it prints `Get a pairing code: npx
openmausbot pair`. Under `OMB_LOOPBACK_TRUST=service`, `serve` prints shared
server email-sign-in guidance (`...access add you@example.com`) instead. There,
that later unauthenticated `pair` is refused, but `pair` still works with a
saved admin session for the local server; use email sign-in
(`npx openmausbot access add you@example.com`, or in Docker:
`docker compose exec omb openmausbot access add you@example.com`) or pair from
a signed-in admin's Settings instead. Exception: non-relay
`serve --phone ios|android` still mints a chat-only code once the public URL
answers, TTY or not — keep service/container logs private until that code is
used. In relay mode, no TTY prints `Pair a phone: npx openmausbot pair --phone`
instead of minting a code.

| You have | Run |
|---|---|
| HTTPS already (cloudflared, Caddy, nginx) | `npx openmausbot serve --public-url https://…` |
| Domain + ports 80/443 | `npx openmausbot serve --domain …` |
| Tailscale | `npx openmausbot serve --tailscale` |
| Same LAN only | `npx openmausbot serve --lan` |
| Nothing | login, then `serve --tunnel` |
| Phone-only relay | `login --relay`, then `serve --relay` |

`--lan` can combine with the others. Plain `http://` is only for private
networks; the desktop refuses plain http on the open internet.

## Proxy in front

Point the tunnel/proxy at `http://127.0.0.1:8799` (webhooks:
`http://127.0.0.1:8800`). Keep `Host`, set `X-Forwarded-Proto`, do not buffer
the event stream. `OMB_PUBLIC_URL=https://…` matches `--public-url`.

## Docker

From a repository checkout:

```sh
docker compose up -d --build
docker compose exec omb openmausbot pair
```

LAN pairing needs `OMB_BIND_ADDRESS=0.0.0.0` and an `OMB_PUBLIC_URL` on the
private address — only behind a router, never on a public host over plain http.
More options: `deploy/local/README.md`.

## From source

```sh
pnpm install
pnpm omb serve --lan   # or the same flags as npx openmausbot serve
```

Desktop + harness from source: `pnpm dev:server` (8799), `pnpm dev` (5199),
`pnpm dev:desktop`. Requirements: Node 24+, pnpm, and at least one logged-in
agent CLI (`claude`, `codex`, or `grok`).

## Do not confuse with BYO VPS

[Bring Your Own VPS](https://docs.openmausbot.com/docs/computers/byo-vps) keeps
the OpenMausBot server on the current computer and uses a Linux host only as a
bot's remote desktop. Hosting the whole server is this skill; remote desktops
are the vm-desktop-harness skill.
