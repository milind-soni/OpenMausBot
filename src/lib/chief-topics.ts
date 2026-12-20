import { exchangeEnded, exchangeState, type ExchangeState, type JobRead, type JobNodeRead } from "./bot-exchanges";

export interface ChiefTopic {
  id: string;
  messageId?: string;
  title?: string;
  agents: string[];
  state: ExchangeState;
  updatedAt: number;
}

export function chiefTopics(job: JobRead, botId: string, threadId: string): ChiefTopic[] {
  const roots = new Map(job.nodes.filter((node) => node.personRoot && !node.parentId && !node.groupId
    && node.threadId === threadId && node.botId === botId).map((node) => [node.id, node]));
  const children = new Map<string, JobNodeRead[]>();
  for (const node of job.nodes) {
    if (node.groupId || !node.rootId || !roots.has(node.rootId) || !node.parentId || node.reply === "none") continue;
    const group = children.get(node.rootId) ?? [];
    group.push(node);
    children.set(node.rootId, group);
  }
  const input = new Set(job.needsInput.map((node) => node.id));
  return [...children].map(([id, nodes]) => {
    const root = roots.get(id)!;
    const states = [root, ...nodes].map((node) => exchangeState(node, input.has(node.id)));
    const lead = nodes.filter((node) => node.parentId === id).sort((a, b) => a.createdAt - b.createdAt)
      .find((node) => node.threadId !== threadId && node.threadTitle?.trim());
    const state = states.includes("needs-you") ? "needs-you" : states.includes("working") ? "working"
      : states.includes("asking") ? "asking" : states[0]!;
    return {
      id, messageId: root.sourceMessageId, title: lead?.threadTitle,
      agents: [...new Set(nodes.filter((node) => node.botId !== botId).map((node) => node.botName))].slice(0, 3),
      state, updatedAt: Math.max(...[root, ...nodes].map((node) => node.finishedAt ?? node.createdAt)),
    };
  }).sort((a, b) => Number(exchangeEnded(a.state)) - Number(exchangeEnded(b.state))
    || Number(b.state === "needs-you") - Number(a.state === "needs-you") || b.updatedAt - a.updatedAt);
}
