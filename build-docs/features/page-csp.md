# F3: Script CSP on the app page

## Purpose
The local page gets the full `window.ogb` desktop bridge. Its CSP is only `frame-ancestors 'none'`, so any future injection (e.g. a mermaid/DOMPurify bypass in an agent's diagram) runs as the bridge.

## Architecture
- Extend `PAGE_HEADERS` in `server/static-files.ts`: `script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`.
  - `'wasm-unsafe-eval'` only if the app compiles WebAssembly in the page (Shiki's Oniguruma engine, etc.). Checked during build.
- No `style-src`/`img-src`/`connect-src` restriction: out of scope, high breakage risk.

## Impact map
- `server/static-files.ts` and its test. Served pages: `/` (index.html), `/rail`.
- Built `dist/index.html`: must have no inline `<script>` (source has none; verify Vite output).
- Anything using `eval`/`new Function`/inline handlers/`javascript:` URLs in the renderer would break: grep and check the running app (chat with code block, mermaid diagram, settings, rail).
- Vite dev server (`pnpm dev`) is not served by `static-files.ts`: unaffected.

## Edge cases
- Blob or data: workers/scripts (would need `blob:`): grep for `new Worker(` with blob URLs.
- Third-party script tags (analytics): grep.

## Acceptance criteria
1. `/` and `/rail` responses carry the new CSP.
2. Built app loads in Electron with no CSP violations in the console while opening a chat, rendering markdown, code and a mermaid diagram.
3. An injected inline `<script>` would be blocked (covered by the header test).

## Outcome (2026-12-04): dropped from this PR
- App frames (`src/components/app/app-frame-host.ts`) and thumbnails (`LocalAppThumb.tsx`) load with `srcdoc`. A `srcdoc` document inherits its parent's CSP; checked in Electron 43: with `script-src 'self'` on the page, a sandboxed `srcdoc` frame's inline script no longer runs.
- Prerequisite for a page CSP: serve app documents from token URLs (opaque-origin sandbox kept), then add the header.
