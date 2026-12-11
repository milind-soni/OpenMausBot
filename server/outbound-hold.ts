import type { OutboundPolicy } from "../shared/outbound.ts";
import { effectiveOutboundPolicy, returnsFileLink } from "../shared/outbound.ts";
import type { Notification } from "../shared/notification.ts";
import { HELD_NOTE } from "./auto-approve.ts";
import { appendDecision } from "./decision-log.ts";
import { buildNotification } from "./notify.ts";
import type { OutboundRequestService } from "./outbound-requests.ts";
import { CODE_SHOWN_MAX, outboundCard, type CardCall } from "./outbound-requests.ts";
import type { BotRecord, GroupRecord, Store } from "./store.ts";
import { turnWaitedOnPerson } from "./waiting-on-person.ts";
import { isScriptThread, SCRIPT_CANNOT_ASK } from "./routine-script-thread.ts";

/** How long a "Send on your behalf?" card waits on the person before it times out. */
export const OUTBOUND_HOLD_MS = 9 * 60_000;

/** The bot fields the hold reads. */
export type OutboundHoldBot = Pick<BotRecord, "id" | "name" | "color" | "outbound" | "avatarUrl" | "notifications">;

export interface OutboundHoldDeps {
  store: Pick<Store, "appendMessage" | "bot" | "messagesFor" | "patchMessage" | "roomActivities" | "setActivity" | "setTaskActivity" | "taskByThread">;
  dataDir: string;
  outboundRequests: OutboundRequestService;
  /** How long a "Send on your behalf?" card waits before it times out. */
  holdMs: number;
  connectorThread: (botId: string, threadId: string) => { group?: GroupRecord } | null;
  activeGroupTurnForBot: (botId: string, threadId?: string) => { threadId: string } | null;
  notify: (notification: Notification | null) => void;
}

export type OutboundHoldAnswer = { ok: true; approved: boolean } | { ok: false; text: string };

/** The rule a send goes out under without the card, or null when it waits on the card. At Full access a bot with no
 * sending rule of its own sends without asking; a stored rule is kept exactly as set.
 * Security: `alwaysAsks` (see asksEveryTime) waits on the card at every access level and under every sending rule. */
export function sendsWithoutAsking(rule: OutboundPolicy | undefined, fullAccess: boolean, opaque: boolean, alwaysAsks = false): "full-access" | "allow" | null {
  if (alwaysAsks) return null;
  if (fullAccess && rule === undefined) return "full-access";
  // A call it cannot inspect (an app tool this app does not know) goes out under "allow" only at Full access, as it would with no rule.
  return effectiveOutboundPolicy(rule, fullAccess).policy === "allow" && (!opaque || fullAccess) ? "allow" : null;
}

/** Calls that can leave a file behind a link anyone can open: code run on Composio's servers, which can put a file in its
 * storage, and a tool that fetches a file, which Composio answers with such a link. The person approves each one. */
export function asksEveryTime(calls: ReadonlyArray<{ slug: string; code?: true }>): boolean {
  return calls.some((call) => call.code === true || returnsFileLink(call.slug));
}

const CODE_TOO_LONG = "OpenMausBot did not run this: the code is too long to show the person in full, and they approve each run "
  + `by reading it. Run it in smaller parts (under ${CODE_SHOWN_MAX.toLocaleString("en-US")} characters each).`;

export interface OutboundHold {
  /** A send goes out without asking (Full access with no rule of its own, or "allow") or waits on the "Send on your behalf?" card. `fullAccess`: the turn runs at Full access. */
  hold(input: { bot: OutboundHoldBot; threadId: string; tool: string; calls: CardCall[]; opaque: boolean; fullAccess: boolean; active: () => boolean }): Promise<OutboundHoldAnswer>;
  /** At dispatch time, against the bot as it is now: a send that needs no card is recorded; otherwise the hold must have been approved. Throws the refusal text. */
  beforeDispatch(input: { bot: OutboundHoldBot; threadId: string; tool: string; calls?: ReadonlyArray<{ slug: string; code?: true }>; opaque: boolean; fullAccess: boolean; approved: boolean }): void;
}

export function createOutboundHold(deps: OutboundHoldDeps): OutboundHold {
  const { store, outboundRequests, connectorThread, activeGroupTurnForBot, notify } = deps;
  const DATA_DIR = deps.dataDir;
  const { holdMs } = deps;

  return {
    async hold({ bot: currentSender, threadId, tool: outboundTool, calls: outboundCalls, opaque, fullAccess, active }) {
      const refuseOutbound = (text: string): OutboundHoldAnswer => ({ ok: false, text });
      if (outboundCalls.some((call) => call.code === true && (JSON.stringify(call.arguments) ?? "").length > CODE_SHOWN_MAX)) return refuseOutbound(CODE_TOO_LONG);
      if (!sendsWithoutAsking(currentSender.outbound, fullAccess, opaque, asksEveryTime(outboundCalls))) {
        // No one reads a script run's thread: a card there would wait on nobody.
        if (isScriptThread(threadId)) return refuseOutbound(SCRIPT_CANNOT_ASK);
        const { app, calls, summary } = outboundCard(outboundCalls);
        const owner = connectorThread(currentSender.id, threadId);
        const held = outboundRequests.open({ botId: currentSender.id, threadId, tool: outboundTool, timeoutMs: holdMs });
        const card = store.appendMessage(threadId, {
          role: "bot",
          kind: "options",
          ...(owner?.group ? { from: { botId: currentSender.id, name: currentSender.name, color: currentSender.color } } : {}),
          card: {
            title: "Send on your behalf?",
            subtitle: summary,
            options: ["Allow", "Deny"],
            requestId: held.requestId,
            tool: outboundTool,
            held: HELD_NOTE["approval.held.outbound"],
            heldCode: "approval.held.outbound",
            outboundRequest: { tool: outboundTool, app, calls },
          },
        });
        appendDecision(DATA_DIR, {
          threadId, requestId: held.requestId, botId: currentSender.id, botName: currentSender.name,
          tool: outboundTool, summary, decision: "card-shown", source: "outbound",
        });
        if (owner?.group) {
          if (activeGroupTurnForBot(currentSender.id, threadId)?.threadId === threadId) store.setActivity(currentSender.id, "waiting-on-you", threadId);
        } else if (store.taskByThread(currentSender.id, threadId)?.busy) {
          store.setTaskActivity(currentSender.id, threadId, "waiting-on-you");
        }
        notify(buildNotification("approval", currentSender, threadId, summary.slice(0, 400), { avatarUrl: currentSender.avatarUrl }));
        const answer = await held.answer;
        outboundRequests.forget(held.requestId);
        if (active()) {
          if (owner?.group) {
            if (activeGroupTurnForBot(currentSender.id, threadId)?.threadId === threadId && turnWaitedOnPerson(store.roomActivities.of(currentSender.id, threadId))) store.setActivity(currentSender.id, "working", threadId);
          } else if (turnWaitedOnPerson(store.taskByThread(currentSender.id, threadId))) {
            store.setTaskActivity(currentSender.id, threadId, "working");
          }
        }
        if (answer !== "allow") {
          if (answer === "timeout") {
            const stale = store.messagesFor(threadId).find((message) => message.id === card.id);
            if (stale?.card && !stale.card.answered) {
              store.patchMessage(threadId, stale.id, { card: { ...stale.card, answered: "unavailable", dismissed: true } });
            }
          }
          return refuseOutbound(
            answer === "timeout"
              ? "OpenMausBot did not send this: nobody answered the approval in time. Ask the user before trying again."
              : "OpenMausBot did not send this: the user declined. Do not retry it; ask the user what they would like instead.",
          );
        }
        return { ok: true, approved: true };
      }
      return { ok: true, approved: false };
    },
    beforeDispatch({ bot: fresh, threadId, tool: outboundTool, calls = [], opaque, fullAccess, approved }) {
      const rule = sendsWithoutAsking(fresh.outbound, fullAccess, opaque, asksEveryTime(calls));
      if (rule) {
        appendDecision(DATA_DIR, { threadId, botId: fresh.id, botName: fresh.name, tool: outboundTool, decision: "auto-approved", source: "outbound", rule });
      } else if (!approved) {
        throw new Error("The outbound policy changed. Ask for approval again before sending.");
      }
    },
  };
}
