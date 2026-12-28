import type { CoordinateBotsCall, HandoffView } from "./coordinator.ts";
import { redactSecretsInText } from "./redact.ts";
import { STOPPED_AGAIN } from "./runtime-coordinator.ts";

export const HANDOFF_ACTIONS = ["stop", "continue"] as const;
export type HandoffAction = (typeof HANDOFF_ACTIONS)[number];
export const HANDOFF_MESSAGE_MAX = 12_000;

export interface HandoffControlRequest {
  action: HandoffAction;
  id: string;
  message?: string;
  senderId: string;
  fromThreadId: string;
}

export interface HandoffControlAnswer { status: number; body: Record<string, unknown> }

export interface HandoffControlDeps {
  /** Security invariant: a turn an outside event (a webhook, an email, a guest) drove may not stop or continue a
   * hand-off; its refusal reason, or undefined when the conversation is the person's own. */
  outside(threadId: string): string | undefined;
  node(id: string): HandoffView | undefined;
  name(botId: string): string | undefined;
  /** Security invariant: where several people write, work `request` handed on is stopped only for the person who asked
   * for it or an admin; the refusal anyone else reads. */
  notTheirs(fromThreadId: string, request: HandoffView | undefined): string | undefined;
  /** The bot runs on a server that takes no stop: what it already started there goes on. */
  elsewhere(botId: string): boolean;
  stop(id: string): "stopped" | "ended" | undefined;
  /** The unfinished assignments that run in this thread, read from the coordinator's saved rows. */
  openIn(threadId: string): HandoffView[];
  followUp(call: CoordinateBotsCall): Promise<HandoffControlAnswer>;
}

const ROUTE = /^\/api\/internal\/handoffs\/([\w-]+)\/(stop|continue)$/;

export function handoffControlRoute(method: string, path: string): { id: string; action: HandoffAction } | null {
  const m = method === "POST" ? ROUTE.exec(path) : null;
  return m ? { id: m[1]!, action: m[2] as HandoffAction } : null;
}

const TERMINAL: ReadonlySet<HandoffView["status"]> = new Set(["completed", "failed", "cancelled"]);

/** Security invariant: a bot controls only work its own conversation handed out directly, never a room's, another
 * conversation's, or work a teammate handed on further. */
export function startedBy(node: HandoffView | undefined, parent: HandoffView | undefined, senderId: string, fromThreadId: string): boolean {
  return Boolean(node?.parentId && !node.groupId && parent && parent.id === node.parentId && !parent.groupId
    && parent.threadId === fromThreadId && parent.botId === senderId && node.threadId !== fromThreadId);
}

/** One live follow-up per teammate thread a hand-off ran in: the coordinator's saved rows hold it across restarts and
 * across follow-ups to a follow-up, and `sending` holds it while a follow-up is on its way. */
export function createHandoffControl() {
  const sending = new Set<string>();
  return async (deps: HandoffControlDeps, req: HandoffControlRequest): Promise<HandoffControlAnswer> => {
    const outside = deps.outside(req.fromThreadId);
    if (outside) return { status: 403, body: { error: outside } };
    const node = deps.node(req.id);
    if (!startedBy(node, node?.parentId ? deps.node(node.parentId) : undefined, req.senderId, req.fromThreadId)) {
      return { status: 404, body: { error: "no hand-off with that id was started by this conversation; take the id from your coordinate_bots receipt" } };
    }
    const own = node!;
    if (req.action === "stop") {
      const notTheirs = TERMINAL.has(own.status) ? undefined : deps.notTheirs(req.fromThreadId, deps.node(own.rootId));
      if (notTheirs) return { status: 403, body: { error: notTheirs } };
      const outcome = deps.stop(own.id);
      if (!outcome) return { status: 404, body: { error: "that hand-off is gone" } };
      const goesOnElsewhere = outcome === "stopped" && own.executions > 0 && deps.elsewhere(own.botId);
      return { status: 200, body: { outcome: outcome === "ended" ? "already-ended" : "stopped", status: deps.node(own.id)?.status ?? own.status, ...(goesOnElsewhere ? { goesOnElsewhere } : {}) } };
    }
    const message = req.message?.trim() ?? "";
    if (!message) return { status: 400, body: { error: "continue needs a follow_up" } };
    if (message.length > HANDOFF_MESSAGE_MAX) return { status: 400, body: { error: `the message is ${message.length} characters; keep it to ${HANDOFF_MESSAGE_MAX}` } };
    if (!TERMINAL.has(own.status)) {
      return { status: 409, body: { error: `that hand-off is still ${own.status}; send its teammate a message with coordinate_bots to change its course, or stop it` } };
    }
    const openThere = () => deps.openIn(own.threadId).filter(other => other.botId === own.botId && !TERMINAL.has(other.status));
    const sentAs = [message, redactSecretsInText(message)];
    const isFollowUp = (other: HandoffView) => other.mode === "work" && sentAs.includes(other.text) && other.parentId !== undefined && deps.node(other.parentId)?.threadId === req.fromThreadId;
    if (sending.has(own.threadId)) return { status: 409, body: { error: "a follow-up to that hand-off is being sent now" } };
    const live = openThere()[0];
    if (live) return { status: 409, body: { error: `a follow-up to that hand-off is still open (${live.id}); stop that one, or continue it once it ends` } };
    sending.add(own.threadId);
    let answer: HandoffControlAnswer;
    try {
      answer = await deps.followUp({ botIds: [own.botId], message, rework: true, thread: own.threadId, reply: "resume", consult: false, continues: own.id })
        .catch((error: unknown): HandoffControlAnswer => ({ status: 502, body: { error: `the follow-up was not sent (${error instanceof Error ? error.message : String(error)}); try again` } }));
      const accepted = answer.status === 200 ? undefined : openThere().find(isFollowUp)?.id;
      if (accepted) return { status: 200, body: { receipts: [{ botId: own.botId, outcome: "queued", requestId: accepted }], message: `The follow-up was accepted as ${accepted} and is under way, though sending it reported a problem afterwards: ${String(answer.body.error ?? "")}` } };
    } finally {
      sending.delete(own.threadId);
    }
    if (answer.status !== 200 && String(answer.body.error ?? "").includes(STOPPED_AGAIN)) {
      const who = deps.name(own.botId) ?? "Your teammate";
      return { status: 409, body: { error: `Not sent: the person's message reached you while you were still answering the stop. Tell them, in these words: "${who} is stopped. Ask me again now and ${who} carries on."` } };
    }
    return answer;
  };
}

export const controlHandoff = createHandoffControl();
