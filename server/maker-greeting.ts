// The first line a new team bot says to the person who made it, in their own conversation with it, and what it does with
// the answer: the first sentence that says what the bot is for gives it its title, description and instructions.
import { ownerEmail } from "../shared/bot-owner.ts";
import { isTeamsBot } from "./bot-visibility.ts";
import { linePersonKey } from "./host/thread-person.ts";
import { makerGreeting } from "./initial-greeting.ts";
import type { RequestAuth } from "./request-auth.ts";
import { firstJobPrompt } from "./setup-mode.ts";
import type { BotRecord, Message, Store } from "./store.ts";

export interface MakerGreetingDeps {
  store: Pick<Store, "bot" | "taskByThread" | "messagesFor" | "appendMessage" | "patchMessage" | "patchTask" | "onChange">;
  /** A team's Cloud wearing its own layout. */
  on(): boolean;
  /** The person key a conversation is private to, or null. */
  privateTo(threadId: string): string | null;
  /** The person key this caller's lines carry. */
  person(auth: RequestAuth): string | undefined;
  /** The conversation's AI has the tools a bot gives itself a job with. */
  canSetUp(botId: string, threadId: string): boolean;
  language(threadId: string): string | undefined;
}

/** Nothing says what the bot is for yet. */
export const jobless = (bot: Pick<BotRecord, "title" | "description" | "soul">): boolean =>
  ![bot.title, bot.description, bot.soul].some((text) => text?.trim());

export function createMakerGreeting(deps: MakerGreetingDeps) {
  const { store } = deps;
  const markOf = (botId: string, threadId: string) => {
    const mark = store.taskByThread(botId, threadId)?.setupRequest;
    return mark?.greeted ? mark : undefined;
  };
  const textFor = (bot: BotRecord, threadId: string) => makerGreeting(bot.name, isTeamsBot(bot), deps.language(threadId));

  store.onChange((change) => {
    if (change.type !== "bot") return;
    const bot = store.bot(change.botId);
    for (const { threadId } of bot?.tasks?.filter((task) => task.setupRequest?.greeted) ?? []) {
      if (!jobless(bot!)) {
        store.patchTask(bot!.id, threadId, { setupRequest: undefined });
        continue;
      }
      const lines = store.messagesFor(threadId), text = textFor(bot!, threadId);
      if (lines.length === 1 && lines[0]!.text !== text) store.patchMessage(threadId, lines[0]!.id, { text });
    }
  });

  return {
    /** Security invariant: only ever writes in a conversation private to the person asking. */
    greet(auth: RequestAuth, botId: string, threadId: string): void {
      const bot = store.bot(botId), person = deps.person(auth);
      if (!deps.on() || !bot || bot.defaultBot || !person || auth.kind !== "session" || !auth.session.email || !bot.createdBy) return;
      if (ownerEmail(auth.session.email) !== ownerEmail(bot.createdBy) || !jobless(bot) || deps.privateTo(threadId) !== person) return;
      if (bot.tasks?.some((task) => task.threadId !== threadId && deps.privateTo(task.threadId) === person) || !deps.canSetUp(botId, threadId)) return;
      const { at } = store.appendMessage(threadId, { role: "bot", kind: "text", text: textFor(bot, threadId) });
      store.patchTask(botId, threadId, { setupRequest: { at, by: person, greeted: true } });
    },
    /** What the turn answering `line` is told, while the bot still waits to hear from its maker what it is for. */
    prompt(botId: string, threadId: string, line: Message): string {
      const bot = store.bot(botId), mark = markOf(botId, threadId);
      if (!bot || !mark || !jobless(bot) || linePersonKey(line) !== mark.by || line.text?.trimStart().startsWith("/")) return "";
      return firstJobPrompt({ team: isTeamsBot(bot), chief: bot.chiefOfStaff === true });
    },
  };
}
