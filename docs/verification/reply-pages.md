# Pages in the reply

A page a bot makes with `show_html` sits in its reply: as wide as the reply, as tall as its content, on the chat's own
ground with no card around it. `features.inlinePages` set to `false` puts new pages in a preview card instead (see
[Feature switches](../feature-flags.md)). These always come in a card: a page in a room, one shown by work from outside
(a webhook, the Bot API) and one imported from another bot app. A page whose height follows its frame would grow without
end in the reply, so the bot is told why it was not shown; a version no bot is there to be told about, such as a live
folder's reload, goes into a card.

## Renderer, end to end

```sh
pnpm exec vitest run scripts/testing/inline-page-height-ui.e2e.test.ts
```

It runs when an agent-browser binary resolves, as in [Chat UI, driven headlessly](chat-ui.md), and is skipped
otherwise; `OMB_UI_E2E=1` forces the verified download. The fixture's fake engine calls `show_html`.

- With the setting off, a map drawn to its window, the same at `height: 400`, a map sized by percentages and a list that
  flows each sit in a 296px card. The frames inside are 520, 400, 520 and 296px tall.
- With it on, the list sits in the reply at its own 296px, and one of 24 rows at its own 1,416px.
- With the reader in the middle of the long list, the bot replaces the short one above, out of view, with a longer one.
  It grows to 408px, and the long list stays where it was on the screen to within a pixel.

Evidence (with `OMB_UI_EVIDENCE_DIR`): a picture per page, `reply-reading.png` after the replacement, and
`heights.json`.

## The check before a page is shown

```sh
pnpm exec vitest run server/page-check.e2e.test.ts
```

It runs where a Chrome is found (`OMB_TEST_CHROME`, or Google Chrome where it installs). `show_html` with `check: true`
draws the page once in a headless Chrome on the server and answers with a picture, the height and the page's console;
nothing appears in the chat. The page is drawn 728px wide, as the reply is in a wide window, or at the `width` the bot
gives (240 to 1,600px), so in a narrower chat it can look different. A page that logs an error or whose height follows
its frame is refused with the reason. A page that would come in a card and a page from a folder are not checked; the bot
is told to show them without `check`. The page's own requests are answered as in the reply, except that it reads none of
the bot's data and calls no connected app. It cannot reach this computer, its network, a file or a cloud metadata
service, and a page that hangs or runs out of memory is closed at the deadline.

A page that passed can be shown by its `check_id` for up to half an hour, only in the conversation it was checked in:

```sh
pnpm exec vitest run server/drivers/agents-call-cards.test.ts server/chat-apps.test.ts
```

## With a real bot

`evals/inline-pages/run-inline-pages.ts` asks a live model for the pages and widgets in `cases.json` and scores what it
showed. It spends that model's tokens, so it is run by hand; its first lines say how.
