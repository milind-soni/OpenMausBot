import type { CoordinateBotsCall, HandoffView } from "./coordinator.ts";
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
  stop(id: string): "stopped" | "ended" | undefined;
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

/** One follow-up per ended hand-off until that follow-up settles, across requests. */
export function createHandoffControl() {
  const followedBy = new Map<string, string | null>();
  return async (deps: HandoffControlDeps, req: HandoffControlRequest): Promise<HandoffControlAnswer> => {
    const followUpLive = (id: string): string | null | undefined => {
      const followUp = followedBy.get(id);
      if (followUp === undefined || followUp === null) return followUp;
      const status = deps.node(followUp)?.status;
      return status && !TERMINAL.has(status) ? followUp : undefined;
    };
    const outside = deps.outside(req.fromThreadId);
    if (outside) return { status: 403, body: { error: outside } };
    const node = deps.node(req.id);
    if (!startedBy(node, node?.parentId ? deps.node(node.parentId) : undefined, req.senderId, req.fromThreadId)) {
      return { status: 404, body: { error: "no hand-off with that id was started by this conversation; take the id from your coordinate_bots receipt" } };
    }
    const own = node!;
    if (req.action === "stop") {
      const outcome = deps.stop(own.id);
      if (!outcome) return { status: 404, body: { error: "that hand-off is gone" } };
      return { status: 200, body: { outcome: outcome === "ended" ? "already-ended" : "stopped", status: deps.node(own.id)?.status ?? own.status } };
    }
    const message = req.message?.trim() ?? "";
    if (!message) return { status: 400, body: { error: "continue needs a follow_up" } };
    if (message.length > HANDOFF_MESSAGE_MAX) return { status: 400, body: { error: `the message is ${message.length} characters; keep it to ${HANDOFF_MESSAGE_MAX}` } };
    if (!TERMINAL.has(own.status)) {
      return { status: 409, body: { error: `that hand-off is still ${own.status}; send its teammate a message with coordinate_bots to change its course, or stop it` } };
    }
    const live = followUpLive(own.id);
    if (live !== undefined) {
      return { status: 409, body: { error: live ? `a follow-up to that hand-off is still open (${live}); stop that one, or continue it once it ends` : "a follow-up to that hand-off is being sent now" } };
    }
    followedBy.set(own.id, null);
    const answer = await deps.followUp({ botIds: [own.botId], message, rework: true, thread: own.threadId, reply: "resume", consult: false, continues: own.id });
    const sent = (answer.body.receipts as Array<{ requestId?: string }> | undefined)?.find(receipt => receipt.requestId)?.requestId;
    if (answer.status === 200 && sent) followedBy.set(own.id, sent);
    else followedBy.delete(own.id);
    if (answer.status !== 200 && String(answer.body.error ?? "").includes(STOPPED_AGAIN)) {
      const who = deps.name(own.botId) ?? "Your teammate";
      return { status: 409, body: { error: `Not sent: the person's message reached you while you were still answering the stop. Tell them, in these words: "${who} is stopped. Ask me again now and ${who} carries on."` } };
    }
    return answer;
  };
}

export const controlHandoff = createHandoffControl();
