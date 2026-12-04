# Testing

## Strategy
- Unit tests (vitest) next to the changed module, named after the fix's acceptance criteria.
- Regression: the suites of every module in the fix's impact map.
- Server changes: isolated fixture per `docs/verification/README.md`, never the live app.

## Results
### F4a dependency upgrades (dompurify, katex)
- `pnpm audit --prod`: dompurify and katex advisories gone. 3.4.18 still matched a newer `<3.5.0` advisory, so the override went to 3.5.1.
- `src/components/ChatMarkdown*.test.ts` (8 files): pass.
- The same run had 8 tar failures (`parser.on is not a function`, restores failing) while tar 8 was installed, which showed tar 8 breaks its callers → split out as F4b.

### F4b tar 7 → 8
- Root causes: `brotli`/`zstd` read options no longer exist (tar 8 detects only gzip unless `codecs` is given, matching the old intent), and two tests used v7-only APIs (`Parser` events, `c({ sync })`).
- Windows: workspace-backup, engine-standalone, antigravity, browser-evidence suites pass except 5 symlink tests that fail in setup with `EPERM` (`symlinkSync` needs Developer Mode), same before the change.
- Linux (WSL, Node 24.18.1, throwaway clone): 15 files, 290 passed, 4 skipped, including the symlink and extraction tests Windows skips.
- Compatibility: an archive written by tar 7.5.22 (`portable`, nested dirs, 300 KB binary, Unicode names) lists and extracts strictly with tar 8, byte-identical.
- `tsc -p tsconfig.server.json`: clean.

### F1 MCP listing auth
- `request-auth.test.ts`: `/api/mcp/servers` added to the tokenless-403 / desktop-token-allowed cases; `/api/bots/:id/mcp-servers` and sign-in status stay loopback-readable.
- New e2e (`request-auth.e2e.test.ts`): real server in packaged-desktop mode, MCP server saved with `--api-key` in args. Tokenless GET → 403 and no key in the body; desktop token → 200 with the key.
- The e2e fails with the fix reverted (`expected 200 to be 403`), so it reproduces the bug.
- Windows and Linux: request-auth, mcp-servers route, mcp-registry, mcp-bot-rules suites pass.

### F2 Codex inline secrets
- New tests in `codex-background-text.test.ts`: inline `http_headers` (incl. `,` and `{}` inside a string), inline provider table with `experimental_bearer_token`, non-string header and malformed inline table dropped. All 3 failed before the fix.
- Changed expectation: an inline provider table now becomes one `-c` per key instead of the raw table, which is the intended fix; added the `model_providers = { mygw = {...} }` root shape.
- Windows: 4 `codex.test.ts` tests fail with and without the change (pre-existing on Windows). Linux: codex, codex-background-text, codex-catalog, request-auth: 487 passed.

### F5 Broker rate limit
- New `cloudflare/composio-broker/src/common.test.ts`: one IP with different User-Agents → one key; one IPv6 /64 written three ways → one key, another /64 → another; IPv4-mapped IPv6 = IPv4; no address → one bucket.
- `pnpm broker:test`: 9 files, 166 passed. `pnpm broker:check` (wrangler types + tsc): clean. oxlint: clean.

### F6 Connector image pin
- Docker Hub registry API: `node@sha256:01d566e8…` is an OCI image index with `linux/amd64` and `linux/arm64/v8` (the connector ships both). Same digest as `relay/Dockerfile`.
- Not run: an image build (Docker daemon not running here); CI's connector image job will build it.
- Not changed (outside scope, lower risk: non-root, no Docker socket): root `Dockerfile` and `deploy/podman/Containerfile` also use unpinned Node tags.

### F3 Page CSP (dropped)
- Electron 43 check: page with `script-src 'self'` + sandboxed `srcdoc` iframe with an inline script → the frame's script does not run; without the header it does. App frames use `srcdoc`, so the header would stop bot apps.

### F7 Known risks
- Docs only (`SECURITY.md`). Each entry checked against the code: `electron-builder.yml` signing note, `server/drivers/claude.ts` (`--mcp-config` temp file, `hookTokenFile`), `requestSource` in `server/request-auth.ts`.
