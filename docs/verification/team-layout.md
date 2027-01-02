# The team layout

The plain layout a team's Cloud shows in Simple mode: one list, one chat, one control for who can use a bot. What each
part does is in [team-cloud.md](../team-cloud.md#the-team-layout). `teamShell` in `src/lib/team-layout.ts` decides who
gets it.

Use the tests and the throwaway team below. Never check it in a team people use.

## In the real app

```sh
OMB_UI_E2E=1 pnpm exec vitest run scripts/testing/team-layout-ui.e2e.test.ts
```

It starts a Team Cloud with an Owner and two Users in disposable homes, on the synthetic Claude CLI, and presses the
real controls in headless Chrome:

- A *Teammate* made by one User gives the other a conversation of her own, which neither he nor the Owner can read.
  When he sets *Everyone* to *No access* in the Share sheet, the bot leaves her open page.
- A *Personal assistant* is never in her list, and writing to it answers 404.
- Only the Owner is offered *Team* in the account menu, not a User. Turning `features.teamLayout` off gives an open
  page the earlier layout, and turning it on brings this one back.

Pictures land in `.omb-scratch/team-layout`, or in the folder `OMB_TEAM_LAYOUT_SHOTS` names. Without `OMB_UI_E2E=1` it
is skipped.

## On a real Team Cloud, with no browser

```sh
pnpm exec vitest run scripts/testing/new-bot-audience.e2e.test.ts scripts/testing/team-own-chat.e2e.test.ts \
  server/cloud-team-bot-greeting.e2e.test.ts server/cloud-team-member-rules.e2e.test.ts \
  server/cloud-team-new-chat-private.e2e.test.ts server/cloud-team-bot-access.e2e.test.ts \
  server/cloud-team-inbox.e2e.test.ts server/cloud-team-connections.e2e.test.ts \
  server/cloud-team-own-servers.e2e.test.ts server/cloud-team-group-maker.e2e.test.ts \
  server/cloud-team-asking-rights.e2e.test.ts
```

| Test | What it holds |
|---|---|
| `new-bot-audience` | who gets a *Personal assistant*, a *Teammate* and a bot made in a department |
| `team-own-chat` | a bot's row opens the person's own conversation, and a switched-off layout reaches a member's page |
| `cloud-team-bot-greeting` | the bot asks what it should do, and the first real answer sets it up, with *Undo* |
| `cloud-team-member-rules` | the three rules, by request and by asking a bot, and after a restart |
| `cloud-team-new-chat-private` | a conversation a person opens is theirs alone |
| `cloud-team-bot-access` | what each level may do, and asking to chat |
| `cloud-team-inbox` | what reaches a person, and that one answer settles it |
| `cloud-team-connections` | whose account an app uses: the team's or each person's |
| `cloud-team-own-servers` | the same for an MCP server somebody signs in to |
| `cloud-team-group-maker` | what the person who made a group chat may change, and that nobody else but an Admin can |
| `cloud-team-asking-rights` | asking a bot changes no more than doing it yourself, and access taken away stops what they automated |

For a change to the server, `pnpm exec vitest run server/cloud-team-` runs every Team Cloud test. It is slow.

## The parts

```sh
pnpm exec vitest run src/components/team/ src/components/bot-access src/lib/team-layout.test.ts src/lib/team-page.test.ts \
  src/components/settings/SettingsWindow.team-layout.dom.test.ts server/profile-edit-right.test.ts \
  server/team-rules.test.ts shared/team-rules.test.ts
```

`src/components/team/*.test.ts` draws each part by itself: the list, the menu under the bot's name, the Share sheet,
New bot, the bot's settings, group chats, direct chats, the Team page and the first screen.
`server/profile-edit-right.test.ts` holds that a bot changes itself only for people who can edit it.

## By hand

Save this as `.omb-scratch/team-layout.ts`, which git ignores:

```ts
import { randomBytes } from "node:crypto";
import { launchCloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { mountPreview, parkUntilSignal } from "../scripts/testing/preview-fixture.ts";

const fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-${randomBytes(8).toString("hex")}`, team: { id: "team-by-hand", name: "Acme" } });
const pages = [];
for (const [who, role] of [["olive", "owner"], ["ada", "admin"], ["rui", "member"], ["marta", "member"]] as const) {
  const { token } = await fx.team!.pair({ email: `${who}@acme.test`, role });
  const page = await mountPreview({ info: { url: fx.team!.base } }, { entry: "/scripts/testing/threads-preview.tsx", route: "/__threads.html",
    title: who, logLevel: "warn", proxyHeaders: { ...fx.edge, authorization: `Bearer ${token}` } });
  pages.push(page);
  console.log(who, role, page.previewUrl);
}
await parkUntilSignal();
for (const page of pages) await page.close();
await fx.close();
```

```sh
node --experimental-strip-types .omb-scratch/team-layout.ts
```

It prints one address for each person. Open them side by side; Ctrl-C stops everything and removes the data. The bots
answer with the synthetic Claude CLI's fixed words, so this shows the screens, not how a real model writes.

1. **First screen.** Olive sees *Make a bot* and her MausBot's greeting. Marta sees no welcome page.
2. **New bot.** As Rui make a *Teammate*. It opens on Rui's own conversation and asks what it should do. It shows up
   in Marta's list without a reload, and what she writes to it is not in anything Rui, Ada or Olive can open.
3. **Share.** As Rui give Marta *Can edit*, then set *Everyone* to *No access*. Marta keeps the bot and *Share*
   appears on her page. Take her out: it leaves her list.
4. **Private.** Make a *Personal assistant* as Rui. The control says *Private*. Olive's Team page lists it; Olive's
   and Marta's lists don't.
5. **The bot's name.** Start two more conversations. Both are in the menu; right-click renames and deletes them.
   *Share conversation* there shares the one on screen, with one person or everybody the bot is shared with. *Bot
   settings* shows Rui no *Apps*, *Computer* or *Approvals*, and shows them to Ada.
6. **Rules.** As Olive turn off each rule on the Team page. Marta's *New bot*, the *Everyone* row in Rui's Share sheet
   and *Add* on Marta's Apps page follow. Olive keeps all three.
7. **People.** Marta finds Rui with *Search* and writes to him. He gets a row with a blue dot, and it moves up. In a
   group chat each message is a card with its writer, and a bot stays quiet until somebody calls it with @. While it
   works the card says so, and its answer stands in the card. A press opens the post beside the feed or, at 390 px, in its place. A press on
   a link in it opens only the link.
8. **Work.** As Marta give Rui work. A card waits in his MausBot's chat. *Accept* opens the field to hand it in, and
   the work stays under *Waiting for you* until he does.
9. **Pausing.** As Rui put a *Teammate* in a group chat. As Ada open that bot's chat, click its name, and pause it
   in *Bot settings* → *More*. Rui's chat with it says so where the composer was, and so does the group chat when
   he calls the bot. *Resume* there brings it back.
10. **Team page.** From the top: *People*, who spent most first, *Spending*, *Pause all bots*, *History*, *What members
    can do*, *Rules for every bot*, *More on the website*, *Bots*. As Ada open Rui and hand all his bots to Marta: he
    can't edit them. *History* says who did it.
11. **Automations and Team files.** Both are plain lists in the menu under your name, with no calendar or sizes.
12. **Off and on.** Olive turns off *Simple team layout* in Settings → Features, and every open page changes. Turning
    on *Advanced mode* in Settings → General changes only the page it was turned on in.
13. At 390 px, in light and dark, nothing is cut off and every control can be reached.

## Not proven here

The Admin's website, email, a real sign-in to an app, Slack, Microsoft Teams, a phone and a real model.
