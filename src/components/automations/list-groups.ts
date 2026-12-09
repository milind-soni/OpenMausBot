import type { Automation } from "@/lib/automations";

/** One bot's automations on the Automations list, in the order the list already put them. */
export interface BotGroup {
  botId: string;
  name: string;
  automations: Automation[];
}

/** Groups an ordered list by bot. A group sits where its bot's first automation sat, so the bot whose automation needs
 * the person most comes first, and each group keeps the list's own order. */
export function groupByBot(listed: readonly Automation[], botName: (botId: string) => string): BotGroup[] {
  const groups = new Map<string, BotGroup>();
  for (const automation of listed) {
    const group = groups.get(automation.botId);
    if (group) group.automations.push(automation);
    else groups.set(automation.botId, { botId: automation.botId, name: botName(automation.botId), automations: [automation] });
  }
  return [...groups.values()];
}

/** Whether a search finds an automation: every word typed appears in its name, what it does, or its bot's name. */
export function matchesSearch(query: string, ...texts: string[]): boolean {
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = texts.join("\n").toLocaleLowerCase();
  return words.every((word) => haystack.includes(word));
}
