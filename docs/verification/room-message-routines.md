# Scheduled room messages

In a room, `/schedule <message>` opens the existing schedule editor with the
message and room filled in. Choose a name, time and repeat pattern, then select
**Schedule message**. The text after `/schedule` is the message, not a
natural-language time expression. **Cancel** keeps the composer draft; saving
clears it without sending an immediate room message. Attachments are refused
without discarding the draft.

Each occurrence opens a new thread in the room without changing its current
thread. The message uses the room's ordinary responder settings and explicit
mentions, including `@everyone`. This is ordinary room chat, not `/goal`
orchestration: it neither starts autonomous goal planning nor forks private
bot sessions. The run stays active until the entire room round ends; individual
member replies do not complete it. Dispatch errors and failed member turns
fail the receipt. Stopping or pausing a run cancels the room round, and a late
member completion cannot change a cancelled receipt into success.

Use only the shared control surface's isolated fake-engine fixtures:

```sh
pnpm exec vitest run server/room-message-routine.e2e.test.ts server/routines.test.ts server/routine-bounds.test.ts server/package-export.test.ts server/team-backup.test.ts src/components/Composer.slash.test.ts src/components/RoutineCalendarPage.simple.test.ts src/components/automations/app-actions.test.ts src/lib/composer-commands.test.ts --testTimeout 60000
```

The integration test holds the second member behind a fixture-owned file,
checks that the first reply leaves the receipt running, then proves whole-round
completion and cancellation independently. Unit tests also cover timed dispatch
behind a busy room, exactly-once dispatch, pause, room deletion, dispatch errors,
persistence and portable backups. Renderer tests cover the command, editor
payload, room selection, cancellation and save callbacks.

The real-renderer fixture additionally saves through `/schedule`, keeps the
cancelled draft and captures Midnight and Daylight at 1440 px and 390 px. It
prints its screenshot paths and closes only its own browser and server.

```sh
OMB_UI_E2E=1 pnpm exec vitest run scripts/testing/room-message-routines-ui.e2e.test.ts
```

If Chrome for Testing is not installed, the launcher downloads it first. Set
`AGENT_BROWSER_EXECUTABLE_PATH` to an installed Chrome executable to avoid that
download; it still opens an isolated browser profile. Keep startup failures
visible: a larger Vitest timeout does not change the fixture's health deadline.
Slow vocabulary checks can be rerun alone with `--testTimeout 60000` without
changing their assertions.

These deterministic checks do not prove live-provider responses, actual desktop
computer work, or packaged Electron behavior. Never run these mutations against
the user's live app or data.
