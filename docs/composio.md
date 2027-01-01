# Connect apps through Composio

OpenMausBot uses one Composio key and one reusable Composio Session: a project key (`ak_`), or your personal key (`uak_`) for the apps you see on composio.dev (see [Your personal key](#your-personal-key-the-same-apps-as-on-composiodev)). That key is the only Composio credential users need to provide. The Session enables Composio's multi-account mode with explicit account selection, so one OpenMausBot installation can keep several Slack, Gmail, Calendar, or other accounts connected without silently replacing the first one.

## Packaged desktop app

1. Open your project's [API Keys page](https://dashboard.composio.dev/~/project/settings/api-keys) in the Composio Dashboard (sign in or create a project first if asked).
2. Create a project key there if the project has none, then copy it (it begins with `ak_`). The `ck_` key on the personal **Sessions & API Key** page is a different key and won't work.
3. In OpenMausBot, open **Settings → API keys** and save it under **Self-host connected apps → Composio key**. To use the apps you see on composio.dev instead, save your personal key there (see below).
4. Open **Connected apps** and choose Gmail, GitHub, Slack, or another service. Enter a unique label such as `work` or `personal`, then finish the authorization in your normal browser.
5. To connect another account for the same app, choose **Add account**, give it a unique label, and finish the second authorization in your browser.

The Connected tab lists every account separately, by the label you gave it. An account without a label goes by its name in the app, such as its email address or login, where you signed in at the app and Composio knows one, and by its Composio ID otherwise. Two accounts that would read the same also show their IDs. Bots are told labels and IDs, never these names. **Disconnect** removes only the account named on that row and withdraws its permission at the provider (see [Removing an account](#removing-an-account) for Google). OpenMausBot asks for a label for every new account and configures Composio to require explicit selection when more than one account could run a tool; a new OAuth flow never silently becomes the default for an existing connection.

The desktop app validates the key before saving it. The key is encrypted using Electron's operating-system-backed `safeStorage`; the local JSON configuration stores only the non-secret Composio user and Session identifiers.

## MausBot Cloud

A MausBot Cloud plan includes connected apps: there is no key to add. At every start a Cloud home's server makes sure it has its own installation on OpenMausBot's managed connection service, the same one the packaged desktop app registers with (`server/cloud-connected-apps.ts`, sharing `electron/managed-composio.mjs` with the app):

- The first start registers the installation (`POST /v1/installations`) and keeps its token in `connected-apps-installation.json` in the data folder (`/data/.openmausbot`), owner-only (0600). The token is never written to `config.json`, sent to a client or logged.
- Every later start serves that token at once and checks it with `GET /v1/me`. Only a refusal (401) registers a new installation; an outage or a rate limit keeps the token, so the Cloud's connected accounts are never stranded.
- A token is sent only to the service that issued it. The service's earlier address (`openmausbot-composio.milindsoni201.workers.dev`) and `mcp.mausbot.com` are the same service, so a token from either is kept, for the Cloud's own installation and for each Team Cloud member's.
- While the Cloud has no token (the service is down or refuses new registrations), the server keeps booting and serving, Connected apps says the service is temporarily unavailable, and it tries again after 30 seconds, then 1, 2, 5, 10 and every 30 minutes, with some jitter.
- The file never goes into a backup or a move to another computer, and a restore keeps the Cloud's own (`server/workspace-backup-policy.ts`): its connected accounts belong to that installation.
- A Composio project key the owner saves under **Self-host connected apps** still wins, and while it is saved the server sends the service nothing, not even its start-up check. Clearing it returns to the included service, within about a minute.

The built image uses the default service; `OMB_COMPOSIO_BROKER_URL` names another (a staging service, or a closed port in CI). The server run from source registers only with an explicitly named service, so development and tests never create installations on the real one.

## App events

An app-event automation runs a bot when something happens in a connected app: a new Gmail message, a Slack
message in a channel, a HubSpot deal changing stage. It uses Composio triggers through the managed service, on
the desktop, a headless server and a Cloud alike:

1. `trigger` (`action: "create"`, `when: "app_event"`) or the editor saves the automation in `app-triggers.json` in the data
   folder and creates its trigger on the service (`POST /v1/triggers`), which checks that the connected account
   belongs to this installation. A Gmail filter (from, subject, label, words) becomes Gmail's own search, so
   other mail never arrives; other apps match the filter as events arrive.
2. Composio posts each event, signed, to the service, which queues it per installation for up to 7 days.
3. The server long-polls the queue (`GET /v1/events`, 25 seconds at a time) while it has an automation switched
   on. Each event becomes a routine run, with the event fenced as untrusted data. A burst shares runs: at most 3
   waiting runs per automation, up to 20 events each. The cursor that acknowledges events moves only after the
   run is saved, and a redelivered event is recognised by its id, so each event runs once.
4. The server compares its automations with the service at start and every 15 minutes (hourly while all are
   paused) and fixes any difference by itself: a lost copy is made again, an unwanted one is removed, on/off is
   matched. An expired connection shows as **Needs you** with **Reconnect**. Composio ties a trigger to one connected
   account and signing in again makes another, so after **Reconnect** the automation gets a new trigger on the new
   account and goes on with that (see [When a provider signs an app out](#when-a-provider-signs-an-app-out)).

| | Desktop | Paid Cloud |
| --- | --- | --- |
| Events kept per day (UTC) | 500 | 2,000 |

A Cloud counts as paid once its server presents the Admin's signed grant (`OMB_CLOUD_CONNECTED_APPS_GRANT`).
Events over the limit are not run; the automation shows how many were skipped today and why. A bot that watches a
whole inbox ([Watching an app](memory.md#watching-an-app)) uses the same daily limit as the automations; what an event
over it would have told, its hourly check finds. Of the mail in a conversation nobody follows, a bot that only follows its
own emails uses nothing.

An event from Gmail or another polled app can take up to 15 minutes, the shortest check interval on
Composio-managed sign-ins. A server that uses its own Composio project key cannot watch apps yet: `trigger_info`
(`action: "events"`) and the editor say so, and a schedule that checks the app, or a webhook, does the job instead.

## Keeping traffic off the managed service

**With your own project key saved**, the desktop app and a Cloud home do not register or check in with OpenMausBot's managed service, and connected apps go to Composio directly. An app-event automation made before the key was saved can still be paused, deleted or restored, but only here: its copy on the service is left alone and removed if you later go back to the service.

**`OMB_COMPOSIO_BROKER=off`** in the environment of the desktop app, a server or a Cloud home turns the service off whether or not a key is saved: no registration, check-in, tool calls or app events. Connected apps then need your own key, and show the setup message until there is one. A saved installation is kept for if the switch is removed. `OMB_COMPOSIO_BROKER_URL` is not a switch: left blank it means the default service.

A Team Cloud's per-person apps (**each person connects their own**) follow the same rule. With the team's key saved, each member is their own Composio user in the team's project (`omb_member_…`, made from the team's id and a hash of the person, never their address), and their connect links, connections, tool calls and disconnects go to Composio with the team's key. A member who leaves has that user's connections removed from the project; if Composio can't be reached then, it is tried again at the next start. App events are not available for them, as for the team's own apps with a key.

Connections do not carry between the service and a project, or between two projects. After the team saves, removes or changes its key, a member's app shows as not connected, their page and their bot say to connect it again, and nothing is an error. An installation a member made on the service before the key was saved is left there, unused and not erased, and is theirs again if the key is removed; the Admin's signed read counts them (`appsLeftOnService`). Connections made in a project stay in that project when its key is removed or replaced.

With the switch off and no key, a member's own apps can't be connected: their page and their bot say an admin needs to add the team's Composio key.

## Scoped key permissions

A default project API key works without additional configuration. For a least-privilege scoped key, grant:

- **Sessions:** read and write
- **Toolkits:** read
- **Connected accounts:** read and write

Connected-account write access is required so **Disconnect** can remove the connection and withdraw the provider's permission.

## Running from source

Set the key in the server environment:

```sh
COMPOSIO_API_KEY=ak_your_project_key pnpm dev:server
```

The browser-only development UI can also save a key to the owner-only `~/.openmausbot/config.json` file. Using the environment variable is preferred for headless and shared development machines.

OpenMausBot uses the Composio user that already holds the project's connections when exactly one does, and asks you to choose when several do (see below). Only a project with no connections at all gets a stable random user identifier for the installation (`openmausbot_…`). It stores the returned Session identifier and reuses that Session across launches. No Gmail, GitHub, Slack, or other provider tokens are stored by OpenMausBot; Composio owns their connection lifecycle.

## Apps already connected in your Composio project

Composio keeps each connection under a Composio user, and a connection can't be moved to another user. Composio documents no single "dashboard user": apps connected from its dashboard often sit under `default`, but the CLI, your own code or another teammate may use other ids (such as `pg-test-…`), and Composio's advice is to look at each account's `user_id` ([docs](https://docs.composio.dev/docs/authentication/session-cant-find-account)). So `default` is not a promise that OpenMausBot shows everything the dashboard shows. OpenMausBot reads the project's connected accounts across all users, private and shared ones (`account_type=ALL`; without it Composio returns private accounts only) (at most 10 pages of 50) and groups the active ones by user: user id, app slugs and counts only, never an account's credentials. It does this when you save a project key, when you open **Apps**, and when you open the key's row in **Settings → AI → Other services**. Apps and Settings reuse a read for 3 minutes; a key save and a switch always read afresh.

- If this computer's current user has active connections, or is the one you picked yourself, it stays as it is. A user you pick (including **Switch back**) is remembered and never replaced automatically.
- Otherwise, when you save the key, if exactly one user in the project has active connections and the listing is complete, that user is used at once (as in v0.1.195): its apps show as connected and your bots can use them, with nothing to connect again. At any other time, opening Apps or restarting never switches by itself: another user's connections are only offered, below.
- Otherwise (several users, `default` among them or not, a listing cut short, or accounts Composio names no user for) nothing is guessed. **Apps** shows **Your Composio project has apps under other Composio users** with each user's id, number of apps and app names, and **Use these** beside each; the key's row in Settings lists the same users.

OpenMausBot never leaves a user with connections by itself, and never starts using another Composio user's connections after a key save without you choosing them: that user may be another person in the same Composio project.

Choosing another user only changes which one this computer uses; nothing in Composio is deleted or revoked, and **Switch back** returns to the user used before. When the chosen user connected an app with one of your own auth configs, OpenMausBot names that config in its Sessions and turns **Tool Router** on for it, since a Session sees an account only through its auth config; when it can't, the row says which apps need connecting again. An app with more than 10 active accounts under one user is named in the row: a Session can use at most 10 of them.

Bots whose connected apps are on and not limited to a list use the newly available apps at once, as with any new connection. A bot limited to specific apps keeps its list; add the apps under its **Access** settings.

**Remove** on an app or account of such a user (any user OpenMausBot did not make, `default` included) only hides it on this computer: it is not deleted or revoked in Composio and still shows, and still works, in Composio's dashboard and anywhere else that uses that user. The Session is made again without that app (`toolkits.disable`), or pinned to the app's remaining accounts (`connected_accounts`). If Composio refuses that Session, nothing changes and the app stays in use, with Composio's answer shown. Connecting that app again here brings its accounts back. A dead account is never deleted from your project when a new sign-in reuses its name: the new account gets the name with a short suffix. Bots can't remove such a user's connections either (its Sessions are made with `enable_connection_removal` off). Accounts of this app's own users are removed and revoked as before.

A Team Cloud, or a self-hosted server more than one person signs in to (members, a second admin, or an admin entry for a whole `@domain`), never does any of this and does not even list the project's accounts, because every member's bots would then get that person's apps; members keep their own `omb_member_…` users, which are never offered. With the managed service there is nothing to choose. App events are not available with your own key, so nothing there follows the chosen user.

## Your personal key: the same apps as on composio.dev

A project key shows one Composio project's apps. The apps you connect for yourself on composio.dev, in Composio's own app and in clients that use Composio Connect (Claude, ChatGPT, Cursor) sit somewhere else: your organization's **Composio For You** store. To use exactly those in OpenMausBot, save your personal Composio key (it begins with `uak_`) in the same field instead of a project key. The easiest way is **Sign in with Composio** under the key field: OpenMausBot opens Composio's own approval page in your browser (the same sign-in `composio login` uses: `POST /api/v3.1/cli/create-session` with scope `user`, the dashboard's `?cliKey=` page, then `GET /api/v3.1/cli/get-session` until it is linked), waits up to 10 minutes while you approve it, and saves the personal key it gets back exactly as a pasted key is saved. The sign-in is bound to a secret only this computer holds, so the approval link alone can't fetch the key. The composio.dev dashboard shows no personal key to copy: the consumer MCP key (`ck_`) under **For You** is for MCP clients, and the keys under **Platform** are project keys (`ak_`). If you already have a personal key, for example from Composio's CLI after `composio login`, you can paste it instead; Composio's CLI may keep it in your system's keychain rather than in a file. Pasting a `ck_` key or anything else is refused with these same directions. Sign in with Composio is not offered where a personal key isn't (a server several people share).

When you save it, OpenMausBot does what Composio's CLI does ([consumer agents](https://docs.composio.dev/docs/consumer-agents)):

1. Checks the key (`GET /api/v3.1/auth/session/info`, header `x-user-api-key`). An expired or revoked key is refused and nothing is saved.
2. Lists your organizations (`GET /api/v3.1/org/list`, every page). With none, it says so. With several, it uses the one the key's own session is in; when the key names none, the key is saved but not used until you choose one under the key in **Settings** (the same place moves the key to another of your organizations later).
3. Finds that organization's For You project and the Composio user your apps are kept under (`POST /api/v3.1/org/consumer/project/resolve` with `x-org-id`: `org_id`, `project_nano_id`, `consumer_user_id`).
4. Makes a Session for that user. Every later call (the Apps list, connecting, removing, and your bots' tool calls) is sent with `x-user-api-key`, `x-org-id` and `x-project-id`, from this computer's server only: the key never reaches a bot's engine.

What you then get:

- **Apps** lists the apps of your For You user, read with `GET /api/v3.1/connected_accounts?user_ids=<your user>` page by page: the same as composio.dev. An app you connect on composio.dev shows here on the next refresh (opening Apps reads again).
- **Connect** here starts the sign-in for that same user (`POST /api/v3.1/tool_router/session/{id}/link`), so the new app shows on composio.dev too.
- **Disconnect** here deletes the account in Composio (`DELETE /api/v3.1/connected_accounts/{id}`), so it goes from composio.dev and from everything else that uses your For You apps; the dialog says so. One you remove on composio.dev goes from here.
- Your bots use those apps the same way as with a project key: every bot whose apps are not limited to a list can use them, with nothing to connect again. Bots still can't delete your accounts themselves.
- Settings says which store is in use. A project's apps and your For You apps are kept apart by Composio and can't be merged: with a personal key in use, apps in a Composio project are not shown, and the other way round. To switch, save the other key.

The personal key is kept exactly where the project key is: the desktop app's encrypted key store, or `config.json` (readable by your account only) on a server. As with every key OpenMausBot saves, a bot with full access to this computer can read it, and with it reach your For You apps directly.

Composio marks the resolve route internal: it is in their guide and CLI but not in the public API reference, so it may change. App events (automations started by a new email and the like) still need the managed service.

**Servers several people use.** A personal key opens one person's own apps, so a Team Cloud, a server more than one person signs in to (members, a second admin, an admin for a whole `@domain`) or one with a guest signed in never uses it: saving one is refused, and one saved earlier is kept but not used while that is so (Settings says why). Each member there keeps their own apps as before. A personal key also stays on this computer when connections move to My Cloud: paste it there too.

Without a personal key, the **Composio Connect** tile under **Apps** reaches the same For You apps through Composio's hosted MCP sign-in: one connection carries every app authorized there, and every bot whose MCP servers are not limited to a list can use it. It does not fill in the individual app cards.

Sessions created by older OpenMausBot versions are upgraded in place by creating a multi-account Session for the same stable Composio user. Connected accounts belong to that user, so existing grants remain available while the new Session adds explicit multi-account routing. Each toolkit is capped at five usable accounts.

## Multiple Google and Slack accounts

Yes. Gmail, Google Calendar, Google Drive, and the other Google toolkits can each hold multiple labeled authorizations, and Slack can hold multiple labeled workspace/account authorizations. Accounts are scoped to the OpenMausBot installation's stable Composio user and appear by alias and connected-account ID in **Connected apps**.

If a provider or restricted Composio project policy prevents another authorization, the safe fallback is a separate OpenMausBot installation/configuration using its own Composio project key, which gives it its own Composio user; a second personal installation on the same project key picks up the earlier installation's user instead. Re-authorizing the same single-account Session is not a safe workaround: it can change which grant is selected. Do not share raw provider tokens or place them in bot prompts.

The hosted/managed connected-apps broker exposes the same account-aware response shape and account-specific removal routes as the self-hosted project-key mode; it does not send broker or provider credentials to the renderer.

Each bot can be kept to some of those accounts: open the bot's settings, then **Access**, turn on **Limit this bot to specific apps**, and under an app with two or more accounts tick **Accounts this bot may use**. The bot's calls that name another account are refused, its app-event automations can watch only the allowed accounts, and an automation whose account is later taken off the list starts no runs.

## Tool argument names come from each tool's schema

Every Composio tool advertises its own argument names, and two tools of the same app do not have to
agree on them:

- `GOOGLESHEETS_VALUES_GET` takes `spreadsheet_id` and `range`.
- `GOOGLESHEETS_BATCH_UPDATE_VALUES_BY_DATA_FILTER` takes `spreadsheetId`, `data` and
  `valueInputOption`.
- `GOOGLESHEETS_BATCH_GET` mixes both conventions in one schema: `spreadsheet_id` beside
  `valueRenderOption`.

Read the schema a tool advertises before the first call and use exactly those names. A call whose
arguments do not fit the advertised schema is refused before it reaches the app, and the refusal
names the tool and the first problem with the arguments, for example:

    Tool arguments do not match the advertised input schema: GOOGLESHEETS_VALUES_GET: must have required property 'spreadsheet_id'.

That refusal is about the shape of the call — the name and type of its arguments. It says nothing
about access, permissions or the account: a refused call does not mean the sheet, the mailbox or the
file is unreachable. Fix the argument names and call again.

The account to call with is chosen beside the tool, not inside the arguments: `account` names the
connected account for the call and is not one of the tool's arguments. With several accounts
connected for one app, a call needs one.

## Permissions the default connection does not ask for

Each app you connect uses the Composio project's authorization for that app. Unless you set up your own, that is the Composio-managed one, which asks the provider only for Composio's default permissions. Some actions need more. In Gmail:

- **Filters, the vacation responder, IMAP and POP settings** need `https://www.googleapis.com/auth/gmail.settings.basic`.
- **Forwarding addresses, send-as aliases and delegates** need `https://www.googleapis.com/auth/gmail.settings.sharing`.

Without the permission, Google refuses the call with `403 ACCESS_TOKEN_SCOPE_INSUFFICIENT`. Reconnecting the account does not help: the consent screen asks for the same permissions every time. OpenMausBot adds a note to that refusal, so the bot tells you what to change instead of retrying.

To grant the permission:

1. In the [Composio Dashboard](https://dashboard.composio.dev), open your project's **Auth Configs** and create an auth config for the app (for example Gmail) that uses your own OAuth app credentials.
2. Add the permissions you need to it and keep it enabled.
3. In OpenMausBot, open **Connected apps** and reconnect the account. The consent screen now asks for the added permissions.

OpenMausBot uses your project's own auth config for an app automatically, in place of the Composio-managed one. If there are several enabled ones for the same app, it uses the most recently created, and it skips disabled ones. Google may require your OAuth app to list the added permissions on its consent screen, and to be verified before people outside your organization can grant them.

On a MausBot Cloud plan, connected apps run through OpenMausBot's managed connection service rather than your own Composio project, so you cannot add permissions yourself; ask OpenMausBot support instead.

## Files a tool takes

Composio runs app tools on its own servers, so a tool that takes a file (Google Drive's `GOOGLEDRIVE_UPLOAD_FILE` with `file_to_upload`, a Gmail attachment) reads it from Composio's file storage by `s3key`, never from this computer. A bot gives such a field the full path of a file (`C:\Users\…\report.pdf`, `/Users/…/report.pdf`, or that path as the `s3key` of a `{ name, mimetype, s3key }` object), and the harness (`server/connector-files.ts`) uploads it:

- **Which files.** Only a file in the bot's working folder or Local VM folder, or one attached to this conversation (by its exact path: never the attachment store as a whole, which holds every conversation's and every team member's files). Never a file in a hidden folder (`.ssh`, `.aws`, `.config`, any dotfile) below the bot's folder or the home folder, nor in the app's own data (`DATA_DIR`, the desktop app's data folder) unless the bot's own folder is inside it, as its workspace is. Such a file is refused with the reason and the call does not go out.
- **Anything else goes as it is.** A value that is not an existing file in those folders (a Dropbox path such as `/Apps/report.pdf`, `/images/logo.png`, text that starts with `/`, anything with a line break) is sent unchanged, with no refusal.
- **When.** The files are read before the call's checks and listed in full (name, path, size) on a "Send on your behalf?" card, ahead of the arguments it cuts at 400 characters. They are uploaded only after the last check before sending, so a call refused there, or whose permission or turn ended meanwhile, uploads nothing.
- **Where.** The harness asks for an upload link (`POST /v1/files/upload` on the managed service, which gives one only for a toolkit the installation has a working connection to; Composio's `POST /files/upload/request` with your own project key). It puts the bytes only to an HTTPS link on Composio's storage (`*.composio.dev`, AWS S3, or Cloudflare R2; with `OMB_COMPOSIO_API`, that backend's origin), never following a redirect. The call then carries `{ name, mimetype, s3key }`.
- **Failures.** A failed upload is refused with what failed, and nothing is written to the app. When Composio still cannot fetch a call's file (`Failed to download file with s3key …`), the bot is told to give a local path instead of an invented key. At most 10 files per call. Plain text needs no file: `GOOGLEDRIVE_CREATE_FILE_FROM_TEXT` takes the text itself.

The managed service needs the updated broker as well as the updated app for this.

## Apps with no Composio-managed sign-in

Some apps, such as Xero and Buffer, have no sign-in that Composio provides: they connect only through an auth config holding your own OAuth app. Without one, Composio answers "Composio does not manage auth for toolkit … and no auth config without required fields is available".

With your own Composio project key, create the auth config in the Composio dashboard (**Auth Configs → Create**), keep it enabled, then connect the app. Nothing else is needed:

- A Tool Router Session uses one of your auth configs only while that config is *enabled for Tool Router*. A config you made yourself can have that off, and the dashboard may not show it. When an app is connected (its Connect card appears, you click **Connect**, or a bot's call to it fails for want of a config), OpenMausBot turns it on for the app's config through Composio's API. It changes nothing else in your project, and nothing for apps you don't connect.
- OpenMausBot then names the config in its Session (`auth_configs`), changing the Session in place, so a bot that is already running keeps its tools and picks the config up on its next call. If Composio won't change the Session, a new one is made under the same Composio user, so existing connections stay.
- If an app has several enabled auth configs, OpenMausBot uses the most recently created and tells the bot which one in the card's tool result.
- OpenMausBot reads your project's auth configs at most once a minute, and again right away when Composio reports a missing one, so a config made while a bot is working is found on the next try. If they cannot be read, the Session keeps the ones it last read; if Composio refuses a config, connecting that app says what Composio said.

An account you connected in the Composio dashboard belongs to a different Composio user than OpenMausBot's, so OpenMausBot does not see it: connect the app once from OpenMausBot.

A bot can also name one auth config for an app: `COMPOSIO_MANAGE_CONNECTIONS` with `"auth_config_id": "ac_…"` next to a single toolkit, or `toolkits: [{ "name": "xero", "action": "add", "auth_config_id": "ac_…" }]` (`auth_config_override` is read as well). OpenMausBot adds `auth_config_id` to the tool's description so bots can see it. It checks the id in your project before it shows the Connect card (it must exist, belong to that app and be enabled) and keeps the choice in `composio-auth-configs.json` in the data folder, so later Sessions use it while it stays usable.

OpenMausBot's managed connection service (the desktop default and MausBot Cloud) runs on OpenMausBot's own Composio project, which cannot use an auth config in yours. For such an app it says so in one line: add your own Composio project key in **Settings → API keys**; OpenMausBot then uses your auth config for that app from that project.

## Browser authorization recovery

The web UI reserves an authorization tab during your click, before requesting
the link. If the browser still blocks it, use **Open authorization page** in
the Apps modal or connector card. **Continue** / **Open again** reuses the
pending link instead of creating another account. Links stay in UI memory only;
after ten minutes, retry requests a fresh link, as required by
[Composio's connection lifecycle](https://docs.composio.dev/kb/guide/platform-connected-accounts).

A label is required only when the app already has an `ACTIVE` account (or one
whose status Composio did not report). While no account works, an alias-less
retry gets a unique `omb-retry-…` alias and leaves the other accounts alone.
Asking again for a label held only by an account that is not active (for
example an `INITIATED` sign-in that was abandoned, or a `FAILED` or `EXPIRED`
one) deletes that account, then links a new one under the same
label; a label an active account holds is still refused with 409. The
five-usable-account limit remains; the account being replaced does not count
toward it. Managed installations need the updated broker as well as the
updated app; this is not a client-side bypass.

In **Connected apps**, only an `ACTIVE` account shows the app as connected. An
app whose accounts all stopped working shows **Reconnect**, which removes the
newest stopped account and signs in again under its label; each stopped account
beside a working one has its own **Reconnect**. When a connected-app call fails
because the account is signed out (Composio's `USER_NOT_LOGGED_IN`, a 401, or no
connected account), OpenMausBot adds a note telling the bot to call
`COMPOSIO_MANAGE_CONNECTIONS`, which shows the person a reconnect card. That
tool stays available to a bot with no app grants, and a failed `tools/list` is
retried once and then answered with the last list the connection service gave.

## When a provider signs an app out

A provider can end a sign-in at any time: the person changed a password or withdrew the permission, or the provider's
own limit was reached. Composio then lists the account as `EXPIRED` (or `REVOKED`, `INACTIVE`, `FAILED`), and only the
person can sign in again. OpenMausBot keeps a record of the accounts it has seen working (`connected-accounts.json` in
the data folder: ids, labels, states and times, never a credential), so it knows one that stopped working from one that
never worked.

- **Who is told.** One message, in the person's own chat with the bot that needs the account: one whose automation uses
  it, else the bot that last used it in the past 35 days. It has a **Reconnect** card. When the account has no label and
  another one of the app works, or when more than three are signed out at once, it is one line that points to **Apps**
  instead. A brief that is there for something else says it too, in one row. An app that nothing uses is not mentioned.
  Each time an account is signed out it is said once, by day, and only after a read of the accounts less than 15 minutes
  old says so. Nothing waits for the answer: the bot goes on with everything else.
- **Automations.** One that can't do its work without the account shows **Needs you** with **Reconnect**. That ends by
  itself when the app works again. When the account an app-event automation used is gone and another account of the app
  works, the automation asks for another account instead, and its editor lists the ones to choose from.
- **Reconnect.** Composio makes another account for every new sign-in. When the person signs in to the same app again
  under the same label, everything set up on the old account goes on with the new one: app-event automations (with a new
  trigger), the account chosen for a routine, a bot's limit to certain accounts, and what a routine's checks had already
  read. Disconnecting a working account and connecting it again within an hour counts as the same, and so does a
  reconnect on another computer that shares these apps (a desktop and My Cloud). A signed-out account that is removed has
  an hour too, unless the person began to sign in again; after that what followed it is forgotten. An account with
  another label is another account, and nothing moves to it.
- **How it is noticed.** From any read of the accounts, from an app that refuses a call for want of a sign-in, and from
  an app-event trigger that stopped. With an automation switched on and nothing else reading the accounts, they are read
  about every six hours.

A list of accounts that could not be read whole never counts as a sign-out. On a Team Cloud and a hosted workspace
nobody is messaged: an app there can belong to someone else. With a key that may not list connected accounts
(see [Scoped key permissions](#scoped-key-permissions)) sign-outs are not noticed: only the bot whose call is refused
says so.

## Removing an account

**Disconnect**, **Reconnect** and the removal of a signed-out account delete it at Composio (an account of a Composio user
that OpenMausBot did not make is only hidden here, see
[Apps already connected in your Composio project](#apps-already-connected-in-your-composio-project)). Only an account that works
also has its permission withdrawn at the provider (`revoke_on_delete=true`), since a signed-out one has none left.

Google withdraws everything a person allowed one Google project, in all of its apps
([docs](https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke)). Composio does not say whether
its Google apps share a project, so while another Google app of the same person works (Gmail, Calendar, Drive, Docs,
Sheets, YouTube…), a Google account is deleted and its permission is left in place. The last one is withdrawn. To
withdraw the permission sooner, remove the app at
[myaccount.google.com/connections](https://myaccount.google.com/connections).

## Renderer-neutral connection inventory

Desktop, web, and mobile clients can load the complete account inventory in one request:

```http
GET /api/connectors/connected
```

```json
{
  "configured": true,
  "services": {
    "gmail": {
      "connected": true,
      "pending": false,
      "status": "ACTIVE",
      "accounts": [
        { "id": "ca_123", "alias": "work", "name": "ada@example.com", "status": "ACTIVE" }
      ]
    }
  }
}
```

This operation cursor-paginates both the Session toolkit state and the user's connected accounts directly. It merges no-auth toolkits and the Session-selected account with the full multi-account inventory, without deriving service slugs from marketplace cards, so account visibility is independent of catalog ordering and pagination. If a scoped project key can read the Session but cannot list raw connected accounts, the response safely falls back to the Session-selected and no-auth toolkit inventory rather than making those services appear disconnected. The managed broker provides the same behavior and response at `GET /v1/connectors/connected`; the local server adds the normal `configured: false` empty response when no connection service is configured. Responses expose only connected-account IDs, user-supplied aliases, each account's name in its app where Composio knows one (`name`, for display: calls take an ID or an alias), and lifecycle status—never project keys, broker tokens, provider tokens, or write-only authorization fields.

The existing scoped `GET /api/connectors?services=gmail,slack` operation remains available for lightweight post-OAuth polling and backward compatibility.

## Running code in the apps' sandbox

Composio can run code a bot writes on Composio's own servers (`COMPOSIO_REMOTE_WORKBENCH` and `COMPOSIO_REMOTE_BASH_TOOL`). That code reaches every connected app, and it can put a file in Composio's storage and get back a link that anyone can open without signing in.

- **Not on the managed service.** The managed connected-apps service makes every Session without the sandbox and refuses its tools by name, called directly or inside another tool. Nothing in the app turns it on there.
- **With your own Composio key, at Full access.** A bot set to **Full access** can call the code tools. A bot whose settings limit its connected apps (an app set to read only, or left off) never can, even at Full access.
- **Full access means Full access.** At Full access a run goes without a card, like any other call at Full access, in a chat, in a routine's run and in a routine's script. Only **Ask every time** under **Sending on your behalf** makes each run wait on a card, which shows all of the code; nothing runs until you choose Allow, and allowing one run allows only that run. Where that card has nobody to answer it (a routine's unattended run, a routine's script), the run is refused at once. A guest's, confined or linked-place turn still asks every time. Code over 20,000 characters is refused at every level.
- **Only a direct call.** Code tools named inside `COMPOSIO_MULTI_EXECUTE_TOOL` are refused, because nothing could show you what would run. A batch of several requests in one message is refused whatever it holds.

## File links in a tool's answer

A tool that fetches a file (a download, an export, a mail attachment) is answered by Composio with a link to a copy on its storage, and that link opens for anyone who has it. So:

- With your own Composio key at **Full access**, a file fetch goes without a card, like any other read, in a chat, in a routine's run and in a routine's script, and the link stays in the answer: choosing Full access is the approval.
- On My Cloud, on the managed connected-apps service at **Full access**, in the bot's own conversation with you, OpenMausBot fetches the file itself and saves it in that conversation's folder, under `inbox/apps/<app>/`. The bot gets the file's path, never the link. There is no card, in a chat and in a routine's run. Only the link in the provider's own file entry is fetched; a link in a file's name, a mail or any other text never is. It must be a signed link on the provider's storage (its own hosts, or the object storage it stages copies on), over HTTPS, from a public address, with no redirect followed. A file may be up to 100 MB, and one call saves up to 10 files. A conversation's app files may hold up to 2 GB or 500 files, all conversations' app files together up to a fifth of the disk, and a save never leaves the disk with less free than My Cloud keeps for itself (2 GB, or 15% of the disk if that is more). The saved file gets a name OpenMausBot makes, with an extension only from a list of document, image, audio, video and data types; anything else is saved as `.bin`. App files go when their conversation or bot is deleted; nothing removes them by age. In a routine's run that nobody is watching, a file an app gave (found by where it is, or by its content if it was moved or renamed) is not uploaded to an app or attached to a mail: that send is refused, and the bot is told to say which file is needed. If a file cannot be saved, the bot is told why, without the link. A request that fetches files and also does something else in the same batch, a desktop or self-hosted server, rooms, a routine's script, a Local VM, a team's workspace, and a conversation whose folder no turn has made yet keep the card below.
- Below Full access, on the managed connected-apps service where the file is not saved for the bot, and in a guest's, confined or linked-place turn, a tool whose name says it fetches a file (`…_DOWNLOAD_…`, `…_EXPORT_…`, `…_GET_ATTACHMENT`) shows the approval card by default. In a personal chat you can [remember a single tool](#remember-one-tool-for-one-bot). The card asks **Get a file?** and says the bot will get such a link.
- With nobody there to answer that card, the call is refused at once: in a routine's run and in a routine's script. The bot is told to say which file is needed, so you can ask for it in a chat.
- There, in the answer to a call with neither one-time nor saved permission, a link to a copy on Composio's storage is replaced with a note. A tool that returns one without a name that says so therefore gives the bot no link.
- A link an app gives to a file of its own (a notes app's link to an image on that app's storage) is not Composio's copy and is left as it is.

Files a bot attaches to an app tool (see [Files a tool takes](#files-a-tool-takes)) are a different path: the app uploads them itself and the bot never receives a link to them.

### Remember one tool for one bot

In a personal chat, the owner or an admin can choose **Always allow for this bot** on an eligible file card. The bot can use that exact tool again in other personal chats, including for different files. Anyone with a file link can open it. Remove the entry under the bot’s **Access** settings to ask again.

This choice covers one tool at a time. A batch that fetches several files with that same tool counts as that tool, so the card offers the choice and a saved permission covers the next batch. It does not cover local file uploads, sends, batches that mix tools, rooms, guest requests, shared workspaces or routines. App permissions and the sandbox restrictions above still apply. Code subject to **Ask every time** still requires a decision for each run.

## Per-bot tool grants

The workspace-level connections above say which accounts exist. A second, per-bot layer says which of an app's **tools** each bot may actually call. Open a bot's settings on the desktop, and under **Connected apps** each service can be set to:

- **All tools** — every tool the service offers (the wildcard grant).
- **An exact list** — only the named tools, such as GMAIL_SEND_EMAIL, shown as the granted count.
- **No tools** — the service is listed but grants nothing.

A bot with no grant record at all keeps the legacy behavior: every tool on every connected app it can see. Assigning the first grant switches the bot to exact-tool mode — a service not on the list grants nothing, even when the workspace is connected to it.

**Nothing changes until you assign.** Upgrading OpenMausBot does not alter any bot's access: existing bots keep the all-tools default until someone edits their grants. An emptied grant list is deliberate and means "no tools on any connected app." The one exception is an app a bot's **Apps** switch turns on (its read or write level) that its tool list leaves out: that app gets all of its tools, so a switch that shows an app on always lets the bot use it.

**Imported bots land with no grants.** Shareable packages and team imports never carry grants — an imported bot starts with connected apps off, and any grants it later gets are chosen by the importing workspace. Grants also never appear in exports; only the workspace's own private team backup keeps them.

**A Chief's new bots start with the Chief's apps.** A bot a Chief of Staff creates (`create_bot`, or a team setup) starts with a copy of the Chief's own connected apps, tools, read or write levels and MCP servers at that moment, never more, and the workspace's default access level. It has the Chief's owner and exactly the Chief's audience; on a Team Cloud, an app each person connects still works only for the person whose own request the work is, with their own connection. A bot a person creates keeps the defaults above.

**Gmail and Google Calendar by name.** Besides Composio's search-and-run tools, a bot with Gmail or Google Calendar connected and granted gets plain tools for the common reads and writes, the same on every engine: `gmail.search_emails`, `gmail.read_email`, `gmail.read_email_thread`, `gmail.create_draft`, `gmail.send_email`, `googlecalendar.list_events` and `googlecalendar.list_calendars` (writes only where the bot may write). Claude Code finds them by those names (`select:gmail.search_emails`); other engines show them as `gmail_search_emails` behind their own prefix. Each one runs its Composio tool through the multi-execute tool, so its grant, read or write level and approval rules are that tool's. A routine written on one engine keeps working when its bot moves to another. `gmail.send_email` takes an optional `from`: a send-as address already set up in that Gmail account (Composio's `from_email`); without it the mail goes from the account's own address. Drafts and replies keep the account's address, because Composio's draft and reply tools take no sender.

Grants are enforced on the real tool names at call time (including batches inside the MULTI_EXECUTE meta-tool), the tool list offered to the model is filtered to the granted set, and every allow/deny writes a decision-log row. Refusals do not enumerate what else is granted. Paired phones see each bot's grants read-only in its profile (What this bot does → App tools); grants are assigned on the computer, never from a phone.

Connected-app sends also follow the bot's **Permissions → Sending on your behalf** setting at every access level, including Full access. **Ask every time** requires approval for each send regardless of prompt language. **Send without asking** lets sends go out on their own, with no daily limit. A Full-access bot with no setting here sends without asking. Reading and drafting are not sends; below Full access, a call the app can't read always asks, even under Send without asking; at Full access it goes out without a card unless the rule is Ask every time. Below Full access on your own Composio key, and on the managed service, a file fetch asks unless you have [saved permission for the tool](#remember-one-tool-for-one-bot) in a personal chat. On My Cloud at Full access on the managed service the file is saved in the conversation's folder instead (see [File links in a tool's answer](#file-links-in-a-tools-answer)). At Full access on your own key, code follows this setting like a send, and a file fetch, which sends nothing, goes without asking (see [Running code in the apps' sandbox](#running-code-in-the-apps-sandbox) and [File links in a tool's answer](#file-links-in-a-tools-answer)).
