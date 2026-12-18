# Bot API

Send a message with a per-bot key and read the reply. For user sessions, approvals and resumable workflows, see [Embed OpenMausBot](platform.md).

## Turning it on

In Bot settings → Advanced → Access → **Bot API**, enable **Let apps talk to this bot**. Copy the command now. OMB stores only the key hash. Bot editors can replace the key with **New key** or disable access. For a tenant-bound bot, use the platform admin endpoint to rotate or disable credentials. Other installations lose their journal when the parent key changes. Keys also expire when their issuer leaves.

Settings → Activity records changes. The card shows recent calls and groups bursts of refusals. Keep the key private.

## Plans

Desktop and self-hosted servers include the Bot API. Cloud Starter blocks new keys and returns 403 for existing keys until upgrade.

## Calling it

```sh
curl -X POST "https://your.domain/hooks/api/bots/<botId>/messages" \
  -H "Authorization: Bearer YOUR_KEY" \
  -H "Content-Type: application/json" \
  -d '{"message":"Hello!"}'
```

Use the webhook receiver's public address, configured through `OMB_WEBHOOK_PUBLIC_URL` or a proxy forwarding `/hooks/*` like [Caddy](../deploy/Caddyfile).

| Request field | Meaning |
| --- | --- |
| `message` | Required, up to 20,000 characters |
| `thread` | Continue a conversation opened by this API |
| `wait` | Seconds to wait for a reply, 50 by default, 0–300. Check your proxy timeout before increasing. |
| `image` | Optional object with `mime` (image/jpeg or image/png) and `base64` (up to 5 MiB decoded) |

A 200 response includes `reply`, `thread` and optional `attachments`. Fetch a listed attachment using `GET …/messages?thread=<id>&message_id=<message>&attachment_index=<index>` with the same key.

A 202 response includes `thread` and `status`. For `working`, read `GET …/messages?thread=<id>` later. For `needs_approval`, someone must first answer in the app.

Errors include malformed requests (400), invalid key (401), unavailable bot (403), missing thread or attachment (404), busy thread or capacity (409), oversized body (413), wrong content type (415), over ten starts per minute (429) and engine failure (502). Check the card for details.

## What a call may do

By default, API threads run confined in **Ask** with an empty working folder and no saved allowances. The bot can use its instructions, memory and current thread. Assume a key holder can learn that information. It has no shell, device access, apps, MCP, workspace tools or access to other conversations. Choose an engine that supports confinement.

## A key that acts as you

**Anyone holding a marked key can do anything the bot's access level allows**, including delegating to teammates at their own access levels. Owner-mode threads use saved allowances and tools. Safety limits and outbound approvals still apply.

- An owner can enable **Acts as me** on the card or send `{"enabled":true}` to `POST /api/bots/<botId>/bot-api/acts-as-owner`. This removes the platform installation. Any key manager can turn owner mode off.
- Available on a personal Cloud or a single-user server with no members and at most one named admin. Adding another admin or a domain admin revokes owner access. Team Clouds, guest links and webhooks cannot use it. A shared hosted workspace requires explicit operator policy `OMB_SHARED_WORKSPACE_FULL_ACCESS=1` and an admin.
- Confined threads stay confined. Removing the mark, replacing the key or losing eligibility blocks API continuation of owner threads (403). Existing work finishes under its original permissions unless stopped in the app. The card shows the mark and calls made as the owner.

## Bot to bot across servers

A bot on one OpenMausBot server can hand work to a bot on another, over
Tailscale, a LAN or the internet, through that bot's Bot API. Its owner turns on
**Bot API** for the bot there and gives you the address and key from its card.

On your server, an admin saves it in Settings → You and your bots → **Teammates
on other servers** (Advanced): a name, the address (the whole Bot API address
from the card, or the server's address and the bot id) and the key.

- The address is https anywhere. Plain http only works for this computer or
  a private network (a LAN address, Tailscale's 100.x or `*.ts.net`,
  `*.local`), the same rule as the command line's `--url`
  ([headless-cli.md](headless-cli.md)); such a name must resolve to a private
  address. Link-local, cloud metadata and reserved addresses are
  refused, for typed addresses and for whatever a name resolves to, on every
  connection.
- The key stays on this server alone, in `remote-teammates.json` in the data
  folder (mode 600). It is never shown, listed, logged or put in a prompt, and
  it goes only to the saved address: redirects are not followed.
- **Test** checks the key without starting anything on the other server, and
  isn't counted as one of its calls. It says in words what is wrong: the server
  can't be reached, the key is wrong (make a new one there and save it again),
  the call was refused, the server is busy, or the address isn't a Bot API.
- **Remove** asks first, then forgets the key.

Your bots then see it in `list_bots` as `remote-<id>`, on another server, and
hand it work with `coordinate_bots`, by that id or its name (a bot on this
server with the same name wins):

- The brief goes once, with secrets taken out, marked as coming from a bot on
  another OpenMausBot server. The asking bot reads that thread at 30, 60 and then
  every 120 seconds, and waits as long as the other server's `retry-after` says
  (up to five minutes). If it keeps answering busy or can't be reached (more
  than five times), or gives any other error, the hand-off ends with the
  reason. Work that was sent is never sent again, also not after a restart:
  the thread it went to is kept in `remote-teammate-work.json` (mode 600) until
  the result is in, at most 30 days.
- More work in the same conversation goes on in the same thread there, so the
  other bot has the context; `thread: "new"` starts a new one. If the other
  server no longer has that thread, the work starts a new one.
- The reply resumes the asking bot as information from that bot, never as the
  person's approval. If the other bot stops for an approval, only its own owner
  can give it in their app, and the asking bot is told so.
- Rooms, `answers`, `post`, `ownThread`, files and a `consult` with
  `reply: "none"` don't reach another server; the call says why. Work started
  from outside (a webhook or a guest) can't use a teammate on another server.

On the other server it is an ordinary Bot API call: confined, at Ask and with no
tools (see [What a call may do](#what-a-call-may-do)), unless its owner marks
the key **Acts as me**. Its limits hold too: ten calls a minute for the key, and
no Bot API on a Cloud's Starter plan.

## Apps built on it

- [MausBot Notch](https://github.com/jgonzalez007/mausbot-notch) (community,
  macOS): a notch app that talks to your bots through the Bot API. **Option+Space**
  opens and closes the notch. It is maintained outside this repository.
