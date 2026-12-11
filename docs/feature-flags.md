# Feature switches

The server stores these options under `features` in its `config.json`. Some have
Settings controls; others currently need a file edit. They apply to the server
you are connected to, so changing a desktop client's file does not configure a
remote server.

The defaults and accepted keys below describe this source revision. Older
packaged releases may differ, including which controls Settings shows.

## Change a switch

The default file is `~/.openmausbot/config.json` on the machine running the server.
If the server uses `OMB_DATA_DIR`, edit `config.json` in that directory instead.
Stop that server (or quit the app if it runs the server), back up the file, merge
only the keys you want into its existing `features` object, then start it again.
Keep the other configuration, including engine instances and credentials.

For example, this enables the shared skills library while switching automatic
skill review off:

```json
{
  "features": {
    "skillsLibrary": true,
    "skillReview": false,
    "shareLearnedSkills": "ask"
  }
}
```

This is a fragment to merge, not a replacement for an existing configuration.
These switches do not bypass permissions, engine capabilities or per-bot
settings. In particular, enabling the browser still requires an available
browser engine and a bot allowed to use it.

## Boolean switches

Defaults below mean the key is omitted. A switch being on does not promise a
fixed price. Background writing jobs may use the bot's engine or an eligible
configured helper, whose provider and model can differ. Tool results, recalled
text and extra work can increase token usage.

| Key under `features` | Default | Effect | Work or cost to consider |
| --- | --- | --- | --- |
| `skillAuthoring` | On | Lets bots draft skills for review. | Drafting uses the bot's engine; this is separate from automatic skill review. |
| `skillReview` | On | Reviews a conversation after `skillReviewSteps` tool steps and updates learned skills; words in a message (such as "no", "stop" or "remember") never start one; also requires `skillAuthoring`. The review can list, search and read skills before it writes, and patches an existing skill instead of adding a duplicate. It has no shell, files or network. A routine's run can start a review too, at most once a day per routine and only when a tool in the run failed twice and then worked; no one watches a routine, so that review only proposes its changes for the owner to confirm. While on, a person can also ask for a review of one conversation now: **Review this now** in the chat's ⋯ menu, or `/refine [what to look at]` as a message, which goes to the review instead of the bot. The chat shows that it started and then its result: each change with Undo, or one line saying there was nothing to change. It runs once the bot finishes its turn, joins one already running, and goes through the same checks. | Background model calls, up to five per review when it looks skills up. `skillReviewSteps` sets the interval. |
| `showToolCalls` | Off | Shows individual tool runs in the transcript. | Display option; it does not start tool runs. |
| `browser` | On | Makes the built-in browser available, subject to engine and bot settings. | Browser work and the model turns using it still have their usual costs. |
| `sharedComputers` | Single-owner lending only | Controls ordinary server lending; the bots' home has separate rules below. | Ordinary lending asks for consent; making a server home uses the home workflow. |
| `claudeUserMcp` | Off | Claude bots also load this machine's personal Claude Code MCP servers. | Adds tools and may start those servers; their tools can consume tokens or contact services. |
| `claudeUserSkills` | Off | Claude bots also load the personal skills in `~/.claude/skills`. | Adds skill instructions/files to the engine's available context; does not control Codex native skills. |
| `smartSetupChoices` | On | Offers model-written setup choices for a new bot when enough information is available. | Background model calls, subject to the bot's engine capabilities and the budget. If that engine has no one-off text call, an eligible configured [helper](memory.md#the-helper-model) may write the choices using its own provider and model. |
| `autoRecall` | On | Recalls matching memory passages into turns. | Recalled text uses context. Disabling this does not disable memory storage or upkeep; see [Memory](memory.md). |
| `skillsLibrary` | Off | Enables the shared skills store and its Skills settings. | Enables the library, not automatic conversation review. Skill use follows assignments and permissions. |
| `roomMemoryCapture` | Off | Lets memory upkeep also read a member bot's room turns. | Extends the material processed by memory upkeep. |
| `parallelRoomJobs` | On | Runs jobs assigned to several room members side by side, each in its own thread. Set to `false` to run them one at a time in the room's thread. | Allows concurrent engine work rather than sequential jobs. |
| `acpPlanLines` | Off | Shows an ACP agent's plan as activity lines. | Each emitted line counts as a tool call wherever tool calls are counted; environment override below. |
| `agentsToolBridge` | Off, except eligible local-model turns | Lists a smaller tool catalog with `find_tool` and `use_tool`. | Tool lookup can add model calls; smaller initial context is not a guaranteed saving. See [Agents tool bridge](agents-tool-bridge.md) for eligibility and measurements. |
| `savedSteps` | On | Allows saving and repeating computer tasks from their steps on a supported host. | Currently requires a Mac server. Enabling it does not add host support. |
| `usbPhoneTakeover` | Off | Shows the server's USB Android phone live in the Screen panel and lets a person take it over from the bots. | Not offered on a Cloud home or a hosted workspace. The first use downloads the scrcpy server (734 KB) from GitHub. |
| `placesWorkTogether` | Off | Where a person's places hand work to each other over the bot link: this place sends another place only work its owner started (not a webhook's, a Bot API key's, an outside runtime's or a guest's, and nothing while someone else can sign in here), and masks what reads as a secret in the words it sends, saying so. In the desktop app, with `allPlaces` on too, this computer also links each server the one list proves is the person's alone (and that says its version links), beside My Cloud: it asks the server who it is with no sign-in first, pairs as a computer over the window's own sign-in, links through an SSH-installed server's tunnel only while that tunnel is up, and ends the link when the server is turned off or no longer listed, the switch is off, or another server answers at its address. Each such server also links My Cloud itself, so their bots work together with this computer closed: the app gets a one-time pairing for that server from My Cloud over the person's own sign-in (it pairs that server once, as a server, within ten minutes, and nothing else) and hands it to the server, which pairs itself; My Cloud runs what the server sends confined unless the person lets it run commands there. A server that links My Cloud this way sends it only work its owner started, and masks secrets, whatever its own flag reads. With `allPlaces` on too, Settings → Plan & billing says the places' bots hand each other work; in Advanced mode each server's line says how its links stand ("Update {server}…" when its version does not link yet), and **Running commands** lists "Let your Clouds run commands on this computer" and, for each server that links My Cloud, "Let My Cloud run commands on {server}" and "Let {server} run commands on My Cloud": each off until the person turns it on there, after one sentence in that row says what it allows, and kept on the place it lets in (`GET`/`PUT /api/bot-link/commands`, its owner's own sign-in only; `capabilities.botLinkCommands`). | Read from each place's own `config.json`. Off, a computer linked to My Cloud sends as it always has, and the app asks no server anything for a link; a link it made while on ends. What arriving work may do does not depend on it. |
| `allPlaces` | Off | In the desktop app, this computer's page is given every place that is the person's own (My Cloud, servers they connected or set up that say they are the one owner, and their computers at home) with each one's bots, for one list. With two or more such places, the sidebar groups its bots under a header per place with a pill that narrows the list to one, and the window's rail of places steps aside while the list holds every place it had. Settings → Plan & billing names the switch "My places work together", and in Advanced mode adds a switch for each place besides this computer. | Read from this computer's own `config.json` only; other servers need no setting. While it and "together" are on, the app asks each such server for its bots once a minute while its window is in use, and keeps their names in `places-seen.json`. A bot on such a server can open in this computer's window as a My Cloud bot does: the app opens one session of the owner's there for it ("This computer's window" in that server's Devices), keeps its token in memory only, and signs it out when the place is turned off, the window is signed out there, the server stops being the person's alone, or the app quits. |
| `moveBetweenPlaces` | Off | In the desktop app, a bot of this computer's can be moved alone to a server that is the person's own ("Move to"). Only the bot goes (its settings, skills, memory, files, chats, routines and webhooks); logins, saved secrets, keys, 1Password and connected apps stay. | Read from this computer's own `config.json` only. Needs `allPlaces` and "together" on too, which is what proves a server is the person's own; the server must be on a release that says it moves one bot. |

With `skillsLibrary` on, every time a bot loads a library skill (a `Skill` call
naming it, a read of its `SKILL.md` by its full path, or a saved workflow it
starts with `run_workflow`, in a chat, a routine or a hand-off) its use count,
time and bot are written to `<data>/skills-library/usage.json`, once per bot per
turn; Settings shows them on each skill. Renaming a skill keeps its count.

With `skillsLibrary` on, every time a bot loads a library skill (a `Skill` call
naming it, a read of its `SKILL.md` by its full path, or a saved workflow it
starts with `run_workflow`, in a chat, a routine or a hand-off) its use count,
time and bot are written to `<data>/skills-library/usage.json`, once per bot per
turn; Settings shows them on each skill. Renaming a skill keeps its count.

With `skillsLibrary` on, the every-bot skills a bot was taken off live in
`<data>/skill-state/<bot id>/library-opt-out.json`. If that file is there but
can't be read or isn't a list of names, the bot keeps every every-bot skill and
the server logs it once. Switching a skill off for the bot again writes a good
file.

### Ordinary server lending has three states

For an ordinary self-hosted server that is not the bots' home,
`sharedComputers` being omitted is different from `false`:

- **Omitted:** a single-owner server accepts lending from its own admin pairings.
- **`false`:** disables that ordinary owner lending.
- **`true`:** allows paired sessions to lend, including on multi-user servers.

A single-owner server has no sign-in-list members and at most one admin, named
by an email address rather than a whole domain. A server with members, multiple
admins or a domain-wide admin entry needs `true` for ordinary computer lending.

The desktop asks its person before ordinary server lending. There is an
exception after **Make &lt;server&gt; my home** moves the bots to a server owned by
that person alone: the computer then works for its home automatically, without
another access dialog, even when `sharedComputers` is `false`. Use the
OpenMausBot menu bar item to **Pause** that lending. Cloud homes also have their
own lending rules; this flag is not a universal pause control. See
[Self-hosting](self-hosting.md) for the move, pairing and trust boundaries.

## Other values under `features`

| Key | Default | Accepted values and effect |
| --- | --- | --- |
| `skillReviewSteps` | `10` | Integer from `3` to `100`: tool steps in a conversation between automatic reviews. Does not turn review on by itself. |
| `shareLearnedSkills` | `"ask"` when the library is enabled; otherwise effectively `"off"` | `"off"`, `"ask"`, or `"auto"`: whether to share a learned skill through the library. Requires `skillsLibrary`; setting `"auto"` changes the sharing decision, not the skill-review switch. |

## Environment overrides

These variables belong to the **server process**, not the browser or a bot's
shell. For these two switches, exactly `1` or `0` overrides the saved value:

| Variable | Overrides |
| --- | --- |
| `OMB_AGENTS_TOOL_BRIDGE` | `features.agentsToolBridge`. `0` also disables the automatic local-model opt-in. Eligibility and tool-selection safeguards still apply when it is `1`. |
| `OMB_ACP_PLAN_LINES` | `features.acpPlanLines`. |

Other strings do not act as these overrides. Restart the server after changing
its launch environment.

## Fields that are not stored switches

`features.savedStepsHere` in a server response reports whether that host can run
saved steps. It is a capability result, not a supported `config.json` switch.
`loopGuard` is a separate top-level configuration object, not `features.loopGuard`.

Old `features.chiefEscalations`, `features.computerClaimIdleRelease` and
`features.cloudOverflow` values are discarded when configuration is parsed;
adding them back does not restore those features. Unknown feature keys are
also dropped, so check spelling rather than relying on an unrecognized key.

The accepted fields are defined in [the server configuration schema](../server/config.ts).
The effective defaults also account for the individual feature's dependencies
and, where listed above, environment overrides.
