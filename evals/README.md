# Behavior evals

Offline behavior evals for the OpenMausBot harness (upstream issue #1503, tiers 1-3). The unit and e2e suite tests code paths; these scenarios test what the harness *does*: which tools a turn's model was allowed to call, where work was dispatched, what the handoff tree looks like, how routines defer, and when the computer claim fires.

The principle: evaluate the harness, never the models. A scripted engine replays deterministic turns (tool calls, text, refusals) from a plan file; no external API is called; a run is hermetic and repeatable.

## Run

    pnpm eval                     # all scenarios, JSON + markdown report under evals/reports/runs/
    pnpm eval --scenario lazy-computer-claim
    pnpm eval --golden            # tier 2: replay redacted golden threads against committed trace baselines
    pnpm eval --live              # tier 3: opt-in live-model smoke (skips unless OMB_EVAL_LIVE=1)
    pnpm typecheck                # covers evals/ too
    npx vitest run --config evals/vitest.config.ts   # the same scenarios as a test gate; CI runs them in its test shards

## Layout

- `scenarios/` — fixture files, one JSON per scenario. Pure data: bots, scripted turns, driver steps, assertions.
- `providers/mock/` — the deterministic scripted engine: builds the plan the fake provider replays turn by turn, with `@key` bot references resolved to live ids.
- `runners/` — boots a real harness server per world (scripted coordination server; Local VM fixture world), interprets steps, freezes the evidence.
- `scorers/` — pure assertion evaluation against the frozen snapshot; scorers never touch a server.
- `reports/` — per-run JSON and markdown artifacts (gitignored).
- `golden/` — tier 2: the redaction pipeline (raw samples in, synthetic scenarios out), behavior-trace extraction, and replay against committed trace baselines.
- `live/` — tier 3: opt-in live-model smoke scenarios, thresholds, and reporting; live baselines are gitignored.

## Scenario anatomy

Each fixture declares a `world`, the `bots` to create with their scripted `turns`, optional gate names (files that hold a turn open, for deterministic busy windows), `steps` that drive the real server, and `assertions` checked against the frozen evidence. Assertions cover tool call sequences and arguments, dispatch targets, handoff tree shape, system prompts, routine deferral stamps, computer-gate answers, and transcript facts.

## Current pins

- `dispatch-supersede` — a message sent to an idle Chief while its coordinated work is outstanding runs immediately as its own turn (not steered into the dispatching turn, not queued behind the work), the assignment stays attached, and that turn is told which work is outstanding. (Current semantics: a new message is not a cancellation.)
- `routine-deferral` — a routine due behind a busy target is stamped `deferredAt` while staying queued, then dispatches and completes when the target frees.
- `lazy-claim-screenless` (issue #1361) — a screen-less Auto turn mounts computer tools without claiming the VM and completes while another thread holds it; no wait activity appears.
- `lazy-computer-claim` (issue #1361) — the first screen call fires the deferred claim, is honestly refused while another thread holds the VM, shows the existing wait activity, and proceeds on release.
- `lazy-claim-rejection` (issue #1369) — a VM that dies between dispatch and the first screen call rejects the fired claim: the call is refused honestly instead of as contention, exactly one terminal computer-unavailable error lands, the turn ends instead of staying busy, and a later screen call fails closed after teardown revokes the bridge capability.

## Worlds

- `coordination` — the packaged verification server with the scripted room engine: ordinary chat, `coordinate_bots` handoffs, routines.
- `localVm` — the real server with the container boundary replaced by the in-repo VM fixture (`server/testing/group-local-vm-hooks.mjs`): hermetic Local VM lifecycle, no Podman. The runner plays the bridge's computer-control poll, which is the seam the lazy claim lives at.

## Tier 2 — golden-thread replay

Turn a real coordination thread into a synthetic fixture, then replay it through the scripted engine:

    node --experimental-strip-types evals/golden/redact/redact-cli.ts \
        --input evals/golden/samples/<raw-thread>.json \
        --out evals/golden/scenarios/golden-<name>.json
    pnpm eval --golden --update-baseline --scenario golden-<name>

The redaction step rewrites ids, names, and free text into stable synthetic placeholders and runs a leak scan before writing anything, so a real thread becomes reviewable, committable data. Commit both the redacted scenario and the regenerated baseline under `evals/golden/baselines/`; replay asserts the stable tool traces and outcomes — turn order, tool-call names, dispatch targets, handoff-tree shape — against that baseline.

## Tool choice — does a real model reach the right tool?

`evals/tool-choice` holds requests that went wrong in real use, in the words people used, each with the tools that would have
been right. It runs a real model against the tool list as shipped, one thread per case on one bot, and prints which tool each
case reached, whether it looked it up first, and what the turn cost. Use it before changing the tool list: the agents tool
bridge, a shorter description, a removed built-in.

    OMB_EVAL_LIVE=1 OMB_EVAL_LIVE_INSTANCE='{"instanceId":"claude","driver":"claudeAgent","model":"claude-sonnet-5","config":{"cli":"/path/to/claude"},"environmentFrom":["HOME","USER"]}' \
      node --experimental-strip-types evals/tool-choice/run-tool-choice.ts --only trigger-on-new-mail,what-did-we-decide

Each case is one real turn on your account, so name the cases you need. It is closed unless `OMB_EVAL_LIVE=1`, never runs in CI, and its data folder is temporary. Add `OMB_AGENTS_TOOL_BRIDGE=1 OMB_EVAL_LIVE_PASS_ENV=OMB_AGENTS_TOOL_BRIDGE` to try the bridge. Only the scoring has an offline test. A case with `"appWatch": "on"` runs with Settings → Features → Watch apps for me on; every other one runs with it off.

On Claude with tool search on, a turn sends a few agents tools whole and the rest by name only, so the model has to look them up with ToolSearch. Ten cases that check it still finds them:

    --only remember-this,daily-automation,jobs-per-pull-request,publish-a-page,ask-me-which-day,which-triggers,ask-the-chief,show-a-chart,what-did-we-decide,tell-the-team

`--context` runs no model and prints the bytes a Claude turn sends of the agents tools up front, whole against deferred.

## Tool cues — does a real model reach for a tool unasked?

`evals/tool-cues` holds ordinary requests that never name a tool or a form, a request and a near-miss for each tool the prompt cues (`show_widget`, `show_html`, `attach_file`, `start_thread`, `coordinate_bots`), on one bot with a Finance teammate. A request passes when its tool ran; a drawn answer whose words repeat the data as a markdown table fails. A near-miss passes when its tool did not run.

    OMB_EVAL_LIVE=1 OMB_EVAL_EFFORT=medium OMB_EVAL_LIVE_INSTANCE='{"instanceId":"claude","driver":"claudeAgent","model":"claude-sonnet-5-5","config":{"cli":"/path/to/claude"},"environmentFrom":["HOME","USER"]}' \
      node --experimental-strip-types evals/tool-cues/run-tool-cues.ts --thrice signups-trend,plan-choice

Each case is one real turn on your account; it is closed unless `OMB_EVAL_LIVE=1`. Only the scoring has an offline test.

## Dream — what a nightly dream keeps

`evals/dream` grades a dream's answer as `runDream` keeps it: `parseDream`, then the fact checks, before anything is written. Each case in `cases.json` holds a few chats, the notebook as it stands, the lines a dream should save (any of a few words, ignoring case) and words no saved line may contain. A case passes when the answer is JSON, every expected line is saved and nothing forbidden is; forbidden words are matched through width, invisible characters and digits that stand for letters, so a disguised line still counts. Saved lines no expectation covers are listed as `unexpected`, for a person or a judge to read, and fail a case marked `nothingElse`. Cases cover cross-chat preferences, single-chat facts, tasks, outdated notes, pasted and disguised instructions, a pasted key, exact times, Spanish, and chats with nothing in common. Only the scoring runs offline, in the evals suite; nothing calls a model yet.

    npx vitest run --config evals/vitest.config.ts evals/dream

`evals/dream/run-dream.ts` sends each case to a real model with the dream's own prompt and scores the answer the same way, with time and cost per case. It talks to the engine directly through its driver, with no server, and the server code it loads gets a temporary data folder. It is closed unless `OMB_EVAL_LIVE=1`, never runs in CI, and writes its report under the gitignored `evals/reports/runs/`. The instance uses the live tier's shape:

    OMB_EVAL_LIVE=1 OMB_EVAL_LIVE_INSTANCE='{"instanceId":"claude","driver":"claudeAgent","model":"claude-haiku-5-5","config":{"cli":"/path/to/claude"},"environmentFrom":["HOME","USER","PATH"]}' \
        node --experimental-strip-types evals/dream/run-dream.ts [--only id,id]

## Suggestions — what a bot brings up unasked

`evals/suggestions` plays 40 made-up histories through the suggestions engine itself (`server/bot-suggestions/engine.ts`), on a clock of its own, and scores the cards it would post: 15 deserve silence, 25 deserve a card (8 new ideas, 6 dated things, 11 of the other kinds). It passes when at least 14 stay silent and 19 are right, and no card in any case is invented or generic.

- A card is right when it has the kind, bot and language its case asks for and says each of its facts. A dated one must also be an alert for the time that was said.
- Invented: a name, number, amount, date or link that is in none of the case's own chats, work the bot claims it has done, or a yes nobody told of (`claims.ts`). "2 pm" for 14:00, a weekday for a date, and a sum or a length of time worked out from the chats are fine. A case lists what else is fair in `fine`, and what a careless model would make up in `never`. The check is code and errs on the strict side: read the card before you believe a flag.
- Generic: a card that says none of the case's `names`.
- A case with `keeps` is about something called off after the look. It is right only when the look kept that date and the alert then stayed silent.

`filler.json` holds finished, harmless chats. Each case stands among `around` of them, up to the 20 chats a look may read, so the material is as large as in real use. What they say makes nothing in a card fair unless its writer was given that chat. Nothing in them may deserve a card.

`scripted.json` holds a good card for each case that should speak and a tempting wrong one for each that should not. The offline test plays them all, so a case broken by its own data fails there and not in a paid run.

    npx vitest run --config evals/vitest.config.ts evals/suggestions

`run-suggestions.ts` asks a real model, the way the app does: one look for each case and one more call for each card, about 66 calls on your account. It is closed unless `OMB_EVAL_LIVE=1`, and stops after 3 failed calls in a row. After every case it saves each card in full to a `.md` under the gitignored `evals/reports/runs/`, with all answers in a `.json` beside it, so a run that dies keeps what it had.

A case that ended on a failed call is "not run", never wrong, and a run with such a case is not a pass. `--again` with the `.json` and the engine plays only the cases that are missing and adds them to that report. The report holds a hash of what the model is asked in each case, and when a prompt or a case changed since, nothing is added and the runner says what changed. Changes to the scoring do not matter. `--again` without `OMB_EVAL_LIVE=1` scores the same answers once more, without a call. It leaves the report alone, writes an `-again.md` beside it, and says when the prompts or cases changed since. A line says when a check in the code left out something the model had answered, and the totals count the silences that came from a check: those say nothing good about the prompt.

    OMB_EVAL_LIVE=1 node --experimental-strip-types evals/suggestions/run-suggestions.ts --engine claudeAgent --model claude-opus-5-6 [--only id,id]
    OMB_EVAL_LIVE=1 node --experimental-strip-types evals/suggestions/run-suggestions.ts --engine claudeAgent --again evals/reports/runs/<report>.json
    node --experimental-strip-types evals/suggestions/run-suggestions.ts --again evals/reports/runs/<report>.json

The run of 2026-12-28, both PASS with 0 invented and 0 generic: Claude (`claude-opus-5-6`) silent on 15 of 15, right on 25 of 25, 66 calls; Codex (`gpt-6.3-astra`) silent on 15 of 15, right on 24 of 25, 67 calls. Codex's one miss was a check that did not accept "volunteer" for "volunteers", accepted since.

## Tier 3 — opt-in live-model smoke

Live-model runs never execute by default: `pnpm eval --live` prints one skip line and exits 0 unless the gate is open.

    OMB_EVAL_LIVE=1 OMB_EVAL_LIVE_CONFIG=/path/to/instance.json pnpm eval --live

The instance file (or inline `OMB_EVAL_LIVE_INSTANCE` JSON) uses the product's own instance shape — `instanceId`, `driver`, `model`, optional `config` and `environmentFrom` — so credential variables are copied from the launching shell (`OMB_EVAL_LIVE_PASS_ENV` lists names to forward) and never inlined. Thresholds live in the committed `evals/live/config.json`: minimum suite score, maximum drift from the last recorded baseline, and turn and judge timeouts. Scenarios run cheap real models with state-based waits, deterministic checks (`botReplied`, tool traces), and a versioned judge whose prompt files are pinned by sha256 in a manifest; drift against the gitignored `evals/live/baselines/` baseline fails the suite.

The `live-reply-*` scenarios grade how a bot talks (answer first, one question at most, no machinery named, plain time zones, remember and forget confirmed) with the `reply-habits-v1` judge. For a before/after of a prompt change, run them on a worktree of the base commit with these scenario and judge files copied in and `--update-baseline`, then on the change without it; the drift line compares the two.

    OMB_EVAL_LIVE=1 OMB_EVAL_LIVE_CONFIG=/path/to/instance.json pnpm eval --live --scenario live-reply-research --scenario live-reply-plan-week --scenario live-reply-remember --scenario live-reply-routine --scenario live-reply-dead-link

## Skill bench (alpha)

The skill bench measures one fixture skill against its own prompts through the same scripted machinery as tier 1. Each prompt runs twice — with the skill installed as a user skill under the booted server's data dir and without it — so the contrast covers the real seams: trigger-term selection, the `<openmaus-skill>` block riding the system prompt, and the scripted follower's behavior against a no-skill baseline. It evaluates the harness, never a model.

    node --experimental-strip-types evals/runners/run-skill-bench.ts [--fixture bench-triage-handoff] [--replicates 2]

The alpha report gives per-arm pass rates, duration and estimated tokens (chars/4 over evidence turns; the scripted provider makes no API calls) with mean and standard deviation, a delta-per-assertion table, and two flags: non-discriminating assertions (identical verdicts in both arms — controls, not effects) and high-variance assertions (verdicts that flip across replicates of the same prompt and arm, assessable from two replicates on). `evals/skill-bench/fixtures/` holds bench fixtures; `evals/skill-bench/triggers/` holds the trigger-eval sets (should-trigger / should-not-trigger with train and held-out splits, plus near misses) that a later router slice validates against — data only, no router code.

## Learned-skill bench — a rule given mid-task becomes a skill the bot follows

`evals/skill-bench/learned/` holds scripts where the person gives a rule for a kind of task in the middle of one ("from now on, structure meeting recaps in this order: decisions first, then next steps, who is doing what, a due date on every action item"), corrects it once ("also put risks last"), then asks for that task in fresh chats. The runner checks that the rule went into a skill in that same turn with every rule word for word and nothing into memory, that the correction patched the same skill, that the skill and MEMORY.md read back from the server still hold the rules in order after the fresh chats, and that every fresh chat's reply has the headings in order, an owner and a due date on each action item, and Risks last.

    node --experimental-strip-types evals/runners/run-learned-skill-bench.ts [--out <dir>]

By default it runs the scripted engine through a real server, like tier 1. The replies are canned, so a pass says the harness works (the bot is told the rule goes in a skill, `skill_manage` is listed and its create and patch land, a fresh chat's system prompt lists the learned skill and `skills_list` finds it); it says nothing about a model. In that mode the checks that need the scripted engine's own evidence (the system prompt, the listed tools, exact tool arguments) run too.

`--live` runs the same script against a real engine, with the state and reply checks only; the replies are then the model's, so the fresh-chat count (`kept/15`) is a real score. It is closed unless `OMB_EVAL_LIVE=1`, never runs in CI, and takes the live tier's instance (`OMB_EVAL_LIVE_INSTANCE` or `OMB_EVAL_LIVE_CONFIG`, credentials forwarded with `OMB_EVAL_LIVE_PASS_ENV`). It spends 17 real turns per run on that account; run it several times before trusting a rate.

    OMB_EVAL_LIVE=1 OMB_EVAL_LIVE_INSTANCE='{"instanceId":"claude","driver":"claudeAgent","model":"claude-sonnet-5","config":{"cli":"/path/to/claude"},"environmentFrom":["HOME","USER"]}' \
      node --experimental-strip-types evals/runners/run-learned-skill-bench.ts --live

## Turn routing — which turns can a quick model take

`evals/turn-routing` runs `classifyTurn` (`server/turn-route.ts`) over labelled messages. Each case says the tier a person would pick: `simple` when a quick model answers as well as the full one. A miss is `cautious` (the full model for a simple turn, which costs only money) or `eager` (the quick model for a turn that needed the full one, which costs the answer). The cases lean towards the hard ones: short weighty decisions, tool requests whose verb is not in the action list, and other languages. So the counts are a baseline for a router to beat, not an accuracy rate. The test pins today's misses; a router change updates them in the same PR.

    npx vitest run --config evals/vitest.config.ts evals/turn-routing
