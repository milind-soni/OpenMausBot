// What a bot waits on the person for, as its activity on a closed phone shows it: the newest of what the inbox lists
// under Needs you, in any of its conversations.
import { personWait, type PersonWait, type PersonWaitKind } from "../../shared/person-wait.ts";
import type { ActivityAsk } from "../../shared/phone-push.ts";
import type { OptionCardData } from "../../shared/wire.ts";
import { cardChoices, type PhoneAsk } from "../phone-activity.ts";
import type { Store } from "../store.ts";
import type { OpenCardRow } from "./place-inbox.ts";

const ASK_OF_WAIT: Readonly<Record<PersonWaitKind, ActivityAsk>> = {
  approval: "approval", review: "approval", question: "question", "sign-in": "signIn", connect: "signIn", password: "other",
};

export interface PhoneAskDeps {
  store: Pick<Store, "activePath" | "bot" | "botByThread" | "tasks">;
  openCards(): OpenCardRow[];
  /** A running turn waits on this card's answer. */
  live(threadId: string, requestId: string): boolean;
  /** Every conversation resting on the person, with the bot that asks. */
  waiting(): Array<PersonWait & { threadId: string; botId: string }>;
}

function cardOf(row: OpenCardRow): OptionCardData | undefined {
  try {
    return row.card ? JSON.parse(row.card) as OptionCardData : undefined;
  } catch {
    return undefined;
  }
}

export function createPhoneAsk(deps: PhoneAskDeps): (botId: string) => PhoneAsk | undefined {
  const { store } = deps;
  return (botId) => {
    const waits: Array<PersonWait & { threadId: string }> = deps.waiting().filter((wait) => wait.botId === botId);
    const resting = new Set(waits.map((wait) => wait.messageId));
    const cards = new Map<string, OptionCardData>();
    for (const row of deps.openCards()) {
      const asker = (row.fromBotId ? store.bot(row.fromBotId) : null) ?? store.botByThread(row.threadId);
      const card = asker?.id === botId ? cardOf(row) : undefined;
      if (!card) continue;
      if (!resting.has(row.id)) {
        const wait = personWait({ id: row.id, at: row.at, kind: "options", card });
        if (!wait || !deps.live(row.threadId, card.requestId!) || !store.activePath(row.threadId).some((message) => message.id === row.id)) continue;
        waits.push({ ...wait, threadId: row.threadId });
      }
      cards.set(row.id, card);
    }
    const [newest] = waits.sort((left, right) => right.at - left.at);
    if (newest) {
      const choices = cardChoices(newest.threadId, cards.get(newest.messageId));
      return { id: newest.messageId, kind: ASK_OF_WAIT[newest.kind], threadId: newest.threadId, at: newest.at, ...(choices ? { choices } : {}) };
    }
    const held = store.tasks(botId).find((task) => task.activity === "waiting-on-you");
    return held ? { id: held.threadId, kind: "other", threadId: held.threadId } : undefined;
  };
}
