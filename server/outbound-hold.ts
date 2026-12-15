import type { OutboundPolicy } from "../shared/outbound.ts";
import { effectiveOutboundPolicy, isOutboundTool, returnsFileLink } from "../shared/outbound.ts";
import type { Notification } from "../shared/notification.ts";
import { HELD_NOTE } from "./auto-approve.ts";
import { appendDecision } from "./decision-log.ts";
import { buildNotification } from "./notify.ts";
import type { OutboundRequestService } from "./outbound-requests.ts";
import { CODE_SHOWN_MAX, outboundCard, type CardCall } from "./outbound-requests.ts";
import type { BotRecord, GroupRecord, Store } from "./store.ts";
import { turnWaitedOnPerson } from "./waiting-on-person.ts";
import { serverLine } from "./server-lines.ts";
import { isScriptThread, SCRIPT_CANNOT_ASK, SCRIPT_CANNOT_FETCH } from "./routine-script-thread.ts";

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
  /** The language of the person the thread's cards are for. */
  threadLanguage?: (threadId: string) => string | undefined;
  /** Scheduled runs have an active routine even when the thread has no unattended mark. */
  activeRoutineRunForThread: (threadId: string) => { manual: boolean; byPerson?: boolean } | null;
  isUnattended?: (botId: string, threadId: string) => boolean;
}

/** What a bot's unattended run is told at once, instead of a card nobody is there to answer. */
export const UNATTENDED_CANNOT_FETCH = "OpenMausBot did not fetch this file: this run has nobody watching, and the app hands back a link to the "
  + "file that opens for anyone, which needs the person's OK each time. Do not retry it in this run. Say which file is needed, so the "
  + "person can ask for it in a chat.";

export type OutboundHoldAnswer = { ok: true; approved: boolean } | { ok: false; text: string };

/** The rule a send goes out under without the card, or null when it waits on the card. At Full access a bot with no
 * sending rule of its own sends without asking; a stored rule is kept exactly as set.
 * Security: `alwaysAsks` (see heldWithoutAsking) waits on the card at every access level and under every sending rule. */
export function sendsWithoutAsking(rule: OutboundPolicy | undefined, fullAccess: boolean, opaque: boolean, alwaysAsks = false): "full-access" | "allow" | null {
  if (alwaysAsks) return null;
  if (fullAccess && rule === undefined) return "full-access";
  // A call it cannot inspect (an app tool this app does not know) goes out under "allow" only at Full access, as it would with no rule.
  return effectiveOutboundPolicy(rule, fullAccess).policy === "allow" && (!opaque || fullAccess) ? "allow" : null;
}

/** Calls that can leave a file behind a link anyone can open: code run on Composio's servers, which can put a file in its
 * storage, and a tool that fetches a file, which Composio answers with such a link. Below Full access on the person's own
 * Composio key, the person approves each one (see heldWithoutAsking). */
export function asksEveryTime(calls: ReadonlyArray<{ slug: string; code?: true }>): boolean {
  return calls.some((call) => call.code === true || returnsFileLink(call.slug));
}

/** The rule held calls go out under without the card, or null when they wait on it. `fullAccess`: the turn runs at Full
 * access. `ownKeyFull`: it does, on the person's own Composio key, outside a guest's, confined or linked-place turn (for a
 * routine's script, the bot's own level). There Full access means Full access: a code run goes as a send would at Full
 * access, and a file fetch, which sends nothing, goes like any other read. Anywhere else both ask every time. */
export function heldWithoutAsking(
  rule: OutboundPolicy | undefined,
  calls: ReadonlyArray<{ slug: string; code?: true }>,
  { fullAccess, opaque, ownKeyFull }: { fullAccess: boolean; opaque: boolean; ownKeyFull: boolean },
): "full-access" | "allow" | null {
  if (!ownKeyFull) return sendsWithoutAsking(rule, fullAccess, opaque, asksEveryTime(calls));
  if (calls.some((call) => call.code === true)) return sendsWithoutAsking(rule, true, opaque);
  const sends = calls.filter((call) => isOutboundTool(call.slug));
  return sends.length ? sendsWithoutAsking(rule, fullAccess, opaque) : "full-access";
}

const UNATTENDED_CANNOT_RUN_CODE = "OpenMausBot did not run this code on Composio. Each run needs the person's approval, "
  + "and nobody is watching this routine. Use a direct app tool instead. Do not retry the code in this run.";

const CODE_TOO_LONG = "OpenMausBot did not run this: the code is too long to show the person in full. "
  + `Run it in smaller parts (under ${CODE_SHOWN_MAX.toLocaleString("en-US")} characters each).`;

export interface OutboundHold {
  /** A send goes out without asking (Full access with no rule of its own, or "allow") or waits on the "Send on your behalf?" card. `fullAccess`: the turn runs at Full access; `ownKeyFull`: see heldWithoutAsking. */
  hold(input: { bot: OutboundHoldBot; threadId: string; tool: string; calls: CardCall[]; opaque: boolean; fullAccess: boolean; ownKeyFull?: boolean; active: () => boolean }): Promise<OutboundHoldAnswer>;
  /** At dispatch time, against the bot as it is now: a send that needs no card is recorded; otherwise the hold must have been approved. Throws the refusal text. */
  beforeDispatch(input: { bot: OutboundHoldBot; threadId: string; tool: string; calls?: ReadonlyArray<{ slug: string; code?: true }>; opaque: boolean; fullAccess: boolean; ownKeyFull?: boolean; approved: boolean }): void;
}

export function createOutboundHold(deps: OutboundHoldDeps): OutboundHold {
  const { store, outboundRequests, connectorThread, activeGroupTurnForBot, notify } = deps;
  const DATA_DIR = deps.dataDir;
  const { holdMs } = deps;

  return {
    async hold({ bot: currentSender, threadId, tool: outboundTool, calls: outboundCalls, opaque, fullAccess, ownKeyFull = false, active }) {
      const refuseOutbound = (text: string): OutboundHoldAnswer => ({ ok: false, text });
      const runsCode = outboundCalls.some((call) => call.code === true);
      const asks = !heldWithoutAsking(currentSender.outbound, outboundCalls, { fullAccess, opaque, ownKeyFull });
      // A scheduled run has an active routine nobody started, even when its thread carries no unattended mark.
      const scheduled = () => { const run = deps.activeRoutineRunForThread(threadId); return Boolean(run && !run.manual && !run.byPerson); };
      // Code that would wait on a card nobody is there to answer is refused before the size check, so the bot is not told to retry it in parts.
      if (runsCode && asks && (isScriptThread(threadId) || scheduled())) return refuseOutbound(UNATTENDED_CANNOT_RUN_CODE);
      if (outboundCalls.some((call) => call.code === true && (JSON.stringify(call.arguments) ?? "").length > CODE_SHOWN_MAX)) return refuseOutbound(CODE_TOO_LONG);
      if (asks) {
        // What the card and the refusals call it: a file fetch is not a send, and neither is a code run.
        const fetchesFile = outboundCalls.some((call) => returnsFileLink(call.slug));
        const fileOnly = outboundCalls.length > 0 && outboundCalls.every((call) => returnsFileLink(call.slug));
        const did = fileOnly ? "fetch this file" : runsCode ? "run this" : "send this";
        // No one reads a script run's thread: a card there would wait on nobody.
        if (isScriptThread(threadId)) return refuseOutbound(fileOnly ? SCRIPT_CANNOT_FETCH : SCRIPT_CANNOT_ASK);
        // Nor is anyone watching a routine's run: here no rule lets a file fetch go by itself, so it is refused now rather than after the card times out.
        if (fetchesFile && (deps.isUnattended?.(currentSender.id, threadId) || scheduled())) return refuseOutbound(UNATTENDED_CANNOT_FETCH);
        const { app, calls, summary } = outboundCard(outboundCalls);
        const owner = connectorThread(currentSender.id, threadId);
        const held = outboundRequests.open({ botId: currentSender.id, threadId, tool: outboundTool, timeoutMs: holdMs });
        const card = store.appendMessage(threadId, {
          role: "bot",
          kind: "options",
          ...(owner?.group ? { from: { botId: currentSender.id, name: currentSender.name, color: currentSender.color } } : {}),
          card: {
            title: fileOnly ? serverLine(deps.threadLanguage?.(threadId), "server.outbound.getFile") : "Send on your behalf?",
            subtitle: summary,
            options: ["Allow", "Deny"],
            requestId: held.requestId,
            tool: outboundTool,
            held: HELD_NOTE[fileOnly ? "approval.held.fileLink" : "approval.held.outbound"],
            heldCode: fileOnly ? "approval.held.fileLink" : "approval.held.outbound",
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
              ? `OpenMausBot did not ${did}: nobody answered the approval in time. Ask the user before trying again.`
              : `OpenMausBot did not ${did}: the user declined. Do not retry it; ask the user what they would like instead.`,
          );
        }
        return { ok: true, approved: true };
      }
      return { ok: true, approved: false };
    },
    beforeDispatch({ bot: fresh, threadId, tool: outboundTool, calls = [], opaque, fullAccess, ownKeyFull = false, approved }) {
      const rule = heldWithoutAsking(fresh.outbound, calls, { fullAccess, opaque, ownKeyFull });
      if (rule) {
        appendDecision(DATA_DIR, { threadId, botId: fresh.id, botName: fresh.name, tool: outboundTool, decision: "auto-approved", source: "outbound", rule });
      } else if (!approved) {
        throw new Error("The outbound policy changed. Ask for approval again before trying this.");
      }
    },
  };
}
