import { CLOUD_NOT_SIGNED_IN, TEAM_CLOUD_NOT_SIGNED_IN, cloudSignInRow } from "../../shared/sign-in-notice.ts";
import { failedTurnCause } from "../../shared/failed-turn.ts";
import { trialCreditKind } from "../../shared/trial-credit.ts";
import { failedNoticeTool } from "../chat-notices.ts";
import { TurnAuthenticationRefusedError, type RuntimeEvent } from "../contracts.ts";
import { startFailureText } from "../start-failure-text.ts";
import type { Message, Store } from "../store.ts";
import { signedOutStop } from "./limit-takeover.ts";

type Tool = NonNullable<Message["tool"]>;
type RuntimeError = Extract<RuntimeEvent, { type: "runtime.error" }>;
type Wait = { botId: string; threadId: string; messageId: string };

export interface CloudSignInRowsDeps {
  /** A Cloud: its AIs were signed in there or nowhere, whatever the person's own computer has. Elsewhere nothing is reworded. */
  cloud: boolean;
  /** A Team Cloud's own name, which its rows say instead of My Cloud. */
  team?: string | null;
  store: Pick<Store, "messagesFor" | "patchMessage" | "taskByThread">;
  engineName(instanceId: string): string;
}

const failedRow = (row: Message): boolean => row.kind === "activity" && Boolean(row.tool) && failedTurnCause(row.tool!.name) !== null;
/** Refusals signing in does not fix, or that have words of their own: a team member's own Claude sign-in, a plan the account lacks. */
const NOT_SIGN_IN = new Set(["chat.notice.engineOwnSignIn", "chat.notice.engineOwnSignInShared", "chat.notice.grokBuildPaidPlan"]);

/** A backup AI took the conversation on: the person's message is that AI's now, never sent again at a sign-in. */
const CARRIED_ON = /^chat\.notice\.backup(?!CouldNotContinue$)\w+$/;

/** `tool`, a failed turn's row, saying `name` is not signed in on the Cloud (on a Team Cloud, `team`); `resends` while its
 * message waits to be sent again. */
export function cloudSignInTool(tool: Tool, name: string, resends = false, team?: string | null): Tool {
  const words = team ? failedNoticeTool(resends ? TEAM_CLOUD_NOT_SIGNED_IN.resends : TEAM_CLOUD_NOT_SIGNED_IN.plain, { name, team })
    : failedNoticeTool(resends ? CLOUD_NOT_SIGNED_IN.resends : CLOUD_NOT_SIGNED_IN.plain, { name });
  return { ...tool, ...words, setup: true };
}

/** A failed turn's row on a Cloud whose AI wants a sign-in: never an account out of credit, a trial credit's refusal or a
 * missing program, which signing in does not fix. */
export function createCloudSignInRows(deps: CloudSignInRowsDeps) {
  /** The AI each conversation's turn last started on, which an image turn may have routed away from the bot's own. */
  const started = new Map<string, string>();
  const reword = (threadId: string, row: Message | undefined, resends: boolean): void => {
    const name = row?.tool?.nameParams?.name;
    const kind = cloudSignInRow(row?.tool);
    if (!row?.tool || !kind || typeof name !== "string" || (kind === "resends") === resends) return;
    const team = row.tool.nameParams?.team;
    deps.store.patchMessage(threadId, row.id, { tool: cloudSignInTool(row.tool, name, resends, typeof team === "string" ? team : null) });
  };
  /** The newest failed row of the turn the person's message `messageId` started: after it, before their next message.
   * `resendable`: only a typed message the person sent here, which sign-in-resume.ts can send again. */
  const failedAfter = (wait: Wait, resendable = false): Message | undefined => {
    if (!deps.store.taskByThread(wait.botId, wait.threadId)) return undefined;
    const rows = deps.store.messagesFor(wait.threadId);
    const from = rows.findIndex((row) => row.id === wait.messageId);
    const asked = rows[from];
    if (!asked) return undefined;
    if (resendable && (asked.kind !== "text" || asked.via || asked.peerAsk || asked.relayed || asked.fromApp || asked.reaction)) return undefined;
    const next = rows.findIndex((row, at) => at > from && row.role === "user");
    const turn = rows.slice(from + 1, next < 0 ? undefined : next);
    if (resendable && turn.some((row) => CARRIED_ON.test(row.tool?.nameCode ?? ""))) return undefined;
    return turn.findLast(failedRow);
  };
  return {
    /** What a failed turn's row is made of: on a Cloud never the vendor's own words, when the engine gives others. */
    failureWords(event: RuntimeError): [string, RuntimeError] {
      const said = deps.cloud ? { ...event, ...event.shared } : event;
      return [said.message, said];
    },
    /** The row of a turn refused before it started, as it is stored. */
    refusedAtStart(tool: Tool, error: unknown, instanceId: string): Tool {
      if (!deps.cloud || !(error instanceof TurnAuthenticationRefusedError) || NOT_SIGN_IN.has(startFailureText(error)?.key ?? "")) return tool;
      return signedOutStop("auth_required", error.message) ? cloudSignInTool(tool, deps.engineName(instanceId), false, deps.team) : tool;
    },
    ran(threadId: string, instanceId: string): void {
      if (deps.cloud) started.set(threadId, instanceId);
    },
    /** The turn in `threadId` ended. `signedOut`: it stopped for want of a sign-in, on the AI it started on or else this
     * one, and its failed row says so. */
    turnEnded(threadId: string, signedOut: string | null): void {
      const ranOn = started.get(threadId);
      started.delete(threadId);
      if (!deps.cloud || !signedOut) return;
      const instanceId = ranOn ?? signedOut;
      const rows = deps.store.messagesFor(threadId);
      for (let at = rows.length - 1; at >= 0; at -= 1) {
        const row = rows[at]!;
        if (row.role === "user") return;
        if (!failedRow(row)) continue;
        if (row.tool!.setup && !cloudSignInRow(row.tool) && !NOT_SIGN_IN.has(row.tool!.nameCode ?? "") && !trialCreditKind(failedTurnCause(row.tool!.name)!)) {
          deps.store.patchMessage(threadId, row.id, { tool: cloudSignInTool(row.tool!, deps.engineName(instanceId), false, deps.team) });
        }
        return;
      }
    },
    /** The Cloud now holds the person's message until its AI is signed in. */
    waitRecorded: (wait: Wait): void => {
      if (deps.cloud) reword(wait.threadId, failedAfter(wait, true), true);
    },
    /** That message will not be sent again by itself after all. */
    waitDropped: (wait: Wait): void => {
      if (deps.cloud) reword(wait.threadId, failedAfter(wait), false);
    },
  };
}
