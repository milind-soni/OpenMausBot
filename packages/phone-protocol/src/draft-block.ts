/** Text a bot wrote for the person to reuse (a post, a message, copy), drawn in chat as a block they edit in place. The
 * server writes it from the bot's show_draft call and saves the person's edits; `text` on the message is what every other
 * client shows. */
export interface DraftBlockCardData {
  /** The bot that wrote it. */
  botId: string;
  title?: string;
  text: string;
  /** Set when the person saved their own version. */
  editedAt?: number;
}

export interface DraftBlockField {
  draftBlock?: DraftBlockCardData;
}

export const DRAFT_BLOCK_PATH = "/api/draft-block";
export const DRAFT_BLOCK_LIMITS = { title: 200, text: 100_000 } as const;
