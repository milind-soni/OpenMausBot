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
- **What counts as the choice.** A press on the question. Sending a draft card, or changing its From. While the question
  is open, a message that is one of the offered addresses or names and nothing else. "Send it" for a draft whose card,
  with its From, was in the chat before those words were typed: exactly that draft goes out from its account. A message
  that waited while the bot worked counts from when it came in (`typedAt`), so "and send it" sent before the draft was
  there is no answer to it. A sentence that mentions an address is never read as a choice, since no list of words tells
  "from work" and "not from work" apart in every language, but it can bring the question: "send it from home" for a draft
  with From Work asks. The newest choice wins.
- **Another sender.** A `GMAIL_SEND_EMAIL` whose `from_email` is the address of another of the person's accounts is held
  like an email from that account.
- **How long.** It is kept with the chat, across restarts, until the account is disconnected or the bot may no longer
  use it. The bot is told the address at the start of each turn. When it uses another account all the same, nothing goes
  out and the chat asks again, saying which address it uses now: the person may just have asked for the other one.
- **A held draft.** It is remembered with the question. After the press the bot sends that same draft. When another
  account was pressed, the bot's next call for it has the server move the draft first, as a changed From does, and tells
  the bot the new id, or why the draft stays. The bot is never told to write it again, so what the person changed on the
  card is what goes out. A Gmail draft can't go out from an Outlook address: the bot is told so, the chat offers the Gmail
  addresses, and the bot writes a new email from Outlook only when the person asks for one, which closes that question.
- **What stays as it was.** Answers go from the account that got the email. Rooms, chats others write in, Team Clouds,
  routines, webhooks, the Bot API and handed-on jobs are not asked. When the accounts are not known, nothing is held.
- **The draft card.** It shows From, first with the account's name and with the address once that was read; the bot's
  answer never waits for it. Changing it (`action: "from"` in `server/email-draft-card.ts`) saves the person's edits, makes
  the draft in the new account without that account's signature, and then removes the old one. The card names every
  account that still holds an old draft, and every one that may hold a copy because its answer never came.
- **What cannot be moved.** An answer, an HTML draft, a draft with an attachment, and one that holds more than the card
  shows: an HTML part that says or looks like more than its text, an address for answers, or a part that is not known
  here. A draft is an answer when Gmail says it is in the thread that was asked for, and no new draft made that thread. Gmail
  gives a new thread for an id the mailbox does not have, so what the bot asked for proves nothing. A draft first seen
  through an update never becomes an answer.

```sh
pnpm exec vitest run server/app-watch/send-from.test.ts server/app-watch/send-from.e2e.test.ts server/email-draft-move.test.ts src/components/EmailDraftCard.dom.test.ts
```

The e2e runs a disposable server with two Gmail accounts at a loopback stand-in for Gmail. It does not verify the names
and answers of Gmail's and Outlook's draft tools against the live service. How `GMAIL_GET_DRAFT` describes a draft's
parts is not documented, so check a move once with a real account: an answer it does not know means "not moved".
