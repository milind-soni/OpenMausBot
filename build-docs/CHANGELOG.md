# Changelog

## security/fixes
- F4a `fix(dependency-upgrades)` 9fa96ab93: dompurify 3.5.1 and katex 0.18.11 through `pnpm-workspace.yaml` overrides; build-docs added.
- F1 `fix(mcp-listing-auth)` 542a688cf: `GET /api/mcp/servers` needs the desktop capability or a session on a packaged desktop.
- F7 `docs(known-risks)`: SECURITY.md "Known open risks": unsigned Windows updates, cross-bot capability read, loopback X-Forwarded-For.
- F6 `fix(connector-image-pin)` b3ebefb80: connector base image pinned to the relay's Node digest.
- F5 `fix(broker-rate-limit)` 833c83837: registration and new Grok links limited per address (IPv6 per /64), not per address + User-Agent.
- F2 `fix(codex-inline-secrets)` 79f55eaa4: inline-table headers and bearer tokens go to env; unreadable headers are dropped.
- F4b `fix(dependency-upgrades)` 2b93025b7: tar 8.1.2; dropped removed `brotli`/`zstd` read options in workspace backup; tests moved to the tar 8 API.
