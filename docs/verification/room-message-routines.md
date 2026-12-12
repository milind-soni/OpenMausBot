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
pnpm exec vitest run server/room-message-routine.e2e.test.ts server/routines.test.ts server/package-export.test.ts server/team-backup.test.ts src/components/Composer.slash.test.ts src/components/RoutineCalendarPage.simple.test.ts src/lib/composer-commands.test.ts
```

The integration test holds the second member behind a fixture-owned file,
checks that the first reply leaves the receipt running, then proves whole-round
completion and cancellation independently. Unit tests also cover timed dispatch
behind a busy room, exactly-once dispatch, pause, room deletion, dispatch errors,
persistence and portable backups. Renderer tests cover the command, editor
payload, room selection, cancellation and save callbacks.

These deterministic checks do not prove live-provider responses, actual desktop
computer work, or packaged Electron behavior. Never run these mutations against
the user's live app or data.
