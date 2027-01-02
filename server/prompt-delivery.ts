import type { ProviderInstance, ProviderSnapshot } from "./contracts.ts";
import { openCodeSystemPromptPluginDir, openCodeSystemPromptSupported } from "./drivers/acp/opencode-system.ts";
import { parseVersionTriple, versionAtLeast, type VersionTriple } from "./drivers/acp/version-probe.ts";

export type PromptDelivery = "system" | "user";

// Antigravity's native CLI advertises _meta.antigravity.systemPrompt.append from 1.5.14 (server/drivers/antigravity-acp.ts).
const ANTIGRAVITY_SYSTEM_PROMPT_VERSION: VersionTriple = [1, 5, 14];

/** Whether a bot's engine receives the standing instructions as system instructions or at the start of the user text. */
export function promptDeliveryFor(
  instance: Pick<ProviderInstance, "driverKind" | "adapter">,
  snapshot: Pick<ProviderSnapshot, "version" | "nativeCli"> | undefined,
): PromptDelivery {
  if (instance.adapter.capabilities.acp !== true) return "system";
  if (instance.driverKind === "opencodeGo") {
    return openCodeSystemPromptPluginDir() !== null && openCodeSystemPromptSupported(snapshot?.version) ? "system" : "user";
  }
  if (instance.driverKind === "antigravityAgent") {
    const version = parseVersionTriple(snapshot?.version ?? "");
    return snapshot?.nativeCli === true && version !== null && versionAtLeast(version, ANTIGRAVITY_SYSTEM_PROMPT_VERSION) ? "system" : "user";
  }
  return "user";
}
