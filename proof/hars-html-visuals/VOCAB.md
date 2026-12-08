# Vocabulary: bot pages in the chat (hars/html-visuals)

Read from `AGENTS.md`, `DESIGN.md`, `CONTRIBUTING.md`, `server/drivers/agents-app-tools.ts`,
`src/components/app/*`, `packages/phone-protocol/src/app.ts` and `git log upstream/main` on those files.

| Milind's word | What it means |
|---|---|
| page | What a bot shows with `show_html`: a sandboxed HTML document in a chat row (`kind: "app"`, `source: "html"`). Never "artifact", "render" or "visual" in code or UI text. |
| app | The general row (`AppPayload`): a bot's page or an MCP app. |
| card / page card | The compact rounded box (`APP_SURFACE`: `bg-composer ring-1`) a page sits in when the chat has a page pane: a 296px preview, title footer, "Open" button. |
| page pane | The right-hand pane a page opens in whole (`PagePaneContext`, `openPage`). |
| frame | The sandboxed iframe (`AppFrame`, `mountAppFrame`). |
| frameless | `show_html` `frameless: true`, stored as `border: false`: drops the card's border and background. |
| skin | The app's theme (`data-skin` on `<html>`; Midnight, Daylight and others). Bots read it through the MCP Apps style variables (`--color-text-primary`, `--color-background-primary`, `--color-border-primary`, `--font-sans`). |
| host context | The MCP Apps `ui/initialize` / `host-context-changed` payload: theme, styles, width, maxHeight. |
| rev / version | Each `show_html` replacement of a page bumps `rev`; the card shows "version N". |
| Settings → Features | Where on/off switches live; stored in `config.json` `features.<name>`. Off-by-default switches read `=== true`. |
| tool list budget | `BUDGET_BASELINE` in `server/drivers/agents-catalog-wire.test.ts`, ±2%. |

Habits seen in his recent commits ("Let a chat's page card be used in place, with a footer button to open it whole",
"Bot pages can call the connector tools they declare"): plain sentence commit titles that say what the person sees;
one concern per commit; settings named for what they do, not how; tool text written as instructions to the bot in
second person, terse, with the reason folded in ("a page that grows with its frame loops").

Questions that surfaced (decided, not asked):
- The task names `server/app-docs.ts` as the place OMB "serves app help on demand". It is not: it is the
  content-addressed store of page documents. OMB's on-demand help is the skills (`data-dashboards`). Decision: the
  full layout guide comes back in the result of the page check (`check: true`), so it costs nothing per turn.
- Milind's design puts a page in a compact card with a pane to open it whole. T3 puts it flat in the reply. Both stay:
  the T3 look is a per-row mark (`fit`) the server writes only while the switch is on, so turning the switch off never
  changes how existing rows look, and an older app keeps showing the card.
