// What goes in front of a 1:1 turn: a rule the person stated that was never recorded, and, when they have been away, what they usually ask for.
import { USUAL_ASKS_FILE, COMING_BACK_MS, offered, oldestUsualDay, parseUsualAsks } from "../usual-asks.ts";
import type { Store } from "../store.ts";
import { isPersonsLine } from "../memory-dream.ts";
import { readMemoryTopic, memoryDate } from "../workspace.ts";

/** The newest of when the person last wrote in each other chat and this chat's person messages except the newest (the one being answered). */
export function previousPersonMessageAt(otherChatsAskedAt: readonly number[], thisChatPersonTimes: readonly number[]): number | undefined {
  const earlier = [...thisChatPersonTimes].sort((a, b) => a - b).slice(0, -1);
  const all = [...otherChatsAskedAt, ...earlier];
  return all.length ? Math.max(...all) : undefined;
}

/** Only the person's own message in their own 1:1 chat, once: not a bot's ask, a continuation, an automation, a slash command or a recovery resend of the same line. */
export function comingBackApplies(turn: { conversations: boolean; personLine: boolean; recoveryRetry: boolean; memoryEnabled: boolean; owner: boolean; slashCommand?: boolean }): boolean {
  return turn.conversations && turn.personLine && !turn.recoveryRetry && turn.memoryEnabled && turn.owner && !turn.slashCommand;
}

export const COMING_BACK_OPEN = "[Note from OpenMausBot for this turn, not the person's words]";
export const COMING_BACK_CLOSE = "[end of note]";
export const OPENER_MAX_WORDS = 5;

const words = new Intl.Segmenter(undefined, { granularity: "word" });
// Only a short, greeting-like message with nothing attached: anything longer is a request and the offer would tag onto its answer.
const greetingOnly = (text: string, attached: boolean) => !attached && !/<attached-(image|file)\b/.test(text) && [...words.segment(text)].filter((part) => part.isWordLike).length <= OPENER_MAX_WORDS;

export function createComingBack(deps: {
  readUsual: (botId: string) => string | null;
  previousAt: (botId: string, threadId: string) => number | undefined;
  missed: { note(botId: string): string };
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  return {
    /** skills: the bot can write skills this turn; a missed rule asks it to. text/attached: the person's message, which decides whether the usual asks are offered. */
    note(botId: string, threadId: string, turn: { skills: boolean; text: string; attached: boolean }): string {
      try {
        const parts = [turn.skills ? deps.missed.note(botId) : ""];
        const was = greetingOnly(turn.text, turn.attached) ? deps.previousAt(botId, threadId) : undefined;
        if (was !== undefined && now() - was >= COMING_BACK_MS) {
          const oldest = oldestUsualDay(memoryDate(new Date(now())));
          const asks = offered(parseUsualAsks(deps.readUsual(botId) ?? "").filter((ask) => ask.last >= oldest));
          if (asks.length) parts.push(`The person is back after a while. They often ask you for: ${asks.map((ask) => ask.text).join("; ")}. If their message asks for anything at all, answer it and do not mention these. Otherwise offer these in one short line, such as "Want ${asks[0]!.text}, or something else?". Never run them unasked.`);
        }
        const text = parts.filter(Boolean).join("\n\n");
        return text && `${COMING_BACK_OPEN}\n${text}\n${COMING_BACK_CLOSE}`;
      } catch (error) {
        console.warn(`coming back: no note for ${botId}: ${(error as Error).message}`);
        return "";
      }
    },
  };
}

export function returningOwnerNotes(store: Pick<Store, "bot" | "tasks" | "activePath">, owner: Parameters<typeof isPersonsLine>[1],
  base: (botId: string) => string, missed: { note(botId: string): string }) {
  return createComingBack({
    readUsual: id => readMemoryTopic(base(id), USUAL_ASKS_FILE),
    missed: { note: id => missed.note(base(id)) },
    previousAt: (botId, threadId) => {
      const times = (id: string) => store.activePath(id).filter(line => isPersonsLine(line, owner)).map(line => line.at);
      const main = store.bot(botId)?.threadId;
      const previous = previousPersonMessageAt(main && main !== threadId ? times(main) : [], times(threadId));
      if (previous !== undefined && Date.now() - previous < COMING_BACK_MS) return previous;
      let latest = previous;
      for (const task of store.tasks(botId)) {
        if (task.threadId === threadId || task.routineRunId || (latest !== undefined && task.askedAt !== undefined && task.askedAt <= latest)) continue;
        const last = times(task.threadId).at(-1);
        if (last === undefined) continue;
        if (Date.now() - last < COMING_BACK_MS) return last;
        latest = Math.max(latest ?? 0, last);
      }
      return latest;
    },
  });
}
