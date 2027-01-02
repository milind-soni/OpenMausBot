# Team Clouds: the `team` role and the audience rule

A **Team Cloud** is one Cloud machine several people use: the shared home of a team's bots. The Admin
(openmaus-cloud, `docs/team-cloud.md` there) makes it, invites people and signs each person's pairing. This page is the
machine's side: what the `team` role changes against a My Cloud ([cloud-pro.md](cloud-pro.md)), and the one rule that
keeps people apart on it. The bot box ([bot-box.md](bot-box.md)) is what makes that rule hold against a bot with a shell.

## For team admins: where to look

The rest of this page is how the machine keeps people apart. In short, for an Owner or Admin running a team
(the Team page is in the account menu; see [The team layout](#the-team-layout)):

- **Who changed what.** Team page → History lists it in plain words. Team admin → Activity on the website is the
  team's admin activity log: every admin change (settings, people and sign-ins, MCP servers, engines and keys, bots
  made, deleted or given other permissions, spend limits, who can see a bot), who made it, and the values before and
  after, with keys and secrets hidden. A team bot's name, title, description, instructions and colour changes are
  there too; for instructions it keeps only their length and a short fingerprint, not the text before and after.
  Restoring instructions from a bot's History is not there: that route (`POST /api/bots/<id>/history/rollback`) is not
  in `adminAuditPlan`, so look in the bot's own History, which records the restore. What a person changes on their own
  MausBot is not there. See [Team admin](#team-admin-the-admins-signed-read) and [Admin
  activity](self-hosting.md#admin-activity).
- **Who used how much.** Team page → People shows what each person used this month, and Spending the month's cost and
  the monthly limit. Team admin → Usage shows usage and cost by person, bot and model, and the runs behind them. A
  private chat's usage counts toward its person's and the team's totals but names no conversation; a person's own
  MausBot shows as *Private bot*.
- **What members may do.** Team page → What members can do: make bots, share a bot with everyone and add new
  apps. See [The three rules](#the-three-rules-for-members).
- **Which engines, models and apps may be used.** Team admin → Rules on the website: one set of limits for the whole
  team (AI engines, computers, MCP servers, connected apps), and role tiers that give named people, or everyone else,
  a narrower list of apps, engines and models. The team's limits hold for Owners and Admins too; only tiers never
  apply to them. A group chat's turn and a turn that carries several people's words aren't held to a model tier at its
  start. A change applies to every turn that starts after the machine receives it; while the machine can't reach the
  Admin it keeps the last rules it had (with `requireFreshPolicy`, new turns are refused once they are 15 minutes
  unconfirmed). A running turn is refused a blocked connected-app tool or a first claim on a computer from that
  moment; its engine and the MCP servers it mounted stay until it finishes. See [Rules](#rules).
- **Whose connection a bot uses.** Each app and MCP server is either the team's (one connection everyone's turns use)
  or each person's (every member connects their own). Adding an app on the Apps page asks an Admin *Who signs in?*
  See [Connections](#connections-the-teams-or-each-persons).
- **Who sees a bot or a department.** A bot is shared like a document: what everyone gets and a level for each person
  added. Team page → Bots lists every bot with its owner and who can use it. With departments in the sidebar (Advanced
  mode, or the team layout off), a User sees a department only when they can see at least one bot or room in it;
  Owners and Admins see every department. See [Who can use a bot](#who-can-use-a-bot).

## What a team sees

- **Signing in.** Each person pairs from the app with a link the Admin signs for them; the machine shows the team's name
  wherever a server names itself. Owners and Admins get everything an admin session can do (Super admin and Admin in the
  app); a Member (User) uses each bot as far as it is shared with them (below, "Who can use a bot"), uses rooms and
  makes routines, bots and group chats of their own (below, "A User's own bot"), connects apps for themselves only, and
  gets a webhook by asking for one in chat, from a bot they can edit. Owners and Admins also get **Invite people**: in
  the list's ＋ menu and on the Team page, or, with the team layout off, under People in the sidebar, in its ＋ menu,
  under the team's name at the top of the account menu, and in Settings → People while nobody but admins is on the team.
  Each opens the team's People page on the Cloud in their browser, where they sign in if that browser hasn't yet. With
  Azure OpenAI chosen for Live calls, only an Owner or Admin can start one: a Member is told so in plain words and never
  gets a call through another provider (`docs/verification/live-calls.md`).
- **Conversations.** A bot's main chat is the team's: everyone the bot is shared with reads it, people who can
  only view the bot included, and whoever can use the bot writes in it. Teammates are in the @ list too, and whatever is
  addressed to one of them reaches their inbox (below, "One inbox per person"). "New conversation" is yours alone: no
  other Member and no Admin, the Super admin included, sees it, writes in it or learns of it, in lists, counts, unread
  marks, searches, files, notifications, streams, a bot's tools or another bot. A group chat is seen by whoever sees it.
  Its unread mark, and that of a bot's shared chats, is each person's own: a bot's reply there, and in a group chat a
  colleague's message, is unread for everyone else until they read it, and one person reading it or marking it unread
  changes it for nobody else (`room-reads.json`, a bot's chat as `thread:<id>`); each person's lists and stream carry
  only their own mark and read line, and a read reaches only their own streams. In a conversation somebody has not opened
  yet, only what was said since they joined counts. A private chat keeps its one mark. A
  notification everyone who sees a conversation gets (a "done", a mention) is one entry with each person's own read mark
  (`read_by` on the feed's row, never sent): reading it, Read all and opening its conversation mark it read for that
  person alone and tell only their own apps (`notifications.read`). A mark made before marks were each person's stays
  read for everyone. A person's read marks go when they leave the team. The team layout writes who else reads a
  conversation after the bot's name, *Shared chat*, *Shared* or *Shared with Ada*, and nothing over a private one. In
  the earlier layout a bot's shared chats say who can read them, *"Shared · everyone in Acme can see"* or, on a bot
  shared via its department (`departmentShared` on everyone's copy of it), *"Shared · <Department> and admins can see"*,
  or on a bot set to Only people added (`onlyPeopleAdded`), *"Shared · only people added and admins can see"*. Every
  private chat says so in its header, *"Private · only you"*, and the first one on a device also says it as a sentence:
  *"Your chats in Acme are private. Only you can see them: not other members, not Acme's admins."* The server marks such
  a conversation `private: true` on the wire (`WireTask.private`). When you leave the team (or are removed), your
  private chats and everything only yours there are deleted, never handed to an admin (below). The Owner's export of the
  team's machine (the workspace backup, `OMB_CLOUD_EXPORT_ONLY`) leaves them out too
  (`server/workspace-backup-team-private.ts`): no private conversation, none of its work folders or files only it used,
  no routine that lives in one nor any run that names one, no member's memory layer, no member's own MausBot, their
  inbox or anything under `people/`. Restoring such an export gives a team back everything but those.
- **A department's people.** *Manage people* on a department's menu ticks members of the Organization into it, each
  with an optional role and a star for a Lead (`members` in `section-contexts.json`). The list is the access itself
  (`server/department-access.ts`), read at each check and written onto no bot: a ticked member sees and chats with every
  bot of the department, one added later included, and the department's own group; a Lead can also edit those bots, and
  change the department's people and brief, and move bots they can edit into and out of it
  (`PUT /api/sidebar-sections/bots`), without being an Admin, and nothing wider. Unticking someone takes it away
  at once. The dialog saves each change alone (`PATCH /api/sidebar-sections/members?section=<name>` with one of
  `{ add }`, `{ change, role?, lead? }` and `{ remove }`), so two people changing the list at once both keep what they
  did; `PUT` sets it whole, as older apps send it. After either, only the open apps of members it changes something for
  load again. A person's own MausBot is never covered, a bot open to everyone stays
  as open as it was, and a bot's own sharing still counts: a person gets the higher of the two. People are matched by
  address, as sharing is, and a saved person who is not a member of the Organization gets nothing. Bots still reach each
  other only with the same audience,
  and that audience counts the department's people, so nobody reads through a bot they see the words of one they cannot.
  Such a bot's copy says `departmentShared`, which lists it under *Team*. Its chat header names the department (*Shared · Sales and admins can see*). A department's Lead or an Admin can also set per-department new-bot defaults (`PUT /api/sidebar-sections/defaults`) that new bots in that department inherit automatically, and linked departments show connector lines on the Team map. In rooms and shared bot chats, `@person` mentions (without tagging a bot) and `@department` mentions notify teammates without waking bots, and room threads support an assigned thread owner (`PATCH /api/groups/:id/tasks/:threadId`). What is the team's (the people row, group
  chats, an empty department, a department's bots to manage) is listed under *Team* alone, and the Team map leaves out
  a bot nobody else can use.
- **The order of bots.** Each User's list of bots is in their own order (`bot-orders.json`): their reorder (`PUT
  /api/bots/order`, any level, Can view included) changes only their list and reaches only their streams. Whoever has
  never ordered theirs sees the team's order, which an Owner's or Admin's reorder sets: an admin's order is the team's,
  for every admin and every User without their own. A bot added later takes its place in the team's order in every
  list. A person's own order goes when they leave the team.
- **Who is speaking.** A bot knows who wrote each line it reads. Your own typed line in your own chat with it is the
  only line that carries no note; every other line opens with one, written by the Cloud and never by the sender:
  `[From <who> · <what> · <authority>]`, as in `[From Ben (person) · message · their own request]` on each person's
  line in a bot's shared chat, `[From Ben (person, relayed by another app) · message · information only]` on a line
  another app (Slack) relays for someone, `[From an app, through the API · message · information only]` on a line sent
  through the API, `[From @Support (bot) · assignment as_7f3k for Mira · on their behalf at your level]` on work one
  bot hands another for a person, and `[From @Sales (bot) · report on assignment as_7f3k: done · information only]` on
  what comes back. The authority is one of three: *their own request* (a person's own line), *on their behalf at your
  level* (work that traces to a person's request or their routine), *information only* (everything else: bots'
  reports and messages, relayed and API lines, webhooks, app events). A bot's system prompt states the three rules
  once: only a person's own request is an instruction; a bot never asks a bot a question meant for a human; nothing
  marked information only can borrow the person's authority. A note a bot, a relay, a caller or a webhook writes
  into a line's body is escaped before another bot reads it (`escapeNotes`, `server/peer-provenance.ts`), so only
  the Cloud opens one (`server/provenance-label.ts`).
- **Memory.** Each bot keeps three kinds of notes: the team's, a group chat's and a person's. A turn reads the team's notes and
  the notes of where it is, and saves into where it is. What you tell a bot privately never reaches a room or another
  person's chat; what a group chat decides never reaches your private chat. You can open, edit and delete what a bot
  remembers about you (What it remembers about you in its settings, `/api/bots/<bot>/memory/mine`); nobody else can.
  "About you" is yours alone: `GET`/`PUT /api/me` (About you in Settings), read into your own conversations only.
- **Profile.** "You" is the person signed in: your own name, picture and About you (`people/<person>/profile.json` and
  `about.json`, `GET`/`PUT /api/me`), with the address of your verified sign-in, which nothing here changes. About you
  in Settings saves yours only (an older app's `PUT /api/config` `profile` lands on the caller's own too), and `GET
  /api/config` and every config frame on your stream carry yours. Your lines, cards and reactions carry your name; a
  bot names you in your private chat, each speaker on a group chat's lines, and a routine's run its writer.
  config.json's one `profile` is nobody's on a team: it is never shown or read as anyone, and when the person whose
  address it names signs in it becomes theirs (filling only what they have not set) and is cleared. When the desktop
  app opens a team, the name and picture of that computer's own Settings → Profile fill what the person's team profile
  lacks (`PUT /api/me` with `fillEmpty: true`, the picture uploaded first as their own attachment): each field once
  (`GET /api/me` lists the `seeded` ones), never over what they set on the team and never again after they clear it
  there. Nothing else goes up. **A teammate's name and picture are visible to everyone in the team, like any team app.
  About you and everything else stay private.** Wherever the app shows a person (the Owner picker, a card's "Asking
  Ada", the @ list, a "Told Bob" chip, a Needs you line from them) it shows their picture, or their initial when they
  have none; the picture is served to the team's signed-in members only (below), never off the team.
- **Rules.** A team's Owner and Admins choose the AI engines and computers its bots may use, whether bots may add MCP servers
  of their own, and whether it opens on a phone or with a link (below, "Rules"). What they restrict shows as *Managed by Acme*.
- **Connected apps.** The team's connections (Composio, MCP sign-ins, an AI key an Admin saved) belong to the
  Team Cloud and serve every member's turn through the broker. An app or an MCP server can instead be *each
  person's own* (below), as a new one is unless an Admin chooses the whole team: then every member connects their own, and only their own chats use it. A person's
  connections from elsewhere have no way in: a share code, a moved MCP sign-in or a mailbox is refused with
  *"Personal connections never enter Acme. Ask an admin to connect it for Acme."* A login from a sign-in card is saved by
  an Admin only, for the whole team. A secret (an API key, a token) a person types into a bot's card in their own private
  chat is theirs: that bot uses it only in their own chats with it (and their routines there), never in another
  member's chat, a shared chat, a group chat or an MCP server, all of which get the card as if nothing were saved. They
  see and delete it in Settings → Vault, which shows a member their own secrets only; an Admin's Vault, exports and
  backups never list it, and leaving the team deletes it. A secret an Admin saves in Settings → Vault, or one typed into a
  card in a shared chat or a group chat, is the team's. One saved before this rule is the team's.
- **Claude sign-ins.** A Claude subscription sign-in (Free, Pro, Max, Team or Enterprise) is each person's own on a
  team, as Anthropic allows it for the subscriber's own use only: any User or Admin signs in with their own Claude account
  in Settings → AI (`/api/instances/<id>/own-auth/*`, while the team's rules allow Claude), it is kept in their own
  engine home, and only their own private chats and their routines there run on it. Another person's chat on the same
  bot is refused with *"Sign in with your own Claude account in Settings → AI, or ask an admin to connect a Claude API
  key"*, and a shared or group chat never runs on anyone's subscription. To share Claude with the team, an Admin connects
  a Claude API key (an endpoint or Bedrock works too), billed to that key. A Claude sign-in that was the team's before
  this rule becomes, once, the own sign-in of the Admin the admin activity log shows signed it in; with nothing showing
  who, it serves nobody and each person signs in with their own. The server's log says which happened.
- **1Password for the team.** An Admin connecting 1Password in Settings → Vault connects it for the whole team: the row
  says so, with the setup to use (*Use a dedicated vault and a read-only service account.*). Its secrets serve every
  team bot the vault (or item) is kept to, in shared, group and private chats alike, the same way a secret an Admin
  saved does: a bot asks `request_credential` by the item's name ("Stripe secret key", "Acme OAuth client_secret") or
  by its 1Password reference, `op://<vault>/<item>[/<section>]/<field>`, with vault and item by title or id (a bot that
  may use any 1Password secret is told a reference works as a label; references longer than a label's 80 characters
  don't resolve). The value
  is read from 1Password at that moment and handed over as a ref or a file, never as text, and masked in transcripts.
  A reference reaches only what a name does: a Login's username, password and one-time code never, an item two items'
  titles fit is refused, and one kept to other bots is not found. A member sees and changes none of it: their Vault
  shows only their own secrets and `onePassword: { connected: false }`, and every `/api/logins` route answers them 403.
- **Bitwarden for the team** ([bitwarden.md](bitwarden.md)). The same rules: an Admin connects a dedicated Bitwarden
  account (*Use a dedicated Bitwarden account that can only see one collection.*) for the whole team, its logins and
  secrets serve the team's bots in every chat, by name or by `bw://<item>/<field>` reference, and a member sees and
  changes none of it (`bitwarden: { connected: false }`).
- **Browsers.** Each private chat with a bot drives that person's own browser of the bot, each group chat the group
  chat's, and the bot's main chat the team's: separate Chrome profiles, saved sign-ins and live views, so a site one
  member signed in to in their chat never opens signed in for another member. The live view shows the browser of the
  conversation it is opened from, to whoever may read that conversation (a member's own browser to that member alone);
  with no conversation named (a phone) it is the person's own. Every Chrome runs in its own box (below).
- **Phones.** Settings → *Open on your phone* (and *Connect your phone* in the account menu) shows a code made for the
  person signed in. The phone app scans it as any `/pair#code=` link and gets that person's session: their address,
  their role, their chats, never another member's. The phone stays signed in while it is used: the Cloud's roster check
  (below, "Signed in without a desktop") asks the Admin about its person, as the desktop's re-pairing always did. Under the code,
  *Paired devices* lists the phones those codes opened as *device · member* (`GET /api/team/phones`): a member sees their
  own, the Super admin and Admins every member's. **Remove** (`DELETE /api/team/phones/<id>`, the same rule) signs that
  phone out at once and closes its open streams; the app windows the Admin signs in are not listed there.
- **Slack.** With the team's Slack connected on MausBot Cloud, a message to `@MausBot` in a channel, or a direct
  message, is its writer's own request here: the Admin hands it over with a session it opened for that member, so their
  level on the bot, their run and their right to stop it hold as in the app. A channel thread is a conversation shared
  with the team; a direct message is their private chat. It is never the relayed, information-only kind of line. See
  [team-slack.md](team-slack.md).
- **Asleep only when nobody needs it, kept across restarts.** On a plan that sleeps, a Team Cloud answers the Admin's
  sleep request as any home does ([Sleeping homes](cloud-pro.md#sleeping-homes-the-power-read-and-the-sleep-handshake)):
  not while any member used it in the last minutes, a turn or routine runs, or work one bot handed another is still
  moving (`handoff`). A member's app, phone or a webhook wakes it, and the Admin wakes it before a routine is due. Inbox
  lines and open cards live on its volume, so a person's answer after a sleep finds them. The chat any member has open
  while they use the app (`POST /api/presence/active` with its `threadId`) counts as in front of them, a User's as an
  Admin's: its engine and prompt cache stay warm a while. That is all it does; it never holds back anyone's
  notification. It keeps every member's
  session across a restart; a My Cloud revokes every session that is not its owner's at each boot.


- **In a browser, with nothing installed.** The join page's Open <team> (and a User's team home on MausBot Cloud) signs the
  browser in here as that person, at their role: the Admin's browser sign-in with their member claim, "Open Acme as
  <address>" and one Continue (`/pair#signin=`, BrowserSignInPage). The browser is the same app, at phone width too.
  When its session ends, the sign-in page offers "Open Acme with MausBot Cloud": the person's team page there, which their
  signed-in session told this browser (`/api/auth/session` `teamSignIn`, kept in the browser); never told before sign-in.
  With the team's rule turning remote access off, a User's browser sign-in is refused (`remote_access_off`) and their open
  browsers sign out with their phones (`closeMemberBrowsers`); an Owner's and an Admin's stay, since their admin pages
  open in a browser and the rule is theirs to change.
- **The first screen.** In the team layout it is the person's chat with their MausBot, with no welcome page
  ([The team layout](#the-team-layout)). In Advanced mode, or with the layout off, an invited person's first time in
  the team, a User's or an Admin's (TeamWelcome), shows a page: "Welcome to Acme", who invited them (the Admin's
  `member.invitedBy`, named from the people list), who else is in it with their pictures, the bots shared with them with one
  line each, the privacy sentence and one action. When a room thread is assigned to the new member, the action opens
  the most recently updated open assignment. Otherwise it starts a chat with the first bot they can chat with. Shown once per person, in the app or a browser: kept in
  `people/<person>/welcome.json` (`GET /api/me` `welcome: { invitedBy, welcomedAt, hints }`, `PUT /api/me/welcome {
  welcomed: true }`). Only the Owner, who set the team up, gets the Cloud's own welcome and its setup list (the session's
  `team.role`); its record (shown, done, hidden: `TEAM_PERSONAL_HINTS`) is each person's, kept in the same file (the Owner
  also keeps what the team's record said before). So are whether they saw the Teams What's new and when they last opened
  Announcements (`announcements-read-<ms>`, the newest kept), which every member saves with `PUT /api/me/welcome { hints }`. An empty team starts fresh: the Owner's own MausBot and the team's first
  bot don't count as bots already there. The finished list ("Acme is ready") shows once: it is recorded as done as it
  shows, names the first bot ("Say hi to Poppy", never a Chief of Staff) and offers Invite people, the team's People page
  on MausBot Cloud.
- **What a User isn't shown.** No sponsor card (the Owner and Admins, who choose the team's providers, still get them), no
  "Meet MausBot" card (an Admin gets it at a later launch than their welcome, without the line about a Chief of Staff's
  powers), no Rename on a bot they can't edit, and in Settings no AI, bots' computers, usage, import or domain: what only
  an admin can change is left out instead of shown with "Only an admin of this installation…". A refusal the server still
  sends them reads "Only the owner or an admin can do that.", with the server's words under Details. In the team
  layout the Apps page has their own apps under *Yours* and only the names of the team's. Elsewhere **Connect apps**
  opens their own apps only, "Yours to connect" (`GET /api/team/my-connections`; below, "Connections"), each with
  Connect, Reconnect or Disconnect.
- **New bot** asks for a name and who can use the bot before it is made. Off a team it is made at once with a
  suggested name.

### Signed in without a desktop

Every 5 minutes (give or take a minute) the Team Cloud asks the Admin about everyone with a team session used in the last
hour (`server/cloud-team-roster.ts`): `POST <Admin>/api/cloud/machines/team-member { v: 1, emails }`, at most 50, signed
with the bootstrap secret in its own context (`teamRosterSignature`). The answer is each address's role now, or null.

- **Someone removed, or whose role changed**, is signed out at that check, within about 6 minutes, even without the Admin's
  `member-left` (which ends their sessions at once). A role in the answer never upgrades a session: the old role's ends.
- **A session in use** ends no sooner than an hour after its last use while the Admin keeps finding its person in the team
  (`vouchMember`: a phone's `memberCheckedAt`, anyone else's `vouchedAt`), so a browser or a phone stays signed in with no
  desktop.
- **An unused session** still ends within the hour of its last use (at most an hour after it opened, if never used),
  however much the same person uses another device: only a session itself used within the hour is ever kept.
- No answer, a refusal or an older Admin (404) changes nothing, and a deleted team's Cloud is told nothing (404). A
  script's token and a move-in sign-in end as they were made to.

### Off a team

Everyone has an Inbox: on a personal Cloud and in the desktop app with no account, the same Inbox at the top of the sidebar
(a button beside Search and New in Simple's framed window, a row otherwise) opens the same panel. Each place keeps its own, where its bots live, and nothing syncs; the rail's "{name}: needs you"
says which place to open. There is one person, so nothing is routed and nobody's assistant answers. An approval or a
question is the open card itself, listed from where it was asked, so one answer settles it however many surfaces show it
and whatever was waiting before an upgrade is listed. `message_person` leaves out `to`: it posts one line in its
conversation and sends one notification, and a reply is an ordinary line there. A routine's report and a failure of work
nobody watches each get a line, in `place-inbox.json`. A guest's conversation left on a Cloud reaches its owner labelled
with who asked, and its news stays out of the owner's list. See [Verifying the Inbox](verification/inbox.md).

## Rules

The team's rules live on the Admin (openmaus-cloud `docs/team-cloud.md` "Rules"): one document, `{ schema: 1, limits }`, that
only restricts. `server/cloud-team-policy.ts` fetches it at boot, every 5 minutes and when the Admin's signed `POST
/api/cloud/team/policy-changed` nudges it, signed with the bootstrap secret (`POST /api/cloud/machines/team-policy`), and each
request reports the fingerprint in force here. A change applies without a restart. A turn already running keeps its engine
process and the servers it mounted when it began, and finishes with them. What it reaches for through this
machine is refused from that moment, mid-turn too: a connected-apps tool (the turn carries on without it) and the first claim on
a computer (the turn stops there, in the rule's words; a computer it already holds stays with it until it ends). Every turn that
starts after the change, a hand-off's included, gets the new rules, even in a chat whose engine process is still warm: that
process restarts without what is now blocked.

- **One enforcement.** The document is projected into the one policy object (`server/managed-policy.ts`) every refusal site
  and every "Managed by" screen already reads. Nothing restricted: no object at all, as on a team with no rules. Admins are not exempt.
- **What passes through it.** Every turn start, direct or in a group chat, whoever or whatever asked: a person, a routine, a
  webhook, another bot, a retry, a backup engine and every side job meet `policyModelRefusal`. Every computer claim meets
  `bindTurnComputer`, and a lent computer's request is refused too (nobody's Mac serves a team anyway). A turn's MCP servers
  all come through `mcpServersHost.mounted`, which drops what isn't allowed, whoever connected it; adding or signing in to one is
  refused. `allowedMcpServers: "team"` is the plain form: admins add servers as ever, a bot can't add one, a bot's own doesn't
  start and an engine's own user settings aren't read. Every connected-apps tool crosses `POST /api/internal/connectors/mcp`, which refuses a tool of an app that isn't
  allowed, and code that could reach any app; connecting one is refused.
- **Remote access** on a Team Cloud is what a member's own code opens: "Open on your phone" is refused, codes already made stop
  working and phones already open sign out. The Admin-signed pairing stays: it is how every member's app and the Admin reach
  this machine, so a rule never locks the team out.
- **Kept rules.** The last valid document stays in `team-policy.json` (0600, bound to this team, in no backup) and applies at
  boot before anything starts. It never lapses: an Admin that can't be reached leaves it in force. With `requireFreshPolicy`,
  new turns are refused in plain words once the Admin hasn't confirmed it for 15 minutes. A document this version can't read
  (a newer schema, a key it can't enforce) leaves the last good one in force and is reported; the Rules page says so. Only the
  Admin's own JSON answer, no rules or a 404 (an older Admin, or its switch off), lifts them.
- **Role tiers** (`limits.tiers`, sent only to a Cloud whose check-in lists `"tiers"` in `supports`):
  `{ list: [{ id, name, apps: "all" | [slug…], engines?: "all" | [driverKind…], models?: "all" | [model…] }], people:
  { email: tierId }, default?: tierId }`. A member the list names, or every other member when `default` is set, is held to
  their tier. Apps: they connect and use only its apps, through the team's connections and their own alike (a connection
  card, *Connect* on their own apps, whose list then shows only what the tier allows, and every connected-apps tool of
  their turns); code that could reach any app is refused. Models: a turn they send, one in their own chat and a routine
  they wrote last starts only on an allowed engine and model, else it is refused before it starts. A model entry allows
  that model and its versions (`claude-sonnet` allows `claude-sonnet-4-5`). Owners and admins are never in a tier, and a
  turn that acts for nobody (a webhook, a team routine) meets the team's own limits only. A member named for a tier the
  list doesn't define gets no app and no model. Known gaps: a group chat's turn and a turn that carries several people's
  words aren't held to a model tier at its start (apps are, call by call).
- **Constrain only.** A rule never runs anything on a member's computer and never asks anyone to approve anything. It is not a
  security boundary against the team's own admins: the Admin holds it, and an engine's own managed settings are separate.

## The role

`OMB_CLOUD_ROLE=team` with `OMB_CLOUD_TEAM_ID` (the Admin's id) and `OMB_CLOUD_TEAM_NAME` (1 to 80 characters), beside
the usual Cloud home contract (`OMB_CLOUD_MACHINE_ID`, `OMB_CLOUD_ADMIN_URL`, `OMB_CLOUD_BOOTSTRAP_SECRET`,
`OMB_PUBLIC_URL`). Everything else is a Cloud home: the signed routes (`/api/cloud/pairing`, `/api/cloud/health`,
`/api/cloud/power`, `/api/cloud/box`), the launcher, the box, the broker, `OMB_CLOUD_EXPORT_ONLY=1`.

What the role turns off: the personal settlement (`cloud-owner.ts`: no session is revoked at boot, no owner key, no
earlier-owner adoption), lending a Mac (nobody's Mac serves a team), the guest confinement of a My Cloud (a member's turn
runs at the bot's own level inside the box; only the work an outside event, a webhook, starts runs confined), and the "only the
owner" card rule (whoever started a conversation, or an Admin, answers its cards, as on a hosted workspace).

`OMB_CLOUD_TEAM_LANGUAGE` (optional, one of the app's locales: `de`, `pt-br`…) is the team's default language, set on
the Admin's Team admin → Settings. It is this server's language while its own settings set none (the app's words and the
language new bots start in); a value that isn't a locale is ignored, never refused.

## Work an outside event starts stays confined

The turn an outside event starts (a webhook, an app's event, an outside agent's hand-off, a meeting's follow-up) is confined, and so is the work that turn starts. The record is on the work, never on the conversation: the run, and the origin every hand-off it makes carries (`event` on the work's origin, `server/host/outside-lineage.ts`), so it holds at any level and after a restart.

- **What it starts stays confined.** A thread it hands work to, a one-way notice still queued when the run ends, a wait it sets and a routine it makes or changes all run confined. A routine it made runs without full access until someone opens it and saves it once, or asks for a change in their own line.
- **It reaches nothing else.** A confined turn can't open a thread, hand work to, post to or retry into a conversation or room that isn't confined already or holding work an outside event handed there, can't answer a question in a person's work or be folded into a turn running there, and can't change, start, pause, resume or delete a person's routine. A skill its words name stays plain text, and a page it shows keeps its frame. It hears why in plain words and finishes where it is. Of the server's own routes it reaches only those `server/host/outside-fence.ts` lists; anything else is refused, whether or not its engine pre-allows the tool.
- **What it writes for later turns waits on a card.** A room's bulletin and a bot's memory load into later turns as instructions, so an admin sees a card and nothing is saved until they say yes (`server/host/outside-writes.ts`). A memory log line and a preference are refused, and nothing such a conversation says reaches memory or the daily log on its own.
- **Its problems reach a person.** A confined run that fails or needs someone notifies a person; it starts no turn on a Chief at the Chief's own level. None of what it says lands in a person's inbox thread, by naming them or as a copy of its question or report: the person gets the notification and opens the conversation.
- **A person's own line there runs at their own level.** The conversation keeps no mark: once the event's turn ends, a person's line in that chat, the routines they make or change there and the work they hand on run as their own, though the event's words stay in the history. A `outside` flag an earlier version saved on a conversation is ignored.

On a Cloud only its owner has used, and on a desktop, nothing an outside event starts is confined: it runs at the owner's level, as their own scheduled routine would, and so does a routine an earlier version recorded as outside work's. A routine made in a Bot API key's conversation stays confined there.

## Team admin: the Admin's signed read

The Admin's Team admin pages (openmaus-cloud docs/team-cloud.md "Team admin") show a team's Super admin and Admins what
this server shares with every bot. It exists only on a Team Cloud.

- `GET /api/cloud/team/admin`, signed like `/api/cloud/health` → `{ v: 1, apps: { available, services: [{ slug, status,
  accounts: [{ id, alias, status }] }] }, mcp: [{ name, transport, host, enabled, signedIn, secrets }], keys: [{ id:
  "treg" | "voice", configured, included? }], ai: { keys: [{ id: "anthropic" | "openai" | "openrouter", configured }],
  engines: [{ id, name, authenticated, account: { email, organization, method } | null }] } }` (`cloud-team-admin.ts`).
  Names, states and the identities the providers report: never a key, a token, a header or environment value (`secrets`
  are their names), nor any part of an MCP address but its host.
- **How each connection is doing** (`server/host/connection-health-host.ts`, kept in `connection-health.json`). Each
  `mcp` entry and each `apps.services` entry may also carry, every field absent when unknown (times ISO 8601):
  `health` (`working` | `needs-sign-in` | `refused` | `unreachable`), `checkedAt` (when that was established),
  `lastError` (a fixed class while it isn't working: `sign-in`, `expired`, `refresh-rejected`, `account-inactive`,
  `refused`, `account-failed`, `cant-connect`, `timeout`, `not-found`, `bad-answer`; never what a server said),
  `lastUsedAt` (the last real tool call on it), `addedBy` (`{ email, name }`, `name` null when they set none) with
  `addedAt` (recorded from when this was built, so older connections have none), and `bots` (the names of the team bots
  that use it; each member's own MausBot is left out). An `mcp` entry adds `expiresAt` for a sign-in that expires and
  that nothing can refresh, and each app account adds `health`, its status word as one of the four (`ACTIVE` working,
  `FAILED` refused, `EXPIRED`, `INACTIVE` and an unfinished connection needs-sign-in).
  - **Real use decides it.** A tool call that works marks it working. One a server refuses with HTTP 401 on a sign-in
    gets the sign-in refreshed at once: refused for good, or nothing can refresh it, and the sign-in ends (the app shows
    it signed out, here and on a personal install or My Cloud, which take the same path); a key refused, or a 403, is
    `refused`. A refresh refused as a turn starts is `needs-sign-in`. Not reaching a server (refused connection, timeout,
    not found) is `unreachable` only once it happens twice in a row. An app call is read from its own error words only.
    An app whose accounts all say they are not active shows that, whatever the last call did.
  - **The background check.** A team server nothing used or checked for a day is tested once, as Test does it, at most
    one about every hour (jittered, the first a quarter hour after start). It never runs while the machine has agreed
    to sleep, starts no request to it, and a check the machine slept through is dropped. Apps aren't checked in the
    background: the read itself asks the connected-apps service for each account's status.
  - **Each person's own.** A connection each person connects has no `health` or `lastUsedAt` of its own; instead
    `people.states` is `{ apps: { <slug>: { <address>: state } }, mcp: { <name>: { <address>: state } } }`, with
    `state` `connected` | `needs-sign-in` | `not-connected`, for every member the Admin paired here and only for those
    connections: whether they connected what an admin asked everyone to connect, never when or how they used it, nor
    any other connection of theirs. A member who left is not listed.
- **The team's Vault** (`server/host/team-vault-report.ts`), additive: `vault: { secrets: [{ name, addedAt, usedBy }],
  providers: [{ kind: "1password" | "bitwarden", connected, label, lastError? }] }`. `secrets` are the team's saved secrets (an
  Admin's, or a shared or group chat's card), never a member's own; `usedBy` names the team bots that may use each (each
  member's own MausBot left out). `label` is the 1Password vaults the token reads, or Bitwarden's server host ("" while
  not connected); `lastError`
  a fixed class (`refused`, `rate-limited`, `cant-connect`, `unavailable`, `unreadable`). 1Password's own items and
  saved logins are not listed. Never a value, the token or a header. The Admin's Apps page shows it as *Keys &
  passwords*, read-only, with *Manage in the app* opening Settings → Vault here (`/?connect=vault`, an admin's only).
- Changes are never signed calls of their own. The Admin pairs as the admin making the change (the usual signed pairing
  with their `member` claim: an `owner` or `admin` gets the admin scope) and uses that session with the routes the app
  uses: `PATCH /api/config` for a key, `/api/mcp/servers` to add, test, sign in to and remove a server,
  `/api/connectors/:slug/authorize` and `DELETE /api/connectors/:slug/accounts/:id` for apps. Every check, side effect
  and record is the app's own, and each change is that member's. A User's session is refused there as anywhere.
- A Team Cloud always keeps its admin activity (`/api/admin-activity`), even with no User signed in: it is shared by
  definition. Beside what any shared workspace records, a team bot's name, title, description, instructions and colour
  changes are recorded too. The Admin's Team admin → Activity reads it with the same session, beside the team's own record there; Usage
  reads `/api/usage` (by person, bot and model) and `/api/usage/traces` (the runs) the same way. A member's private chat
  shows there as metadata only: its usage counts and cost by person and bot, an activity row's when, bot, tool and
  outcome; never its runs' titles or a decision's words. To anyone but its person a usage row from a private chat names
  no conversation (the export's `thread` is empty), a routine that lives in one is the one line *Private routine* (key
  `routine:private`, no name, no id) and a person's own MausBot is *Private bot* (`bot:private`); the amounts still count
  toward the person's and the team's totals (`server/host/private-records.ts`). What a person changes on their own
  MausBot is never recorded in admin activity.
- For a business sign-in (Claude or ChatGPT on this server), the Admin opens this server's own pages signed in as that
  admin (a browser sign-in with the member's claim) at `/?connect=ai` (or `apps`, `mcp`, `keys`, and `bots` for who
  can use each bot: the Team page's Bots in the team layout, Settings → Bot access otherwise, for an admin only).

## Connections: the team's or each person's

Every app (a Composio toolkit) and MCP server has a scope. `team` is one connection an Admin makes and every turn uses.
`person` is one connection per member, made by that member on their team page in MausBot Cloud (the Admin's Cloud page
calls the routes below as them).

- **A new connection is each person's own.** What the team already connected stays the team's. An app the catalog lists, whose scope
  nobody recorded and that the team's own installation holds no connection to, becomes `person` when a turn that acts
  for someone (an Owner, an Admin or a User) asks for its connection card: the bot gets the plain line below and they
  connect their own. It stays the team's when the turn acts for nobody, when the team's connected apps or the catalog can't be read,
  or when nobody can connect an app of their own here (`ownApps: "needs-key"`). An MCP server added from now on is
  `person` when its only credential is each person's: a sign-in app (`oauth`), one key header saved with no value
  (*Only for me*, on by default when an Admin adds a server with one key), or, for a server added with neither, once a
  test first finds that it wants a sign-in. A server that needs no credential, one that carries a key in the team's
  configuration, a command, and every server that was there before stay the team's. An Admin's choice with the route
  below always stands: what they chose for the whole team (`team` in `team-connection-scopes.json`) is never made
  `person` unasked. On the Apps page an Admin who adds an app is asked *Who signs in?*: *Each person* (the default) or
  *One account* (in Advanced mode or with the team layout off, *Just me* or *Everyone at Acme*). The answer is
  recorded with the route below. Any other Connect there (`POST /api/connectors/:slug/authorize`) follows the same
  rule as a card: an app the team holds or an Admin chose for the team connects for the team, and any other becomes
  `person` and connects as the Admin's own; when the team's connected apps can't be read it answers 503 rather than
  guess. For a `person` app, Settings reads, connects and disconnects the signed-in Admin's own connection, marked
  *Only you* (`own: true`, and `ownApps: true` on the answer where a connection can be theirs).

- **Who gets a member's own connection.** Only a turn that acts for them (server/host/acting-person.ts), read from the
  harness's records, and only in a chat that is theirs alone, where nobody else reads what their connection brings back.
  A turn acts for them when their own message started it, or when it is work handed on (delegated, assigned, consulted,
  or a thread a bot opened for it) by a turn that acted for them, recorded as it is handed on (`handed-people.json`, so a
  restart keeps it). A turn stops acting for anyone once another person's words join it after it began (a line of theirs,
  queued or sent into it, or their answer to one of its cards); a routine, a webhook and a bot's own work act for nobody.
  Each step that uses one says whose ("using Ada's Gmail").
- **Work they start where others read.** Their own line in a group chat or the bot's main chat never uses their own
  connections there; the bot is told to hand that part on. When they have connected anything of their own, the work their
  request hands on opens in the receiving bot's chat with them (a thread private to them, as their own chats are: no
  other member and no admin sees it), where their own connections work. What that chat hands back to the place they
  asked in is only where the result is ("Done. The result is in Clerk's chat with Ada."), never the result: a private chat
  never reaches a room or the team (server/host/room-access.ts).
- **Apps.** A member's own apps are their own installation on the connected-apps service (their own Composio user),
  registered the first time they press Connect. While the team has its own Composio project key they are instead the
  member's own Composio user in the team's project, and nothing of theirs goes to the service
  ([composio.md](composio.md), "Keeping traffic off the managed service"); who gets them is the same. Their turn gets a second bridge, `own_apps`, beside the team's
  `composio`; the relay checks every frame again: the team's bridge refuses a `person` app (and code that calls apps
  while the team's own installation still holds one), a member's bridge refuses a team app and anything outside their
  own turn. A connection card for a `person` app is never shown: the bot gets one plain line to say, *"Connect your
  Gmail here: <their page>"* (a User's team home; the Owner's and an Admin's own connections are on the team's Apps
  page); in work that acts for nobody, that the person can ask themselves, or an admin can connect it for the whole
  team on the team's Apps page. A card for a team app asked through a member's own bridge is never shown either: for
  the Owner or an Admin, the bot asks for it through the team's `composio` bridge, whose card connects it for everyone;
  a User is told who can connect it, by name (the team's Owner and Admins), never to "ask an admin" with no name. Either
  way the bot doesn't try it another way (the browser or another tool).
- **MCP servers.** Only a server reached by its address can be `person`. A `person` server's team credential is never
  attached to any turn; a turn that acts for a member gets the server with their own key (in the header the Admin's key
  used, else `Authorization: Bearer`) or their own sign-in; one not mounted is named to the bot with why and the fix. Both are pinned to the server's address: re-pointed, they aren't sent.
  Removing the server forgets every member's key and sign-in for it.
- **Storage.** `team-connection-scopes.json` (which are `person`, and under `team` the ones an Admin chose for the whole team; no secret, carried by backups) and `people-connections/` (0700; each
  member's installation token, keys and sign-ins, 0600; with the team's own key, `project-apps.json`: each member's
  Composio user and Session ids and a short hash of the key, never the key), which no backup carries and no bot box binds. Nothing a route
  answers carries a key, a token or more of an address than its host.

| Route | Who | |
|---|---|---|
| `PUT /api/team/connection-scopes { kind: "app" \| "mcp", id, scope: "team" \| "person" }` | admin | `{ scopes: { apps, mcp } }`; recorded in admin activity |
| `GET /api/team/my-connections` | the member | `{ team, link, email, apps: [{ slug, name, connected, accounts, reconnect? }], mcp: [{ name, host, connected, how, offers }], ownApps? }`; `reconnect: true` on an app they connected before the team changed its Composio key, to connect again; `ownApps: "needs-key"` when the connected-apps service is off and the team has no key |
| `POST /api/team/my-connections/apps/:slug/connect` | the member | `{ url }`, the app's own sign-in (a new tab); 409 `own_apps_need_key` when an admin must add the team's key first |
| `DELETE /api/team/my-connections/apps/:slug` | the member | |
| `POST /api/team/my-connections/mcp/:name/sign-in` | the member | `{ auth }`; it comes back to this server's `/mcp-oauth/callback` |
| `PUT /api/team/my-connections/mcp/:name/key { value, url? }` | the member | write-only; with `url`, returns 409 if the server URL changed |
| `DELETE /api/team/my-connections/mcp/:name` | the member | |

The signed read (`GET /api/cloud/team/admin`) adds `scopes: { apps, mcp }` and `people: { apps: { <slug>: [address] },
mcp: { <name>: [address] } }`: who has connected each, never with what.

## The team's own network

A Team Cloud's bots reach sites inside the team's own network that are not on the internet (an asset manager, a
ticketing system) through a **network connector**: a small program the team's IT runs on any machine inside that
network. It dials out to the Cloud, so nothing in the network is opened to the internet (server/network-connectors.ts,
scripts/network-connector.mjs).

- **Adding one.** The team's owner or an admin names it and lists its sites, in Settings → Devices → *Office network*
  (`POST /api/network-connectors`
  `{ name, sites: ["snipeit.corp:443", "*.help.corp:443", "10.1.2.0/24:443"] }`). The answer carries a one-time code
  (30 minutes, used once) and the command: download `<cloud>/network-connector.mjs`, then
  `node network-connector.mjs --cloud <cloud> --code <code>`. It needs Node 22 or newer and nothing else, talks to the
  Cloud over https only, and saves
  `network-connector.json` beside itself and runs from it after that. Run it as a service to keep it up.
- **Two lists, both must agree.** The Cloud sends a connection down a connector only for a site the admin listed, and
  never on the connector's word. The connector connects only what its own `allow` list (in its json, the admin's list
  at first) still names, so the team's IT can narrow it on their side at any time.
- **What reaches it.** HTTP and HTTPS from a bot's shell (curl, scripts, any client that honours `HTTP_PROXY`), through
  the box's network gate, which never looks a listed name up on the Cloud. Every bot of the team reaches every listed
  site. Not yet: other protocols (LDAP, Kerberos, WinRM, SMB), the bots' browser, and MCP servers the Cloud connects to.
- **Away is refused.** A listed site goes only through its connector, enrolled or not: while it is offline or not yet
  enrolled the site answers 503 naming it, and it is never sent out to the internet instead. A bot is told which sites
  it reaches (not whether each connector is online, so its instructions stay the same as links come and go).
- **Removing one** (`DELETE /api/network-connectors/<id>`) ends its link and the program stops; `POST …/<id>/code`
  gives a new code for a new machine and ends the old secret. Only hashes of codes and secrets are kept, in
  `network-connectors.json` (0600).
- **Sleep.** Team and Business Clouds are always on. On one an operator set to sleep, the link never counts as someone
  using the Cloud; while it is asleep the program waits a few minutes between tries, and each try may wake it.

## The pairing claim (contract v1)

The Admin signs the usual pairing body with two more fields:

```json
{ "label": "OpenMausBot app (Team Cloud)", "ttlSeconds": 300,
  "team": { "id": "<team id>", "name": "Acme" },
  "member": { "email": "mira@example.com", "role": "owner" | "admin" | "member" } }
```

| Claim | What the machine does |
|---|---|
| `member.role` `owner` or `admin` | scopes `admin` + `client` |
| `member.role` `member` | scope `client` |
| `member.email` | the session's address; the person's key (`personKey`) is its hash, the same on every device |
| `team.id` (optional) | must be this machine's team: `team_mismatch` otherwise |
| no `member` | `member_required` (400); a bad address or role `invalid_member` |
| a bad signature | `invalid_signature` (401), and it counts toward the pairing lockout |
| any `team` or `member` claim on a My Cloud | `not_a_team` (400): a My Cloud is one person's |

The session carries `teamRole` and `membershipAuthority: "team"`: the sign-in list never revalidates or revokes it, and
`/api/auth/session` answers `team: { id, name, role }`.

**Membership lives on the Admin.** The machine checks membership at each pairing, which the Admin signs only for a current
member, and through its roster check ("Signed in without a desktop"). A team session therefore ends within the hour of the
Admin's last word about its member and within the hour of its own last use (`TEAM_SESSION_MAX_MS`); a removed member's next
pairing is refused by the Admin (404).
A session is also kept only across a clean restart.

`member.invitedBy` (optional): who invited this member, by address. Kept for their welcome the first time it is said;
a member's own request never sets it.

**When someone leaves.** The Admin tells the machine when a member is removed or leaves: `POST
/api/cloud/team/member-left` with `{ "email": "<address>" }`, signed with its body like the sleep request (400
`invalid_member` for a bad address; only on a Team Cloud). The machine then deletes what was that person's alone and
answers `{ ok, chats, layers, sessions, files, browsers, bots, routines, routinesHandedOver, botsHandedBack }`: every
session and phone of theirs and any open code of theirs end at once; their own MausBot is deleted as the app deletes a
bot, with its chats and notes (`bots`, its chats counted in `chats`), and should they join again they get a new one;
their private chats with every bot are deleted as the app deletes a conversation (messages, notifications, follow-ups,
a running turn stopped first), with the routines that live in them (`routines`, below "Routines"), the uploaded files
only those chats and routines used and every file they uploaded that nothing uses (a file they took off a message before
sending goes at once: `DELETE /api/attachments/<name>`, its uploader only, while nothing uses it); their memory
layers (`workspaces/<bot>--member-<person>`, their journal and search index); their "About you" and profile
(`people/<person>/`); their own connections, keys and MCP sign-ins; and their own browser of every bot and shared
profile. Nothing of it is handed to an admin. Each conversation keeps its starter in `thread-starters.json` (a hash), so a
record that still names it (a usage trace, an activity row) stays theirs and no admin reads it there. An export of their
own chats before they go is not built.

A conversation shared between them and one other person is handed to the other first, and the request can be sent again
after any failure: a share ends only once its conversation is saved as the other person's. When
`conversation-shares.json` can't be read, every such request answers 500 and deletes no conversation, bot or file of
theirs. Their sessions and the Bot API keys they made have ended by then, the webhooks they made are off, they are off
every bot's sharing and ownership, what they wrote for a shared place is handed over (below), and the routines in their
private chats are paused. So are those in a chat they shared with one teammate, and they have to be turned on again
afterwards. The file is kept, as `conversation-shares.json.unreadable` once something new is shared, and one that breaks
after it as `conversation-shares.json.unreadable-<id>`. Stop the server, repair or restore each of these files under the
name it then has, and start it again: what was shared since is kept, and the next request finishes once none is left. Do
this before anyone goes back to an older version: up to 0.1.220 the kept copies are ignored, and a leave can delete a
conversation that is still shared.

When the disk can't be written either, three of these are not final until a further request saves them: a key and a
webhook are refused at once but work again after a restart, and a routine stays on (the log names it). Once the disk can
be written again, check that a request has answered `ok`: only then have the keys and the webhooks ended for good. While
`webhooks.json` or `routines.json` can't be read, which webhooks or routines are theirs isn't known, so every request
answers 500 until that file is repaired or restored and the server started again. A routine they wrote for a shared place,
on a bot that was shared with them by name, is then off and has to be turned on again.

What they did for the team stays, without them. A routine they wrote for a shared place (a bot, a group chat) keeps
running as nobody's (`routinesHandedOver`): its asks go to the Admins, and it changes no bot's setup, until somebody who
may edit it saves it as theirs. It never becomes another person's by itself, as its words would then run with what that
person may do. One that reported into a chat of theirs gets a chat of its own. Each is one admin
activity row, *Handed a routine over*, naming the routine. One they wrote in a conversation
shared with one person is switched off before that conversation becomes the other's, and stays off until somebody who
may change it turns it on. A webhook they made is nobody's too, but switched off, as they still know its address:
whoever may edit it turns it on again. Each that was on is one row, *Changed a webhook*. They come off every bot's sharing
(`access.people` and `visibility`, an `@domain` entry kept) and ownership: a bot they owned, by
`reportsTo` or as its creator, is nobody's and falls to the Admins (`botsHandedBack`); a Chief that would then be its
department's second gives up its crown. So joining again restores nothing: they start as a new member. One more row,
*Left the team*, names who left and when, with `botsHandedBack` and `routinesHandedOver` and nothing of what was
theirs alone.

**When the record of who opened a conversation is lost.** `thread-starters.json` says who opened each conversation, and
one without an entry is the team's. When the file cannot be read, holds the 50,000 entries at which an older version began
to drop them, or is missing where members already had their own MausBots and somebody had opened a conversation, the next
start decides each bot conversation without an entry (`server/host/conversation-owners.ts`)
from what else is saved: its share, whose inbox or own MausBot it is, a webhook's or the Bot API's run, or the one person
who began it and wrote every person's line in it. What nothing proves is closed: nobody reads it, Admins included, and
it is not deleted. Routines living in a closed conversation are switched off; one that only reported into it gets a new
results chat. Webhooks and app events stay on and get new chats for their results and posts. A run that would have gone on
in a closed conversation (`sameConversation`) starts a new one. The file's first entry, `owners-complete`, says this was
done.
Admin activity counts it, never naming a conversation:

- `owners.close` (some were closed) or `owners.recover` (none was): how many were closed, given to the team or to a
  single person (`givenToOnePerson`: the others no longer see these, a bot's first conversation included when only one
  person had written in it), and the routines paused or given a new results chat.
- `owners.waiting`: a file this needs (`unreadable`) cannot be read. What has no entry is closed for now if the record was
  lost, its routines start nothing but stay on, and a leave answers 500, since the person's own
  conversations can't be told from others', until a start has decided. Their sessions and Bot API keys end at the
  first request (a key that could not be ended then is tried again only once the leave succeeds), but their direct
  messages and their place on the team list stay until that leave finishes.
  Webhooks go on, in new chats as above.
  The Admin server keeps sending that leave by itself. To end the wait, repair or restore the file the row names, under
  its own name (`bots` is `bots.json`; for the shares, the `.unreadable` copy once there is one), and restart the server: that start decides, and the next leave request finishes.
  Who opens a conversation during the wait, and which chats webhooks then got for the whole team, is kept in
  `thread-starters.json.waiting`, readable by the server only. The start that decides takes it in and then removes it.
  Leave it in place, whatever file you put back: without it the conversations people opened are open to the whole team.
  If it can't be read, that start decides as if the record itself were lost.
  Never put an older copy of `thread-starters.json` back under its own name: what was opened after the copy was made
  would be open to the whole team. Put it beside the file as `thread-starters.restore.json` (below).
- `owners.restore`: how many a restore gave back, and how many are still closed; `owners.restore-unreadable`: its file
  could not be read.

A file that can be read and holds fewer entries is taken as it is: a conversation can lack an entry because nobody opened
it, like the fresh one a bot gets when its last is deleted, so none is closed on suspicion. Not noticed, therefore:

- a file that was damaged and written over by an older version. Every version before the one that
  added `owners.waiting` does that at a start without a word in the log.
  So do not go back to an older version while `owners.waiting` stands: it writes over the file and opens what was closed.
- a removed file, when no private conversation on the whole Cloud has an older conversation of the same bot beside it, for
  example because the bot's first conversation was deleted, and none is shared. Nothing tells the server then that the
  file is gone.

What lost its entry that way is open to the whole team, private conversations included, and a restore file does not help:
it changes closed conversations only. To make them private again, stop the server, add the entries of a
`thread-starters.json` from an older copy of the disk to the current one, leaving every entry it has as it is, and start
the server again.

To give closed conversations back, put a `thread-starters.json` from an older copy of the disk beside the current one as
`thread-starters.restore.json` and restart. It changes closed conversations only: an owner recorded since then stays, and
one of someone who has left stays closed. A copy with `owners-complete` also gives the team back what was open to all when
the copy was made: a conversation it doesn't list that is older than the newest one it lists (of those that still exist).
A newer one it doesn't list stays closed, and so does, whatever its age, one restored from a backup or any of a bot that
was moved in; those don't count as the newest one either. A copy without `owners-complete` gives back only what it
lists. A used file is renamed
(`thread-starters.restored-<time>.json`; `fileKept` in the activity says it could not be), and one that cannot be read
changes nothing. A routine that was switched off has to be turned on again. When someone leaves, *Left the team*
counts what is still closed (`closedConversations`), as some of it may be theirs.

**A member's own code (their phone).** `POST /api/team/phone-pairing` (any team session, Member included) makes a pairing
code carrying the caller's `member` claim (address, role, the role's scopes) and the time the Admin last vouched for
them; on a Team Cloud `POST /api/auth/pairing` does the same for an admin session, so no team session makes a bare
code. The session it opens is a team session that ends within the hour of that check, not of the scan; each later
Admin-signed pairing of the same member in the same role moves it (`SessionRegistry.memberChecked`). An Admin-signed
pairing at another role ends every session, phone and open code of that member at the old role at once
(`SessionRegistry.revokeMember` with the new role kept): the Admin signs one as soon as the Owner changes a role, so a
demoted Admin loses admin scope then, not within the hour.

## The audience rule

Everything stored on a Team Cloud carries an audience (`server/audience.ts`):

| Audience | Who | What carries it |
|---|---|---|
| `team` | everyone who sees the bot | a bot's main chat, its own folder (`workspaces/<bot>`: MEMORY.md, memory/, skills), team files, routines nobody opened |
| `room:<id>` | whoever sees the room | the room's threads, `workspaces/<bot>--room-<id>` |
| `member:<person>` | that person only (never an Admin) | the conversations they opened (`thread-starters.json`), `workspaces/<bot>--member-<person>`, their uploads, `people/<person>/about.json`, the routines that live in their private chats (below, "Routines") |

**A turn reads only inputs whose audience includes everyone who will see its answer, and writes only into its own
audience.** `mayRead(input, turn)` is true for the team's things and for the turn's own audience, nothing else.

| Turn | Reads | Writes into |
|---|---|---|
| Mira's private chat with Scout | Scout's setup, the team's notes, Mira's layer, Mira's About you, Mira's conversations with Scout | Mira's layer (memory_update, the memory file, the turn's log line, captured facts; About-you facts to Mira's About you) |
| A room with Mira and Ben | Scout's setup, the team's notes, the room's layer and threads | the room's layer |
| Scout's main chat | the team's notes, the team's conversations | the team's notes |

Where it is applied: visibility (`VisibleSet.thread` with each conversation's audience, for a member and an admin alike:
an admin session is a viewer with a person, `{ kind: "all", email }`, that sees every bot and room but only its own
private chats; `server/host/visibility-host.ts`). Every request names its conversations through one gate: the path
(`/api/threads/<id>`, a bot's or room's `/tasks/<id>`), `?threadId=`, and any `threadId`, `…ThreadId` or `threadIds` in
its JSON body (`server/host/team-private.ts`): another person's chat answers 404 *no such conversation*, as one that
does not exist, and so does a route that would fall back to the bot's selected conversation when that one is someone
else's. A bot sent to anyone carries only the conversations they may read; when its selected conversation is someone
else's, the main chat is named instead, without the other's messages, and its unread mark counts only what they see.
Search, SSE (live and replayed), attachments, notifications, usage traces, routine runs, the activity and decision rows
(kept as when, bot, tool and outcome, without their words), a bot's activity, synced folders and a team backup go
through the same check, a deleted private chat included. Incidents from a private chat go to its person,
never into a Chief's thread; work handed on from a private chat runs in a thread of that same person's, and nothing
from a private chat is handed into a room or posted in one; a conversation a bot opens from a shared chat is the
team's, never the last speaker's; `retry_thread`, `close_thread` and `session_search` reading a message reach only what the turn may read;
and team memory is never published from a private chat. Then the memory system prompt
(the turn's layer, plus the team's notes read-only), recall (`buildRecall.memoryIds`: the layer and the team's), recent
work, `session_search` (memory of the layer and the team's; conversations the turn may read), memory writes
(`/api/internal/memory`, `/memory/log`, the turn-outcome line, capture), "About the user", and the bot box, which puts the
turn's layer folder back read-write for that conversation's boxes only (`botBox.lend`). Member layers are sibling
folders of the bot's own, never inside it, so no other turn of that bot can read them.

**In the bot box.** The box is where the rule holds against a bot with a shell (`server/host/team-box-scope.ts`, which
the Team Cloud host registers with the box; `BoxAudience` in `server/bot-box/plan.ts`). It learns each spawn's
conversation from its working folder or, for one that runs elsewhere (a room's turn), from the conversation its engine
home runs in, and:

- **A turn that is not the team's** (a member's private chat, a conversation shared with one person, a room) has the
  bot's own folder (`workspaces/<bot>`: the team's MEMORY.md, `memory/`, `skills/`) **read-only**, bound after every
  read-write line so nothing the turn is lent makes it writable. Its own layer stays read-write (`botBox.lend`), and so
  does its conversation folder. A write to the team's folder fails with *Read-only file system*; the turn goes on, and
  its system prompt says so beforehand (*"Your shared folder (…) holds Acme's notes and skills: in this conversation they
  are read-only…"*, `sharedNotesPrompt`). A room's turn works in the bot's own folder unless the room has a folder of
  its own: there it can still make files, and only MEMORY.md, `memory/` and `skills/` are read-only.
- **The team's chat** (the bot's main chat, a conversation nobody or a routine opened) writes the bot's own folder as
  before.
- **A process the bot's conversations share** (OpenCode's, `botThreads`) has only the conversation folders, and their
  uploads, whose audience its own may read: its own audience's read-write, the team's read-only, another person's or
  room's not at all. A conversation made after the process started is in no running box, so it gets a process of its
  own (the shared-process key carries the set, `sharedBoxScope`).
- What the server writes for a turn is not the box's: **Save to team memory** (below) and `skill_manage` go through the
  server and keep their own rules.

The same request to one bot from two requesters is answered once only where the same people see both conversations
(`shareAnswer`, see `docs/runtime-contract.md`): two bots working for Mira get one answer, while Mira's private work
never gets the answer Ben's got, so each of them is answered on its own.

### Engine homes

The engines keep each conversation's transcript and session files in their HOME (`~/.claude/projects`,
`~/.codex/sessions`, prompt history, file snapshots). On a Team Cloud each audience has its own engine home,
`engine-homes/<key>` in the data folder, keyed like its browser: `team`, `room-<hash>` or `member-<hash>` (16 hex
characters of the room id's or person key's SHA-256). Every engine a turn starts runs with HOME set to its
conversation's home (`server/engine-homes`): the drivers' spawns know their conversation (each adapter's `sendTurn` and
keep-warm ping run inside it), and an engine folder the environment names (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
the XDG folders, a ChatGPT plan's or a hosted model's folder) moves into that home too. Engines that share
one process between conversations (OpenCode) never share it across audiences.

In the bot box the turn's engine home is bound read-write **in place of** the server's HOME, after the data folder is
emptied: a shell in that turn finds its own audience's transcripts, and neither the server's HOME nor another audience's
home exists for it, by any path. Only the engines' sign-ins are the team's: each sign-in file (Claude's
`.credentials.json`, Codex's `auth.json` and `config.toml`, and the other engines' named in
`engine-homes/layout.ts`; Grok Build's key is not among them, as it stays in the server's data folder) is kept in the home as a copy of the server's, and inside a box the server's own file is bound
over that copy read-write, so a token an engine refreshes there lands in the team's file (Claude Code 2.1.294 renames a
temp file over its credentials and, refused on a bind, writes in place; Codex writes in place). Outside a box an
engine writes its copy, and the next spawn in any audience takes the newest settled copy back for the team. Signing in
or out from the app still happens in the server's HOME and reaches every audience's next turn. Session resume works
within an audience: its home is the same at each turn. A member who leaves takes their engine home with them.

**Deleting.** A deleted conversation takes its Claude Code and Codex session files with it, from every audience's home
(`server/host/delete-leftovers.ts`): the session it resumes and every session its event log says it started, unless a
conversation that stays still resumes the same one. The files uploaded to it go too when no other conversation, picture
or routine names them, and so does its box uploads folder. A deleted bot also takes its checkpoints
(`checkpoints/<bot>`), its memory journal and the room and member memory layers kept beside its own folder. Nothing is reached through a link, and a cleanup that fails is logged
(`delete leftovers: … stayed behind`) and never fails the delete. Still left: sessions kept by the other engines
(OpenCode, Gemini and the rest of the ACP family, Muse), which only the engine itself can remove; the bot's
per-folder checkpoints, which its conversations share, until the bot is deleted; and anything on a computer other than
this server. Kept on purpose: a conversation's own folder (`task-workspaces/<bot>/<thread>`) holds the files the bot
made for the person, and stays when the conversation or the bot is deleted.

**The move.** The first turn after a Team Cloud starts with engine homes moves what the engines kept in the server's
HOME. A Claude Code project's session (`projects/<folder>/<session>.jsonl` and its session folder, `file-history`,
`session-env`, `todos`, `debug`) or a Codex rollout (`sessions/…/rollout-…-<id>.jsonl`, `archived_sessions`) goes to
the home of the conversation whose saved resume session id it is, or, for Claude, the conversation that alone runs in
that project's folder. What matches no conversation (a group chat's session, which the server keeps only in memory,
one of a deleted conversation, the prompt history, shell snapshots, Codex's logs) goes to the **held folder**,
`engine-homes/.held/<time>`: no route serves it, no box binds it, no backup carries it (the workspace backup leaves out
all of `engine-homes`), and it is deleted 30 days later. `engine-homes/.migrated` marks the move done.

Browsers follow the same rule (`server/browser/audience.ts`). A non-team audience adds a fixed suffix to the browser's
name, `--member-<hash>` or `--room-<hash>` (16 hex characters of the person key's or the room id's SHA-256: agent-browser
refuses a socket path over 103 bytes), to the agent-browser session, its saved state, its profile folder, the new
engine's profile key (`bot:<bot>--member-…`, `shared:<profile>--member-…`) and a temporary browser. Which suffixes exist
is kept in `browser/audiences.json`, so deleting a bot or a shared profile erases every audience's browser, after a
restart too. The live view takes `?threadId=` (the desktop's panel sends it on a team), and so do the signed-in sites
routes.

**Each Chrome in a box.** On a Team Cloud with the bot box on, the Chrome launcher agent-browser runs starts every
Chrome inside bubblewrap (`net: "shared"`, as the browser's own gate filters its traffic): the system read-only, private
`/tmp` (its HOME), the seccomp filter, and of the disk only the profile it was started on (`--user-data-dir`). A file a
turn uploads is linked into that profile's `omb-uploads/` first. The agent-browser daemon itself stays outside: it
holds the session's saved-state key and talks to the server's runtime by its own socket and pid files.

On a My Cloud and on a desktop there is one person: every audience is the team's, every layer is the bot's own folder,
every browser keeps its old name and Chrome its old launcher, every engine keeps the server's HOME, and nothing here
changes what those do.

## Team files

One shared folder per Team Cloud, `team-files/` in its data folder, for everyone on the team and every bot (details in
[team-files.md](team-files.md); `server/host/team-files.ts`, `server/host/team-files-host.ts`,
`server/routes/team-files.ts`). Its audience is `team`: every turn reads it, from a private chat too. People use it from
**Team files** in the Tools menu, or in the menu under their name in the team layout: upload (100 MB a file, 5 GB in
all), folders, download, rename, delete (an admin anything, a member what they uploaded) and a preview of text and
pictures.

- **In the bot box** it is at `/team-files` in every turn's box (`BoxAudience.teamFiles`), read-only, and each turn's
  prompt says where and whether it may write. A bot an admin marked **Can edit team files** (`teamFilesEdit`, a bot
  setting only an admin changes) has it read-write in every chat, members' private chats included: a record written
  from Mira's private chat with Payroll lands in the team's folder, and its line says *"Changed by Mira with Payroll"*.
  This is the one place a private chat writes into the team's audience, by an admin's choice; the conversation itself
  never goes there. The audience rule otherwise holds: the bot's own folder stays read-only in that chat (above).
- **The template library** (`templates/`, `server/team-templates.ts`) is one folder of it: everyone reads it, only an
  admin changes it from the page, and it is read-only in every box. It counts toward the 5 GB. A template a bot makes of
  itself or its department carries only bots that everyone the turn works for sees, and only routines of shared places,
  never one that is somebody's alone. Publishing one to the public library is for the Owner and Admins, also when a bot
  is asked to do it.
- **Who changed what** is kept in `team-files-activity.json`: the page's changes as they happen, a bot's after each turn
  that could write (the folder's sizes and times compared before and after), with the person the turn worked for (whoever
  asked, else the person whose private chat it is).
- **Backups and exports** carry `team-files/` and its activity, as the team's; a link a bot left in the folder is skipped,
  never followed. **A member who leaves** takes nothing of it: what they uploaded or had a bot write stays the team's.
- **Off a Team Cloud** there is no folder, no menu entry, no prompt line, and the routes answer 404.

## Routines

A routine lives where it was made or where it reports (`server/routine-home.ts`). One for a member's own MausBot, or that
names someone's private chat (the chat a bot made it in, `sourceThreadId`, or the one it reports into,
`resultsThreadId`), is that person's alone, as the chat is: no other member and no Admin, the Super admin included, sees
it or learns of it, in `GET /api/routines`, the `routine` and `routine.run` frames, a bot's overview, the Today counts, a
team export or backup, the Owner's whole-machine export, or a bot's `trigger_info` and `trigger` tools in any other
conversation; naming it by id (to change, run or delete it) answers 404 *no such routine*, and a file only such a
routine carries is refused as one that does not exist. Every other routine is its place's (the bot's shared chat, or a
group chat): whoever sees that place sees it, without the id of a conversation they may not read.

**Its results follow where it lives** (`server/host/team-routines.ts`). A private routine's runs open their
conversations as its person and report into a chat of theirs. A routine of a shared place opens its runs as the team,
whoever made it or runs it (the schedule, its writer or an Admin), and reports into the shared chat or into a results
chat of its own that everyone who reads the place reads; its asks go to the bot's owner, or the Admins. The
routine form of Advanced mode offers two places on a team: **Just me** (`resultsThreadId: "just-me"`, the person's own
private chat with the bot, or a new one named for the routine) and **Shared chat** (the bot's main chat); anyone who can
chat with the bot may choose either, and an older app's "The bot's main thread" (`null`) is the shared place's own
results chat. A new routine is never shared unless its writer chose that: the form presets the audience of the place it
was opened from (Shared chat only while that bot's shared chat is on screen; Just me in a private chat and anywhere
else), always shows who will see the routine and what it reports in the words of the label by the message box (*"Private
· only you"*, *"Shared · everyone in Acme can see"*), and a request that names no place (`resultsThreadId` left out)
makes the routine its writer's alone, as Just me does; when no private chat can be opened for it the request is refused.
A routine that reports into a chat whose audience is not its own, such as one made before this for the shared chat whose
results chat was opened privately for its writer, gets a results chat of its own place at its next run; the old chat
stays where it is, unchanged. The chat a routine opened for its own results does not make it anyone's until they write
in it. The routine picker lists only the bots the person can chat with and never a teammate's own MausBot, which takes
no routine from anyone else (404 *no such bot*).

A bot asked to say when something happens goes on in the same conversation when that is one person's alone, or shared with
one teammate. Asked anywhere else, it answers in a conversation of its own, which everyone the bot is shared with can
read (`server/wait-host.ts`).

## The shared chat's name

A team bot's main chat is called *"Shared chat"* on every person's copy (`WireTask.sharedChat`), whatever its stored title,
so nobody takes it for one of their own, and it can't be renamed. A member's own MausBot has none.

## The team layout

In Simple mode a team opens in one plain layout: a list, one chat, and one control beside the chat's name. An Owner or
Admin can turn it off for everyone in Settings → Features → *Simple team layout* (`features.teamLayout`), and anyone
can leave it for themselves with Settings → General → *Advanced mode*, which is kept in that browser. Somebody working
alone never gets this layout. Both layouts show the same bots, chats and rules, so switching loses nothing. [Just me and
Team](#just-me-and-team) is the earlier layout.

- **The list** has no headings: your own MausBot, then the bots, people and group chats you talk to, newest first,
  then *Everyone*, the team's own group chat, until somebody writes in it, and the bots you haven't talked to, a few of
  them with the rest under *N more*. Only something said moves a row. A blue dot means something new. *Search* and **＋**
  (*New bot*, *New group chat*) are at the top. Your name, which opens the account menu, and *Apps* are at the bottom.
- **Bots on your own computer** are not in the team's list: that computer is a place of its own. In the desktop app,
  *Switch place* in the menu under your name goes there and back.
- **A bot opens your own conversation with it**, private to you, Admins included ([The audience
  rule](#the-audience-rule)). While one that a colleague shared with you by name, or that you shared, has news, the row
  says its name and opens it. Someone who can only view the bot reads its shared chat instead, with *Ask to use
  it* where the composer would be.
- **The bot's name at the top is a menu**: up to five of your conversations with it, the three newest that others
  shared, its *Shared chat*, *New conversation*, *Share conversation* and *Bot settings* (*About* and the bot's name for
  someone who can't edit it). The rest are under *Conversations* in the bot's settings. Right-click one of your
  conversations, or press and hold it, to rename or delete it. A blue dot on the name means something new in another
  conversation that is yours, was shared with you by name, or is the shared chat.
- **Share** is beside the name for people who can edit the bot. When nobody else was given the bot, your own
  conversation with it says *Private* there, with a lock. Both open the Share sheet: add people or departments, or
  choose what *Everyone* gets, as *Can use* or *Can edit*. Each change is saved at once. People who asked you to use the
  bot are at the top. Your own MausBot says *Private* and can't be shared. See [Who can use a bot](#who-can-use-a-bot).
- **New bot** asks for a face, a name and *How will you use it?* A *Personal assistant* is not shared with anyone;
  Admins can still manage it. A *Teammate* can be used by everyone on the team. The bot then asks you, in the chat, what
  it should do. Your first message that says so gives it a title, a description and instructions, with *Undo*
  (`server/setup-mode.ts`).
- **Bot settings** open at the right: the name, *Instructions*, *Memory*, *Model*, *Automations*, *Files*,
  *Conversations* and *More*, and for Admins *Apps*, *Computer* and *Approvals*. Someone who can use the bot but not
  edit it finds what it remembers about them, the model, files and conversations. *Apps* is one list with a switch for
  each app, and a button to connect one. *Approvals* is *Asks first* or *Never asks*. Notifications are under *More*,
  where an Admin also pauses, archives or deletes the bot. Deleting, like signing out, asks once. While it is paused its
  row says *Paused*, and a line stands where the composer was, with *Resume* for an Admin ([pausing-bots.md](pausing-bots.md)).
- **People and group chats.** Find a colleague with *Search* to write to them; only the two of you can read it in the
  app. In a group chat a bot answers when it is called with @, unless an Admin or whoever made the group changes *Who
  answers*; an *Everyone* made before the layout was on keeps the setting it had. Each message
  written in the box at the bottom (*New post*) is a post of its own, drawn as a card: who wrote it, its title once a
  person or an AI has named it, its words, the last reply, how many there are, and the bot working on it now. Press the
  card and the post opens beside the feed, or fills the screen on narrow displays. A bot that can't answer, because it is paused or its AI
  isn't connected, says so in the chat. Every bot everyone can see is in *Everyone*, from when it is shared with them
  until it no longer is, and `@everyone` there speaks to the people: a bot answers to its own name. See [Direct messages
  and group chats](#direct-messages-and-group-chats).
- **Apps** has two lists: *Yours*, the accounts you sign in to for your own chats, and the team's, which its bots use
  for everyone. *Add* finds an app. An Admin is asked *Who signs in?*, *Each person* or *One account*; what a member
  adds is their own. A bot that needs an app shows a *Connect* button in the chat. See
  [Connections](#connections-the-teams-or-each-persons).
- **What waits for you** is in the chat with your MausBot: approvals, questions, requests to use your bots, and work,
  each with its answer beside it, three at a time. Its row in the list says what waits, or how many things do. See [One
  inbox per person](#one-inbox-per-person).
- **Work** (account menu) lists what people and bots were asked to do, what waits for you first. *Assign work* in a
  message's menu turns that message into work. See [Team Board](team-board.md#in-the-team-layout).
- **Automations** and **Team files** (account menu) are plain lists. *New* on Automations asks what should happen: tell
  a bot, or *Set it up yourself*, which makes one only you can see. A row's menu has *Run now*, *Pause* or *Resume*,
  and *Delete*.
- **The first time**, a person lands in the chat with their MausBot. It tells an invited person who invited them and
  which bots are ready, and offers the Owner *Make a bot* and *Invite people*.

### For Owners and Admins

An Owner's or Admin's list keeps to the bots that are for them: their own, the ones shared with them, the ones nobody
owns and any they talk to. The **Team page** (account menu → *Team*) has everything:

- *People*, who spent most this month first: each person's role or bots, and what they spent. Open one to give them a
  bot, write to them or hand all their bots to somebody else, which leaves the person no right to them.
- *Spending*: *This month*, *Limit*, at which bots stop, and *Bots on their own* ([usage-caps.md](usage-caps.md)).
- *Pause all bots*.
- *History*: who changed what, in plain sentences, a team app added or removed included.
- *What members can do*: the three rules below.
- *Rules for every bot*: a text every bot follows.
- *More on the website*: billing, roles, removing a person, and the team's Slack and Microsoft Teams. *Invite people*
  opens the website too.
- *Bots*: every bot but each person's own MausBot, with its owner and who can use it.

### The three rules for members

Each is on until an Owner or Admin turns it off, and none ever holds an Owner or Admin. The server enforces them, also
when somebody asks a bot to do it (`server/team-rules.ts`, `GET`/`PUT /api/team/rules`, refused with `team_rule`).

| Rule | Off means a member |
|---|---|
| *Make bots* (`makeBots`) | can't make a bot |
| *Share a bot with everyone* (`shareWithEveryone`) | can't share a bot with the whole team or a department; naming people still works |
| *Add new apps* (`connectApps`) | can't add an app, GitHub included; signing in again to one they have, or to one an Admin set to *Each person*, still works, and Telegram isn't covered |

### Only in Advanced mode, or with the layout off

Departments as headings and their Leads, which bots work together, limits and tool lists for one bot, the Team map,
room browsers, pinning a message, threads you can pin, archive or give a status, copying a conversation from a
message, AI catch-up, decisions, what a bot sees, and one bot's history. For automations: the calendar, filters, search,
folders, recipes, every past run, and making one that a webhook or an app starts by hand. For team files: a department's
folder, sizes and the space used.

## Just me and Team

This is the earlier layout, which Advanced mode and a team with *Simple team layout* off show. What it says about which
conversation is private and which is the team's holds in both. At the top of its sidebar sits one switch, **Just me /
Team** (`src/state/team-side.ts`, `TeamSideSwitch`). It is in the sidebar in each of its shapes: full width, the rail
of icons (two icon buttons) and the phone's bot list. It is not in the window's rail of Clouds, which is the desktop
window's own chrome: a browser and a phone have none, one place has none, and the person can hide it.

- **Just me** lists the bots the person can chat with privately (their own MausBot among them), each with their own
  conversations with it, and no group chat. A bot opens the person's own chat with it, made through `POST
  /api/bots/<id>/tasks` the first time.
- **Team** lists the bots shared with someone (everyone, or at least one person besides whoever looks after it), each
  with its shared conversations only, and the group chats. A bot opens its shared chat. A person's own MausBot is not
  listed there, and neither is a bot only its owner and the admins can use (`sharedWithOthers`): that one is under Just
  me whole, its main chat with it, which still says who reads it by the message box (*"Shared · only people added and
  admins can see"*) and is never called private. No new conversation is
  offered beside a shared chat: a conversation a person opens is always private, so New conversation is under Just me.
- **Which side a conversation is on is the server's answer**, never the switch: `private: true` on the task (or a
  conversation this page just made through that route, or the person's own MausBot) is Just me; everything else, a
  conversation the page knows nothing of included, is Team. Neither side's list shows a conversation, an unread mark or a
  preview line of the other's.
- **By the message box**, every conversation on a team says who can read it, from that same answer: *"Private · only
  you"*, *"Shared · everyone in Acme can see"*, *"Shared · only people added and admins can see"* or, in a group chat,
  *"Shared · everyone in this group chat can see"* (`TeamAudienceLabel`).
- **The switch follows a conversation the person asked for**: another bot or group chat, a conversation opened by
  name (a notification, a link, search, a list), one they just made. That, and pressing the switch, are the only things
  that keep a side as their choice (`localStorage`, `omb.team-side.<team>.<address>`, per person and team on the
  device; Just me until they choose Team).
- **A conversation that came on screen unasked is never kept.** The first conversation a page shows, one the app opened
  as it started (before it knew this is a team's Cloud), or the bot's own pick changing because a teammate opened
  another: when it is of the other side, the page goes back to the side the person chose, to their own conversation
  with that bot when it is listed there. So a reload with Just me chosen opens their private chat, never the shared one.
  With nowhere to go on that side the switch shows the side on screen for that page only.
- **A draft stays with its conversation.** What is typed and not sent is kept per conversation, so it is never in the
  message box of the other side; on a team the older per-bot draft is not read.
- **Unread.** The side not shown carries a dot when the person has something unread there (their own marks: a private
  chat's, or their own read line of a shared chat or a group chat). A bot's row carries only its side's marks: no
  unread mark, working line or preview from the other side's conversations.
- With one side empty (nobody shared a bot with them yet, say) there is no switch and the sidebar lists everything.
  The first time the switch shows on a device, one line under it says what the two sides are.

## Sharing a conversation

A private conversation is shared only by the person it is private to: with *Share conversation* in the menu behind the
bot's name in the team layout, and elsewhere from the header's ⋯ or its row in the sidebar, **Share with the team** or
**Share with…** one teammate who can chat with that bot. A confirm step says who will read the whole conversation,
everything already in it and its files included, and that it can't be made private again (`POST
/api/bots/<bot>/tasks/<thread>/share { with: "team" | { email } }`, `GET` the same path for whom it can go to;
`server/routes/conversation-share.ts`). Nobody else, an admin included, can share it: to them it is no such
conversation.

- **With the team** it becomes the team's (audience `team`): listed for everyone who sees the bot (on the Team side
  where there is one), with the shared chat's label, its turns reading and writing the team's notes. Nobody gets an
  inbox line or a notification for it.
- **With one person** it gets an audience of its own, `member:<share key>`, the key made from the conversation and held by
  no session (`server/host/conversation-shares.ts`): its own memory layer, engine home and browser, so neither person's
  notes, About you or other chats reach it. Exactly its owner and that person read it, never an admin; both see it
  listed as shared, *"Shared · only you and Marta can see"* (`WireTask.shared`, `sharedWith`). Either of them writes
  in it and the bot keeps its context: the next turn opens a new engine session given the whole conversation so far.
  The person gets one inbox line and one notification linking it. From then on, what one of them writes, or the bot
  answers them, waits in the other's inbox while they don't have it open: one line per conversation, updated in place
  until they answer there. Its owner may still widen it to the team; nothing narrows it.
- **What stays.** Notifications from before the share stay with whoever they were for. A conversation a routine lives in
  is refused until the routine goes, and so is one the bot is working in. When one of the two people leaves the team the
  conversation becomes the other's private chat; one shared with the team stays the team's.
- **No way back.** It can't be made private again: nobody can un-read what was shared, and what others wrote in it, the
  notes its turns saved and the files they made would have no clear owner. Its owner can still delete it.

## Saving to team memory

**Save to team memory** on a message of a conversation with a team bot (not a group chat, not one's own MausBot) puts
that message into the bot's team notes (MEMORY.md in its own folder, which every conversation with it reads) in one
click, as one line saying who saved it and the day: *"We ship on 3 March (saved by Rui, 2026-11-11)"*. A message longer
than one note keeps its start and says *"shortened"*. Undo on the toast takes it out again (`POST`/`GET
/api/bots/<bot>/memory/team`, `DELETE /api/bots/<bot>/memory/team/<id>`; `server/host/team-memory-saves.ts`). It needs
Can chat on the bot and a conversation the person reads, so from a private chat only its own person saves. The line
names no conversation. Its author sees and removes it in the bot's What it remembers; an admin removes any line there
or in the notes; nobody else can remove or change it. Nothing is ever saved there on its own, and nothing from a
conversation that came in from outside.

## A bot's owner

Every team bot has one **owner**, a member: `reportsTo` (an email) names them; without it the owner is `createdBy`, the
member who created it, imported it or moved it in (a bot a Chief creates gets the Chief's owner). Bots made before owners were
recorded have none until someone picks one, and their asks go to the Admins. The app says "Owner" wherever it names this
(the Share sheet, the Team page, Bot access, a new bot's form, a bot's menu: "Owner: Ada…"; the earlier Share dialog
says "Looks after it") and shows no face on a bot's sidebar row and no caption beside a department. An Admin, or the
owner handing it over, changes it from Share (*Make owner*) or the bot's menu. The Team map shows departments only, and
a department's menu sets no owner. Each face is the person's picture from their team profile, or their initial when they
have none.

| Route | Who | What |
|---|---|---|
| `GET /api/team/people` | any member | the members the Admin has paired here (`team-people.json`), each `{email, name, role, you?, pictureUrl?, here}` (below, "Who is here") |
| `GET /api/team/people/<person>/picture?v=<version>` | the team's members | that member's picture (`<person>` is their person key). `pictureUrl` names it, and its `v` changes whenever they change it; it is revalidated on every use (`private, no-cache` with an ETag). A session that isn't a member of this team gets 403, anything off a team or not a current member's picture 404 |
| `PUT /api/bots/<id>/reports-to {email}` | an Admin, or the bot's owner handing it over | one bot's owner; `null` hands it back to its creator |
| `PUT /api/team/reports-to {botIds, email}` | an Admin | one owner for several bots, as the Team page's hand-over does; nobody's own MausBot moves |
| `GET /api/needs-you` | any member | what bots ask of this person now, and the tags and passed messages waiting for them |

**Routing** (`server/ask-routing.ts`). A bot's ask is a question or approval card, a sign-in, a failure, or a routine's
result. In a member's private chat it is that member's alone: never the owner's, never an Admin's. Anywhere else (the
bot's shared chats, a group chat, a routine nobody opened) it is the owner's, or the Admins' when nobody owns the bot.
The asked person alone gets it in their Needs you (`/api/needs-you`, `/api/today`) and in their inbox (below), with the
one notification about it (live and in the feed). The card itself stays in its conversation, where everyone who sees it
may answer it, and says "Asking Ada"; the asked person may answer it too, there or from their inbox. Routing decides only
whose inbox a bot's own asks reach; who may chat with the bot is its sharing's (below).

**One Chief of Staff per person.** A crowned bot that someone owns is that person's Chief; a team has at most one per
person (crowning a second hands the role over, and moving a Chief to someone who has one is refused). Its authority is
exactly the bots that person owns, in every department: they are its team in its roster, their incidents come
to it (into a notices chat of the person's own, "Problems to look at"; a notice from someone else's
private chat goes to that person instead), and it retries their threads and changes their setup. The person's private
chat with it is their inbox (below). A crowned bot nobody owns stays its department's Chief, as on any other server.
On a team only admins crown a bot directly: **Make Chief of Staff** in its sidebar menu (never offered for a person's
MausBot, `offersChief` in src/state/team-people.ts), or the API (`PATCH /api/bots/<id>` with `chiefOfStaff`). A Chief of
Staff can also propose crowning a bot in its own department, or in a department it was put in charge of
(`managedSections`), with `propose_team_setup` (`chiefOfStaff`), like its other set-up changes; a bot elsewhere is refused
(`hasTeamAuthority`, server/team-setup-requests.ts). So a User asks an admin, or that department's Chief, to crown a bot.

**A person's MausBot hands work to the bots they can use.** A member's MausBot is not crowned and has no authority over any
bot, but from a chat private to its person, with their own request behind the turn, it can hand work to any team bot that
person may chat with, at their level (`server/host/personal-reach.ts`): the receiving bot reads it as `[From @MausBot (bot)
· assignment … for Mira · on their behalf at your level]`. The work runs in that bot's own private chat with the person,
exactly as if they had opened it themselves: it is created private to them before anyone's app hears of it, reads and
writes their layer, and comes back whole to the chat they asked in. Nothing of it reaches the bot's shared chat, a room,
the team's notes, another member or an admin, in lists, counts, search, notifications or streams. It never widens what the
person could do: a bot they cannot see is never named to their MausBot (by name or id it is refused exactly like a bot that
does not exist, and it is never counted), and a bot they can only view is refused. A routine, a relayed line, an event, a
guest and another person's words can't use this, and it can answer a waiting question only in that person's own chats.
The same holds for an Owner's or Admin's MausBot, which reaches every bot but other people's MausBots. Nothing reaches a
person's MausBot from outside it: no other bot is told of it.

**Every bot reaches every bot.** Departments are folders, not walls. Any bot can ask, hand work to or @mention any
other bot on the team, in any department, someone's Chief included, with nothing to set up (`canReach` in
`server/peer-roster.ts`). Each bot's roster lists them all, its own department first; a Chief's lists its own team
first and everyone else as reachable. Reaching a bot gives no authority over it: supervision, incidents, the inbox,
setup changes and automations follow ownership and departments as above (`hasAuthority`, `canManage`). A Chief's setup
change (profile, model, skills, team setup or deletion) to a bot that not everyone who can see the Chief can see waits
on the person's card, at Full access too, and `list_team_setup` lists such a bot without its name, title or model
(`setupChangeCovered`). Only two
things narrow reach: archived bots, and the audience rule below (a bot shared with different people; a person's own MausBot is the
one exception, above). A turn in someone's
private chat may ask any bot, and the work it hands on stays in that person's audience; it never hands work into a room
or posts in one.

On a My Cloud and on a desktop no bot has an owner: nothing is routed, and one Chief per department holds as before.
Every bot still reaches every bot there.

## Bringing a bot in from My Cloud

Someone with a My Cloud moves a bot into a team with **Move to Acme** in the bot's menu on My Cloud. A bot on their own
computer moves to My Cloud first. The earlier layout's welcome page in the desktop app also has **Bring your stuff**,
which lists My Cloud's bots with one **Move** each. Both say the same before anything moves: that only they and the
team's admins can use it there until they share it, what goes (instructions, skills, files, routines, their chats), what
stays on My Cloud (what the bot remembers, their connections, MausBot), and that there is no way back.

A team's server isn't the person's own, so its page gets less than My Cloud's does (`electron/team-move-main.mjs`). It reads
only the names of My Cloud's bots and which can go, and only while it is the window's active page and the Admin's verified
session says the person is in that team. It names a bot by id, and main reads the name from My Cloud. The confirm is main's
own window, in English, because a page could soften or skip one of its own.

## Who can use a bot

Each team bot is shared like a document: what everyone in the team gets, and a level for each person added. A person's
level is the higher of the two. Admins (the Super admin included) and the bot's owner can always edit it and are never
listed.

| Level | What they can do |
|---|---|
| No access | Nothing: the bot is not listed for them, and every route naming it, its conversations, its rooms, routines and files answers 404 as for one that does not exist |
| Can view | See the bot, its main chat and the conversations shared with them (rooms, their own earlier chats), read only; open them and mark them read |
| Can chat | Also write to it, start their own conversations, answer its cards, react, stop a run they asked for (or one no person asked for; below, "Whoever asked owns the run"), write in its rooms, run its routines and make routines for it (and change or delete their own) |
| Can edit | Also change its instructions, profile and model, which of the team's connected apps and MCP servers it uses, any of its routines but those in someone else's private chat, its sharing, start a skill review (`/refine`), and approve a card that changes the bot itself (instructions, model, skills, team, triggers) |

The team layout's Share sheet calls Can chat *Can use*.

Can edit never reaches what only an admin sets on any bot: what it may do on its computer (approval level, always
allow, folders), where it runs, its department, whom it answers to or directs, connecting an app, or making a webhook on
the Automations page (the bot makes one for them in chat).

- **Sharing.** `bot.access` is `{ everyone: "none" | "view" | "chat" | "edit", people: { <address>: "view" | "chat" |
  "edit" } }` (`shared/bot-access.ts`); "none" for everyone is "Only people added". It is sent only on the copy of
  someone who can edit the bot; everyone's copy carries `yourAccess`, their own level. `PATCH /api/bots/<id>/access`
  takes only what changed (`{ everyone?, people?: { <address>: <level> | null } }`). Every screen of the app sends that,
  a department's settings and Undo too, so that two people sharing at once both keep what they did; Undo leaves whoever
  a teammate has changed again since. `PUT` with the whole value sets it whole, as phones, older apps, the command line
  and the SDK send it. Either is for someone who can edit it only, a new person must be a current member of the team (an
  older list's address or `@domain` may stay), and the owner is never stored. The bot's `visibility` follows in the same
  write (everyone when everyone may at least view it, else the owner and the people added), so every rule of the audience
  rule above that reads who sees a bot holds unchanged. A member's own MausBot stays theirs alone, as before.
- **A new bot is its maker's until they share it** (`server/new-bot-sharing.ts`, the one place that decides, set on the
  store before anything is made). A bot made on a team starts as Only people added with nobody added: whoever looks
  after it and the admins reach it, and to every other member it does not exist. That holds for New bot, a preset, a
  copy, a package or template (the organization library's too), a backup and a bot moved in from My Cloud; an import
  records the member who ran it as the one who made its bots. Three things differ. A request that says who sees the
  bot wins: `visibility` on `POST /api/bots` ("everyone" is Everyone · Can chat) and `?visibility=` on an import, an
  admin's choice. A bot another bot makes (a Chief's reviewed setup) is shared exactly as its maker is, because bots
  reach each other only with the same audience (above), so a private Chief makes private bots and a shared one bots
  shared with the same people. And the team's first bot, which nobody made, is everyone's. In the team layout New bot
  asks for a *Personal assistant* (its maker's alone; preselected) or a *Teammate* (everyone's to chat with, or a
  department's when it is made there); the other form states General access as Just me or Everyone in Acme, preset to
  Just me. Bots made before this are untouched.
- **A User's own bot.** A User makes a bot with New bot (`POST /api/bots`, which the handler opens to a Team Cloud
  member and to no other session without the admin scope). It is theirs: they look after it, it is private to them,
  and they change it as anyone who can edit a bot does. The request takes only what Can edit lets a person change
  (`memberBotCreateViolation`, the same fields as the edit rule): its name, picture, instructions, profile, model, and
  which of the team's connected apps and MCP servers it uses. Anything an admin alone sets is refused by name, at
  creation and on every later edit (403 *"approvalMode" is an admin's to set*): what it may do on its computer, where
  it runs, its department, whom it answers to or directs, a crown, its tool selection, a preset, its sharing at
  creation (it starts private; they share it after). The admin's saved New bot defaults are not applied to it, so
  those settings are what the server gives any bot nobody set up. Templates, packages, backups and the Grok Bot
  import stay an admin's: they carry skills, notes, routines and approval levels. The team's bot limit counts every
  bot alike, and the team's rules apply to a User's bot as to any other. An admin sees and changes it as any team
  bot, and still reads none of its owner's private chats with it. **Deleting:** a User deletes a bot they look after
  while nobody else can use it (`DELETE /api/bots/<id>`, `server/host/member-bots.ts`). Once it is shared with anyone,
  or for any bot they do not look after, deleting stays with the admins, as it always was: the app shows Delete with
  the reason, *"Only an admin can delete a shared bot. Stop sharing it first."*, and the route answers 403 in the same
  words. Duplicate is offered for a bot they can edit and copies who it is and how it looks.
- **Being told.** Sharing a bot with a person (`/api/bots/<id>/access` newly naming a User who could not use it)
  puts one line in that person's inbox, "Ada shared Quotes with you.", linked to the bot (`server/host/share-notice.ts`).
  Sharing with everyone tells nobody, and neither does adding an admin or someone who could already use it.
- **A person's own MausBot exists for nobody else.** To every other member and every Admin, the Owner included, it is
  in no list, stream, search, export, routine picker or group chat, whatever its stored sharing says
  (`VisibleSet.bot`), and every route naming it, by path (its memory layers too) or in a body, answers exactly as an id
  no bot has: on a Team Cloud both are refused at the one gate, 404 *no such bot*, before any route can answer them
  differently (`server/host/visibility-host.ts`). Only the Cloud itself reaches it: the leave clean-up and the Owner's
  whole-machine export, which leaves it out.
- **Before levels.** A bot whose sharing was never set is read from its visibility, exactly as it was: everyone →
  Everyone · Can chat; admins only → Only people added (admins still edit); a list of addresses → those people · Can
  chat. Nothing is rewritten on disk; the first change in the Share dialog stores the sharing. An older app's
  visibility change on a team sets the matching sharing.
- **The owner.** Handing a bot on (`PUT /api/bots/<id>/reports-to`) keeps the previous owner at Can edit, as a document
  handed on does, and the new owner sees it. Handing over all of a person's bots at once
  (`PUT /api/team/reports-to`) leaves them nothing.
- **Where it is enforced** (`server/host/bot-access-gate.ts`, after the visibility gate): every member request naming a
  bot, a conversation (by path, query or body), a room (needing the level on every bot in it), a routine or a run. Reads
  need Can view, everything that writes Can chat, sharing Can edit; `PATCH /api/bots/<id>` takes each level's own fields
  (`memberBotPatchViolation`), a routine needs Can edit unless its writer is changing it, a new room or routine needs
  Can chat on what it names, and a card that changes the bot needs Can edit to answer (`cardAnswerRefusal`). Whoever
  made a group chat may change its name, description, bots and who answers, or delete it, even while a bot in it is only
  theirs to view; its instructions still need Can chat on every bot in it. A message another app relays for a person
  (the guarded route's `onBehalfOf`) needs that person to be able to chat; one that names nobody needs everyone to be
  able to. The live stream sends each person their own `yourAccess` with every bot frame, withdraws a bot that stops
  being shown (`bot.deleted`, and their stream ends to start fresh) and sends one that becomes shown whole. The streams
  of members a sharing change alters nothing for stay open.
- **Asking a bot changes no more than doing it yourself** (`server/profile-edit-right.ts`). A bot's own tools that
  change a bot's setup (instructions, model, skills, webhooks and app events, its main thread, folders, a Chief's team
  setup and rooms, taking a page down) need the same level of everyone whose words the turn works on
  (`server/host/turn-people.ts`); a routine's run is its writer's, and a turn nobody is behind changes no bot.
- **Access taken away stops what they automated** (`server/routine-barred.ts`). A routine whose writer can no longer
  chat with a bot it runs is switched off, never deleted, as the sharing changes and before every run; someone who can
  edit the bot may take it over by saving its instructions. A follow-up waiting in that person's private chat goes too.
  A webhook follows the same rule for whoever made it (`maker` in `webhooks.json`, sent to nobody): its address answers
  as a paused one's, the runs it has end, and it stays off when the access returns. Whoever may edit it turns it on
  again, nobody's from then on, or takes it over by writing its instructions. A save that moves it to a bot its maker
  can't use and does one of the two counts the same, and one that was on stays on. Its address stays as it was: whoever
  made it can still call it, which starts work confined as any outside event's and shows them nothing of the bot.
  *Replace address*, under *Show secret / settings* of the automation, ends that. One nobody is recorded for keeps
  running.
- **The app.** In the team layout, *Share* beside the bot's name opens the Share sheet ([The team
  layout](#the-team-layout)), with *Can use* and *Can edit* for each person. The header and dialog described next, and
  Bot access below, are what Advanced mode and a team with the layout off show. The bot's Share button (the top right
  of its chat header, the bot panel in Simple, the settings header in Advanced) opens the Share dialog on a team. Left
  of the header's Share is who the bot is shared with (`HeaderShare`): the faces of the people added, a few and then
  "+N", each saying its person's name; one "Everyone in Acme" mark when everyone can use it; nothing for a bot only
  its owner uses. It is read from what each person is sent: only someone who can edit the bot is sent its sharing, so
  anyone else sees "Everyone in Acme" or "Only people added" and never who. A narrow header folds the faces into one
  count. Each mark opens the Share dialog; the conversation's copy and download sit under the ⋯ of its header. On a
  team the dialog offers two choices: "Everyone in Acme can use it" (`everyone: "chat"`) or "Only people added"
  (`everyone: "none"`), and lists who looks after the bot and each person added, with Remove and the handover; it
  shows no Can view / Can chat / Can edit menu. A person added gets `chat`; a `view` or `edit` stored earlier (or set
  through the API) stays as it is until they are removed, so the levels keep working underneath for a finer switch
  later. Someone who can only view a bot sees "You can view Payroll, not chat with it." where the composer would be
  (and in a room with that bot), opens its main chat rather than a new one of their own, and is offered no New
  conversation. Off a team none of this shows.
- **Who "Only people added" leaves out.** It narrows a bot for Users only: every admin, the Owner included, still sees
  and edits every team bot, so a second admin sees a bot one admin keeps to themselves. The dialog says so ("Only the
  people above and the team's admins can find it.", "Admins can always see and edit every bot."). To keep a bot from
  someone, make them a User and also remove them from the bot's people added: access is matched by email, so an entry
  stays after the role change, and an `@domain` entry matching their address still lets them in (remove it and add
  back anyone else it covered). A department's people see every bot in it (department-access.ts), so also take them
  off the bot's department or move the bot to one whose people don't include them. Whoever looks after the bot keeps it, so hand it to someone
  else first. A person's own MausBot is the exception: it is theirs alone, so it is hidden from every other admin.
- **Bot access** (its own Settings page, for a team's admins; the team layout opens the Team page's Bots instead): one
  row per team bot (each person's own MausBot stays out, the viewing admin's own included, and the page says why: it
  is theirs alone, hidden from other admins too) with its owner, what everyone gets and the faces of those added; a
  row opens that bot's Share dialog. Everyone's access reads as one column, "Everyone can use it" or "Only people
  added". By person lists each User, and opening one shows their bots, each with Remove where they were added. The
  same sharing as the Share dialog, applied at once with Undo. Editing a bot stays with admins and its owner; "Ask Ada
  to chat" stays (below).
- **Asking to chat.** In the team layout someone who can only view the bot presses *Ask to use it* and then reads "You
  asked Ada." In the earlier layout, beside "You can view Payroll" sits "Ask Ada to chat" (Ada owns it; "Ask an admin to
  chat" when nobody on the team does). `POST /api/bots/<id>/access-request` (anyone who can view the bot; someone who
  can chat already gets 409) puts an Allow / Not now card in the owner's inbox, or each admin's when the owner is gone
  (`server/host/access-requests.ts`). Asking again while a card waits sends nothing new. Allow, answered from the inbox,
  the card in its chat or the top of the Share sheet, gives Can chat at once, settles the same card in every other
  inbox, and tells the asker in their own inbox ("Ada let you chat with Payroll."); it takes effect only while the
  person answering can edit the bot. Not now changes nothing and tells nobody; they can ask again. The card is a
  set-answer question card (`card.accessRequest`), shown in each person's language, and its answer is always its own
  option.

## Whoever asked owns the run

In a conversation more than one person reads (a bot's shared chats, a conversation opened from one, a group chat), a
run belongs to the person whose own request it answers (`server/host/run-owner.ts`, the one place that decides):

- **Someone else's line waits its turn.** Sent while Priya's request runs, Tom's line never reaches her run, never stops
  it and never cuts it short to be answered first: it waits in the queue and runs after hers, as its own turn, with his
  name on it. The send answers `{ queued: true, queueId }`. Lines from different people never join one turn; a run of
  one person's lines does, as before. Priya adding to her own request is steered into it and, after a step has run a
  minute with her line unread, answered first (`server/host/person-first.ts`), exactly as in a private chat; her own
  line goes ahead of anyone else's waiting.
- **Everyone there sees the queue.** Each waiting line carries its writer (`BotQueuedMessages[…].sender`) and the
  conversation, while it works, the person whose request runs (`WireTask.askedBy`). The app's working line reads
  "Working on Priya's request", with one quiet line under it, "Next: Tom's request" ("…, then 2 more" when more wait);
  someone whose own message waits also sees its words there ("Yours: …") with a small remove control, which nobody else
  sees; that chat shows no queue above the composer. A person is named as the People list names them: their name, or
  for an address the part before the @ ("Dev's request" for dev@acme.test).
  Only its writer removes a waiting line (`DELETE
  /api/bots/<bot>/queue/<id>`; a line no person wrote, an Owner or Admin), and waiting lines join the running request
  (`…/steer`) only when every one is the asker's own and the asker adds them; otherwise 403 in plain words.
- **Only the asker, or an Owner or Admin, stops it.** Stop (`POST /api/bots/<bot>/interrupt`, a group chat's
  `/api/groups/<id>/interrupt`, a typed "stop", a guarded request's `/interrupt`) from anyone else answers 403 with
  `code: "stop_not_yours"` and *"Only Priya or an admin can stop this."*; their "@Scout stop" in a group chat is an
  ordinary line there. Stop stays the only interrupt. The app shows Stop, and Retry on a stopped request, only to the
  asker and to Owners and Admins (and to everyone for a run no person asked for). The server holds Retry to the same
  rule: running someone else's request again (`POST /api/bots/<bot>/messages/<id>/edit`, with the same words or new
  ones) answers 403 with `code: "retry_not_yours"` and *"Only Priya or an admin can run this request again."* In a
  shared conversation this rule alone decides it, whoever opened the conversation; renaming, deleting or otherwise
  changing the conversation itself stays with whoever opened it and the Owner's side. The stopped row records who pressed
  Stop (`WireMessage.stoppedBy`): it reads "Maya stopped this." to everyone else and "You stopped this." to Maya.
- **Who asked, for what is not a person's line** (read from the records the provenance labels come from, never from
  model text). A routine, a webhook and an app's event never run in a person's conversation: each runs in its own and
  leaves one report line, held while a turn runs and written before the queue behind it moves
  ([automation-reports.md](verification/automation-reports.md)); none steers or stops anyone's run. Work a bot hands on
  for a person (`[… · on their behalf at your level]`) is that person's run. A line sent through the API, one another
  app relays, a bot's message and its report (*information only*) are nobody's request: they wait like anyone else's
  line, a run they start is nobody's and anyone who may chat stops it, and a person's line waits behind such a run only
  until it ends, ahead of any bot or app line still waiting.

A private chat, a personal install and a My Cloud have one person: none of this applies there, and an older app, which
reads neither field, simply shows no names on the queue.

## A team with no AI

Until someone connects an AI, a bot has nothing to answer with. A Send from a User comes back as `409` with `code: "no_ai"`:
*"Olive needs to connect an AI before bots can answer. I've told them."*, and the app keeps their message in the box for
them to send again. The owner gets one line in their inbox, naming who tried and never their words, at most once a day
for each person (`server/host/no-ai-notice.ts`). The machine learns who the owner is only when they first open the team, so
until then the User reads that the owner will be told, and the line goes when the owner first opens it
(`no-ai-notices.json`). An Admin reads *"Connect an AI first, so bots can answer."* and nobody is told, or, while the
AI saved for new bots is signed out or not ready, its name and what to do about it; a run nobody started by hand reads
*"No AI is connected yet, so nothing can run."*

In the app an Admin sees *Connect an AI to the Cloud* in place of a bot's chat until one is connected. When a bot's own
AI isn't connected, a member who writes to it reads *"Payroll's AI isn't connected. An admin can connect it."*

## Direct messages and group chats

Find a teammate with *Search* in the team layout; their row stays in your list once either of you has written. In the
earlier layout choose them in the Team sidebar or open **Direct messages** to search by name or email. Messages open
in the main chat area. Drafts stay in memory for each conversation while the app is open. Messages are plain text.
Only the two signed-in members can read them through the app. They have their own history and unread state. A message
here never starts a bot or joins its context. The live update only signals a change to the participants. Search, bot
memory, portable workspace backups and transfers omit the text.

The server stores the messages in `team-direct/messages.sqlite` on that Team Cloud. The app controls access.
The messages lack end-to-end encryption. A host operator with disk access can read the database. Removing someone from the
team clears both sides of their direct conversations. An invitation back starts a fresh history.

Choose **New group chat** and enter a name to start a people-only group for the whole team.
Expand **Add bots** while creating a group if it should include bots. In these new groups, use an
@mention to ask a bot to reply. It can use the group conversation as context. Existing groups keep their reply rules.
Whoever makes a group chat manages it, as an Owner or Admin can: its name, what it is for, the bots in it, who answers,
and deleting it. They add only bots they can chat with, and nobody's own MausBot; a people-only
group takes one everybody in it can see. Who made it is kept on the Cloud (`group-makers.json`), shown to nobody else,
and forgotten when they leave the team; joining again does not bring it back. From then on only Owners and Admins can manage it; the
same goes for groups made before this was recorded. The team's *Everyone* group and a department's own group stay the
Admins' to manage. In a group with a recorded maker, starting a conversation gives no say over the group: only its maker
or an Admin renames it or changes its instructions.

The rest of this section is the earlier layout's. Choose **+ → Browse team bots** to search by name, description or
department. **Private chat** opens your own conversation with the bot. **Shared chat** opens the conversation visible
to people with access. Viewers can open the shared conversation to read it.

Owners and admins can use **+ → Manage team** to review access by person or bot. When the team has a
Cloud page, they can also invite people or open the team admin page there. Only owners see the seats link.
Under **By person**, choose a teammate and change their access to a bot. **Edit and share** lets them
change the bot and who can use it. Removing a direct grant preserves access from the team, domain or department.
In Team mode, use Advanced for departments, coordination, templates and imports.

## One inbox per person

Everything addressed to a person reaches one place, their **inbox** (`server/host/person-inbox.ts`): their own private
chat with their own MausBot (every member gets one; a Chief of Staff of their own, crowned through the API or before the
app stopped offering it, holds it instead). It is the chat that bot opens to for them (`WireTask.inbox`, sent to its
person alone): the one their brief was in, else their newest own chat with that bot, else a new one, "Inbox". Nothing is
turned on: every member of a team has one, and off a team none exists. In the team layout there is no Inbox panel: the
chat with your MausBot shows what waits for you as cards, with the answer on each ([The team
layout](#the-team-layout)). In Advanced mode, or with the layout off, the app shows the inbox as one list, newest
first, with a dot on each line that waits on the person; a line marked done leaves the list (its `tab` on the wire
stays "needs-you", "info" or "done" as before).

Each thing addressed to the person is one line there, `WireMessage.inbox` (`shared/inbox.ts`): who it is from (a
teammate or a bot), the bot that passed it on, and the conversation it came from, linked only when the person may read
it. The person gets **one notification** for it, from the inbox (`forPerson`, the usual live and phone path), and the
inbox is unread.

| What | Line | It answers back to |
|---|---|---|
| `message_person` ("tell Ben that…"), from any conversation | the message, `kind: "message"` | the bot that asked, in that conversation |
| @Ben in a teammate's line, anywhere (only their words travel) | the line or paragraph, `"message"` | the teammate's own inbox |
| @Ben in a bot's settled reply, where Ben can see it | the same | that bot, in that conversation |
| a question or approval routed to Ben (`ask-routing.ts`), from a shared chat, a room, a routine or work handed on | a copy of the card, `"ask"` | the card where it was asked: the copy's buttons answer it there (`answeredIn`) and the copy follows it |
| a routine's report or a failure routed to Ben | the report, `"result"` / `"notice"` | nothing |
| a routine Ben wrote that tried to hand work to a bot it may not reach | what was refused, `"notice"` | nothing |
| a bot someone shared with Ben by name | "Ada shared Quotes with you.", `"notice"`, linked to the bot | nothing |

An ask in the person's own private chat, where they are, stays only there. The Admins' asks (a bot nobody owns) are not
anyone's inbox. A member without any bot of their own gets the notification where it was written, as before.

**A teammate's question.** At Full access (every bot's default) a question from work the person started
and a bot handed on never reaches them unless only they can give what it asks (a sign-in or code, a payment, a secret or
an account of theirs; work a webhook or another outside event started still asks them, and so does work in their
private chat, whose question's words stay there): the bot that handed the work on answers it, and with no answer from it the bot goes on with the default it
named and says so; its card in the bot's conversation shows who picked what, waits on nobody, and still takes the
person's own answer. What only the person can do is asked for exactly, once, while the rest of the work moves on. On
"Ask for approval" work handed on that needs the person asks them with a card: a decision with a few set answers through the
bot's question tool, the bot's own choices as buttons, and anything else as a card with a reply field in place of its
`NEEDS INPUT:` line (docs/runtime-contract.md). It waits however long they take. Its copy reaches their inbox with the
same buttons, and the conversation that handed the work on gets no chip about it when that conversation is the inbox
itself. An ask left for a day is said in words the next time the person talks in their inbox (a line in the bot's reply, no new
card), and a Chief also says so in its other chats about the questions it may answer. A line the person types while the bot waits on its own question card answers that card, as a tap would, and so
does a reply to the card or to its copy, an answer their Chief or another bot passes on with `coordinate_bots`
(`answers`, the question's assignment id), and anything the bot that handed the work on sends to that thread later. A question whose work ended, or that the bot replaced with a newer one, closes,
and its copy, Needs you and the overview follow; a restart posts nothing again.

**Answering is replying.** A reply to a line (the chat's Reply) goes back as the table says, and the inbox's bot takes no
turn for it; the line records the answer and a "Told Cleo" chip follows it. A bot that asked carries on: its
conversation gets a line from the inbox's bot, "Ben replied to your message ("…"): …" (`relay.kind: "reply"`), which
starts its turn or waits behind the running one. Writing to the Chief in the inbox instead ("tell Cleo yes") works
too: its turns there are told what waits on the person, and `message_person` to a line's sender answers that line. A 👍
or 👎 on a line answers it the same way, with that emoji.

**What waits on the person** is read from where it was asked, each time. An ask waits while the card that asked is open
in its conversation: once it is answered there, from the inbox's copy (either respond route), by a reaction or on a
call, or closed (an approval whose turn ended or was stopped, a question the person closed), it no longer waits, and the
copy follows the card. A question its turn left open still waits for a late answer; once its conversation is deleted,
the copy is closed. A line that wants an answer waits until the person answers it, from the inbox or with a line of
their own in the conversation it came from. The inbox's task carries the asks that wait (`WireTask.openAsks`, sent again
whenever one is asked or settled), which the app shows on the MausBot's row (in the earlier layout, the person's own
row under People) and adds to its unread count: the browser tab's title and the app's icon.

**The inbox's list and its card.** `GET /api/inbox` lists the session's own person's inbox (`InboxView`,
`shared/inbox.ts`), newest first, each line in one tab: **Needs you** while it waits on them (an ask, by the rule above;
their count is the badge), **For your info** for news until they answer it or mark it done, and **Done** once it is
settled or marked done. `POST /api/inbox/<line>/done` marks news done (an open ask refuses, 409: only its answer settles
it), `POST /api/inbox/<line>/read` marks one line read and `/unread` makes it new again; each answers with the list as it
is now. Each line says first why it is there (`shared/inbox-reason.ts`): "Asked you", "Needs your OK", "Mentioned you",
"Replied to you", "Messaged you", "Needs a look", "Finished" or "Shared with you". Most follow from the line itself; a
mention, a reply to the person, a share and a board item's question carry `InboxItem.reason`, because only the server
can tell them apart. The app lists the lines in two groups: **For you** (what waits on the person or names them, the
only lines the Inbox's number counts) and **Activity** (finished work and shares, which make the Inbox row bold, or dot its button, and
are never counted). Outside the team layout the app shows the list in the right panel, opened from the card, the badge
or the person's own row under People: rows with each line's quick answers, a reading view with the reply, and a sheet
at phone width. An opened line is read after two seconds on screen with the window focused, or at once when the person
answers it, with "Marked as read · Undo"; it keeps its place in the list, read or settled, until the person picks
another. Answering from a row answers the copy's card or replies to the line, through the same routes as in the chat.
In the inbox conversation one card sits under the newest line that needed the person (`InboxView.anchor`) and updates
in place. The inbox's task carries `inboxChangedAt`, which moves whenever the list changes; a client showing the list
reads it again then.

**The representative.** When a message asks something a fact the person already shares with the team answers, their
inbox's bot answers it for them (`server/host/representative.ts`); the answer goes back like a reply, as "Ben's
assistant answered …" (`relay.kind: "assistant"`), and the line shows the question, the answer and that a reply corrects
it, with the one notification saying so. What it reads is built by the server, never chosen by a model:

- **Busy times** from the person's own Google Calendar connection, when Google Calendar is each person's own on the team
  and they connected theirs (`person-calendar.ts`): start and end only, never a title, place, description or guest. It
  is the one use of a member's own connection outside their own turn, and it reads nothing else of it.
- **Shared notes**: the team layer (`workspaces/<bot>`) of the inbox's bot and the bots the person owns that everyone on
  the team sees; never a member layer, a room's, About you or a private chat.
- **Work status**: those bots' status and the titles of their shared conversations that are working.

It has **no tools**: one text call on its bot's engine (`SideJob` `"representative"`, `generateText` only, never an agent
process). Its answer must be JSON `{"answer"}` or `{"wait": true}`; anything else waits. Code holds back what only the
person can say, before any model call: anything not a question, and a question that decides, approves, agrees, promises,
commits, books, sends or shares, reaches outside the team, or asks about something private (English and German words);
and after it, an answer that speaks for the person's will ("Ben will…", "approved"). Asks and approvals never reach it,
nor tags of the person in a teammate's words that are not a question.

**Refused, in words a bot repeats:** someone who left ("Carl has left Acme…"), nobody of that name (the people are
listed), two of that name, the person the bot is already talking with, a person who cannot use this bot, someone with no
inbox here, and more than 10 passes an hour from one conversation (answers from an inbox included).

**People.** The composer's @ list offers the teammates after the bots, with their picture and a "Person" tag. The
earlier layout's sidebar shows the team's people as a row of faces above the bots: your own face opens your inbox, a
teammate's opens a direct conversation. Use the @ button there to mention them in the current chat. On older servers,
pressing a face still mentions the person directly. Each person is tagged by their whole name, and by their first name
when no other teammate shares it (`shared/person-mention.ts`). A tag a bot shares is the person's: "@Ben" reaches Ben
even with a bot called Ben, and that bot is not told it was named; only a longer bot name ("@Ben Bot") reaches a bot.
A bot made or renamed with a person's name says so once in its own chat, and the Chief's `create_bot` result warns
(`server/host/bot-name-clash.ts`). In the earlier layout, deleting a Chief of Staff offers to archive it instead, which
keeps its chats. A bot's turn is told the team's people (names and admin roles; not the person it talks with), that
`message_person` reaches their inbox, and that a tag already did. Needs you lists the inbox's messages the person has
not opened and that still wait (`kind: "message"`); the app opens the inbox on the person's first arrival of the day
when something waits there. The state is ids, names and short excerpts, in `person-inbox.json`; a member who leaves
takes their inbox with them.

On a My Cloud and on a desktop there are no team people: the @ list shows bots, `@you` and the profile name tag the one
person as before, and `message_person` and the inbox do not exist.

## Who is here

A dot on a teammate's face says they are here now: on their row in the list and in Search, and in the earlier layout's
People, which lists them first after you; there a screen reader hears *"Write to Ada. Here now"*. In the earlier
layout a bot's shared chat and a group chat show at the right of their header the faces of the others who have that
conversation open right now (*"Ada and Ben have this open"* to a screen reader). A private chat shows none of it.
Nothing says when someone was last here, and nothing says who is typing.

- **Here.** A person is here while one of their sessions has the event stream open (`GET /api/events`), or a window of
  theirs said so in the last 45 seconds, and for 45 seconds after the last of those ends, so a reconnect or a phone in
  the background for a moment changes nothing. It is kept in memory only (`server/team-presence.ts`) and nothing about
  it is written to disk. A restart forgets who was here until their apps reconnect.
- **What the app sends.** `POST /api/presence/here {tab, threadId}` (any team session): `tab` is the window's own id,
  `threadId` the conversation it shows, or null for none, a hidden window or a private chat. It is sent when the
  conversation changes and every minute while the window shows. A window not heard from for about three minutes no
  longer shows anything.
- **What comes back.** `GET /api/team/people` gives each person `here`. On the event stream, outside the replay buffer
  (frames with no `id`): `team.presence {email, here}` to everyone signed in, at most one every 5 seconds per person,
  with the state it ends in, and `thread.presence {threadId, people}` to the people listed, at most one a conversation
  every 0.75 seconds. `team.people` (replayed, like any frame) says someone joined, left or changed role: the app reads
  the people and its own session again, so a role the Admin changed shows without reopening the team. A stream that
  reconnects without its replay reads the people again and sends its window again. Types: `shared/team-presence.ts`.
- **Private means private.** A conversation counts only when more than one person can read it (the team's or a group
  chat's audience, with nobody's own MausBot in it) and the person sending can read it; anything else, a private chat
  above all, is taken as no conversation and is never kept. Each list is checked again as it is sent, against who may
  read the conversation then (`VisibleSet.thread`). So nobody, the Owner and every Admin included, learns from
  presence that a person has a private chat open, which bot they talk to privately, or that a private chat exists: that
  person only counts as here. `server/cloud-team-presence.e2e.test.ts` proves it from a member's and an admin's side.
- **The People list itself** says *"Loading people…"* while it loads and *"Couldn't load people"* with **Try again** when
  it cannot, and at phone width choosing a person closes the full-screen list.
- **Older apps and servers.** A server that sends no `here` on the people list gets no `POST /api/presence/here` and the
  app shows nothing of this; an older app on a newer server still counts as here by its stream and ignores the frames.

On a My Cloud and on a desktop there is one person: no People list, no presence, nothing sent.
## When you are away

A member who has no live stream on the team (no app or phone open on it) is away, and three things reach them by one
email, which the Admin sends (openmaus-cloud docs/team-cloud.md "When you are away"): a teammate or bot mentioned them
or passed them a message; a question, approval or sign-in waits on their answer (routed to them, or in their own private
chat) for at least 5 minutes; work they asked for in a shared chat or group chat, or a routine's report routed to them,
finished or failed. The first thing opens a 10-minute window and everything in it goes in one email; finished work is
left out when a question or mention from the same conversation is in it, and is told once per conversation per stretch
away. At least 30 minutes between two emails, at most 6 a day, and never the same thing twice. Coming back before it
goes, answering, opening the line, or reading the conversation the work finished in drops it. `server/host/team-away.ts`
decides; `team-away-events.ts` says what is worth one; "away" is one function (`here`) so presence can replace it.

What leaves the machine is `POST /api/cloud/machines/team-away`, signed with the bootstrap secret (`omb-team-away-v1`):
`{ v: 1, notices: [{ id, to, language?, items: [{ kind: "mention" | "waiting" | "finished" | "failed", key, who?, place?,
routine?, private? }], more? }], prefs?: [{ to, on }] }`. `key` is a SHA-256 of what it is about; `who` a teammate's or
bot's name; `place` a group chat's or the bot's name. Never a message's words, a title or an id. From someone's private
chat an item names no bot and no place (`private: true`; a teammate who wrote to you is named). Each person turns these
off with "Email me when I'm away" in Settings, with About you (Your account in the team layout; `GET`/`PUT
/api/me/away-emails`, kept in `people/<person>/away-emails.json`, which leaving deletes) or with the email's stop link; the
Admin's answer lists who is off, and the switch follows. An older Admin's 404 pauses asking for an hour. The email's button
opens the team's page on the Cloud site (`/cloud/team/<id>`), not a chat. Nothing of this runs off a team.

## What is not closed here

- **A group chat's waiting lines.** A group chat queues every line while it works, and only the asker or an admin stops
  it, but its queue is still shown only to each line's own writer.

- **Saved logins per member.** A login saved from a sign-in card is the team's (an Admin saves it, for every bot in the
  team); per-member saved logins are not built. Sign-ins a member makes in their own browser stay in it (above).
- **A secret typed into a card outside a private chat.** In a bot's shared chats and group chats the card is entered by
  whoever looks after the bot there (the Admins when nobody does), and what they type is the team's, for that bot
  everywhere, as before; only a private chat's secrets are the person's own.
- **The new browser engine and temporary browsers in a box.** The new engine (`browserEngine.engine: "chrome"`, off by
  default) starts Chrome itself over a pipe and is not boxed; a temporary browser is boxed, but a file a turn uploads
  into it is not reachable from its box.
- **Per-member engine sign-ins.** Every audience's engine signs in as the team (its key through the broker, or the
  team's sign-in files in each engine home, above); a member cannot sign an engine in as themselves, by design.
- **Removal without `member-left`.** Without the Admin's `member-left` request (above), removal takes effect at the next
  roster check (about 6 minutes), and nothing is deleted, handed over or taken off a bot.
- **Someone invited who never opened the team.** The machine first learns of a member at their first pairing, so until
  then they are in no People list, and nothing says they joined (`team.people`): the Admin sends no roster and no
  "joined" of its own.
- **Team files without a box, and the cap for bots.** Without the bot box nothing keeps Team files read-only for a bot:
  any bot's shell can write it, and its changes are still recorded. The 5 GB cap holds for the page at every upload, but
  for a bot only when its turn starts (the folder is then read-only for every bot until someone removes files), so one
  turn can write past it.
- **The team's folder without a box, and outside a conversation.** Without the bot box a shell in any chat writes the
  bot's own folder and reads every conversation folder, as it reads engine homes (next). A bot's MCP server the server
  starts outside any conversation (a configured server's probe or its app connections) keeps the bot's own folder
  read-write. A room's turn that works in the bot's own folder can still add files beside the team's notes, which every
  turn of that bot can then read.
- **Engine homes without a box, and engines outside the list.** Without the bot box (bubblewrap refused, or switched
  off) a shell reaches every file of the server's user, engine homes included; only the box keeps them apart. An engine
  whose sign-in file is not named in `engine-homes/layout.ts` starts signed out in every audience's home. Engines
  installed into the server's HOME by hand are not reachable from a team turn's box; the image's are.
- **An engine that replaces its sign-in file by renaming.** Inside a box the rename is refused (the team's file is bound
  there); an engine that does not then write in place keeps a refreshed token for that process only.
- **What a bot keeps per bot, not per audience.** Its data sheet, the skills it stages and its own profile are the bot's
  (the team's), whichever chat wrote them; a routine is its place's (above, "Routines"). The Owner's whole-machine
  export leaves every member's private chats out (above), the Owner's own too: an export is the team's, never anyone's
  alone.
- **Own apps after the team changes its Composio key.** Saving, removing or replacing the team's key leaves every
  member's own apps to be connected again. What they connected before stays where it was made (the connected-apps
  service, or the earlier project) and is not erased from here.
- **A member who leaves a team on the connected-apps service.** Their installation's token is forgotten here, but the
  installation and its connections are not erased at the service. With the team's own key their connections are
  removed from the project.

## The desktop app and a team it was invited to

- **`openmausbot://team/<team id>`** (the join page's Open in the MausBot app; `electron/team-join.mjs`): the id only. Main
  opens the team as the verified session lists it: signed in as the same address it reads the session again at once and
  opens the team; signed out it starts its own browser sign-in and opens the team once signed in; signed in as someone
  the team isn't listed for, main's own dialog says so and offers to sign in with another address (Add another account:
  the one in use stays signed in). A link left waiting is dropped after 30 minutes. `openmausbot://cloud` is unchanged.
- **Landing** (`landing` in the Admin's session: no Cloud of the account's own, invited into a team): the window moves to the
  team only on a sign-in this app just saw, the first on this device (`team-landing.json` keeps the accounts signed in here
  and the teams opened here), with no place of the person's own on screen (My Cloud, a remembered place); then once. Any
  other time, the team is in the rail and the window stays. No plan is pushed meanwhile: no trial card, no Start free trial
  in Settings (`cloudPlanView` `invited`).
- A sign-in the link started that finishes as an address the team isn't listed for says so, with the way to sign in with
  the other address, never nothing.
