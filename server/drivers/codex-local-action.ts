import { botBox } from "../bot-box/box.ts";
import type { SendTurnInput } from "../contracts.ts";
import type { CodexEndpointConfig } from "./codex-endpoint-config.ts";

export class LocalActionResumeRefused extends Error {}
export class LocalActionSetupRefused extends Error {}

export function supportsCodexLocalTurnAction(
  config: { authMode?: "chatgpt-plan"; managed?: CodexEndpointConfig },
  turn: SendTurnInput,
): boolean {
  return process.platform === "linux" && config.authMode !== "chatgpt-plan" && !config.managed &&
    !botBox.enabled() && !botBox.refusing() && turn.toolScope === undefined && !turn.guestConfined && !turn.ephemeral &&
    !turn.sessionReset && typeof turn.resumeCursor === "string" && !!turn.resumeCursor && !!turn.integrations?.agents &&
    !Object.hasOwn(turn.integrations.custom ?? {}, "agents");
}

/** Every condition a native dispatch must still satisfy when the local action is selected. */
export type LocalActionEligibilityInput = {
  allowed: boolean;
  codex: boolean;
  quickModel: boolean;
  app: boolean;
  guestConfined: boolean;
  confined: boolean;
  apiFenced: boolean;
  linkHeld: boolean;
  boxEnabled: boolean;
  boxRefusing: boolean;
  managedEnrolled: boolean;
  managedActive: boolean;
  supports: boolean;
  companyShutdown: boolean;
  generationsCurrent: boolean;
  ownerStopped: boolean;
  threadBusy: boolean;
};

export function localActionEligible(input: LocalActionEligibilityInput): boolean {
  return input.allowed && input.codex && !input.quickModel && !input.app && !input.guestConfined && !input.confined &&
    !input.apiFenced && !input.linkHeld && !input.boxEnabled && !input.boxRefusing && !input.managedEnrolled &&
    !input.managedActive && input.supports && !input.companyShutdown && input.generationsCurrent &&
    !input.ownerStopped && input.threadBusy;
}

export type NativeTurnStarterDeps<T> = {
  eligible(input: SendTurnInput): boolean;
  mintProof(): string;
  sendActionTurn(input: SendTurnInput, token: string): Promise<T>;
  fallback(input: SendTurnInput): Promise<T>;
};

/** Saved steps choose whether a native dispatch is necessary. Mint only at that dispatch, including a replay's
 * fallback, and recheck eligibility per call because the replay may have awaited input. */
export function createNativeTurnStarter<T>(deps: NativeTurnStarterDeps<T>): (input: SendTurnInput) => Promise<T> {
  return (input) => deps.eligible(input) ? deps.sendActionTurn(input, deps.mintProof()) : deps.fallback(input);
}
