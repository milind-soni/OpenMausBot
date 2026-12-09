# MausBot for Chrome

MausBot is a Chrome extension that puts your bots in Chrome's side panel. You chat with bots from every place you use
(this computer, MausBot Cloud, your own servers, team Clouds and hosted workspaces), ask them about the page you're on,
and let a bot work in your real Chrome tabs. Each bot stays in its own place: MausBot talks to each place directly, with
the same role you have there.

This page covers installing MausBot, signing in, chatting, page context, letting a bot use your Chrome, what leaves
Chrome, and what to do when something doesn't work.

## Install MausBot

1. Install **MausBot** from the Chrome Web Store. It needs Chrome 125 or later.
2. Chrome asks **Add "MausBot"?** and lists two things it can do. See [The install warnings](#the-install-warnings) for
   what they mean.
3. Click the MausBot icon in the toolbar, or press **Alt+Shift+M** (**Option+Shift+M** on a Mac). The side panel
   opens.

Pin the icon from Chrome's puzzle-piece menu to keep it in view. A dot on the icon means a bot needs you: an approval, a
question, or something on **What needs you**.

## Sign in

Pick the way that matches how you use OpenMausBot. You can use more than one: every place you sign in to shows up in the
same list.

### Through the desktop app

Use this when the OpenMausBot app is installed on this computer. One confirmation in the app connects every place the
app knows.

1. Open the OpenMausBot app.
2. In the side panel, click **Connect with the OpenMausBot app**. Chrome asks to let MausBot reach `127.0.0.1`, the
   app's own server on this computer. Allow it.
3. The panel shows **Confirm in OpenMausBot** with a code. The app shows **Connect MausBot?** and asks for it.
4. Type the code the panel shows into the app, then click **Connect**. The app never shows the code itself, so it
   connects only the copy of MausBot you're looking at. After three wrong codes the request ends; start again from
   the panel. If the app asks and MausBot isn't showing a code, click **Deny**.

MausBot connects to This computer and to the places in the app's list: your Clouds, team Clouds and your own servers.
On each place MausBot can chat, answer approvals and questions, and read your inbox, as a phone paired for chat can. It
can't change settings, keys, members or bot setup anywhere, and it can't make pairing codes or sign-ins for other devices.
A Cloud shows **Opens when you choose it** until you open it, so connecting doesn't wake every Cloud. Click **Open**
(or **Wake and open** for one that's asleep) when you want it. The first time you open a place, Chrome asks to let
MausBot reach that place's address.

If some places couldn't be connected, the panel lists them under **Not connected**. The rest work normally.

### With your MausBot account

Use this when the app isn't installed on this computer.

1. In the side panel, open **Add a place**, then click **Sign in with your MausBot account**. Chrome asks to let
   MausBot reach `cloud.openmausbot.com`. Allow it.
2. A tab opens on MausBot Cloud. Sign in there (email, two-step verification or your company's single sign-on).
3. Check that the tab shows the same code as the panel, then click **Approve**.

The panel lists your Clouds, team Clouds and hosted workspaces. Open each one when you need it.

### Your own server

Open **Add a place**, type the server's address under **Your own server**, then choose one of these:

- **Connect** (one click): Chrome opens the server's sign-in page in a small window. If you're signed in to the server
  in Chrome, it asks **Connect MausBot?**. Click **Connect**.
- **Use a pairing code**: get a code from **Settings → Devices** on that server, or by running `openmausbot pair` where
  it runs. Paste it and click **Pair**.
- **Sign in with email**: for a member of a server that has email sign-in. Type your email address and click **Email
  me a code**, then type the code from the email and click **Sign in**.

You get the role you have on that server: owner, admin or member.

### Hosted workspaces and team Clouds

Chat and page context work in hosted workspaces and team Clouds. Their bots never use your Chrome, which is the same
rule the app has: a team's bots never use anyone's own computer. **Let `<bot>` use this tab** doesn't appear for their
bots, and **My Chrome (MausBot)** isn't offered in their bots' Browser settings.

## Chat

The side panel has three views at the top:

- **Bots**: each place with its bots (pinned bots first) and its rooms (`# Planning`). A bot row says **Needs you**
  when it's waiting for you, **Working** while it works, and shows a dot for unread messages.
- **What needs you**: approvals, questions and other things waiting for you, from every place. Click **Open** to go to
  the conversation.
- **Inbox**: each place's inbox, with **Mark read**, **Mark all read** and **Done**.

Click a bot or a room to open its chat. In a chat you can:

- Type a message and press Enter, or click **Send**. Shift+Enter starts a new line.
- Switch threads with the thread picker at the top right (**Main chat**, the bot's other threads, and **New thread**).
- Click **Stop** while the bot is working.
- Answer approvals with **Allow** or **Deny**, and answer a bot's questions in the chat. Before MausBot sends your
  answer, it checks that the request is still open. A request settled somewhere else says **No longer open**.
- Attach files with **Attach…**, by pasting, or by dropping them on the message box.
- Click **Open in app** to open the same conversation in the desktop app, or in the place's own web page when the app
  isn't connected.

To find something, type in the search box on **Bots**: it filters bots and rooms, and searches messages once you've
typed two letters. To start a new thread with a bot, type `@` and the bot's name, then your message, and press Enter.

Settings, keys, billing, members and bot setup stay in the app. Use **Open in app** for those.

## Page context

You choose when a bot sees a page. MausBot never reads a tab by itself.

- **This page**: in a bot's chat, click **Add this page**. MausBot reads the tab beside the panel: its title, address,
  description, any text you selected, and its main text (up to 40,000 characters). The page appears above the message
  box, and goes with your next message only. If MausBot can't read that tab yet, Chrome asks to let it read that one
  site.
- **A selection**: select text on the page, then use **Add this page** or the right-click menu. The selection goes
  with the page.
- **A screenshot**: click **Screenshot**. MausBot captures the visible part of the tab. Drag over the part you want and
  click **Send this part**, or click **Send the whole screenshot**. It's attached as an image.
- **The right-click menu**: right-click the page, a selection, a link or an image, then choose **Ask MausBot**. Pick
  one of up to five pinned bots, or **Choose bot…**. The panel opens with the page attached.
- **Shortcuts**: **Alt+Shift+M** (**Option+Shift+M** on a Mac) opens the panel. **Ask MausBot about this page** opens
  it with the page attached; it has no key until you set one at `chrome://extensions/shortcuts`.

MausBot can't read browser pages, extension pages or other pages that aren't websites. The place hands the page to the
bot as quoted page content, not as your words. A page can still try to mislead a bot, so treat what a bot says about a
page with the care you'd give the page itself.

## Let a bot use your Chrome

A bot can work in your real Chrome, signed in to the sites you're signed in to. It reads the page, clicks, types and
takes screenshots in the tabs it's allowed to use, and nowhere else.

### Where it works

Bots can use your Chrome on these places:

- This computer
- your own Clouds
- your own server or another computer, when you're its only owner, or when the server has
  `features.sharedComputers` on (see [feature-flags.md](feature-flags.md))

On your own server, MausBot counts as you, its only owner, when you connected it on that server's own page
(**Connect** under **Your own server**). Connected through the desktop app, it has a chat device's access there, so
that server lends it your Chrome only with `features.sharedComputers` on.

Bots on team Clouds and in hosted workspaces never use your Chrome.

A bot uses your Chrome only for work that's provably yours: your own messages in a conversation nobody else wrote in,
work handed on for you, and routines you wrote. In any other conversation, the bot is refused and says so.

### Give a bot access

There's no new switch. Access comes from two choices you already make:

- **My Chrome (MausBot)** in the bot's Browser settings. In the app, open the bot's **Browser** tab, choose a shared
  browser profile (or add one), and set that profile's **Browser** to **My Chrome (MausBot)**. You can also change it
  in **Settings → Browser profiles**. The setting says whether MausBot is connected right now. Bots on that profile
  open their own tabs in your Chrome, in the background, up to 8 tabs per place.
- **Let `<bot>` use this tab**. In a bot's chat, click **Let `<bot>` use this tab** to hand it the tab beside the
  panel. Or right-click a page, choose **Ask MausBot**, then **Let `<bot>` use this tab** for one of your pinned bots.
  A tab belongs to one bot of one place at a time.

### While a bot works

Chrome shows a bar that says MausBot started debugging the browser. MausBot attaches only to tabs a bot may use, and
detaches after 30 seconds without bot activity, which clears the bar. Clicking **Cancel** on the bar stops every bot
in this Chrome until you hand a tab to a bot again.

A pill in the corner of the page says **MausBot is using this tab**. It has two buttons:

- **Take over**: the tab is yours. Clicking or typing in the page takes over too. The pill says **You have this tab**,
  and the bot can still look at the page but can't act in it. Click **Hand back** when you're done.
- **Stop**: the bot stops using this tab. The tab stays open.

The panel's **Tabs bots use** list shows the same tabs with the same buttons. Closing a tab also ends the bot's use of
it. If a place can't be reached for a minute, its bots lose their tabs, and the panel says so.

### What MausBot refuses, and why

MausBot checks every step a bot sends against fixed rules before it runs. A place sends steps such as "click this" or
"read this page", never raw browser commands. These are always refused:

| Refused | Why |
| --- | --- |
| Paying, on a payment form or a checkout's pay step | Payments are yours to make. |
| Clicking **Allow** on a page that gives an app new access to your account, such as an app's consent page, Google's account chooser for an app, or a device-code page | Only you can grant an app access. |
| Typing into a password, one-time-code or card field | Sign-ins go through `fill_login` (below), and card details are yours to enter. |
| Running the bot's own scripts in the page | A script could do anything; the bot reads the page instead. |
| Browser pages, extension pages, the Chrome Web Store, files on your computer and `data:` addresses | A bot works on websites only. |
| Downloads | See [Limits](#limits). |
| Local and private network addresses (your router, `localhost`, `192.168.x.x`), for every place but This computer | A Cloud or server shouldn't reach devices on your network through your Chrome. |
| Uploading a file from your computer by its path | A bot uploads only a file its place sends, up to 25 MB. |
| Screenshots of a tab for a minute after a saved password was filled in it | So no screenshot catches a password on the page. |

When a step is refused, the bot gets a plain reason, for example "Payments aren't allowed in the person's Chrome. Ask
them to pay, then continue." It then asks you in chat. Take over the tab, do that step yourself, and click **Hand
back**.

Payment and consent pages are recognized by their address and their wording. On Microsoft and Apple pages the wording
checked is English only, and an unclear page counts as a consent page.

### Signing in to sites

A bot signs in to a site in one of three ways:

1. Your Chrome is often signed in already.
2. The bot uses `fill_login` with a login saved in OpenMausBot, or in a connected 1Password or Bitwarden. The place
   sends the username, password and one-time code for this one fill. MausBot checks that the tab is on that login's
   site, types the values as real input, and forgets them. The bot hears only what was filled, never the password. When
   a site emails a code, MausBot asks the place for it during the fill, from a connected mailbox.
3. With no saved login, the bot asks you in chat. Take over the tab, sign in, and click **Hand back**.

`fill_login` reads the page's main frame only, so a sign-in form inside a frame from another site isn't found.

## What leaves Chrome

| What | Where it goes |
| --- | --- |
| Your messages, attachments, and the pages, selections and screenshots you add | The place that runs the bot, and from there the AI that place uses |
| What a bot sees in a tab it may use: page snapshots, page text and screenshots | The same place, and its AI |
| Your MausBot account sign-in, if you sign in with your account | MausBot Cloud (`cloud.openmausbot.com`) |
| A saved login for one `fill_login` | It travels the other way, from the place into Chrome, and MausBot doesn't keep it |

These never leave Chrome: your other tabs, your browsing history, your cookies and your password values.

MausBot keeps your sign-in for each place in Chrome's extension storage, which only MausBot's own panel and background
worker can read: web pages and content scripts can't. Like other Chrome data, it's stored in your Chrome profile on
disk.

MausBot sends no usage analytics of its own. See [Privacy and usage data](analytics.md#mausbot-for-chrome).

## The install warnings

When you add MausBot, Chrome lists two things it can do:

- **Access the page debugger backend**
- **Read and change all your data on all websites**

Both come from one permission, `debugger`. It's the only way an extension can click and type in a tab like a person,
read pages in frames from other sites, take screenshots of a tab that isn't in front, and answer a page's own dialogs.
Chrome doesn't let an extension ask for `debugger` later, so it's asked for at install. No other permission MausBot
uses adds a warning.

Installing MausBot doesn't let any bot use your Chrome. A bot gets a tab only through the two choices in
[Give a bot access](#give-a-bot-access), and MausBot attaches only to those tabs. MausBot asks Chrome for access to
other sites one at a time, when you click: This computer's server, your MausBot account, each place you open, and a page
you add.

## Limits

These are known gaps in what MausBot can block:

- **Downloads.** MausBot blocks the downloads it can see in a bot's tab, such as a link to a file that would be saved.
  A link with a `download` attribute still saves its file to your Downloads folder, and so does a file the page makes
  itself, as many **Export CSV** buttons do. When that happens, MausBot stops the bot and tells you. Check your
  Downloads folder before you open the file.
- **Names that point at private addresses.** For places other than This computer, MausBot blocks private addresses
  before the request leaves Chrome. A public name that resolves to a private address, such as a name that points at your
  router, still sends its request. Neither the page nor the bot sees the answer, but the request itself can change
  something on that device.
- **WebSockets.** A WebSocket to such a name isn't blocked at all.

## Sign out and remove MausBot

- **Sign out everywhere**, at the bottom of the panel, removes every sign-in from this copy of MausBot at once. It then
  tells each place and your MausBot account. A place that's offline shows **Waiting for `<place>` to confirm the
  sign-out**, and MausBot tries again each day until it does. After signing out, sign in again to use MausBot.
- **Remove a copy from a place.** In the app, open **Settings → Devices** on that place. Each copy of MausBot is listed
  as **MausBot (Chrome)**. Removing it ends all of that copy's sessions there. The panel then says **MausBot was removed
  from this place**, and MausBot doesn't sign in there again until you do it yourself: connect it again in the app
  (typing its code), click **Connect** on that place's own page, or sign in with your MausBot account.
- **Remove a copy from your MausBot account.** Removing the device, or signing out of all devices, on your MausBot
  account ends that copy's sessions on your Clouds and team Clouds. It also signs the desktop app out of your account,
  which then signs that copy out of This computer too.

A place whose session ends for another reason shows **Signed out from this place**, with **Sign in again** for places
from your MausBot account.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| **Update MausBot to use this place.** or **MausBot needs an update before bots here can use this Chrome.** | Chrome updates MausBot by itself. To update now, open `chrome://extensions`, turn on **Developer mode** and click **Update**. |
| **This place needs an update before MausBot can use it.** | Update the app or the server that runs that place. |
| **MausBot couldn't find the OpenMausBot app on this computer.** | Open the app, then click **Connect with the OpenMausBot app** again. |
| **MausBot can't reach this place right now.** on This computer, another workspace on this computer, or a server the app reaches for you (such as one over SSH) | These places work only while the app runs. Open the app, then click **Try again**. |
| **MausBot needs your permission to reach this place.** | Click again and allow Chrome's prompt. |
| A place shows **Asleep** | Click **Wake**. MausBot never checks a sleeping Cloud by itself, so it stays asleep until you open it. |
| **Chrome's debugging bar was closed, so no bot uses this Chrome.** | Clicking **Cancel** on Chrome's debugging bar stops every bot in this Chrome. Hand a tab to a bot again to go on. |
| **MausBot isn't connected right now.** in a bot's browser profile in the app | Open the MausBot panel in Chrome and sign in to that place. |
| **This place didn't read the page.** | The place is older than this version of MausBot. Update it to send pages with a message. |
| **MausBot can't read this kind of page.** | MausBot reads websites only, not browser or extension pages. |
| A bot says it can't use your Chrome | Check [Where it works](#where-it-works), that MausBot is signed in to that place, and that the conversation is your own. |
