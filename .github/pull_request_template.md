<!--
Please read CONTRIBUTING.md first — it's short. One concern per PR;
big changes should have an issue agreeing on the approach before code.
-->

## What changed

## Why

## How it was verified

<!-- commands run, platforms tested on, what you clicked through -->

## Screenshots (UI changes)

<!-- before/after images; video for anything animated -->

## Phones

<!-- Does the phone app (SupaMaus/mausbot-mobile) need a matching change? CI asks for one line here when this PR changes
src/, server/routes/, companion/ or packages/phone-protocol/:
Phone PR: https://github.com/SupaMaus/mausbot-mobile/pull/<number>
Follow-up: <what phones still need, and where it is tracked>
Not needed: <why phones don't need this>
A new server route also goes in companion/src/routes.ts (phones may call it) or companion/desktop-only-routes.ts (with why). -->

## Checklist

- [ ] `pnpm typecheck` and `pnpm test` pass locally
- [ ] Server behavior changes come with tests (see CONTRIBUTING.md → Tests)
- [ ] No `dist-server/` edits (it's build output)
- [ ] macOS-only code is platform-gated; no `shell: true` / cmd.exe string-building
- [ ] No secrets in logs, responses, events, or argv
