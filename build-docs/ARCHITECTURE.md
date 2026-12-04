# Architecture (security-relevant view)

Full design lives in the repo's `docs/`; this is only what the security fixes touch.

- **Harness server** (`server/`): Node HTTP on 127.0.0.1. Every request passes `authenticateRequest` (`server/request-auth.ts`).
  - Packaged desktop: tokenless loopback GETs are allowed; mutations and secret reads (`mutatingPublicRoute`) need the per-launch desktop token, sent only by the app's own page.
  - Sessions (paired phone, browser sign-in) carry scopes.
- **Static pages** (`server/static-files.ts`): serve the built `index.html` / `rail.html` with `PAGE_HEADERS`.
- **Electron** (`electron/`): loads the server's page; `preload.cjs` exposes `window.ogb` to the local origin only.
- **Engines** (`server/drivers/`): spawn `claude`, `codex`, etc. with `shell: false`; secrets go through env, never argv.
- **Cloud** (`cloudflare/`): Workers for the control plane and the Composio broker (D1, rate-limit bindings).
- **Connector** (`connector/`): Docker image on customer servers with the Docker socket.
