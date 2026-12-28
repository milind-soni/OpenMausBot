# Gmail draft creation, send approval and revision

In the bot's Permissions settings, choose **Ask every time** under
**Sending on your behalf**. Connected-app sends require consent at every
access level, including Full access, regardless of the prompt's language.
An Allow applies to the pending call, not later sends. **Send without asking**
instead authorizes automatic sends with no daily limit, as does Full access
with no setting. Reading and drafting are not sends. Opaque app code
execution needs consent because its effects cannot be read.

Run the isolated server and bridge regressions:

```sh
pnpm exec vitest run server/trust-controls.e2e.test.ts server/connected-app-tools.e2e.test.ts server/connector-proxy.test.ts server/connector-app-tools.test.ts server/gmail-draft-policy.test.ts server/outbound-hold.test.ts
```

The trust-controls fixture launches disposable verification servers and points
Composio at a loopback stand-in. It verifies:

- Ask every time holds Gmail sends, replies, forwards, Slack sends, opaque
  execution and mixed create/send batches at Full access. Denial leaves the
  provider untouched; approval releases only that call.
- Spanish, Hindi, French, Japanese and English requests need consent before
  the first send, with no draft write or request-wording classification.
- Send without asking permits sends at Full access with no card, and a
  Full-access bot with no setting sends 35 in a row without a refusal or a
  card. Explicit draft-and-send requests follow the same policy. Sending a
  draft after a draft write also uses the configured policy.
- The draft tools create one reply draft and update its existing ID while
  retaining the Gmail thread. Repeated creation for the same thread within
  the originating request is refused, including after delegation and resuming.
  Independent requests must still check existing drafts before creating one.
- Delegated and resumed Full-access turns respect each bot's outbound policy.
- Switching from Send without asking to Ask every time while session
  metadata is pending refuses dispatch. Fresh scope checks run before draft
  reservations, so a scope refusal does not consume a creation attempt.

The bridge tests verify read-only app grants hide draft writes and native
updates map to GMAIL_UPDATE_DRAFT. The fixture retains its server log and a
`.trust-controls.json` evidence file under the temporary verification evidence
directory. Evidence records API requests, responses and provider calls; the
disposable application data is removed on completion.

These checks prove relay enforcement and draft-tool argument mapping. They do
not verify Gmail rendering, Composio's MIME reply headers or a model's ability
to follow natural-language drafting instructions. The relay does not classify
request wording. Send without asking authorizes automatic sends; use Ask every
time when each send needs review. Draft revisions use the existing draft ID,
not a language-based prohibition on creating drafts.

## Which address an email goes from

With one email account the bot may send from, nothing here applies. With several (Gmail and Outlook count together) the
person chooses, once per chat, and a bot naming an account is not their choice.

- **What is held.** A new email in the owner's own chat, in a turn their message or press began: `GMAIL_SEND_EMAIL`,
  `OUTLOOK_SEND_EMAIL`, and a draft the bot sends itself, unless it is an answer. The whole call is refused before
  anything goes out, the chat shows one card with a button per address, and the bot is told to wait. After the press it
  goes on and sends once.
- **What counts as the choice.** The press, sending a draft card or changing its From, or the person's own words in that
  chat: an address in full, or an account's name next to a word for a mailbox ("my work email"). Words that name two
  accounts, or say not from there, choose none. The newest choice wins.
- **How long.** It is kept with the chat, across restarts, until the account is disconnected or the bot may no longer
  use it. A bot that sends from another account is refused and told the right one; the second time it is told to stop.
- **What stays as it was.** Answers go from the account that got the email. Rooms, chats others write in, Team Clouds,
  routines, webhooks, the Bot API and handed-on jobs are not asked. When the accounts are not known, nothing is held.
- **The draft card.** It shows From. Changing it (`action: "from"` in `server/email-draft-card.ts`) saves the person's edits,
  makes the draft in the new account and then removes the old one. When the old one cannot be removed, the card says that
  it is still there. An answer, an HTML draft and a draft with an attachment cannot be moved.

```sh
pnpm exec vitest run server/app-watch/send-from.test.ts server/app-watch/send-from.e2e.test.ts server/email-draft-move.test.ts src/components/EmailDraftCard.dom.test.ts
```

The e2e runs a disposable server with two Gmail accounts at a loopback stand-in for Gmail. It does not verify the names
and answers of Gmail's and Outlook's draft tools against the live service.
