import { answerObject, isRealTime, isRecord, within } from "../ai-answer.ts";

export const TITLE_MAX = 80;
export const TEXT_MAX = 600;
export const REPLY_MAX = 4_000;
const DAY_MS = 24 * 60 * 60_000;
const DUE_AHEAD_MS = 60 * DAY_MS;

const VERDICTS = ["now", "roundup", "nothing"] as const;
type Verdict = (typeof VERDICTS)[number];

export interface Decision { itemId: string; verdict: Verdict; due?: number }
export interface Written { title: string; text: string; reply?: string }

const verdictOf = (row: Record<string, unknown>): Verdict | undefined => VERDICTS.find((one) => one === row.verdict);

/** A time without its offset is dropped: this server's clock may stand in another zone than the person. */
function dueOf(raw: unknown): number | undefined {
  const local = typeof raw === "string" ? /^(\d{4}-\d\d-\d\dT\d\d:\d\d)(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.exec(raw)?.[1] : undefined;
  if (!local || !isRealTime(local)) return undefined;
  const at = Date.parse(raw as string);
  const ahead = at - Date.now();
  return ahead >= -DAY_MS && ahead <= DUE_AHEAD_MS ? at : undefined;
}

/** `asked`: the item ids in the order `decidePrompt` was given them, since the answer names items by number. One without
 * a clear verdict goes to the roundup, so nothing is lost silently. */
export function readDecisions(answer: string, asked: readonly string[]): Decision[] {
  const list = answerObject(answer)?.decisions;
  const rows = (Array.isArray(list) ? list : []).filter(isRecord).filter(verdictOf);
  return [...new Set(asked)].map((itemId): Decision => {
    const own = rows.filter((row) => String(row.item) === String(asked.indexOf(itemId) + 1));
    const verdict = own[0] && verdictOf(own[0]);
    if (!verdict || own.some((row) => row.verdict !== verdict)) return { itemId, verdict: "roundup" };
    const due = dueOf(own[0]!.due);
    return { itemId, verdict, ...(due === undefined ? {} : { due }) };
  });
}

/** Without control characters and the marks that reorder what is shown, lines kept. */
const visible = (raw: unknown) => (typeof raw === "string" ? raw.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/[^\P{Cc}\n\t]|[\u202a-\u202e\u2066-\u2069]/gu, "") : undefined);

/** Null when there is no message to post. Any other key of the answer, such as an address, is never read. */
export function readWritten(answer: string): Written | null {
  const raw = answerObject(answer);
  const title = within(visible(raw?.title)?.replace(/\s+/g, " "), TITLE_MAX);
  const text = within(visible(raw?.text), TEXT_MAX);
  const reply = within(visible(raw?.reply), REPLY_MAX);
  return title && text ? { title, text, ...(reply ? { reply } : {}) } : null;
}
