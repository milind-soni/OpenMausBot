// The person's usual asks: kinds of request they keep making to one bot, counted across nightly dreams in
// memory/usual-asks.md, so the bot can offer them when the person comes back.
import { factIdentity } from "./memory-entries.ts";
import { topicBody } from "./memory-topics.ts";

export const USUAL_ASKS_FILE = "usual-asks.md", OFFER_AT = 3, MAX_OFFERED = 3, USUAL_TTL_DAYS = 30, COMING_BACK_MS = 6 * 60 * 60_000;

export interface UsualAsk {
  text: string;
  seen: number;
  last: string;
}

const LINE = /^- (.+) · seen (\d+) · last (\d{4}-\d{2}-\d{2})\s*$/;
const key = (text: string) => factIdentity(text).toLowerCase();

export function parseUsualAsks(file: string): UsualAsk[] {
  return file.split("\n").flatMap((line) => {
    const m = LINE.exec(line);
    return m ? [{ text: m[1]!.trim(), seen: Number(m[2]), last: m[3]! }] : [];
  });
}

/** Plain dates compare as UTC days, so the cut-off never moves with the time zone. */
export function oldestUsualDay(today: string): string {
  return new Date(Date.parse(today) - USUAL_TTL_DAYS * 86_400_000).toISOString().slice(0, 10);
}

export function mergeUsualAsks(current: readonly UsualAsk[], found: readonly { text: string; count: number }[], declined: readonly string[], today: string): UsualAsk[] {
  const asks = new Map(current.map((ask) => [key(ask.text), ask]));
  for (const { text, count } of found) {
    const was = asks.get(key(text));
    asks.set(key(text), { text: was?.text ?? text, seen: (was?.seen ?? 0) + count, last: today });
  }
  const no = new Set(declined.map(key));
  const oldest = oldestUsualDay(today);
  return [...asks].filter(([k, ask]) => !no.has(k) && ask.last >= oldest).map(([, ask]) => ask);
}

/** Lines in the file that are not asks (a hand edit), kept as they are when the file is rewritten. */
export function otherUsualLines(file: string): string[] {
  return topicBody(file).split("\n").map((line) => line.trimEnd()).filter((line) => line.trim() && !LINE.test(line));
}

export function renderUsualAsks(asks: readonly UsualAsk[], other: readonly string[] = []): string {
  return [
    "---",
    "title: Usual asks",
    "description: What the person keeps asking this bot for; offered when they come back.",
    "---",
    "",
    ...asks.map((ask) => `- ${ask.text} · seen ${ask.seen} · last ${ask.last}`),
    ...other,
    "",
  ].join("\n");
}

export function offered(asks: readonly UsualAsk[]): UsualAsk[] {
  return asks.filter((ask) => ask.seen >= OFFER_AT)
    .sort((a, b) => b.seen - a.seen || b.last.localeCompare(a.last))
    .slice(0, MAX_OFFERED);
}

/** The usual-asks file after a dream: unchanged when there is nothing to keep and no file yet. */
export function nextUsualAsks(before: string | null, found: readonly { text: string; count: number }[], declined: readonly string[], today: string): string | null {
  const asks = mergeUsualAsks(parseUsualAsks(before ?? ""), found, declined, today);
  return asks.length || before !== null ? renderUsualAsks(asks, otherUsualLines(before ?? "")) : before;
}
