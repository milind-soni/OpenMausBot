# F7: Known risks in SECURITY.md

## Purpose
Record risks that can't be closed in code here, with the real fix, so users and researchers know.

## Content
- **Unsigned Windows updates:** `electron-updater` verifies only the sha512 in `latest.yml`, which comes from the same release. Release-write access is enough to ship code to every Windows install. Fix: Authenticode signing + `win.publisherName`.
- **Cross-bot per-turn capability:** bots run as one OS user, so a Full-access bot (or an approved shell command) can read another bot's live per-turn token (temp `mcp.json`, hook token) and act as it until the turn ends. Fix: per-bot OS isolation (Boat sandbox).
- **(if approved) Loopback X-Forwarded-For:** a local process can claim any source address on pairing and `openmausbot login`. Fix: proxy-to-server secret.

## Impact map
- `SECURITY.md` "Scope notes" only.

## Acceptance criteria
1. Each risk states what an attacker needs, what they get, and the planned fix.
