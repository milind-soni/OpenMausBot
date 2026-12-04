# Security fixes plan (2026-12-04)

## Goal and scope
- Fix the findings of the 2026-12-04 whole-repo security check (see `MEMORY.md` for the list and decisions).
- One branch `security/fixes`, one commit per fix, pushed to fork `samad-web/OpenMausBot`, one PR to `milind-soni/OpenMausBot`.
- Out of scope: new features, refactors, the companion and mobile apps (not reviewed), the negligible items noted under "Not fixed".

## Project memory that applies
- `AGENTS.md`: comments only for what code can't say; verify server changes on an isolated fixture (`docs/verification/README.md`), never the live app.
- `SECURITY.md` is the threat model; any change to a documented risk updates it in the same commit.
- Decision (user): fixes go to a public fork + PR, accepting public disclosure. `build-docs/` is committed.

## Fixes, by priority
| # | Fix | Severity | Doc |
|---|---|---|---|
| F1 | MCP server listing needs the desktop capability | Medium | `features/mcp-listing-auth.md` |
| F2 | Codex inline-table secrets stay out of argv | Medium | `features/codex-inline-secrets.md` |
| ~~F3~~ | Script CSP on the app page: **dropped**, breaks `srcdoc` app frames (see MEMORY.md) | Medium | `features/page-csp.md` |
| F4a | Dependency upgrades: dompurify, katex | Medium | `features/dependency-upgrades.md` |
| F4b | tar 7 → 8 with call-site migration | High | `features/dependency-upgrades.md` |
| F5 | Composio broker rate limit keyed on IP only | Low | `features/broker-rate-limit.md` |
| F6 | Pin the connector base image by digest | Low | `features/connector-image-pin.md` |
| F7 | Known risks in SECURITY.md: unsigned Windows updates (#1), cross-bot token read (#4), loopback X-Forwarded-For (#6) | High / Medium / Low | `features/known-risks.md` |

## Not fixed by decision (see MEMORY.md)
- **#6 X-Forwarded-For from loopback** → known risk in F7.
- **#8a CSP on "Open in browser" HTML copies.** `script-src 'none'` breaks interactive agent-made pages, which is why people open them in a browser. Risk is phishing in a file:// page. Recommend: leave as is.
- **#8b `%VAR%` in `.cmd` launches.** Only reachable with a terminal grant that already runs any command, so no access is gained; cmd has no safe `%` escape inside `/c "..."`, and refusing `%` breaks URL-encoded arguments. Recommend: leave as is.

## Not fixed (negligible, per reviewers)
- Compose `X-Forwarded-Proto` trust when exposed without an HTTPS host; broker socket chmod after listen.

## Build order
F4a (deps, independent, lowest risk) → F4b → F1 → F2 → F5 → F6 → F7 → PR.
Each: implement → tests mapped to acceptance criteria → affected suites → fixture or local check → docs → commit → push.
