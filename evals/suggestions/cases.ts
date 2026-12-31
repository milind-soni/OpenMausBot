import { readFileSync } from "node:fs";
import { dueAtOf } from "../../server/bot-suggestions/pace.ts";
import type { CaseLine, SuggestionCase } from "./score.ts";

const read = (file: string) => JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
const STEP = 5;
/** No look is made until the person has been quiet for 45 minutes. */
const QUIET_MS = 46 * 60_000;

/**
 * The cases, each with `around` finished chats beside its own, as a look finds them in real use. Their days count from the
 * case's day, and each case starts at another place in the list, so the chat that matters is not always the newest.
 */
export function loadCases(): SuggestionCase[] {
  const { bots, chats } = read("./filler.json") as { bots: SuggestionCase["bots"]; chats: { bot: string; lines: ({ day: number; time: string } & Omit<CaseLine, "at">)[] }[] };
  return (read("./cases.json") as (SuggestionCase & { around: number })[]).map(({ around, ...testCase }, i) => {
    const today = testCase.now.slice(0, 10), instant = (local: string) => dueAtOf(local, testCase.zone)!;
    const placed = chats.map(({ bot, lines }) => ({ bot, lines: lines.map(({ day, time, ...said }): CaseLine => ({ at: `${new Date(Date.parse(today) + day * 86_400_000).toISOString().slice(0, 10)}T${time}`, ...said })) }))
      .filter(({ lines }) => instant(lines.at(-1)!.at) <= instant(testCase.now) - QUIET_MS);
    if (placed.length < around) throw new Error(`${testCase.id}: only ${placed.length} chats fit around it`);
    const chosen = placed.map((_chat, k) => placed[(i * STEP + k) % placed.length]!).slice(0, around);
    return { ...testCase, filler: { bots: bots.filter((bot) => chosen.some((chat) => chat.bot === bot.id) && !testCase.bots.some((own) => own.id === bot.id)), chats: chosen } };
  });
}
