# Security Policy

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

- **Email** **soni.mil2001@gmail.com** with the details.
- **Or, if it is enabled on this repository,** use GitHub's private vulnerability reporting:
  <https://github.com/milind-soni/OpenMausBot/security/advisories/new>. The report stays visible
  only to you and the maintainers until a fix is published.

You'll get a response as soon as possible, normally within a few days.

## Scope notes for researchers

- The harness server binds **127.0.0.1 only**. Packaged builds allow anonymous loopback reads, but
  public mutations require either the desktop's private per-launch capability or a paired session;
  built-in agent integrations use narrower per-turn capabilities. Anything that makes it reachable
  from off-machine without a paired session, lets one bot reuse another turn's capability, or lets
  a local *unprivileged other user* drive it is a vulnerability. On a hosted or shared workspace
  (service loopback trust, see `docs/self-hosting.md`) a session-less loopback caller — which
  includes every bot's shell — may use only the routes in `SERVICE_ALLOW`
  (`server/request-auth.ts`); reaching an admin route or approving a card that way is a
  vulnerability. Known and documented, not yet closed: that caller keeps the Slack worker's
  guarded routes, so a bot's shell can post into an existing Full-access thread, or open one while
  shared Full access is on, and get Full-access work done without a card. A worker-only relay token
  is the planned fix.
- `openmausbot login` asks through `POST /api/auth/cli-login`, which needs no session and grants
  nothing: only Allow in the owner's or an admin's window (an admin route behind the same gate)
  mints a session, and the terminal collects it once with a secret only it holds. A way to get a
  session from that route without a person pressing Allow is a vulnerability. Any program here,
  a bot's shell included, can ask, so the matching code on the card is the person's check. The
  saved session is in the macOS Keychain or a 0600 file, which a bot with Full access, running as
  the person, can read like any of their files.
- API keys live in `~/.openmausbot/config.json` and are write-only through the API (`configured`
  booleans out, never values). The packaged desktop app keeps AI provider and service keys in an
  OS-encrypted store (`credentials.bin`) instead; OpenCode provider keys, per-engine `environment`
  or `key` values, MCP env and header values and `mcp-oauth.json` stay plaintext on every install,
  except a key a bot set from a secret card, which `config.json` holds only as a `vault:<id>` pointer
  into the sealed Vault. Any path
  that echoes a stored secret back — API response, SSE event,
  log line, argv visible in `ps` — is a vulnerability.
- Agents run real CLIs (`claude`, `codex`) with the user's own privileges, and the permission broker
  is the consent layer for risky actions. Bypasses of the broker (approving without a user decision,
  spoofing the broker socket) are vulnerabilities unless that bot is explicitly set to **Full
  access**. Full access is a standing user decision to approve provider permission requests; it must
  never answer questions or silently broaden product-level confirmations such as credentials,
  routines, skills, or peer communication.
- The announcements file (`announcements/announcements.json`, downloaded from `main`; `docs/announcements.md`) is
  untrusted input to every install. A card that renders markup, runs anything, navigates the app's own window, opens a
  non-https address, loads a picture from outside the repository's `announcements/` folder, or makes the download carry
  anything identifying the install or the person is a vulnerability.
- Spawning must never route user-influenced strings through a shell. Report any `shell: true` /
  `cmd.exe` string-building you find.

## Known open risks

These are known and not yet closed; reports of them are welcome only with a new way in or a fix.

- **Windows updates are not code-signed.** `electron-updater` checks an update only against the sha512 in
  `latest.yml`, which comes from the same GitHub release as the installer (see the signing note in
  `electron-builder.yml`). Whoever can write to the releases (a maintainer's token, the release workflow) can ship code
  that every Windows install then runs as its user. Planned fix: Authenticode signing with `win.publisherName` set.
- **On the desktop, one bot can act as another while that bot's turn runs.** Every bot runs as the same OS user, so a
  bot with Full access, or a shell command the person approved, can read another bot's live per-turn capability (the
  Claude engine's temporary `--mcp-config` file, the hook token under `hook-tokens/`) and call the internal routes as
  that bot until its turn ends. File permissions cannot separate processes of one user. The bot box (`docs/bot-box.md`)
  closes this on a Cloud home; on the desktop the planned fix is a per-bot OS boundary.
- **A local process can name any source address.** The server trusts the last `X-Forwarded-For` hop from a loopback
  peer, because Caddy and cloudflared reach it that way, and a bot's shell reaches it the same way. That process can
  spread pairing guesses over invented addresses, fill the `openmausbot login` waiting slots, and show an address of
  its choosing on the Allow card. Pairing codes stay out of reach (60 bits, ten minutes by default). Planned fix: a secret the
  proxy sends and the server checks before it reads the header.
