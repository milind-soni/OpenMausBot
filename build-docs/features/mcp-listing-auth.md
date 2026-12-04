# F1: MCP server listing needs the desktop capability

## Purpose
On a packaged desktop, any local process (a bot's shell, another OS user) can `GET /api/mcp/servers` without a token and read keys embedded in MCP URLs (`?api_key=`) and stdio args (`--api-key sk-…`).

## Architecture
- Add the exact route `GET /api/mcp/servers` to the secret-read list in `mutatingPublicRoute` (`server/request-auth.ts`), next to the webhook-address and local-computer reads.
- Effect: tokenless loopback gets 403 `desktopOrPaired`; the desktop page (sends the desktop-owner header), paired sessions and the companion keep full values, so the editor still round-trips them.
- Not chosen: redacting the listing. The settings editor reads `url`/`args` back from it to edit; redaction would make a save write `***`.

## Impact map
- `server/request-auth.ts`: one condition. Risk: matching too broadly (e.g. `/api/mcp/servers/x/test`): use an exact path.
- Callers of the listing: `src/components/McpServersPanel.tsx`, `src/lib/mcp-servers.ts`, `GrokMoveDialog.tsx`, `PostizCard.tsx` (desktop page: must send the owner header; verify), `scripts/verify-*.ts` (fixtures run as owner-trust dev servers: unaffected).
- Cookie-only browser sessions: secret reads also require `provesSameOrigin`; the app's own page passes.
- Headless/owner-trust servers (no desktop token): unchanged by design.

## Edge cases
- Trailing slash or query string: the router matches `path` without the query; only the exact path is listed.
- HEAD request: not a secret read path today; same as other entries.

## Acceptance criteria
1. Packaged-desktop mode, tokenless loopback `GET /api/mcp/servers` → 403.
2. Same request with the desktop-owner token from the own page → 200 with full values.
3. Paired session with the needed scope → 200.
4. `GET /api/bots/:id/mcp-servers` (redacted) is unchanged.
