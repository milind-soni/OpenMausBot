# Self-improving Loop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bots learn the person's routines (from what they describe or correct) and their usual asks (offered when they come back), on the existing skill and memory loop.

**Architecture:** No new subsystem. Skill review turns on by default. Capture gains two item kinds that, when the bot missed its in-turn skill rule, queue a one-line reminder for the bot's next 1:1 turn. The nightly dream runs for every bot, reads long chats as one conversation per day, and merges "usual asks" into a topic file that feeds a one-line opener when the person comes back.

**Tech Stack:** TypeScript on Node (`node --experimental-strip-types`), vitest, zod. Server code in `server/`, evals in `evals/`.

**Spec:** `docs/superpowers/specs/2026-12-11-self-improving-loop-design.md`

## Global Constraints

- Nothing is pushed or PR'd without Omkar's go. Commit locally on `feat/self-improving-loop`.
- Trust: only the person's own words in their own 1:1 chats start a reminder or a usual ask. Room batches, routine runs, hand-offs, webhooks, API turns and other bots never do. `keptSkills` and every existing capture/dream check stay.
- Nothing new loads every turn. Openers and reminders ride in front of the message (the recall slot, `withRecalled`), never the system prompt.
- Every file write uses the existing helpers (`writeFileAtomic`, `0o600`; memory writes journaled via `recordMemoryChange`). Text from chats passes `redactSecretsInText` (`shared/redact.ts`) before it is stored.
- Numbers from the spec: opener after **6 h** without a person message to that bot; usual ask offered at **3** chats (day segments); dropped after **30 days** unseen or on a decline; at most **3** asks offered; reminder queue at most **3** per bot, dropped after **7 days**.
- Main checkout is not this worktree. Run everything in `~/Desktop/openmaus/OpenGrokBot-self-improving`.

## Review Focus

1. A person who only ever uses the bot's main chat: the dream sees one thread, so usual asks would never reach 3 chats. Day segments fix it (Task 4 test `splits one long chat into days`).
2. The person turns the offer down ("no thanks"): the ask must stop being offered (Task 4 test `drops a declined ask`).
3. A correction said in a room with Learn from group chats on: no reminder (Task 3 test `room batches give no rule signals`).
4. The bot already patched its skill in the turn: no reminder, no double write (Task 3 tests `skips a batch whose turns changed a skill`, `skips evidence a skill already holds`).
5. A restart between two messages: the opener must use message times, not process memory (Task 5 test `counts an earlier message in the same chat`).

---

### Task 1: Baseline evals

**Files:**
- Create: `evals/skill-bench/learned/feedback-triage.json`
- Modify: `evals/runners/run-learned-skill-bench.ts` (schema + scenario), `evals/scorers/learned-skill.ts`
- Modify: `evals/dream/score.ts`, `evals/dream/cases.json`
- Test: `evals/runners/run-learned-skill-bench.test.ts`, `evals/dream/score.test.ts`

**Interfaces:**
- Produces: `learnedBenchSchema` gains `notFor?: string[]` (fresh chats whose reply must NOT have every section of `format.sections`). `DreamCase.expect` gains `usual?: Expected[]` and `declined?: Expected[]`; `DreamScore` gains `usual: string[]` and `declined: string[]`. Task 4 makes `parseDream` return these; until then the scorer reads them as `[]`.

- [ ] **Step 1: Write the bench file.** `feedback-triage.json`: `rule.text` describes a routine at setup with no task in hand ("When I paste raw customer feedback, turn it into: Problem, Who, Severity, Next step."), `correction.text` "Also add a Quote section last, with their exact words.", `freshChats` are bare pasted feedback with no instruction (three), `notFor` one unrelated message ("What's a good name for a cat?"), `format.sections` `["Problem","Who","Severity","Next step","Quote"]`, `last: "Quote"`. Copy `scripted` shapes from `meeting-recaps.json`.
- [ ] **Step 2: Failing tests.** In `run-learned-skill-bench.test.ts`: `loads notFor and sends each as a fresh chat` (scenario has one more `send` than `freshChats`, and its assertion is a reply-format check with `expect: "absent"`). In `score.test.ts`: `scores usual asks and declines` with a fake dream answer `{"learned":[],"outdated":[],"ideas":[],"usual":[{"text":"MRR and ARR","from":[1,2,3],"evidence":["mrr?","arr and mrr","mrr pls"]}],"declined":[]}` → `score.usual` equals `["MRR and ARR"]`.
- [ ] **Step 3: Run, expect FAIL.** `npx vitest run evals/runners/run-learned-skill-bench.test.ts evals/dream/score.test.ts`
- [ ] **Step 4: Implement** the schema field, the extra sends plus the "absent" check (reuse `replyFormatTally`), and the dream score fields.
- [ ] **Step 5: Dream cases.** Add to `cases.json`: `usual-ask-in-three-chats` (MRR/ARR asked in 3 conversations → `usual` anyOf `["mrr","arr"]`), `one-off-request-is-not-usual` ("draft an email to my landlord" in one chat → no usual), `declined-offer` (bot offers MRR, person "no thanks, not today" → `declined` anyOf `["mrr"]`).
- [ ] **Step 6: Run, expect PASS** for the unit tests. Then record the baseline: `npm run eval:learned -- --mode scripted` (or the runner's documented command in its header) and the dream eval in scripted mode; save the numbers to `evals/reports/runs/` as the runner does. Live runs are Omkar's call (real model spend).
- [ ] **Step 7: Commit.** `git commit -m "eval: bare-input routine bench and usual-ask dream cases"`

### Task 2: Skill review on by default; skills name their input

**Files:**
- Modify: `server/config.ts:573-575`, `server/app-settings/registry-config.ts:138`, `server/host/self-help-host.ts:24`, `server/index.ts:11551`
- Modify: `server/skill-learn.ts` (`AUTHORING_STANDARDS`, `LEARN_DESCRIPTION_SOFT_MAX`), `server/system-prompt.ts:355` (`TASK_RULES_PROMPT`)
- Modify: `docs/feature-flags.md:20-26,47` (default On; the off example stays), `docs/memory.md` (one line where skills are mentioned)
- Test: existing `server/config.test.ts` (or the file testing `skillReviewEnabled`), `server/learned-skill-prompts.test.ts`

**Interfaces:**
- Produces: `skillReviewEnabled(cfg)` is `skillAuthoringEnabled(cfg) && cfg.features?.skillReview !== false`.

- [ ] **Step 1: Failing tests.** `skill review is on unless switched off`: `skillReviewEnabled({})` true; `{features:{skillReview:false}}` false; `{features:{skillAuthoring:false}}` false. `skills name what their input looks like`: `AUTHORING_STANDARDS` contains `what the person's message looks like` and `TASK_RULES_PROMPT` contains `just the input`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** Flip the four `=== true` reads to `!== false`. `AUTHORING_STANDARDS` description rule becomes: description says when to use it, naming what the person's message looks like when they want it, including a bare input ("Use when the person pastes raw customer feedback."). Raise `LEARN_DESCRIPTION_SOFT_MAX` to `100`. `TASK_RULES_PROMPT`'s create clause: description `"Use when <that task>, including when the person sends just the input."`
- [ ] **Step 4: Run** the two tests, then the prompt budget tests (`npx vitest run server -t budget`); re-measure any byte cap that the longer prompt crosses, in the same commit.
- [ ] **Step 5: Commit.** `git commit -m "feat(skills): review on by default; skills name their input"`

### Task 3: Missed rules become a reminder in the next turn

**Files:**
- Modify: `server/memory-capture.ts` (prompt line ~101, new parser)
- Create: `server/missed-rules.ts`, `server/missed-rules.test.ts`
- Modify: `server/memory-upkeep.ts` (`UpkeepDeps`, `captureCall` after line 489)
- Modify: `server/index.ts` (upkeep deps ~5060-5080; host creation)
- Test: `server/memory-capture.test.ts`, `server/memory-upkeep.test.ts`

**Interfaces:**
- Produces (memory-capture.ts):
  - `export type RuleSignalKind = "routine" | "correction"`
  - `export interface RuleSignal { kind: RuleSignalKind; task: string; evidence: string; from?: number }`
  - `export function parseRuleSignals(text: string): RuleSignal[]` (same JSON list as `parseCandidates`; `task` ≤ 80 chars, `evidence` ≤ 300, both required)
  - `export function ruleStated(signal: RuleSignal, turns: readonly CaptureTurn[]): boolean` (`evidence` is a statement in a non-room turn's `person` text; reuses `statedIn`)
- Produces (missed-rules.ts):
  - `export interface MissedRule { kind: RuleSignalKind; task: string; evidence: string; at: number; shown: number }`
  - `export const MAX_MISSED_RULES = 3, MISSED_RULE_TTL_MS = 7 * 24 * 60 * 60_000, MAX_SHOWS = 2`
  - `export function createMissedRules(opts: { path: string; held: (botId: string, evidence: string) => boolean; now?: () => number }): { add(botId: string, rule: Pick<MissedRule, "kind" | "task" | "evidence">): void; note(botId: string): string; dropBot(botId: string): void }`
- Produces (UpkeepDeps): `skillChangedIn?: (botId: string, threadId: string, turnIds: readonly string[]) => boolean`, `missedRule?: (botId: string, rule: RuleSignal) => void`.

- [ ] **Step 1: Failing tests (capture).** `parses routine and correction items apart from facts` (a mixed answer: `parseCandidates` returns only the fact, `parseRuleSignals` returns the two rule items). `ruleStated` true for a quote from `turn.person`, false for a quote only in `turn.bot`, false for any turn with `room`.
- [ ] **Step 2: Failing tests (missed-rules).** `keeps at most three, newest kept`; `note() returns the reminder and counts a show; after two shows it is gone`; `drops a rule older than seven days`; `drops a rule a skill now holds` (`held` returns true); `skips a duplicate evidence`; `survives a restart` (new instance on the same path returns the same note); `redacts a secret in evidence` (`"use key sk-ant-abc123…"` is stored redacted).
- [ ] **Step 3: Failing tests (upkeep).** With a fake engine answering one `correction` item: `queues a missed correction from a 1:1 batch`; `room batches give no rule signals`; `skips a batch whose turns changed a skill` (`skillChangedIn` → true); `skips evidence a skill already holds` (`skillTexts` holds the words).
- [ ] **Step 4: Run, expect FAIL.**
- [ ] **Step 5: Implement.**
  - Capture prompt: replace the "A lasting rule for how to do one kind of task…leave it out" bullet with one that lists such a rule as kind `"routine"` (steps to follow for a kind of request) or `"correction"` (a fix to how the assistant did a recurring task), with `"task"` (the kind of task, a few words) and `"evidence"`, never as a memory item; a fix tied to one item ("just this one", "only here") is left out. Add `routine|correction` to the kind list in both JSON templates.
  - In `captureCall`, after `filed`: for each conversation `i` with no `turn.room`, take `parseRuleSignals(answer)` items whose `from` is `i + 1` (or no `from` when one conversation), keep those with `ruleStated`, `!heldBySkill([evidence], skillTexts)` and `!deps.skillChangedIn?.(id, threadId, turnIds)`, and call `deps.missedRule?.(id, signal)`.
  - `missed-rules.ts`: one JSON file `{ [botId]: MissedRule[] }`, written with `writeFileAtomic(path, …, { mode: 0o600 })`. `note()` drops expired, held and over-shown rules first, then returns (empty string when none):

    ```
    Earlier the person told you how to do a kind of task, and none of your skills holds it yet. Before you answer, record it the way your skill rules say (patch that task's learned skill, or create one with person_rules true), then carry on. Their words:
    - <task>: "<evidence>"
    ```
  - `index.ts`: `const missedRules = createMissedRules({ path: join(DATA_DIR, "missed-rules.json"), held: (botId, evidence) => heldBySkill([evidence], personRuleSkillTexts(teamHost.baseBotId(botId))) })`. Deps: `skillChangedIn` = some message in `store.messagesFor(threadId)` with `turnId` in `turnIds`, `kind === "options"` and `card?.skillRequest?.botId === botId`; `missedRule: (botId, rule) => missedRules.add(teamHost.baseBotId(botId), rule)`. Call `missedRules.dropBot` beside `skillReview.dropBot` (~8993).
- [ ] **Step 6: Run, expect PASS**, plus `npx vitest run server/memory-capture server/memory-upkeep server/missed-rules`.
- [ ] **Step 7: Commit.** `git commit -m "feat(memory): a rule the bot missed becomes a reminder in its next turn"`

### Task 4: Every bot dreams; usual asks

**Files:**
- Modify: `server/memory-dream.ts` (`DreamSource.activePath` item, `dreamConversations`, `dreamPrompt`, `DreamAnswer`, `parseDream`)
- Create: `server/usual-asks.ts`, `server/usual-asks.test.ts`
- Modify: `server/memory-upkeep.ts` (`dreamDue` ~866, `runDream` ~808-847, remove `dreamer` from `UpkeepDeps`)
- Modify: `server/index.ts:5078` (drop `dreamer`), `server/host/proactive.ts:313-315` (drop `dreamer`; brief still reads its owner's `ideas`)
- Modify: `docs/memory.md` (dream section: every bot, day segments, usual asks file)
- Test: `server/memory-dream.test.ts`, `server/memory-upkeep.test.ts`, `evals/dream/*`

**Interfaces:**
- Consumes: `DreamCase` fields from Task 1.
- Produces (memory-dream.ts): `DreamAnswer` gains `usual: { text: string; from: number[]; evidence: string[] }[]` (at most `MAX_USUAL = 3`, `from.length >= 1`: one dream window may hold a single day, so the file's merged count, not one dream, decides when an ask is usual) and `declined: { text: string; from: number[]; evidence: string[] }[]`. `dreamPrompt` input gains `usual?: string` (current asks, one per line). `DreamConversation` gains `day?: string`.
- Produces (usual-asks.ts):
  - `export const USUAL_ASKS_FILE = "usual-asks.md", OFFER_AT = 3, MAX_OFFERED = 3, USUAL_TTL_DAYS = 30, COMING_BACK_MS = 6 * 60 * 60_000`
  - `export interface UsualAsk { text: string; seen: number; last: string }`
  - `export function parseUsualAsks(file: string): UsualAsk[]`
  - `export function mergeUsualAsks(current: readonly UsualAsk[], found: readonly { text: string; count: number }[], declined: readonly string[], today: string): UsualAsk[]` (match on `factIdentity`; add `count` to `seen`; set `last = today`; drop a declined match and any ask with `last` over 30 days before `today`)
  - `export function renderUsualAsks(asks: readonly UsualAsk[]): string` (frontmatter `title: Usual asks`, `description: What the person keeps asking this bot for; offered when they come back.`, then `- <text> · seen <n> · last <YYYY-MM-DD>`)
  - `export function offered(asks: readonly UsualAsk[]): UsualAsk[]` (`seen >= OFFER_AT`, top `MAX_OFFERED` by `seen`, then `last`)

- [ ] **Step 1: Failing tests (usual-asks).** Round trip `renderUsualAsks` → `parseUsualAsks`; `merges a repeat into one ask`; `drops a declined ask`; `drops an ask unseen for 30 days`; `offers only asks seen three times, at most three`.
- [ ] **Step 2: Failing tests (dream).** `splits one long chat into days` (one thread, person lines on 3 dates → 3 conversations, newest first, each with `day`; the 20-conversation and byte caps still hold); `parses usual and declined`; `keeps a usual ask from one conversation (the file's count gates the offer)`.
- [ ] **Step 3: Failing tests (upkeep).** `a bot that is not the owner dreams`; `a dream merges usual asks into memory/usual-asks.md and journals it`; `a second dream adds to the counts instead of rewriting`.
- [ ] **Step 4: Run, expect FAIL.**
- [ ] **Step 5: Implement.**
  - `dreamConversations`: add `at?: number` to the `activePath` item type; group a thread's kept lines by `memoryDate(new Date(at))` (lines without `at` join the newest day), emit one conversation per day with `day`, title `"<title> · <day>"`, sorted newest first, counting each toward `DREAM_MAX_CONVERSATIONS`.
  - `dreamPrompt`: add the current asks and two outputs. `usual`: recurring kinds of request the Person made to the bot in these conversations (a report, a number, a check they would want again), never a one-off task, each a few words, reusing the wording of a current ask when it is the same request. `declined`: an ask the bot offered that the Person turned down. Extend the JSON example.
  - `runDream`: after the existing checks, keep `usual`/`declined` items passing `checkDreamFacts(text, from, evidence, conversations)`; inside `writing`, read `memory/usual-asks.md`, `mergeUsualAsks(…, usual.map(u => ({ text: u.text, count: u.from.length })), declined texts, today)`, write it with the same topic-write helper capture uses, and `recordMemoryChange(…, { via: "dream" })`. Skip the write when nothing changes.
  - `dreamDue`: drop the `deps.dreamer` check. Remove `dreamer` from `UpkeepDeps`, `index.ts` and `proactive.ts`, and fix its comment.
- [ ] **Step 6: Run, expect PASS**, plus `npx vitest run server/memory-dream server/memory-upkeep server/usual-asks evals/dream` and the proactive/brief tests (`npx vitest run server/host/proactive server/host/brief-cards`).
- [ ] **Step 7: Commit.** `git commit -m "feat(memory): every bot dreams and learns the person's usual asks"`

### Task 5: The note in front of the next 1:1 turn

**Files:**
- Create: `server/host/coming-back.ts`, `server/host/coming-back.test.ts`
- Modify: `server/index.ts:8250-8254` (append the note to `recalled` when `conversations` is true)
- Modify: `docs/memory.md` (one short section: "When you come back")

**Interfaces:**
- Consumes: `missedRules.note` (Task 3), `parseUsualAsks`, `offered`, `COMING_BACK_MS`, `USUAL_ASKS_FILE` (Task 4).
- Produces:
  - `export function previousPersonMessageAt(otherChatsAskedAt: readonly number[], thisChatPersonTimes: readonly number[]): number | undefined` (the newest of the other chats' `askedAt` and this chat's person messages except its newest one)
  - `export function createComingBack(deps: { readUsual: (botId: string) => string | null; previousAt: (botId: string, threadId: string) => number | undefined; missed: { note(botId: string): string }; now?: () => number }): { note(botId: string, threadId: string): string }`

- [ ] **Step 1: Failing tests.** `offers usual asks after six hours away`; `says nothing within six hours`; `says nothing on the very first message ever` (no previous time); `counts an earlier message in the same chat` (other chats empty, this chat `[t-7h, t]` → offered; `[t-1h, t]` → not); `puts a missed rule first, then the opener`; `nothing when there are no offered asks and no missed rules`. The opener text:

  ```
  The person is back after a while. They often ask you for: <a>; <b>; <c>. If their message does not already ask for something, offer these in one short line, such as "Want <a>, or something else?". Never run them unasked.
  ```
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** `coming-back.ts`. In `index.ts`, create it with `readUsual` reading `memory/usual-asks.md` from the bot's workspace (the same reader the memory routes use), `previousAt` from `store.tasks(bot.id)` (`askedAt` of other threads) and `store.activePath(threadId)` (person `role === "user"` messages' `at`), and `missed: missedRules`. At line ~8250: `const recalled = autoRecallPrompt(…) + (conversationsFlag ? comingBack.note(bot.id, threadId) : "")`, hoisting the existing `conversations:` expression into `conversationsFlag` so both read the same value; join with `"\n\n"` only when both are non-empty. Respect `bot.memoryEnabled === false` (no note).
- [ ] **Step 4: Run, expect PASS**, then `npx tsc -p . --noEmit` and `npx vitest run server`. Note any failure that is also red on origin/main (known: session-route, cloud-computer-background, headless-cli.e2e, phone-relay).
- [ ] **Step 5: Commit.** `git commit -m "feat(memory): offer usual asks and missed rules when the person comes back"`

### Task 6: Proof run and report

- [ ] **Step 1:** Re-run Task 1's scripted bench and dream eval; compare with the baseline numbers.
- [ ] **Step 2:** One real run on a scratch server (recipe in memory `harness-plan-progress`: `OMB_PORT=18999 OMB_DATA_DIR=<scratch> node --experimental-strip-types server/index.ts`): describe a routine, correct it once, open a fresh chat with a bare input; seed three days of "MRR?" in one chat, run **Tidy up now**/dream, then send "hi" with the clock 7 h later (or by moving the earlier messages' `at`). Save the transcript lines.
- [ ] **Step 3:** Phone parity check: openers and reminders are prompt-only and skill receipts already render on phones; confirm nothing needs mausbot-mobile.
- [ ] **Step 4:** Report numbers and the real run to Omkar. Do not push.
