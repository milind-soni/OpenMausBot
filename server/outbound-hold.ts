import type { OutboundPolicy } from "../shared/outbound.ts";
import { isAppSandboxTool } from "../shared/app-sandbox.ts";
import { canonicalToolName, connectorCallsIn, effectiveOutboundPolicy, heldCallsIn, isOutboundTool, returnsFileLink, type ConnectorCall } from "../shared/outbound.ts";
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
import { onlyTheirs, type ActingLine, type DirectRequest } from "./host/acting-person.ts";
import { ownWindowLine } from "./own-window-sends.ts";
import { personKey } from "./person-key.ts";
import type { SessionRecord } from "./sessions.ts";

type AppSession = Pick<SessionRecord, "id" | "email" | "scopes" | "audience" | "token">;

export function selfHostedAppOwner(threadId: string, request: DirectRequest | undefined,
  messages: readonly (ActingLine & Parameters<typeof ownWindowLine>[1])[], sessions: () => readonly AppSession[]): boolean {
  if (!request?.messageId || request.stopped || request.automation !== undefined || !request.generations.has(request.generation)) return false;
  const line = messages.find(message => message.id === request.messageId);
  if (!line || line.role !== "user" || line.peerAsk || line.relayed || line.steered || line.aside) return false;
  const person = line.sender?.id;
  if (!onlyTheirs(messages, person ?? "", line.at)) return false;
  if (!person) return ownWindowLine(threadId, line);
  const matching = sessions().filter(session => personKey(session) === person);
  return matching.length > 0 && matching.every(session => !session.token && session.audience !== "guest" &&
    (session.scopes.includes("admin") || session.audience === "own"));
}

/** How long a "Send on your behalf?" card waits on the person before it times out. */
export const OUTBOUND_HOLD_MS = 9 * 60_000;

/** The bot fields the hold reads. */
export type OutboundHoldBot = Pick<BotRecord, "id" | "name" | "color" | "outbound" | "avatarUrl" | "notifications" | "alwaysAllow">;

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
  personalAppScope(threadId: string): boolean;
  isUnattended?: (botId: string, threadId: string) => boolean;
}

/** What a bot's unattended run is told at once, instead of a card nobody is there to answer. */
export const UNATTENDED_CANNOT_FETCH = "OpenMausBot did not fetch this file: this run has nobody watching. Downloading would create a link to a copy. Anyone with that link could open the copy. "
  + "Saved approvals do not apply to this unattended download. Do not retry in this run. "
  + "Tell the person why the download stopped and which file to request in a personal chat.";

export type OutboundHoldAnswer = { ok: true; approved: boolean; remembered?: string } | { ok: false; text: string };

/** Keep the original name and the whole batch. Held calls alone lose both read-only siblings and the sandbox tool's identity. */
export function outboundFrame(body: unknown) {
  const rpc = body && typeof body === "object" && !Array.isArray(body)
    ? (body as { id?: unknown; method?: unknown; params?: unknown })
    : null;
  const rpcParams = rpc?.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
    ? (rpc.params as { name?: unknown; arguments?: unknown })
    : null;
  const name = rpc?.method === "tools/call" && typeof rpcParams?.name === "string" ? rpcParams.name : undefined;
  const outboundCalls = name === undefined ? [] : heldCallsIn(name, rpcParams?.arguments);
  const connectorCalls = name === undefined ? [] : connectorCallsIn(name, rpcParams?.arguments);
  return { rpc, outboundCalls, connectorCalls, name };
}

/** A durable permission covers one exact tool. A proxy, a send, an upload or a batch that mixes tools still needs its own
 * decision. A batch whose every item is the same file-fetching tool (several files at once) is that one tool. */
export function appToolForGrant(name: unknown, calls: ConnectorCall[], upload: boolean): string | undefined {
  if (upload || !calls.length || typeof name !== "string") return;
  const call = calls[0]!;
  if (call.code ? calls.length !== 1 : !calls.every((each) => !each.code && each.slug === call.slug)) return;
  const tool = call.code ? canonicalToolName(name) : call.slug;
  if (!/^[A-Z][A-Z0-9_]{0,199}$/.test(tool)) return;
  if (call.code) return isAppSandboxTool(tool) ? tool : undefined;
  return returnsFileLink(tool) && !isOutboundTool(tool) ? tool : undefined;
}

/** The held calls are what a remembered `appTool` covers: one code run, or file fetches all by that one tool. */
function coveredByOneTool(calls: ReadonlyArray<{ slug: string; code?: true }>, appTool: string, runsCode: boolean): boolean {
  if (runsCode) return calls.length === 1;
  return calls.length > 0 && calls.every((call) => !call.code && call.slug === appTool);
}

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
 * access, and a file fetch, which sends nothing, goes like any other read. `savesFiles`: the turn runs at Full access
 * where the server saves a fetched file into the conversation's folder in place of its link (app-file-save.ts), so a
 * file fetch, which then hands the bot no link, goes like any other read too; code still asks. Anywhere else both ask
 * every time. */
export function heldWithoutAsking(
  rule: OutboundPolicy | undefined,
  calls: ReadonlyArray<{ slug: string; code?: true }>,
  { fullAccess, opaque, ownKeyFull, savesFiles = false }: { fullAccess: boolean; opaque: boolean; ownKeyFull: boolean; savesFiles?: boolean },
): "full-access" | "allow" | null {
  const runsCode = calls.some((call) => call.code === true);
  if (!ownKeyFull && !(savesFiles && fullAccess && !runsCode)) return sendsWithoutAsking(rule, fullAccess, opaque, asksEveryTime(calls));
  if (runsCode) return sendsWithoutAsking(rule, true, opaque);
  const sends = calls.filter((call) => isOutboundTool(call.slug));
  return sends.length ? sendsWithoutAsking(rule, fullAccess, opaque) : "full-access";
}

const UNATTENDED_CANNOT_RUN_CODE = "OpenMausBot did not run this code on Composio. Each run needs the person's approval, "
  + "and nobody is watching this routine. Use a direct app tool instead. Do not retry the code in this run.";

const CODE_TOO_LONG = "OpenMausBot did not run this: the code is too long to show the person in full. "
  + `Run it in smaller parts (under ${CODE_SHOWN_MAX.toLocaleString("en-US")} characters each).`;

export interface OutboundHold {
  /** A send goes out without asking (Full access with no rule of its own, or "allow") or waits on the "Send on your behalf?" card. `fullAccess`: the turn runs at Full access; `ownKeyFull`: see heldWithoutAsking. */
  hold(input: { bot: OutboundHoldBot; threadId: string; tool: string; appTool?: string; calls: CardCall[]; opaque: boolean; fullAccess: boolean; ownKeyFull?: boolean; savesFiles?: boolean; active: () => boolean }): Promise<OutboundHoldAnswer>;
  /** At dispatch time, against the bot as it is now: a send that needs no card is recorded; otherwise the hold must have been approved. Throws the refusal text. */
  beforeDispatch(input: { bot: OutboundHoldBot; threadId: string; tool: string; calls?: ReadonlyArray<{ slug: string; code?: true }>; opaque: boolean; fullAccess: boolean; ownKeyFull?: boolean; savesFiles?: boolean; approved: boolean; remembered?: string }): void;
}

export function createOutboundHold(deps: OutboundHoldDeps): OutboundHold {
  const { store, outboundRequests, connectorThread, activeGroupTurnForBot, notify } = deps;
  const DATA_DIR = deps.dataDir;
  const { holdMs } = deps;

  return {
    async hold({ bot: currentSender, threadId, tool: outboundTool, appTool, calls: outboundCalls, opaque, fullAccess, ownKeyFull = false, savesFiles = false, active }) {
      const refuseOutbound = (text: string): OutboundHoldAnswer => ({ ok: false, text });
      const runsCode = outboundCalls.some((call) => call.code === true);
      const asks = !heldWithoutAsking(currentSender.outbound, outboundCalls, { fullAccess, opaque, ownKeyFull, savesFiles });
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
        const owner = connectorThread(currentSender.id, threadId);
        const allowKey = appTool && !(runsCode && currentSender.outbound?.policy === "ask") && deps.personalAppScope(threadId) && coveredByOneTool(outboundCalls, appTool, runsCode) && (fileOnly || runsCode) && owner && !owner.group && !deps.activeRoutineRunForThread(threadId)
          && !deps.isUnattended?.(currentSender.id, threadId) ? `app-tool:${appTool}` : undefined;
        const saved = allowKey && store.bot(currentSender.id)?.alwaysAllow;
        if (allowKey && Array.isArray(saved) && saved.includes(allowKey)) return { ok: true, approved: false, remembered: allowKey };
        const { app, calls, summary } = outboundCard(outboundCalls);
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
            ...(allowKey ? { allowKey } : {}),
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
    beforeDispatch({ bot: fresh, threadId, tool: outboundTool, calls = [], opaque, fullAccess, ownKeyFull = false, savesFiles = false, approved, remembered }) {
      // A one-time answer covers this request. A standing grant must still exist when the relay is ready.
      const mustAsk = fresh.outbound?.policy === "ask" && calls.some(call => call.code);
      const rule = remembered && !mustAsk && deps.personalAppScope(threadId) && Array.isArray(fresh.alwaysAllow) && fresh.alwaysAllow.includes(remembered)
        ? remembered : heldWithoutAsking(fresh.outbound, calls, { fullAccess, opaque, ownKeyFull, savesFiles });
      if (rule) {
        appendDecision(DATA_DIR, { threadId, botId: fresh.id, botName: fresh.name, tool: outboundTool, decision: "auto-approved", source: "outbound", rule });
      } else if (!approved) {
        throw new Error("The outbound policy changed. Ask for approval again before trying this.");
      }
    },
  };
}
