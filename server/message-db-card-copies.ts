// The rows a start checks to put copied cards right (automation-reports.ts): read through indexes the database already
// has, never a conversation at a time. The caller judges each row itself.
import { CARD_KINDS, prepared, WORK_KINDS } from "./message-db.ts";
import type { Message } from "./store.ts";

type StoredRow = { threadId: string; json: string };
type PageRow<Json> = { at: number; row: number; json: Json };
export interface FoundMessage { threadId: string; message: Message }
const found = ({ threadId, json }: StoredRow): FoundMessage => ({ threadId, message: JSON.parse(json) as Message });

// JSON.stringify escapes every quote inside a string value, so a stored row holds these only as real keys.
const NEEDS_YOU = "instr(json, '\"needsYou\":true') > 0";
const A_COPY = "instr(json, '\"copyOf\":') > 0";

export const OPTION_COPIES_SQL = `SELECT thread_id AS threadId, json FROM messages INDEXED BY messages_work_at WHERE ${WORK_KINDS} AND kind = 'options' AND ${NEEDS_YOU} AND ${A_COPY} ORDER BY at`;
/** Every copied option card that still says it needs the person, oldest first. */
export const optionCopyRows = (): FoundMessage[] => (prepared(OPTION_COPIES_SQL).all() as StoredRow[]).map(found);

export const CARD_ROWS_SQL = `SELECT at, rowid AS row, thread_id AS threadId, json FROM messages INDEXED BY messages_cards_at WHERE ${CARD_KINDS} AND kind = ? AND (at, rowid) > (?, ?) ORDER BY at, rowid LIMIT ?`;
export const LINE_COPIES_SQL = `SELECT at, rowid AS row, iif(${A_COPY}, json, NULL) AS json FROM messages INDEXED BY messages_thread_bot_text ` +
  "WHERE thread_id = ? AND kind = 'text' AND role = 'bot' AND text IS NOT NULL AND (at, rowid) > (?, ?) ORDER BY at, rowid LIMIT ?";
const ROWS_PER_PAGE = 100;
/** A card is copied after it is asked, but the computer's clock may have been set back a little in between. */
const CLOCK_SLACK_MS = 60 * 60_000;

/** The search for lines that copy a sign-in, connection or credential card, in steps that each read a page at most. Both
 * statements are taken now: closing the database ends them, so a step after that (in a backup, at the server's end) fails
 * and never opens the database again. */
export function cardLineSearch() {
  const cardRows = prepared(CARD_ROWS_SQL), lines = prepared(LINE_COPIES_SQL);
  return {
    /** The cards asked in these conversations. */
    *cardsIn(threadIds: ReadonlySet<string>): Generator<{ read: number; cards: FoundMessage[] }, void, void> {
      for (const kind of ["secret", "signin", "connector"]) {
        let at = 0, row = 0;
        for (;;) {
          const page = cardRows.all(kind, at, row, ROWS_PER_PAGE) as Array<PageRow<string> & StoredRow>;
          if (page.length) yield { read: page.length, cards: page.filter(({ threadId }) => threadIds.has(threadId)).map(found) };
          if (page.length < ROWS_PER_PAGE) break;
          ({ at, row } = page.at(-1)!);
        }
      }
    },
    /** The lines of one conversation that copy one of these cards of others. No index knows a copied line from the bot's
     * other lines, so each is looked for from its card's time on: what was said between two cards is not read, but a card
     * that was never copied is looked for to the conversation's end. */
    *copiesIn(threadId: string, cards: Iterable<Pick<Message, "id" | "at">>): Generator<{ read: number; copies: Message[] }, void, void> {
      const ahead = [...cards].map(({ id, at }) => ({ id, from: at - CLOCK_SLACK_MS })).sort((a, b) => b.from - a.from);
      const sought = new Set<string>();
      let at = 0, row = 0;
      while (sought.size || ahead.length) {
        if (!sought.size) [at, row] = [ahead.at(-1)!.from, 0];
        const copies: Message[] = [];
        let read = 0;
        for (const line of lines.iterate(threadId, at, row, ROWS_PER_PAGE) as Iterable<PageRow<string | null>>) {
          ({ at, row } = line);
          read += 1;
          while (ahead.length && ahead.at(-1)!.from <= at) sought.add(ahead.pop()!.id);
          const copy = line.json === null ? undefined : JSON.parse(line.json) as Message;
          if (copy && sought.delete(copy.automation?.copyOf ?? "")) copies.push(copy);
          if (!sought.size) break;
        }
        if (!read) return;
        yield { read, copies };
      }
    },
  };
}
