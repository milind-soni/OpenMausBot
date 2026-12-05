# F4: Dependency upgrades

## Purpose
`pnpm audit --prod` flagged packages that ship in the app:
- dompurify < 3.5.0 (via mermaid): high.
- katex < 0.18.2: low. No patched 0.16.x exists.
- tar 7.x: ~20 high advisories (symlink escapes, PAX header injection, memory DoS); nearly all fixed only in 8.x.

## Architecture
- **F4a:** `pnpm-workspace.yaml` `overrides` (the repo's existing pattern for advisory fixes): `dompurify: 3.5.1`, `katex: 0.18.11`. Direct dep `katex: ^0.18.11`.
- **F4b:** tar 8.1.2. Not test-only, as first assumed: the server imports it at runtime for workspace backup/restore, the engine and Antigravity installs, and the browser-evidence export. tar 8 rewrote the API (async iterators instead of streams), so all six call sites and their tests move to the new API.

## Impact map
- F4a: `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`. mermaid and remark-math/rehype-katex declare katex `^0.16`; the override forces 0.18 outside their range.
- F4b: `server/workspace-backup.ts` (create, inspect, extract), `server/engine-standalone.ts`, `server/drivers/antigravity-cli-install.ts`, `server/browser-evidence.ts`, and their tests. Backup format must stay compatible: older backups must still restore.

## Edge cases
- katex 0.18 output or CSS changes in math rendering.
- tar 8: backups made by tar 7 must restore; the archive checks must behave identically (refuse symlinks, `\` in raw header paths, duplicates, size limits).

## Acceptance criteria
1. `pnpm audit --prod` lists no dompurify, katex or tar advisories (remaining ones are the docs site and control-plane test tooling, which don't ship).
2. ChatMarkdown (math, mermaid) tests pass.
3. F4b: workspace-backup, engine-standalone, antigravity and browser-evidence suites pass, including restoring older backups.
