# Project memory

## Context
- Fork work on `milind-soni/OpenMausBot` by `samad-web`. Upstream conventions win: `AGENTS.md`, `DESIGN.md`, `docs/verification/README.md`.
- Security work lives in worktree `../OpenMausBot-security` (branch `security/fixes`): other sessions switch the main working tree's branch.

## Decisions
- 2026-12-04: Security fixes go to a public fork + PR (user accepted public disclosure over private reporting).
- 2026-12-04: `build-docs/` is committed with the fixes (user's choice; upstream may ask to drop it).
- 2026-12-04: #1 (unsigned Windows updates), #4 (cross-bot token read) and #6 (loopback X-Forwarded-For) are documented in SECURITY.md "Known open risks", not patched. #1 needs the maintainer's signing certificate; #4 can't be closed between processes of one OS user; #6 needs a proxy-to-server secret in every deploy.
- 2026-12-04: #8a (HTML copy CSP) and #8b (`%` in .cmd launch) not fixed: #8a breaks interactive agent pages opened in a browser; #8b grants nothing beyond the terminal grant it requires, and refusing `%` breaks URL-encoded args.
- 2026-12-04: tar → 8.x with a full call-site migration (user's choice over staying on 7.5.24), as its own commit.
- 2026-12-04: F3 (script CSP on the app page) dropped: app frames and thumbnails load with `srcdoc`, which inherits the page's CSP (checked in Electron 43), so `script-src 'self'` stops every bot app. Needs app frames on token URLs first.

## Security check findings (2026-12-04)
1. High: Windows updates not Authenticode-signed (`electron-builder.yml`).
2. Medium: `GET /api/mcp/servers` returns raw MCP URLs/args to tokenless loopback callers on desktop.
3. Medium: Codex inline `http_headers` / inline provider tables put secrets in argv.
4. Medium: a Full-access bot can read another bot's per-turn token from its temp `mcp.json`.
5. Medium: no script CSP on the app page that holds the desktop bridge.
6. Low: spoofed X-Forwarded-For from loopback skips per-source limits.
7. Low: broker registration limit keyed on IP + User-Agent; connector base image unpinned.
8. Low: "Open in browser" HTML runs scripts; `%VAR%` expands in `.cmd` launches.
- Deps: dompurify (via mermaid) < 3.5.0, katex < 0.18.2, tar 7.x (~20 high). tar is a runtime dep (dynamic `import("tar")` in backup/restore, engine installs, browser evidence).

## Known issues
- Windows-only test failures, also on `main`: 5 workspace-backup symlink tests (`EPERM` without Developer Mode), 4 `codex.test.ts` tests. All pass on Linux.
- Root `Dockerfile` and `deploy/podman/Containerfile` use unpinned Node tags (non-root, no Docker socket; not in this PR).
