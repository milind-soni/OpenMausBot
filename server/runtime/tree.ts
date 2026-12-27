// "Since this turn began" is read from event ids (one global order), never timestamps: a clock can step back.
import { redactSecretsInText } from "../../shared/redact.ts";
import { sameWords } from "../same-request.ts";
import type { RuntimeStore } from "./store.ts";
import { terminal, type Assignee, type Assignment, type Mode, type Owner, type TurnEvidence } from "./types.ts";

export const CUT_TWICE = "Interrupted by another OpenMausBot restart after resuming once; not resumed again. Some of its steps may already have taken effect.";

export const INTERRUPTED_OUTWARD = "Interrupted by an OpenMausBot restart after it already";

const OUTWARD_SHOWN = 4;
const OUTWARD_LABEL_MAX = 48;

function describeOutward(label: string): string {
  // Tool slugs join words with underscores (word characters), so these match without \b.
  if (/\bgit\s+push\b/i.test(label)) return `pushed (${label})`;
  if (/\bgit\s+commit\b/i.test(label)) return `committed (${label})`;
  if (/pay|charge|refund|transfer/i.test(label)) return `made a payment (${label})`;
  if (/mail/i.test(label)) return `sent an email (${label})`;
  if (/send|message|reply/i.test(label)) return `sent a message (${label})`;
  if (/post|publish|tweet/i.test(label)) return `posted (${label})`;
  return `completed an outward action (${label})`;
}

export function outwardInterruption(labels: unknown, parentId: string | undefined) {
  if (!Array.isArray(labels)) {
    if (!parentId) return;
    return {
      detail: "failed: activity unavailable",
      message: "After restarting, OpenMausBot could not verify which actions finished. Check the assignment before retrying.",
    };
  }
  const actions = labels.filter(label => typeof label === "string" && label.trim() !== "");
  if (actions.length) return { detail: "failed: outward action done", message: outwardDetail(actions) };
}

export function outwardDetail(labels: readonly string[]): string {
  const seen = new Set<string>();
  for (const label of labels) {
    const short = clip(label.replace(/\s+/g, " ").trim(), OUTWARD_LABEL_MAX);
    if (short) seen.add(short);
  }
  const all = [...seen];
  const shown = all.slice(0, OUTWARD_SHOWN).map(describeOutward);
  const more = all.length > OUTWARD_SHOWN ? ` and ${all.length - OUTWARD_SHOWN} more` : "";
  return `${INTERRUPTED_OUTWARD} ${shown.join(", ")}${more}; not resumed, so nothing is done twice.`;
}

export const outwardInterrupted = (a: Assignment): boolean =>
  a.outcome === "interrupted" && (a.outcomeDetail?.startsWith(INTERRUPTED_OUTWARD) ?? false);

export const NO_PROGRESS_STRIKES = 2;
export const SAME_ERROR_STRIKES = 3;
export const SAME_QUESTION_ASKS = 3;
const ERROR_TEXT_MAX = 200;
const STOP_TEXT_MAX = 300;

export type LoopGuard = NonNullable<Assignment["guard"]>;

export function nextGuard(previous: LoopGuard | undefined, evidence: TurnEvidence | undefined): LoopGuard {
  const before = previous?.stale ?? 0;
  const stale = evidence?.okToolCalls === undefined ? before : evidence.okToolCalls === 0 ? before + 1 : 0;
  const fresh = (evidence?.errors ?? []).map(text => clip(text.trim(), ERROR_TEXT_MAX)).filter(Boolean);
  const errors = [...(previous?.errors ?? []), ...fresh].slice(-SAME_ERROR_STRIKES);
  return { stale, errors };
}

export function loopStop(guard: LoopGuard, text: string): { reason: string; detail: string } | undefined {
  if (guard.stale >= NO_PROGRESS_STRIKES) {
    return { reason: `${guard.stale} continuations without a successful tool call`,
      detail: `Stopped after ${guard.stale} continuations without progress: ${clip(text.trim(), STOP_TEXT_MAX)}` };
  }
  const [first] = guard.errors;
  if (first !== undefined && guard.errors.length >= SAME_ERROR_STRIKES && guard.errors.every(error => error === first)) {
    return { reason: `the same error ${SAME_ERROR_STRIKES} times`, detail: `Stopped after ${SAME_ERROR_STRIKES} identical errors: ${first}` };
  }
  return undefined;
}

/** Security: `detail` still travels when a report's words are withheld, so only `result` quotes the question, with its
 * secrets masked before the clip can cut one. */
function repeatStop(question: string): { reason: string; detail: string; result: string } {
  const detail = `Stopped after asking the same question ${SAME_QUESTION_ASKS} times with no answer`;
  return { reason: `the same question ${SAME_QUESTION_ASKS} times`, detail,
    result: `${detail}: "${clip(redactSecretsInText(question).replace(/\s+/g, " ").trim(), STOP_TEXT_MAX)}"` };
}

export function countAsk(n: Assignment, unanswered: Assignment["asks"], asked: string): { reason: string; detail: string } | undefined {
  // The whole question, not the row's clipped copy: two long ones may differ only past the clip.
  const count = unanswered && sameWords(unanswered.question, asked) ? unanswered.count + 1 : 1;
  if (count < SAME_QUESTION_ASKS) { n.asks = { question: asked, count }; return undefined; }
  const { reason, detail, result } = repeatStop(asked);
  n.result = result;
  return { reason, detail };
}

export const duration = (ms: number): string => ms >= 60_000 ? `${Math.floor(ms / 60_000)}m` : `${Math.floor(ms / 1000)}s`;

export const clip = (text: string, max: number): string => text.length > max ? text.slice(0, max) : text;

export const isTerminal = (a: Assignment): boolean => terminal(a.status);

/** What a stall window is kept for: each live root, and under a finished one the top of every branch still live. */
export function* stallHeads(store: RuntimeStore, live: readonly Assignment[]): Generator<Assignment> {
  for (const rootId of new Set(live.map(n => n.rootId))) {
    const root = store.get(rootId);
    if (!root) continue;
    if (!isTerminal(root)) { yield root; continue; }
    const open = store.all({ rootId, nonTerminal: true });
    const ids = new Set(open.map(n => n.id));
    yield* open.filter(n => !n.parentId || !ids.has(n.parentId));
  }
}

/** The nodes a stall of `head` ends or counts as its progress. */
export function stallTree(store: RuntimeStore, head: Assignment): Assignment[] {
  if (head.id === head.rootId) return store.all({ rootId: head.id });
  const tree = [head];
  for (const n of tree) if (!isTerminal(n)) tree.push(...store.children(n.id));
  return tree;
}

export const awaited = (children: readonly Assignment[]): Assignment[] => children.filter(c => c.reply !== "none");

/** Parked on something its requester hears of at once: a question answered in words, or, at Full access, a card too, so
 * the rest of the work moves on while the person acts on it. Another card park waits on its card. */
export const asking = (a: Assignment): boolean => a.status === "needs_input" && (!(a.cards && a.cards.length > 0) || a.level === "full");

/** A one-way notice from the turn running `parent` back into the conversation that handed it that work with reply none.
 * Nothing returns from such work on its own, so this is the only way its answer gets back: the ancestor rule lets it
 * through, but never as new work and never into another conversation of that bot. */
export const answersSender = (parent: Assignment | undefined, mode: Mode, target: { botId: string; threadId: string; groupId?: string | undefined }): boolean =>
  mode === "notify" && parent?.reply === "none" && parent.requester.botId === target.botId && parent.requester.threadId === target.threadId
  && parent.assignee.destination.groupId === undefined && target.groupId === undefined;

/** A bot's own new thread: the one hand-off that may reach its requester's bot again. Only for a direct thread no
 * conversation in the chain is in, asked from a direct conversation; the requesting turn is then the one ancestor passed over. */
export function ownThread(lineage: readonly Assignment[], target: Assignee, asked: boolean | undefined): boolean {
  const requester = lineage.at(-1);
  return asked === true && requester !== undefined && requester.assignee.botId === target.botId
    && requester.assignee.destination.groupId === undefined && target.destination.groupId === undefined
    && target.destination.kind === "work_thread" && !lineage.some(a => a.assignee.destination.threadId === target.destination.threadId);
}

export function path(store: RuntimeStore, n: Assignment): Assignment[] {
  const out: Assignment[] = [];
  const seen = new Set<string>();
  for (let cur: Assignment | undefined = n; cur; cur = cur.parentId ? store.get(cur.parentId) : undefined) {
    if (seen.has(cur.id)) throw new Error("Invalid assignment ancestry");
    seen.add(cur.id);
    out.unshift(cur);
  }
  return out;
}

/** Matches the "<status>: rerun <n>" detail restart reconciliation writes: a rerun anchors at the turn before the cut one. */
export function lastStartedId(store: RuntimeStore, id: string): number {
  const events = store.events(id);
  let cut = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.kind === "restart_reconciled" && /: rerun /.test(event.detail ?? "")) cut += 1;
    else if (event.kind === "started") {
      if (cut > 0) { cut -= 1; continue; }
      return event.id;
    }
  }
  return 0;
}

export function continuations(store: RuntimeStore, id: string): number {
  return store.events(id).filter(e => e.kind === "continued").length;
}

export function childrenSince(store: RuntimeStore, n: Assignment): Assignment[] {
  const since = lastStartedId(store, n.id);
  return store.children(n.id).filter(c => (store.events(c.id)[0]?.id ?? 0) > since);
}

/** Awaited children whose results the next turn of `n` would bring as news: finished since its last turn started. */
export function settledSince(store: RuntimeStore, n: Assignment): Assignment[] {
  const since = lastStartedId(store, n.id);
  return awaited(store.children(n.id)).filter(c => isTerminal(c) && (store.events(c.id).at(-1)?.id ?? 0) > since);
}

export function wakeOwner(n: Assignment): Owner {
  const owner: Owner = {};
  if (n.requester.botId !== undefined) owner.botId = n.requester.botId;
  if (n.requester.threadId !== undefined) owner.threadId = n.requester.threadId;
  if (n.requester.runId !== undefined) owner.runId = n.requester.runId;
  return owner;
}

export function ownsConversation(n: Assignment, owner: Owner): boolean {
  if (owner.threadId !== undefined) {
    return n.assignee.destination.threadId === owner.threadId && (owner.botId === undefined || n.assignee.botId === owner.botId);
  }
  if (owner.runId !== undefined) return !n.parentId && n.requester.runId === owner.runId;
  return false;
}

export function restartNote(n: Assignment, children: readonly Assignment[], nameOf: (child: Assignment) => string): string {
  if (!n.restart) return "";
  const own = n.restart === "rerun"
    ? "OpenMausBot restarted while your previous turn here was running and cut it off; this turn continues it. First check what that turn already did (files, commits, messages, anything sent or started) and verify anything uncertain, so nothing is done twice."
    : n.restart === "cut" ? "OpenMausBot restarted before your previous turn here finished, after it sent work to teammates. Check what that turn already did before repeating any of it." : "";
  const cut = children.filter(child => child.restarts > 0 || outwardInterrupted(child)).map(child => `${nameOf(child)} (${
    outwardInterrupted(child) ? "cut after an outward action, not resumed: see its result"
      : child.outcome === "interrupted" ? "cut again while resuming, so not resumed a second time: it may be partly done"
      : child.status === "completed" ? "resumed once in place and told to check what it had already done"
      : `set to resume once but ended ${child.status} before finishing, so it may be partly done: see its result`})`);
  const teammates = cut.length ? `A restart cut these teammates' turns: ${cut.join("; ")}. Check their results as usual.` : "";
  const safety = own ? "The host may have run out of memory. Check the last command and any processes still running. Do not repeat a command that could have caused the interruption until you understand the risk and can bound its resource use. If you cannot, leave it stopped and report why. Continue other safe work." : "";
  return own || teammates ? `${[own, safety, teammates].filter(Boolean).join(" ")}\n` : "";
}
