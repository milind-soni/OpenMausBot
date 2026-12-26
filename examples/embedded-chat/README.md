# A chat box inside your product

A small Node server and one page: a signed-in user opens a record, asks about it and sees the bot's answer. It uses [@mausbot/sdk](https://www.npmjs.com/package/@mausbot/sdk) and nothing else.

## Try it

With Node 24, on macOS or Linux. It needs no AI key and no account:

```sh
curl -fsSL https://raw.githubusercontent.com/milind-soni/OpenMausBot/main/examples/embedded-chat/try.mjs | node
```

It makes the folder `mausbot-chat-demo`, installs the SDK and a MausBot server from npm there (about 200 MB), makes a bot and opens the page. The first start takes up to a minute, most of it the download; later ones take a few seconds. Everything runs on your computer, in that folder. The server there gets a home of its own and none of your keys, settings or AI programs. The answers are scripted, because no AI is connected: each one repeats the facts the bot received about the record.

Continue as Asha, ask something, then sign out and continue as Ben: he may open the same enquiry but does not see her conversation. Ctrl+C stops it, the same command starts it again, and deleting the folder removes it.

## Use your own server

For real answers you need a MausBot server with an AI key, and the keys file that `openmausbot platform provision` writes. [Set up the MausBot SDK](https://docs.openmausbot.com/docs/self-hosting/sdk-setup) covers both. One customer works without a licence. Node 22 is enough for this part.

```sh
mkdir embedded-chat && cd embedded-chat
for f in package.json server.mjs your-product.mjs index.html; do curl -fsSLO "https://raw.githubusercontent.com/milind-soni/OpenMausBot/main/examples/embedded-chat/$f"; done
npm install
node server.mjs ../north-sales.json
```

Open the address it prints. It is `http://127.0.0.1:3000` unless you set `PORT`. If you tried it above, the files are already in `mausbot-chat-demo`: run the last line there.

The people in `your-product.mjs` belong to the customer `north`, as in the guide. If you gave `platform provision` another `--tenant`, change it there too. For more customers, name one keys file for each: `node server.mjs ../north-sales.json ../south-sales.json`. A user is only ever answered by the bot of their own `tenant`.

## How it works

1. The page sends the question to this server, never to the bot's server.
2. The server checks who is signed in and that they may open the record. It then asks for a session that can only read and chat as that user on that record, for five minutes.
3. It sends the question with that session, waits for the answer and gives the page the text.

Neither the keys nor the session token reach the browser. A MausBot server takes calls from backends, not from web pages, and a token the page never had cannot leak from it.

| What happens | What the example does |
| --- | --- |
| The session ends, or the bot's server restarts | Gets a new session and tries once more |
| The page is reloaded while the bot answers | Shows the conversation and keeps waiting |
| The connection drops while sending | **Try again** sends the same request id, so the question cannot run twice |
| The bot has no free place | Shows the question as being worked on for as long as the server lets it wait. After that, or when too many wait already, says the bot is busy: **Try again** sends it once more, under a new request id if the first one is used up. Server 0.1.217 does not let it wait, and the question fails |
| The customer has [used up the limit you set for it](../../docs/platform-admin.md#limit-what-a-customer-uses) | Says so. **Try again** goes on in the same conversation once you raise the limit, or the day or month is over |
| The bot fails | Tells the user it could not answer, and prints the cause in this server's output |
| The next question after a failure | Starts a new conversation, and says so, because a failed one cannot be continued |

## Before your users see it

- **Replace `your-product.mjs`.** It has a stand-in sign-in with no passwords, and made-up records. Until you do, the server listens only on this computer and refuses requests from most proxies and tunnels. It cannot recognise all of them, so put none in front of it before your own sign-in is in place.
- **Your sign-in.** Only a user with an `id` and a `tenant` is let in. Your own cookie should have `Secure` as well as `HttpOnly` and `SameSite`; the stand-in's has no `Secure`, because it is only for this computer. Set `signInPage` to where signed-out people should go.
- **Ids.** The ids of users and records go to the bot's server. They are text of up to 128 letters, digits and `_ . : @ / -`, and start with a letter, a digit or `_`. Use the ids from your database: an address such as `asha+work@example.com` is refused, and can change.
- **Store conversations in your database.** The example keeps them in memory, so they are gone when it stops. The bot's server returns replies, not the questions.
- **Move the keys to your secret manager** and never commit the file.
- **Limit each user.** Every answer costs you AI usage. Up to version 0.1.217 a bot also starts only 10 answers a minute for all its users together: one user can use them all up, and the page tells the others that it is busy.

To listen on another address once your own sign-in is in place, set `HOST`, and put HTTPS in front of it.
