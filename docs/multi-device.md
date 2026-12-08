# Using OpenMausBot on more than one device

This page is for a person with two or more computers, or a computer and a phone, who wants the same bots everywhere.
It says what each device keeps, what does and does not travel between them, the ways to use one set of bots from every
device, and what to check when a device looks empty.

## What each device keeps

The desktop app runs a full OpenMausBot on the computer it is installed on. Until you choose another home (below), that
computer is the bots' **home**: their conversations, memory, skills, routines, connected apps and keys are stored
there, and its routines run there.

Signing in to the same account on a second computer (**Settings → Your account**) does not copy one computer's home
to the other by itself. Unless both computers open the same home (below), each has its own: a new computer can show an
empty Inbox, and a bot created on one computer does not appear in the other's list. Engine sign-ins (Claude, Codex and
the rest) are separate too, because they belong to the machine the bots run on.

Each bot lives in one place, and bots work together within one home. The one exception is a person's own places, starting with a computer and its own My Cloud: with **Show bots together** on (in the menu of This computer's and My Cloud's circles on the window's rail, or of their headers in the list), a bot in one can hand work to a bot in the other while both are reachable, and this computer's sidebar lists both places' bots. It is on by default: the desktop app turns it on the first time it shows a short notice about it on this computer's page, with a switch right there to turn it off. Someone who chose either way keeps their choice. When My Cloud is home, it joins the workspace of this computer that is running (This Mac or This PC), never the copy the move left behind. The default never lets your Clouds' bots run commands on this computer: that stays its own switch, in the notice and in the OpenMausBot icon's menu, and it asks before it turns on. My Cloud's own **Settings → Plan & billing → This computer and My Cloud together** turns the joining off from there, and Show bots together never turns on commands. With My Cloud as home and the setting on, the app starts This Mac's workspace in the background a little after launch (only if it has bots), so the list and hand-offs work without opening it first.

The same goes for every place that is yours alone: servers you connected or set up that say you are their one owner (nobody else can sign in to them), and your computers at home. A team's Cloud or a shared server never joins. This computer's sidebar lists their bots too, grouped under a header per place with a pill that narrows the list to one, and the rail of places steps aside while the list holds every place it had. The desktop app links each such server that runs a version that links to this computer, and has each one link My Cloud itself, so their bots hand each other work with this computer closed. Across every such link a place sends only work you started (never a webhook's, a Bot API key's, an outside runtime's or a guest's, and nothing while someone else can sign in there) and masks what reads as a secret in the words it sends, saying so. A bot of this computer's can also **Move to** a server of yours, alone: its settings, skills, memory, files, chats, routines and webhooks go, while logins, saved secrets, keys, 1Password and connected apps stay. The server must be on a release that moves one bot.

- **Settings → Plan & billing**, in Advanced mode, has a switch for each place besides this computer, to keep one out of your list, and each server's line says how its links stand: working with your other places, reconnecting (its SSH tunnel is down; work for it waits), **Update {server}** when its version does not link yet (Devices offers the update), refused (someone else can sign in there), or not reachable yet.
- Work that arrives from another place runs **confined** there: no shell, no computer use, browser or phones, writes only in that work's own folder, connected apps read-only. Under **Running commands**, Advanced mode lists **Let your Clouds run commands on this computer** (lending's own switch, which asks its own question before it turns on) and, for each server that works with My Cloud, **Let My Cloud run commands on {server}** and **Let {server} run commands on My Cloud**. Each is off until you turn it on there. Turning one on asks first, in its own row, in one sentence that says what it allows; turning one off needs no asking. Bringing your places together never turns any of them on.
- Each of those two is kept on the place it lets in (on the server, or on My Cloud), and set only by your own sign-in there: never by a share link, a Bot API key, a script's token, a link's own sign-in, or a program on that machine. While My Cloud sleeps its switches say so and are not changed, so nothing wakes it. A place linked again starts with its switch off.
- A server's work runs commands on this computer only where you lent this computer's terminal to that server (its **Let {server}'s bots use this computer** switch, then **Choose what it can use**).
- Going back to an older app keeps the link to My Cloud and drops the servers' links on this computer. Each server keeps this computer's link sign-in until it goes 30 days unused or you remove this computer there; the newer app links them again.

Your own servers can join as well, behind two settings that are off for now (`allPlaces` and `placesWorkTogether` in this computer's `config.json`, see [feature-flags.md](feature-flags.md)). With both on, the setting is called **My places work together**: every server that proves it is yours alone (nobody else can sign in to it) and runs a version that links is listed and linked beside My Cloud, and each such server also links My Cloud itself, so their bots hand each other work with this computer closed. A team's Cloud or a shared server never joins.

- **Simple mode** shows the one switch. Its line names the places whose bots are in one list and hand each other work.
- **Advanced mode** adds a switch for each place, and each server's line says how its links stand: working with your other places, reconnecting (its SSH tunnel is down; work for it waits), **Update {server}** when its version does not link yet (Devices offers the update), refused (someone else can sign in there), or not reachable yet.
- Work that arrives from another place runs **confined** there: no shell, no computer use, browser or phones, writes only in that work's own folder, connected apps read-only. Under **Running commands**, Advanced mode lists **Let your Clouds run commands on this computer** (lending's own switch, which asks its own question before it turns on) and, for each server that works with My Cloud, **Let My Cloud run commands on {server}** and **Let {server} run commands on My Cloud**. Each is off until you turn it on there. Turning one on asks first, in its own row, in one sentence that says what it allows; turning one off needs no asking. Turning **My places work together** on never turns any of them on.
- Each of those two is kept on the place it lets in (on the server, or on My Cloud), and set only by your own sign-in there: never by a share link, a Bot API key, a script's token, a link's own sign-in, or a program on that machine. While My Cloud sleeps its switches say so and are not changed, so nothing wakes it. A place linked again starts with its switch off.
- A server's work runs commands on this computer only where you lent this computer's terminal to that server (its **Let {server}'s bots use this computer** switch, then **Choose what it can use**).
- Going back to an older app keeps the link to My Cloud and drops the servers' links on this computer. Each server keeps this computer's link sign-in until it goes 30 days unused or you remove this computer there; the newer app links them again.

## One set of bots on every device

Pick one home, then open it from your other devices. There are three ways:

| Home | Good for | How |
| --- | --- | --- |
| **My Cloud** (Starter, Pro or Max plan) | Bots that keep running when your computers are off | Sign in at **Settings → Your account**. Once My Cloud is ready, a computer with one bot moves it there by itself and opens My Cloud from then on; with more bots the app asks which go (**Move everything**, or some of them, which leaves the rest working here), and a bot's own menu has **Move to My Cloud**. Before a bot moves, the app says what stays on this computer for it (its folder, a local model, commands, teammates) and what it may use here from My Cloud. On your other computers, sign in to the same account and choose **Open My Cloud**. See [cloud-pro.md](cloud-pro.md). |
| **Your own server** | A VPS or always-on machine you run yourself | Pair each device with it, then right-click the server's circle at the window's left edge and choose **Make <server> my home** to move this computer's bots there. See [self-hosting.md](self-hosting.md). |
| **One of your computers** | Two desktops on the same Tailscale network, no Cloud | On the computer with the bots, open **Settings → Devices → Add a device → Computer** and follow its steps (they turn on **Let my other computers connect** on the Private network row); on the other, choose **＋ → Connect to another computer**. The bots stay on the first computer, which must be on. See [desktop-companion.md](desktop-companion.md). |

A phone is paired separately. For My Cloud, use **Settings → Devices → Pair with My Cloud**; for this
computer, **Settings → Devices → Add a device → Phone** (a QR code to scan in the phone app). The phone opens the home it paired
with. See [ios-companion.md](ios-companion.md).

After a move to My Cloud or your own server, the computer you moved from stops running its copy, so no routine runs
twice. The computer still lends the new home its folders, screen and Chrome while the desktop app runs and is signed in.
On your own server this happens by itself only when you are its one owner; on a server with other members or admins,
lending also needs `features.sharedComputers` set to `true` (see [feature-flags.md](feature-flags.md)).
With two or more computers lent to My Cloud, its bots take the computer you are typing on as "my computer": the one
whose desktop app sent the message. The lending icon's menu on each computer says so while My Cloud can use it.

## Moving bots by hand

To copy one computer's bots to another home without a move, export a backup on the old one with **Settings → Import &
export → Export backup** and import it on the new one with **Import backup**. Importing replaces the bots and chats
already on the new home: they move to a safety copy under `.backups/` in its data folder, so export the new home's own
backup first if you still need what is on it. API keys, engine sign-ins and paired
devices stay where they are on both sides, and routines arrive paused: sign in to your AI on the new home and turn the
routines you want back on.

## When a device looks wrong

| What you see | Why, and what to do |
| --- | --- |
| A computer you just signed in on has an empty Inbox and no bots | It has its own home. Open the home that has your bots (My Cloud, your server, or the other computer), or move the bots as above. |
| A bot made on one computer is missing on another | Each home has its own bots. Use one home for both computers. |
| A bot says it can't reach a teammate | The teammate lives in another home. Bring both homes together with one of the ways above. |
| Bots came over in a backup but can't answer | Engine sign-ins and API keys stay out of a backup. Sign in to your AI again on the new home. |
| Routines did not run after a backup import | Imported routines arrive paused. Turn them back on. |
| The second computer can't connect to the first | Check the troubleshooting table in [desktop-companion.md](desktop-companion.md). |
