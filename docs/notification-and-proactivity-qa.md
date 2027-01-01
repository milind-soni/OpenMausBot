# Agent notifications and proactivity QA

A bot may continue within an active task through Auto mode, may be started by a
Routine or Webhook, and may coordinate peers when its engine and profile allow
that.

Two more things may run by themselves. The first only while **Settings → Features →
Suggestions from your bots** is on. It is off until the person chooses a level.
The server then looks through the person's own chats now and then, and a bot may
post a card with work it has already prepared. A look **only prepares**: it has
no tools, so nothing is sent, bought or changed until the person answers the
card. While the setting is off, no chat is read for it and no model is called.
[Bot memory](memory.md#suggestions-from-your-bots) says what is read and on which
AI account.

The second only while **Settings → Features → Watch apps for me** is on, which is
off by default: a bot follows up on the emails it sent, and watches an account
once the person has pressed **Start watching** or that bot's switch there. It only reads and prepares, and
nothing is sent until the person presses **Send**.
[Bot memory](memory.md#watching-an-app) says how a watch starts and stops.

## Notification policy

The harness is the single owner of interruption policy. A bot with
notifications disabled remains quiet. Otherwise it may emit:

- **Needs approval** or **has a question** when the task is blocked on the user.
- **Needs your hands** when a computer task requires a takeover.
- **Finished** only when there is a non-empty result to summarize.
- **Routine failed** when a scheduled or manual routine run cannot complete.
- **Has a suggestion** when the bot posted a suggestion card. On the desktop it
  follows the switch for finished replies.
- **Due today**, **due tomorrow** or **two plans clash** for an urgent
  suggestion. On the desktop it shows even with that switch off.

A thread a bot opened (a teammate's assignment, a bot's own `start_thread`)
sends no **Finished** and no **resumed with results** while the newest request
in it is a bot's. The person's own message there is announced as anywhere
else, and so is a Chief of Staff's report on a failure the person was not told
of. Approvals, questions, sign-ins and failures notify in every thread.

Every notification carries both the bot ID and the exact task thread ID. A
click must select that bot **and switch to that task**, including a routine's
detached task; opening whichever task happens to be active is a failure.
Opening a conversation reads its notifications in the feed, a pending question
or approval included, and every open app's badge drops them at once.

A window in front does not hide a desktop notification by itself. It is hidden
only while the conversation it is about is open in that window. A notification
about any other conversation still shows, and a spend notice shows either way.

The iOS app can present live or replayed notifications while it is running and
uses the same bot/task target when the notification is tapped. A phone whose app
is closed is woken through the push relay for approvals, questions, sign-ins,
finished replies, suggestions, what a bot watches and the brief; [Phone push](phone-push.md) says
which phones get it. Two limits hold for an urgent suggestion:

- On an iPhone whose app is closed it is an ordinary alert, so it does not break
  through Focus.
- The alert can be lost: when the phone or the relay is over its hourly limit,
  when the relay cannot be reached, or when it is not delivered within 10
  minutes. The card stays in the chat.

## Automated coverage

| Contract | Test |
|---|---|
| Per-agent off means quiet; empty completions stay quiet; summaries are bounded | `server/notify.test.ts` |
| A bot-opened thread stays quiet until the person asks in it | `server/notify.test.ts`, `server/notification-routing.e2e.test.ts` |
| Browser click returns the exact bot/task target | `src/lib/notify.test.ts` |
| Store navigation selects the bot and switches the task | `src/state/store.test.ts` |
| Opening a conversation reads only its own feed entries, live in every open app | `server/notification-read.e2e.test.ts` |
| Routine failure receipt and callback occur once | `server/routines.test.ts` |
| Real failed routine emits one `routine-failed` notification and no duplicate `done` | `server/notification-wiring.test.ts` |
| iOS target parsing and detached-task decision | `ios/Tests/CompanionCoreTests/DecodingTests.swift` |
| Paired-device route policy remains default-deny | `companion/test/routes.test.ts` |
| Suggestions: levels, hours, slowing down, stopping and starting again, one wake a day | `server/bot-suggestions/pace.test.ts`, `server/bot-suggestions/engine.test.ts` |
| Suggestions: what may be read, and nothing while off | `server/host/suggestions-host.test.ts`, `server/bot-suggestions/engine.test.ts` |
| Suggestions: the card, Continue and Not useful on a real server | `server/bot-suggestions/suggestions.e2e.test.ts` |
| Suggestions: a sleeping Cloud asks to be woken | `server/bot-suggestions/suggestions-cloud.e2e.test.ts` |
| Suggestions: desktop and closed-phone alerts | `src/lib/notify.test.ts`, `server/phone-push.test.ts` |
| What a bot watches: desktop and closed-phone alerts | `src/lib/notify.test.ts`, `server/phone-push.test.ts` |
| What a bot watches: an answer to its email is told once on a real server, and nothing while off or in a team | `server/app-watch/app-watch.e2e.test.ts` |
| What a bot watches: switched on, offered, started by a press, told once and stopped on a real server | `server/app-watch/app-watch.e2e.test.ts` |
| What a bot watches: who may be offered, and what the press checks | `server/app-watch/offer.test.ts`, `server/routes/app-watch.test.ts` |
| What a bot watches: an email is told by the watch or the inbox check, never both and never neither | `server/app-watch/handover.test.ts`, `server/host/routine-checks.test.ts` |
| What a bot watches: one press of Send sends one email to the right people, and what stops it | `server/app-watch/press.test.ts`, `server/host/app-watch-host.test.ts`, `server/app-watch/app-watch.e2e.test.ts` |

## Manual release pass

Run these with two bots, notifications enabled on one and disabled on the
other:

1. Background the desktop window. Complete a normal task and confirm one
   result notification. Click it and verify the exact task opens.
2. Trigger an approval and a question. Confirm their copy, click targets, and
   that no duplicate completion notification appears before the task settles.
3. Run a routine manually, then create a controlled failing run. Confirm the
   receipt shows the detached task and the failure generates exactly one alert.
4. Repeat the above with notifications disabled for that bot; the chat and run
   receipt should update without a system alert.
5. On iOS, tap a live/replayed notification for a non-active routine task.
   Confirm the app switches the server-side active task before navigating.
6. Exercise Auto mode, a Routine, and a Webhook independently. Verify each has
   a visible initiating user/configured trigger. With Suggestions from your bots
   and Watch apps for me off, verify that nothing else starts work.
7. With one window in front, finish a task in a conversation that is not open:
   the notification shows. Finish one in the open conversation: none shows.

### Suggestions

A look needs something new from the person or a routine, 45 minutes without a
message from them (or 3 hours since the last look), no bot working, and a time
between 9:00 and 21:00 where they are. There are at most 4 looks a day. Most find
nothing, so no card is not a failure by itself.

1. **Off.** On an install where the setting was never touched, chat, then wait an
   hour. No card comes, and the data directory has no `suggestions.json`.
2. **Levels.** Fewer gives at most 2 cards in 7 days, Normal 1 a day, More 3 a
   day. Urgent ones come on top, at most 2 a day.
3. **Side chats.** In a bot's second conversation, finish something with an
   obvious next step, such as a final launch post. The card comes in that
   conversation and marks it unread, and its notification opens it.
4. **Continue.** The card folds to one line and one turn starts, with the bot's
   usual approvals. The bot knows the whole prepared text. On a request the
   person keeps making by hand, the button reads **Set it up**.
5. **Not useful.** The buttons go, the card says "Got it. I'll keep that in
   mind.", and no turn starts.
6. **Slowing down.** Three ordinary cards in a row turned down or left a day
   without an answer move More to Normal, or Normal to Fewer. Urgent cards do not
   count toward the three. The next card taken, or choosing a level again, undoes
   it.
7. **Stopping.** After 14 days with at least two cards and no answer to any,
   MausBot says once in its main chat that it stopped. To see it sooner, stop the
   server, and in `suggestions.json` set `at` of two unanswered `rows` to 15 days
   ago (in milliseconds) and remove `restartedAt`. The line comes within a few
   minutes of the start, unless another card was answered in those 15 days.
8. **Starting again.** Choose a level in Settings, the one already shown
   included, or press a button on an old card.
9. **Urgent, app in front.** Tell a bot about something due later today, with its
   time. About 3 hours before it, or after the next look if that is later, "Scout:
   due today" shows over another conversation. With its own conversation open,
   only the card shows.
10. **Urgent, app closed.** Repeat with a paired phone's app closed and a new due
    time: one time in one conversation alerts once. Steps 9 and 10 use up the 2
    urgent cards of the day. The alert arrives on a phone that gets push, and a
    tap opens the conversation. An Android phone with Always-on on gets no push:
    it shows the alert itself.
11. **A Cloud that sleeps.** On a personal Cloud, write one message and leave. It
    is woken for suggestions at most once a day: 45 minutes after the message,
    or at 9:00 when that falls outside the hours. If an urgent alert falls on the
    same day, the wake is for that alert.

Live provider, OS-permission, backgrounding, and APNs behavior cannot be proven
by unit tests alone and remains part of the signed desktop/iPhone release pass.
