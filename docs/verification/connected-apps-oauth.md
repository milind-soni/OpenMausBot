# Connected Apps OAuth recovery

Run from the repository root:

```sh
node --experimental-strip-types scripts/verify-connected-apps.ts
pnpm exec vitest run server/composio.test.ts server/composio-availability.test.ts src/lib/connector-oauth.test.ts src/components/PluginsPanel.navigation.test.ts src/components/PluginsPanel.i18n.test.ts
pnpm exec vitest run server/index.test.ts -t 'second-account cards|retries abandoned connector OAuth'
pnpm broker:test
pnpm broker:check
```

The renderer recipe launches a disposable fake-engine workspace and mounts the
actual Apps modal and connector card. Synthetic authorization responses are
delayed; a disposable HTTPS loopback server supplies the authorization page,
never a provider. Its temporary certificate and hostname mapping apply only
to the fixture's Chromium profile (requires local `openssl`). It checks
synchronous tab reservation with the opener removed,
blocked-popup fallback links, reopening without another authorization request,
failed-request cleanup/retry, cancellation after modal/card removal or card
replacement, Reconnect for an app whose only account expired (the old account
is removed and the link reuses its label), and the connector card asking for a
label instead of repeating a refused request. Screenshots and `result.json` are written to
`.omb-scratch/connected-apps-evidence` (override with `OMB_UI_EVIDENCE_DIR`).

The real HTTP route cases start their own isolated server and loopback Composio
stub. They check abandoned-account retries from Settings and connector cards,
distinct aliases, active-account protection, wrong-thread refusal, and existing
second-account identity handling. Direct-server and broker unit checks also
refuse a label an active or unknown-state account holds, replace one held only
by an account that is not active, link a toolkit whose only account failed, and
keep the account cap. Broker tests mock upstream fetch; they are not a
deployment acceptance test.

No live OAuth, provider keys, user data, Safari/Brave compatibility, or hosted
broker deployment is claimed. The normal Electron external-browser path is
covered by the focused helper test.

## An app its provider signed out

```sh
pnpm exec vitest run server/signed-out-apps.e2e.test.ts
```

A real isolated server with the scripted engine runs against the broker's own
Worker code with a fake Composio behind it. A Gmail account goes to `EXPIRED`
and the test checks that the person is told once, in the chat of the bot that
needs it; that the app-event automation and the routine both show what they
wait for; that **Reconnect** on the card removes the old account; and that the
automation, the routine and the bot's account limit go on with the new account,
up to an email event that runs. The server looks once a minute and tells people
by day only, so the test takes about 80 seconds and sets a time zone where it
is midday.

It does not show why a provider ends a sign-in, and it says nothing about the
live connected-apps service.
