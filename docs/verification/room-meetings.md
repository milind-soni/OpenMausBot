# Room meetings

A room call started from the room header is a meeting. The server makes a new
thread for it, named for the day ("Meeting · 18 Dec"). The meeting opens
on the stage. Its call bar stays in that thread when minimized.

The director runs a tool-free conversation on the selected lead's engine
(`server/meeting-director.ts`, `server/meeting-brain.ts`). It receives the
roster, each bot's role, open items, recent work and the conversation so far.
The server handles recognizable blocker controls locally. For other speech
the director streams one JSON object per action. The reader groups adjacent
named blocker checks so every requested teammate gets a turn.

- `say` posts the bot's line to the meeting and reads it aloud.
- `task` saves work for that bot.
- `drop` withdraws work the person took back.
- `consult` gives a bot its own turn when answering requires its memory,
  files or tools.
- `blockers` opens the original questions one at a time. Use `true` for
  the room, a name for one teammate or an array of names for a subset.
  When asked by name, teammates without a question give a brief update.
  A room-wide check gets a single all-clear if nobody needs a decision.
- `choice` selects an option, answers a free-form question, repeats the
  current question or leaves one or all remaining questions open.
- `resolve` interprets a change of plan. The director identifies the current
  question or previous decision and selects `alternative`, `withdraw` or
  `add`. The last of these adds detail to the previous decision. The server
  stores the person's words and uses the model's text only for the spoken
  acknowledgement. Choices marked as fixed cannot receive free-form answers.
- `also` on a decision contains a separate request for other teammates.
  The director can ask them about blockers, give them work or request their
  own updates. The server verifies the quoted opening `part` against the
  person's words before saving a free answer or a change of plan. No
  second decision is allowed. A stale or refused decision stops the
  follow-up too.
- `reopen` brings back one question the person left open. The director gets
  up to eight of these as numbered data, including questions from the room's
  earlier meetings. A numeric `resolve` settles one of them without reading
  it out.
- `wait` holds a line that broke off mid-sentence and joins it to
  the next line. If nothing follows for four seconds, the director answers it
  as it stands.
- `pass` leaves the floor to the person.

While a line is being thought about, the call window keeps the microphone
open and posts `hearing` on the first partial of each new utterance.
Subsequent partials share a 1.2-second rate limit. The final line itself
signals speech on arrival. A line the director
has not started answering is then given up and its words go with the next
line, so one thought spoken in two breaths gets one answer.

A question the person has heard is read out again only when they ask for it.
“Any blockers?” opens questions they haven't heard. If there are none, each
owner says in one short line what is still open. This carries over to the
room's next meeting until the question is answered or its source changes.

When the person talks over a bot, their line carries `cutOff`: the line being
read, how far it got and the lines never read. The director gets this once
and decides what is still worth saying.

The director uses the room's lead when present, otherwise the first available
bot. It follows that bot's model, effort or variant and charges its usage to
that bot. A change of lead or selection starts a fresh conversation with the
meeting context. Claude Code keeps a warm process and has 12 seconds to
start a reply. Engines that return one complete script have 30 seconds.
An expired deadline or a spend cap ends that attempt. A consulted teammate
and a bot starting a short assignment after hang-up each keep their own
selection, even with conversational quick replies enabled.

If the director cannot take a line, named bots can answer directly and save
work with `meeting_work`. For ambiguous speech, the lead's selected model
can choose speakers. With **Who answers in meetings** on, Jev chooses speakers
for an open question instead. A failed warm-up or two failed lines in a row suspend
the director for one minute. The next line after that tries the director again.

Saved work waits until the meeting ends, then starts in a new thread in the
own chat of the bot that took it, so that bot's row shows it working and then
its unread answer. The meeting thread then gets an end line, a work card with
a button to each of those threads
and, after four or more spoken lines, a short recap from the room's lead.

A meeting ends when the call ends for any reason, or when the window that
started it stops sending its beat for 90 seconds. After a restart an open
meeting gets one more 90-second wait for that beat; a meeting caught while
ending finishes ending, and an ended meeting whose work or record was not
finished is taken up again. A line spoken after the end is refused
(`meeting_over`).
An app whose microphone never opened ends its meeting with `unopened`: with no
line, work or message in it, the meeting and its thread are removed. The same
happens to an unused meeting whose app went away, or whose window starts another.

Meetings run on This computer and personal My Cloud. Team Cloud and hosted team
workspaces still refuse with `meetings_local_only`.

```sh
pnpm exec vitest run server/room-meetings.test.ts server/meeting-turn.test.ts server/meeting-router.test.ts server/meeting-work.test.ts
pnpm exec vitest run server/meeting-record.test.ts server/meeting-open-items.test.ts server/meeting-address.test.ts server/routes/room-meeting.test.ts
pnpm exec vitest run server/room-meeting.e2e.test.ts server/decider-rooms.e2e.test.ts
pnpm exec vitest run server/drivers/agents-catalog-wire.test.ts server/drivers/agents-bridge-wire.test.ts
pnpm exec vitest run server/meeting-clarification.test.ts server/meeting-facilitator.test.ts src/components/GroupCallBody.test.ts
pnpm exec vitest run src/lib/meeting.test.ts src/lib/meeting-seats.test.ts src/components/MeetingSeats.test.ts src/lib/call.test.ts
pnpm exec vitest run server/meeting-director.test.ts server/meeting-brain.test.ts
pnpm exec vitest run server/meeting-blockers.test.ts server/meeting-blocker-voice.test.ts server/meeting-blocker-sources.test.ts server/meeting-blocker-notes.test.ts
pnpm exec vitest run server/side-jobs.test.ts server/drivers/claude-background.test.ts server/drivers/codex-background-text.test.ts server/drivers/acp/background-text.test.ts
pnpm exec vitest run src/lib/meeting-gallery.test.ts src/lib/call-keys.test.ts src/lib/tts/captions.test.ts src/lib/tts/index.test.ts src/components/TurnsCallBar.test.ts
```

## Speech from the Mac app to My Cloud

In a meeting and in a Take turns call with one bot, the Mac app asks before each
call whether it may send your words to that destination. The owner of a personal
My Cloud needs nothing more: `GET /api/auth/session` answers
`speechApproval: "none"` for them, and the app skips the emailed 8-digit code
that a customer's Cloud has no mail server for. `server/own-cloud-speech.ts`
decides it from how the server was started and from its own record of the
session, for each line again. Guests, teammates, access tokens, copies of
MausBot, move-ins, bearers and every other kind of server keep the emailed
approval; there a Cloud answers `speechApproval: "mac"`. A session whose token was
handed over in an answer (a terminal, an operator, a phone) is saved as `bearer`,
so sending that token as a cookie changes nothing.

The app asks that question only of a Cloud of the account signed in to it
(`ownCloudPage` in `electron/main.mjs`), since any other server could claim it. If
the question can't be answered, the app says the connection failed.

No request stays open during the call: while the microphone is on, the
app asks for the destination every 10 seconds, and a session that has ended
closes the call.

An older Mac app has no `roomSpeech.ownCloud` in its bridge, so the Cloud's page
asks for an update instead of starting a call. A newer app on an older Cloud says
that My Cloud needs an update.

```sh
pnpm exec vitest run server/own-cloud-speech.test.ts server/own-cloud-speech.e2e.test.ts
pnpm exec vitest run server/cloud-home-server.test.ts server/cloud-team-bot-access.e2e.test.ts src/components/CallView.journeys.test.ts
node --test electron/room-speech-main.node-test.mjs electron/room-speech-wiring.node-test.mjs electron/room-speech-session.node-test.mjs
```

Only a real Mac against a real Cloud shows that macOS opens the microphone and
that the host's proxy passes these requests.

## Pause and reply timing

Use these checks on macOS with the Swift compiler installed.

```sh
node --test electron/meeting-pause.node-test.mjs electron/speech-helper-release.node-test.mjs electron/speech-transcript.node-test.mjs
pnpm exec vitest run electron/speech.test.mjs src/components/GroupCallBody.test.ts src/lib/meeting.test.ts server/meeting-director.test.ts server/meeting-brain.test.ts
```

The pause test compiles the native detector and replays timed sound levels
and recognizer updates without opening a microphone. With the default
Mac room mic, a clear end of an utterance needs sustained quiet, an
utterance boundary from macOS and stable text. The earliest cutoff is
1.2 seconds after the last sound. A gap earlier in the same sentence,
an uncertain ending or an active blocker keeps the full 2.2-second
thinking pause. With reliable audio that pause runs from the last sound,
so a late text edit need only settle. If the audio evidence is weak or
missing, the existing transcript timer and noise limit still apply.
Explicit pause preferences, ordinary calls, approval prompts,
push-to-talk and manual dictation retain their own timing.

The same test replays the talk-over detector with the echo a MacBook Pro
microphone still carried after voice processing. A bot's own voice, key
presses and a knock never count as speech. Someone speaking holds the bot
within 250 ms, and a cough lets it go on in about a second.

The call still sends only the final transcript. A complete standalone
`say` object can be read aloud before the next newline or the model's
final receipt. A partial object can't speak. A deferral followed by
two named checks stays together.

For a live check, use an isolated desktop profile. Time the last spoken
word, the posted user line, the first bot message and the first audible
reply separately. Try a short question, then pause mid-request and add
a second teammate. Try the same pause after answering a blocker.
Verify the final correction wins, the second request survives, and
nobody speaks while the person is still talking. Repeat with an explicit
pause setting and with background noise.

## Meeting stage

Use a disposable desktop profile with synthetic participants. Keep personal
profiles closed to the verification process.

1. Start a meeting. Confirm the stage opens with the person, the room's
   members, elapsed time, captions and a visible mute control. The speaker
   highlight follows voice playback. A muted person stays unhighlighted.
2. Open **Transcript**. Check that tool updates and unfinished drafts stay
   out. Scroll up while a reply arrives. Escape closes the transcript first.
   **Minimize** or another Escape returns to the meeting thread. **Expand
   meeting** restores the stage with the same clock, microphone, caption
   preference and open question. Nothing is read a second time.
3. Click **Interrupt** during playback, or press Space with the stage focused.
   The queued reading stops. The current question stays available. With a
   button focused, Space activates the button. Mute during a partial line
   and check that the late final stays out of the conversation.
   On macOS 14 or later the hint says “Start talking to cut in.” Talk over a
   bot through the Mac's speakers and again with headphones. The voice stops
   at once and the first word is kept. Cough once: the bot goes on from the
   same place. Let a long reading play in silence: it never stops itself.
   Change the output device during a reading and talk over it again.
4. Try a long room name, a long list of choices, an unavailable participant
   and both reference skins. Check 840 × 620 and a wide desktop. At small
   widths, opening the transcript beside a decision temporarily hides the
   grid. Long choices scroll independently of the call controls.
5. Switch a Claude lead to another model between turns, then make a Codex bot
   the lead. In the fake CLI logs check the selected model, effort and
   conversation history. The short handoff test also checks the receiving
   bot's own model and effort in its new work thread.

For pictures without a microphone or a server, run `pnpm dev` and open
`/meeting-preview.html?state=listening`, `speaking` or `decision`.
`pnpm shots '/meeting-preview.html?state=decision'` saves both skins.

## Reviewing blockers in an isolated meeting

Use the fake-engine fixture in `server/room-meeting.e2e.test.ts`. These
cases use a temporary home and only the fake engine.

```sh
pnpm exec vitest run server/room-meeting.e2e.test.ts -t 'one prepared blocker|own pending question|delivers a changed plan|plain work reply|one sentence to the right three chats'
```

1. Have Rocket, Tango and Pepper prepare questions in work threads from
   a previous meeting in the same room. The fixture uses both `answer` and
   `message` buttons. Only question text and choice labels may be read.
2. Start a new meeting and ask “Any blockers?” The test also uses the
   transcription “Are there any brokers”. Expect just Rocket, its original
   choices, progress and the name of the next speaker. Silence and requests
   for advice leave that question open. “Give me a moment” keeps everyone
   quiet. “Rocket A, Tango B” requests clarification. “Read those again”
   repeats the question.
3. Say “go with option C” and check Tango's choices. A delayed reply to
   Rocket or a second press on Rocket's button leaves Tango waiting.
   “Actually, make that A for Rocket” corrects Rocket without moving past
   Tango. Click a choice for Tango. The response includes the same message
   IDs that arrive in the live feed. Use **Change** or “go back to Rocket”
   to revise Rocket's answer. The call returns to Pepper.
4. Choose **Leave open** or say “ask me later”. The summary lets you revisit
   a deferred question. “Skip the rest” pauses the review without showing
   unasked questions. Ask for blockers again to hear the questions that were
   never read. The ones left open get one short reminder and keep **Revisit**.
   Say “okay, let's do Pepper's” to hear that question again. End the meeting
   with it still open. In the next meeting “Any blockers?” gives the same
   reminder, not the full question.
5. Until hang-up, the original chats receive no decisions. At hang-up only
   the final choices go to their source threads. A provider question goes
   through the existing authenticated card response. A prepared widget gets
   a text reply containing the decision, without executing its button payload.
   Changed, settled or inaccessible questions cannot receive stale decisions.
6. Give Tango an alternative plan, such as “Describe the projects instead of
   prototyping one.” While Pepper has the floor, add that you want the
   descriptions in writing. Check that Tango acknowledges the detail and
   Pepper's question remains active. Asking for more blockers should bring
   up Pepper. Cancel the underlying research. The review should show one
   answer and one closed question. After hang-up Tango's original chat
   gets one instruction with both lines. Pepper's prepared question gets
   a closing note without starting a turn. Neither question should reappear
   in a new meeting.
7. Have Pepper prepare a question about a failing CI build in a plain chat
   reply. Use four numbered options with bold titles, explanations longer
   than 120 characters and a recommendation. Ask the whole room for
   blockers. Pepper should give the context and ask the question, then read
   each short title once in the order shown on the buttons. Defer, ask for
   Pepper's blocker by name, click a choice and revise it by voice. Check
   that only the final choice reaches the work chat at hang-up and that
   the next meeting checks the new reply.
8. With Pepper's question active, say “Leave this open for now, but Rocket
   and Tango, do you have any blockers?” With no other blockers, expect a
   short acknowledgement from Pepper and one reply each from Rocket and
   Tango. Revisit should remain available. There should be no spoken
   totals in the middle. With two pending questions, answer the first
   before hearing the second. Ask Pepper again to reopen the original.
9. Try “Just send a comparison instead, and Rocket audit the checkout
   page and Tango draft release notes.” After hang-up, check that Pepper
   received just the decision in the original chat. Rocket and Tango
   should each have one new thread for their own assignment.

On a blocker request, the director can review the latest completed text
reply in each accessible work thread from this room's earlier meetings.
The model gets numbered excerpts and decides which questions are open.
It can point to an entire list in a reply by reference. The server then
reads the original question and option titles. For other decisions, the
server checks the quoted question and choices against their source.
It checks ownership, visibility and the current message again before
speaking, accepting a decision and delivering it. A work review cannot
run meeting actions. Screens, tool output and user messages stay out.

The first batch favors each teammate's newest reply. A check covers up to
20 excerpts and 24,000 characters. Long replies contribute their opening
and ending. The meeting remembers assessments for unchanged replies until
the call ends. If the model omits a reply or returns an invalid result,
the same model gets one retry for just the unverified replies within
the original time limit. The server logs the reason without the text.
If there is still no confirmed question and work remains unchecked, the
affected teammate says so. Try changing an answer in the source chat
during a check and verify that stale buttons fail.

With choices numbered 2, 3 and 5, “option two” picks the first label and
“the second one” picks the second. On a free-form question, “my answer is
no” gives a clear answer. A questioning “no?” keeps the floor open. Permission
requests never become blocker questions.

The call component tests use a simulated speech bridge and speaker. For a
manual check with a microphone, use a disposable app profile. Listen for
the bot's name and each letter before its option. Click during playback,
check that the previous voice stops, then answer the next bot by voice.
Confirm the spoken totals match the review. Ask for ordinary status updates
and check the normal meeting seats return.

## The director

`server/room-meeting.e2e.test.ts` ("a room meeting with its director") runs
the director on the fixture. The fake engine keeps a warm text conversation
when `FAKE_CLAUDE_TEXT_SESSION` names a script: it answers each prompt by the
first marker the prompt contains. The tests check:

- A greeting to four bots gets one spoken reply. One line with three
  misheard names and a fourth bot told to do nothing gets four spoken lines
  in order and three saved tasks with their briefs, and no bot turn runs.
  The warm-up and both lines reach the same process, and the second line is
  sent alone, without the meeting so far. After hang-up each task's thread
  in its bot's own chat is answered.
- An unfinished line is held with nothing said. With no more speech the
  director is told so and a bot asks. A second unfinished line and its
  continuation reach the director as one message and save one task.
- A `consult` runs one turn for that bot with only the quoted question; the
  next line tells the director what the bot said. A `drop` withdraws saved
  work. A line the director answers with prose twice, the second time in a
  new conversation that was caught up, is answered by the named bot.

The other tests in that file run with a fake engine that does not answer as a
director, so they cover the by-name path.

The fake engine cannot show whether a real model reads a real meeting well.
`scripts/testing/meeting-director-bench.ts` plays invented meetings
through the real director on your own Claude Code sign-in and checks who
spoke, who took which work and how long the first answer took:

```sh
node --experimental-strip-types scripts/testing/meeting-director-bench.ts
node --experimental-strip-types scripts/testing/meeting-director-bench.ts claude-sonnet-5-5 kept-talking high
node --experimental-strip-types scripts/testing/meeting-director-bench.ts claude-sonnet-5-5 changed-plans
node --experimental-strip-types scripts/testing/meeting-director-bench.ts claude-sonnet-5-5 -replies
node --experimental-strip-types scripts/testing/meeting-director-bench.ts claude-sonnet-5-5 combined-
```

It includes lines with the mistakes speech recognition makes (names
heard as ordinary words, a line cut off mid-sentence), corrections, a
person who keeps talking while the director thinks, a line that is never
finished, an owner that is not clear and a meeting in Hindi.
The `-replies` filter covers a room with eight prior work replies, a
practice question with long explanations, an implicit decision and a
bulleted list. It also checks the transcription “Paper what is the blocker”
with two teammates waiting for decisions. In each case it checks who
speaks and that the original options are spoken once.
The `combined-` filter checks the order of speakers, the original wording
of a new plan, and who receives separate assignments in the same turn.
This optional benchmark uses real model quota. Its first argument selects
the Claude model, the second filters scenario names, and the third sets
effort. Omitting effort uses the engine default.

## The by-name path

The meeting fixture uses `launchVerificationServer` with the fake engine.
In the four-person cases, “Hi guys” gets one immediate response. A long
request with four recognizable names gives each bot its own part. When
dictation drops two names, the first two bots save their tasks and the
meeting asks about the remaining owners. A confirmation routes only the
missing parts. The tests inspect all four saved tasks and check that each
owner replies in the correct work thread after hang-up. The call playback
test delivers tool updates individually and checks that only final replies
reach the speaker.

The fixture also tests three assignments and one person explicitly asked to
sit out. One case uses names with extra filler words and no punctuation.
Another uses a scripted model to interpret roles. Both check the order of
all four replies, the ban on saving work for the person sitting out, and
the three distinct work threads after hang-up. If the model returns only
the person sitting out and the other assignments are unclear, the host
asks the speaker to repeat the names and tasks.

The test in a room led by Maya with Theo and Ravi checks in order:

- Starting a meeting returns 201 and a new thread titled for the day.
- A line that names Theo reaches only Theo, makes no routing call, and the
  turn's prompt says it is a live voice meeting.
- A line that names nobody uses one routing call. If the answer is unreadable
  the last speaker responds, followed in preference by the lead or first bot.
- "Okay, tell me one by one" makes turns for every bot in room order.
- A meeting line sent to another thread is refused (`meeting_thread`).
- Through the mounted agents MCP, a meeting turn lists `meeting_work`, a
  `take` succeeds, `post_to_room` is refused, and no work thread exists yet.
- After the end, a late line is refused, the work thread exists in the own
  chat of the bot that took it, with the brief and that bot's answer, and the
  room has no thread for it, and the meeting thread
  has the end line, the card and the recap request.
- A meeting with no spoken lines keeps its thread with one line: "Nothing was
  said in this meeting."
- A typed line in the room's main thread carries no meeting note.

The test in a room set to Everyone checks these behaviors.

- A line that names nobody, with no readable pick, gets one answer, not three;
  a pick of two bots gets their answers in that order.
- Three lines sent at once make three turns, in order.
- Stop in the meeting thread ends its turn and leaves a turn in the room's
  main thread running.
- Theo takes two pieces of work (one with `@everyone` in its details) and Ravi
  one; Ravi is then put on hold. The first `end` returns
  `{"summary": {"bots": 3, "items": 3}}` and a second returns no summary.
  Theo's two threads start and only Theo answers in them; Ravi's piece gets
  no thread and the card says "Didn't start: Ravi is on hold."
- The recap is asked once, even after two ends and a typed line in the
  meeting thread after it ended.
- A meeting with three spoken lines and no work gets the end line and "No work
  was taken in this meeting.", and no recap.

The third test kills the server (SIGKILL) and starts it again on the same data
folder. A meeting open at the kill is still open after it. A meeting caught
ending (its saved state set to `closing` while the server is down) is ended
at the next start: one work thread, one brief, one end line, one card. A
further restart repeats none of them.

The decision-model fixture checks that a spoken line offers only participants
and the nobody option. Typed Auto room messages keep their own question, and
their own switch.

Whose Jev decides, under **Settings › AI › Routing and extraction › Who answers
in meetings**. After a meeting, one tip under its thread says the same until
**Set up** or **Not now** is pressed.

| Person on This computer | What the row says | Switch |
| --- | --- | --- |
| Own Jev key saved | Uses your Jev key | With Jev on, follows **Who answers in rooms** until it is set here; off here stays off |
| Signed in to paid Pro or Max | Included with your Cloud plan, no key | Theirs to turn on |
| Starter, Personal or a trial | Comes with paid Pro and Max; add a key | Off, needs a key |
| No plan, or signed out | Add a key, compare plans or sign in | Off, needs either |
| Invited to a team, or in a browser | Add a key | Off, needs a key |

Run `pnpm exec vitest run src/lib/meeting-decisions.test.ts src/components/MeetingDecisions.test.ts server/decider/meeting-routing.test.ts`.

Run `pnpm exec vitest run src/components/CallView.journeys.test.ts` for the
four-person picker and permission recovery. On macOS also try a fresh
profile, give each participant a voice and deny one permission at a time.
Verify that no thread appears before the helper reports ready, returning
from Settings resumes once, and cancelling leaves the microphone off.

The speech bridge and speaker are simulated in component tests. Physical
microphone behavior, echo, actual dictation quality and time to audible
speech need a separate desktop check. The benchmark measures only the
director's share of the delay. Each saved step of hang-up has unit coverage.
The restart test exercises selected interruption points.
