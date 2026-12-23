import { serverLine } from "./server-lines.ts";

type Member = { id: string; name: string };
export type OwnerQuestion = { tasks: string[]; proposed: string[]; question: string };

function topic(text: string) {
  return text.replace(/^(?:research|find(?:ing)?|collect|look into)\s+(?:some\s+)?(?:tips\s+)?(?:about\s+)?(?:how (?:i|we) can\s+)?/i, "")
    .split(/\s+(?:and|then|how|which|where|what)\s+/i)[0].split(/\s+/).slice(0, 5).join(" ").slice(0, 55) || text.slice(0, 30);
}

export function askOwners(tasks: string[], remaining: readonly Member[], roster: readonly Member[], language?: string): OwnerQuestion {
  const canSuggest = remaining.length === tasks.length && tasks.length <= 2 &&
    remaining.every(m => roster.filter(other => fold(other.name) === fold(m.name)).length === 1);
  if (!canSuggest) {
    const question = tasks.length === 1
      ? serverLine(language, "server.roomMeetings.askOwner", { task: topic(tasks[0]) })
      : serverLine(language, "server.roomMeetings.askOwners", { count: tasks.length });
    return { tasks, proposed: [], question };
  }
  const pairs = remaining.map((member, i) => serverLine(language, "server.roomMeetings.taskOwner", { bot: member.name, task: topic(tasks[i]) }));
  return {
    tasks,
    proposed: remaining.map(m => m.id),
    question: serverLine(language, "server.roomMeetings.confirmOwners", { pairs: pairs.join(", ") }),
  };
}

const fold = (s: string) => s.toLocaleLowerCase().replace(/[^\p{L}\p{M}\p{N}_'-]+/gu, " ").trim();

function orderedNames(text: string, roster: readonly Member[]) {
  const candidates = roster.map(m => ({ id: m.id, name: fold(m.name) })).filter(m => m.name)
    .sort((a, b) => b.name.length - a.name.length);
  const ids: string[] = [];
  let rest = text.replace(/^(?:yes|no|actually) /, "");
  while (rest) {
    const found = candidates.find(m => rest === m.name || rest.startsWith(m.name + " "));
    if (!found || candidates.some(m => m.name === found.name && m.id !== found.id)) return [];
    ids.push(found.id);
    rest = rest.slice(found.name.length).trim().replace(/^(?:and then|and|then) /, "");
  }
  return ids;
}

export function answerOwners<M extends Member>(pending: OwnerQuestion, text: string, roster: readonly M[]) {
  const answer = fold(text);
  const ids = /^(?:yes|yeah|yep|yup|correct|that's right|yes please|yes go ahead|go ahead|do it)$/.test(answer) ? pending.proposed
    : /^(?:swap|reverse)(?: them| the order)?$/.test(answer) ? [...pending.proposed].reverse()
    : orderedNames(answer, roster);
  if (ids.length !== pending.tasks.length || new Set(ids).size !== ids.length) return null;
  const responders = ids.map(id => roster.find(m => m.id === id)).filter((m): m is M => !!m);
  if (responders.length !== ids.length) return null;
  return { responders, parts: new Map(ids.map((id, i) => [id, [pending.tasks[i]]])) };
}
