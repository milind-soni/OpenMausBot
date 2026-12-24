# Search and Settings UI review

Verified on 14 December 2026 with disposable `control-omb ui launch` homes,
the fake engine, and synthetic conversations and members. The baseline images
use main at `d2cec94468`. No live application data was read or changed.

## What was exercised

- Command palette above Settings, keyboard focus containment and return,
  result navigation, loading, failure, and retry without losing the query.
- Conversation search at desktop and narrow widths, disabled navigation
  during a new search, stale responses, retry, and Escape from controls.
- Settings search, including provider-key results, Home/End, clearing and
  focus return, text composition, and Escape in nested dropdowns and dialogs.
- In simple mode we checked Appearance, browser, Features, AI, Devices, Spending,
  Import & export, populated People, and Privacy, in both reference skins.
- In Advanced mode we checked General, AI, Devices, and Privacy. We checked RTL
  navigation, close button, row controls, switches, and dropdown chevrons.
- The earlier review also covered chat/composer, sidebar, bot library,
  Inbox, Automations, Published apps, settings overview, Vault, and account.

The Settings matrix covers **54 views** across nine pages × Midnight/Daylight ×
1440×900, 390×844, and 320×844. The narrow views use Chromium coarse-pointer
emulation. Every measured page fits its document and content pane without
horizontal scrolling. Measured Settings buttons, select triggers, and
segmented choices are at least 40px high on touch screens. Switches retain
their compact visible track with a 44px hit area.

See [layout measurements](settings-layout.json) and
[keyboard workflow results](settings-keyboard.json). The browser reported
no uncaught page exceptions during the workflow checks.

## Repeat

```sh
node --experimental-strip-types scripts/control-omb.ts ui launch
```

Use the printed handle for the `ui` commands documented in
[the UI verification guide](../../chat-ui.md). Open Settings through the account
menu. Visit the pages above and repeat in Midnight and Daylight at each width.
Use a disposable People list containing `alexandra.longname@example.test`,
`sam@example.test`, and `@design-team.example.test` to check row alignment,
wrapping, and stacked details. Never seed a live server.

1. Search Settings for OpenAI. Arrow Down enters results. Arrows, Home and
   End include provider-key matches. Clearing search returns focus to the field.
   At 320px, press Enter on a search, then Back. The query and the selected
   result should still be present, with focus on that result.
2. Composition keys neither navigate results nor close Settings. A normal
   Escape clears a nonempty search before closing Settings.
3. Open the Chat text size dropdown. Escape dismisses it while Settings
   remains open. Open Cmd/Ctrl+K above Settings and repeat.
4. Tab through segmented choices. Expect one Tab stop per group, arrows change the
   choice, Home/End select the ends, and horizontal arrows mirror in RTL.
5. In People, check labels, aligned desktop columns, narrow stacked details,
   and readable addresses. Open the menu for Sam, select the invite link,
   and verify that the link identifies Sam.
6. On touch, check actual coarse-pointer emulation, not viewport width alone.
   Verify 40px controls and no horizontal document or pane overflow.
7. In conversation search, start one query, delay its response, and replace
   it. Old results must not become navigable. Fail a search request in the
   disposable page, then retry. The query should remain and results recover.

Stop the foreground launcher with Ctrl-C to remove its own temporary data.

## Automated checks

```sh
pnpm typecheck
pnpm lint
pnpm i18n:check
pnpm check:contrast
pnpm exec vitest run src/components/settings src/components/PeopleSection.test.ts src/components/SettingsPrimitives.keyboard.dom.test.ts src/hooks/use-modal-dialog src/lib/skins.test.ts
pnpm exec vitest run src/components/CommandPalette.ime.test.ts src/components/ChatFindBar.ime.test.ts src/components/ChatFindBar.search.dom.test.ts src/components/Select.test.ts src/components/Select.dom.test.ts src/components/Select.guard.test.ts src/components/Layer.test.ts src/components/touch-actions.test.ts src/components/chat-dir-auto.test.ts scripts/testing/file-size-ratchet.test.ts
```

The contrast script retains the existing Midnight accent-ink and danger-ink
exceptions (3.65:1 and 3.10:1); this change introduces no new color tokens.
Full-suite status is recorded in the PR. These captures verify the web
renderer, not physical phones, Safari, screen-reader speech, or real provider
and hosted-account workflows.

## Before and after

| Surface | Midnight | Daylight |
| --- | --- | --- |
| Command palette | [Before](palette-before-midnight.png) · [After](palette-after-midnight.png) | [Before](palette-before-daylight.png) · [After](palette-after-daylight.png) |
| Conversation search | [Before](find-before-midnight.png) · [After](find-after-midnight.png) | [Before](find-before-daylight.png) · [After](find-after-daylight.png) |
| Appearance, touch | [Before](appearance-before-390-midnight.png) · [After](appearance-after-390-midnight.png) | [Before](appearance-before-390-daylight.png) · [After](appearance-after-390-daylight.png) |
| People, desktop | [Before](people-before-1440-midnight.png) · [After](people-after-1440-midnight.png) | [Before](people-before-1440-daylight.png) · [After](people-after-1440-daylight.png) |
| People, touch | [Before](people-before-390-midnight.png) · [After](people-after-390-midnight.png) | [Before](people-before-390-daylight.png) · [After](people-after-390-daylight.png) |
