/** What a row the server put in a chat says about itself (`WireMessage`). */
export interface ServerCardFields {
  /** widget rows the server built from records (mail, calendar, other bots' work) rather than the bot: replayed to
   * the bot only as labelled data, never as its own words, and never edited by a bot. */
  serverCard?: true;
  botSuggestion?: true; // with `serverCard`: the bot's own suggestion, replayed to it whole and as its own
  /** With `serverCard`: the bot's own message about an app it watches, replayed the same way; the server's id for it. */
  watchCard?: string;
  /** The quiet line of a chat whose bot follows something it sent; `id` is what it follows. `tool.name` is the line.
   * `closed`: the person did not want it. */
  appFollow?: { id: string; closed?: true };
}
