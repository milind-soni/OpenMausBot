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
