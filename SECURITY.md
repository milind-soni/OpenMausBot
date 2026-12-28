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
  vulnerability. The Slack worker's five mutation routes (open a thread, the guarded send, stopping
  a request, withdrawing a queued line, declining a card) can also be put behind a relay token only
  the worker holds: with `OMB_SLACK_RELAY_TOKEN` set on the server, a session-less loopback caller
  reaches them only with the matching `x-openmausbot-relay-token` header, and the server removes the
  variable from its own environment after reading it so engines it starts do not inherit it. It is
  off by default and changes nothing until set; the worker must be updated to send the header before
  the server enables it, or its calls start answering 403. Without it, those routes stay open to
  that caller: a bot's shell can post into an existing Full-access thread, or open one while shared
  Full access is on, and get Full-access work done without a card.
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
  or `key` values and MCP env and header values stay plaintext on every install,
  except a key a bot set from a secret card, which `config.json` holds only as a `vault:<id>` pointer
  into the sealed Vault. MCP sign-in tokens are sealed (`mcp-oauth.sealed`, AES-256-GCM) on the
  packaged desktop app, under a key kept in `credentials.bin`; from source, on a server, in a Cloud
  and on Linux without a keyring they stay in the owner-only plaintext `mcp-oauth.json`. Any path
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
  `cmd.exe` string-building you find. Two deliberate exceptions exist, both on a shared computer and both behind a
  person's explicit `terminal` grant: the desktop's shared-computer `run_command`
  (`electron/shared-computer-access.mjs`), which needs a shell because running the Cloud bot's own command is the
  operation, and a lent MCP server whose configured launch is a `.cmd` or `.bat` shim, which Windows alone starts
  through `cmd.exe` (`electron/lent-mcp.mjs`). A shell sees a bot's text at those two points only while the person
  lends the terminal. A guard test (`scripts/testing/no-shell-spawn.test.ts`) fails on any `shell: true` spawn option in
  product code, whether the value is a literal, a ternary, or read from the environment or platform.
