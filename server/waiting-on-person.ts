// The engines' own prompts stay the only gates: nothing here answers, holds or grants anything.
import type { PersonWaitKind } from "../shared/person-wait.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { redactSecretsInText } from "./redact.ts";
import { serverLine } from "./server-lines.ts";
import type { Store } from "./store.ts";

type Resolved = Extract<RuntimeEvent, { type: "request.resolved" }>;

/** `language`: the conversation's where the row is shown. */
export function settledWaitingChip(name: string, kind: string, behavior: Resolved["behavior"], source: Resolved["source"], language?: string): { name: string; ok: boolean } {
  const who = `@${name}`;
  const question = kind === "answer";
  const line = (key: Parameters<typeof serverLine>[1]) => serverLine(language, key, { who });
  // A timeout or closed turn says so even when the engine filed it as an answer (Claude's note for an unanswered question).
  if (source === "timeout") return question
    ? { name: line("server.teammates.noAnswerInTime"), ok: false }
    : { name: line("server.teammates.noApprovalInTime"), ok: false };
  if (source === "system" || source === "unavailable") return question
    ? { name: line("server.teammates.turnEndedBeforeAnswer"), ok: false }
    : { name: line("server.teammates.approvalClosed"), ok: false };
  if (behavior === "deny") return { name: line(question ? "server.teammates.questionDismissed" : "server.teammates.requestDenied"), ok: false };
  return source === "user"
    ? { name: line(question ? "server.teammates.gotYourAnswer" : "server.teammates.gotYourApproval"), ok: true }
    : { name: line(question ? "server.teammates.questionAnswered" : "server.teammates.requestApproved"), ok: true };
}

/** A running turn waited on the person; once they answer it works again. A conversation resting on a card runs no turn
 * and keeps waiting. */
export const turnWaitedOnPerson = <T extends { activity?: string; busy?: boolean }>(waiting: T | null | undefined): waiting is T =>
  waiting?.activity === "waiting-on-you" && waiting.busy === true;

export type TurnWaitStore = Pick<Store, "messagesFor" | "roomActivities" | "setActivity" | "setTaskActivity" | "taskByThread">;

/** The requests each bot's running turn waits on the person for, per conversation or room thread. */
const turnRequests = new WeakMap<object, Map<string, Set<string>>>();
const turnOf = (store: TurnWaitStore, botId: string, threadId: string) => store.taskByThread(botId, threadId) ?? store.roomActivities.of(botId, threadId);
const setTurn = (store: TurnWaitStore, botId: string, threadId: string, activity: "working" | "waiting-on-you") =>
  store.taskByThread(botId, threadId) ? store.setTaskActivity(botId, threadId, activity) : store.setActivity(botId, activity, threadId);

/** A card in this conversation or room asks the person, and the bot's turn waits. `running`: its engine just asked, so the
 * turn runs whatever its activity says. */
export function turnWaitsOnPerson(store: TurnWaitStore, botId: string, threadId: string, requestId: string, running = false): void {
  const turn = turnOf(store, botId, threadId);
  if (!turn.busy && !running) return;
  const threads = turnRequests.get(store) ?? new Map<string, Set<string>>();
  turnRequests.set(store, threads);
  const key = `${botId}:${threadId}`;
  // A turn that was working waited on nothing: what is left here is an earlier turn's.
  const requests = turnWaitedOnPerson(turn) ? threads.get(key) ?? new Set<string>() : new Set<string>();
  threads.set(key, requests.add(requestId));
  setTurn(store, botId, threadId, "waiting-on-you");
}

/** That request no longer waits: the turn works again, unless another of its cards is still open. */
export function turnRequestSettled(store: TurnWaitStore, botId: string, threadId: string, requestId: string): void {
  const threads = turnRequests.get(store), key = `${botId}:${threadId}`;
  const requests = threads?.get(key);
  if (!threads || !requests?.delete(requestId)) return;
  if (requests.size === 0) threads.delete(key);
  if (!turnWaitedOnPerson(turnOf(store, botId, threadId))) return;
  // Read from the cards too: a request the engine dropped closes its card without settling here.
  const open = requests.size > 0 && store.messagesFor(threadId).some(({ card }) =>
    card?.requestId !== undefined && requests.has(card.requestId) && !card.answered && !card.dismissed && !card.expired);
  if (!open) setTurn(store, botId, threadId, "working");
}

export function queuedBehindPersonText(name: string, kind: PersonWaitKind, title: string, language?: string): string {
  return serverLine(language, kind === "question" ? "server.teammates.queuedBehind.answer" : kind === "approval" ? "server.teammates.queuedBehind.approval"
    : "server.teammates.queuedBehind.review", { bot: name, title });
}

const MAX_ACTIONS = 10;
const MAX_THREADS = 256;

function actionLine(tool: string | undefined, summary: string | undefined): string {
  return redactSecretsInText(tool && summary && !summary.includes(tool) ? `${tool}: ${summary}` : summary || tool || "an action")
    .replace(/\s+/g, " ").trim().slice(0, 160);
}

/** Every engine denies an unanswered approval on its own timer and the turn carries on, so its result can read as done while those actions never ran. */
export class UnansweredApprovals {
  private readonly byThread = new Map<string, { turnId: string; actions: string[] }>();

  record(threadId: string, turnId: string | undefined, tool: string | undefined, summary: string | undefined): void {
    if (!turnId) return;
    const noted = this.byThread.get(threadId);
    const actions = noted?.turnId === turnId ? noted.actions : [];
    const action = actionLine(tool, summary);
    if (!actions.includes(action) && actions.length < MAX_ACTIONS) actions.push(action);
    this.byThread.delete(threadId);
    this.byThread.set(threadId, { turnId, actions });
    if (this.byThread.size > MAX_THREADS) this.byThread.delete(this.byThread.keys().next().value!);
  }

  answered(threadId: string, turnId: string | undefined, tool: string | undefined, summary: string | undefined): void {
    const noted = this.byThread.get(threadId);
    if (!turnId || noted?.turnId !== turnId) return;
    const action = actionLine(tool, summary);
    noted.actions = noted.actions.filter(candidate => candidate !== action);
    if (!noted.actions.length) this.byThread.delete(threadId);
  }

  /** What parks work handed on after an approval went unanswered: a question that lasts past this turn. The person's answer
   * lets the bot try again, and the engine's own prompt still gates the action. Undefined when none went unanswered. */
  ask(threadId: string, turnId: string | undefined, who: string, language?: string): string | undefined {
    const noted = this.byThread.get(threadId);
    if (!noted || noted.turnId !== turnId || !noted.actions.length) return undefined;
    // withDefault reads the first "Default:", so an action's own words must not look like one.
    const actions = noted.actions.map(action => `“${action.replace(/\bdefault:/gi, "default :")}”`).join(", ");
    return `${serverLine(language, noted.actions.length === 1 ? "server.teammates.approvalAsk.one" : "server.teammates.approvalAsk.many", { who, actions })}\nDefault: ${serverLine(language, "server.teammates.approvalAsk.retry")}`;
  }

  annotate(threadId: string, turnId: string | undefined, text: string, ok: boolean): string {
    const noted = this.byThread.get(threadId);
    if (!noted || noted.turnId !== turnId) return text;
    const one = noted.actions.length === 1;
    const note = `[OpenMausBot: nobody answered the ${one ? "approval" : "approvals"} for ${noted.actions.map(action => `“${action}”`).join(", ")} in time, so ${one ? "it" : "they"} did not run. Do not report ${one ? "it" : "them"} as done; ${one ? "it needs" : "they need"} the person's approval.]`;
    if (!text) return note;
    return ok ? `${note}\n\n${text}` : `${text}\n\n${note}`;
  }
}
