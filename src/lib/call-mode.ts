import { useSyncExternalStore } from "react";
import type { LocaleKey } from "@/locales";
import type { LiveProvider, LiveSettings } from "../../shared/wire";
import type { ConfigStatus } from "@/state/store";
import { desktopCapabilitiesNow } from "./desktop";
import { t } from "./i18n";
import { openaiCompatChosen, openaiCompatEffective, pageRecords, scribeChosen, speechCapabilities } from "./speech";

export type CallMode = "turns" | "live";
export const CALL_MODE_KEY = "openmausbot.callMode.v1";

export const CALL_MODES: ReadonlyArray<{ id: CallMode; label: LocaleKey }> = [
  { id: "turns", label: "call.mode.turns" },
  { id: "live", label: "call.mode.live" },
];

export function liveDisclosure({ cloudHome = false, azure = false, custom = false, fish = false, gemini = false, elevenlabs = false }: { cloudHome?: boolean; azure?: boolean; custom?: boolean; fish?: boolean; gemini?: boolean; elevenlabs?: boolean } = {}): string {
  if (custom) return t(cloudHome ? "call.live.disclosureCustomCloud" : "call.live.disclosureCustom");
  if (azure) return t(cloudHome ? "call.live.disclosureAzureCloud" : "call.live.disclosureAzure");
  if (fish) return t(cloudHome ? "call.live.disclosureFishCloud" : "call.live.disclosureFish");
  if (gemini) return t(cloudHome ? "call.live.disclosureGeminiCloud" : "call.live.disclosureGemini");
  if (elevenlabs) return t(cloudHome ? "call.live.disclosureElevenLabsCloud" : "call.live.disclosureElevenLabs");
  return t(cloudHome ? "call.live.disclosureCloud" : "call.live.disclosure");
}

/** The copy about a Live call's key: Azure, a custom endpoint, Fish Audio, Gemini and ElevenLabs need a key of their own, OpenAI can borrow the OpenAI key. */
export function liveKeyCopy(provider: LiveProvider | undefined) {
  if (provider === "azure") {
    return { title: "call.live.azureKeyTitle", explain: "call.live.azureKeyExplain", field: "call.live.azureKeyField", key: "call.live.azureKey", missing: "call.live.azureNeedsKey", needs: "call.live.needsAzure", cost: "call.live.azureCost" } as const;
  }
  if (provider === "custom") {
    return { title: "call.live.customKeyTitle", explain: "call.live.customKeyExplain", field: "call.live.customKeyField", key: "call.live.customKey", missing: "call.live.customNeedsKey", needs: "call.live.needsCustom", cost: "call.live.customCost" } as const;
  }
  if (provider === "fish") {
    return { title: "call.live.fishKeyTitle", explain: "call.live.fishKeyExplain", field: "call.live.fishKeyField", key: "call.live.fishKey", missing: "call.live.fishNeedsKey", needs: "call.live.needsFish", cost: "call.live.fishCost" } as const;
  }
  if (provider === "gemini") {
    return { title: "call.live.geminiKeyTitle", explain: "call.live.geminiKeyExplain", field: "call.live.geminiKeyField", key: "call.live.geminiKey", missing: "call.live.geminiNeedsKey", needs: "call.live.needsGemini", cost: "call.live.geminiCost" } as const;
  }
  if (provider === "elevenlabs") {
    return { title: "call.live.elevenLabsKeyTitle", explain: "call.live.elevenLabsKeyExplain", field: "call.live.elevenLabsKeyField", key: "call.live.elevenLabsKey", missing: "call.live.elevenLabsNeedsKey", needs: "call.live.needsElevenLabs", cost: "call.live.elevenLabsCost" } as const;
  }
  return { title: "call.live.keyTitle", explain: "call.live.keyExplain", field: "call.live.keyField", key: "call.live.key", missing: "call.live.needsKey", needs: "call.live.needsKey", cost: "call.live.cost" } as const;
}

/** The identity of a Live key form: its provider and, for Azure or a custom endpoint, the address the key is bound to. A new address starts a new form, so a key typed for one address is never saved for another. */
export function liveKeyFormKey(live: Partial<Pick<LiveSettings, "provider" | "azureEndpoint" | "customEndpoint">> | undefined): string {
  const provider = live?.provider ?? "openai";
  const endpoint = provider === "custom" ? live?.customEndpoint : provider === "azure" ? live?.azureEndpoint : undefined;
  return endpoint ? `${provider}|${endpoint}` : provider;
}

export function callModeHint(mode: CallMode, where: { cloudHome?: boolean; config?: ConfigStatus | null } = {}): string {
  if (mode === "live" && where.config?.live?.provider === "codex") return t("call.live.disclosureCodex");
  if (mode === "live") return `${t("call.mode.liveHint")} ${liveDisclosure(where)}`;
  const capabilities = speechCapabilities(desktopCapabilitiesNow(), where.config);
  if (capabilities.dictation.available && openaiCompatChosen(where.config)) return t("call.mode.turnsHintOpenAiCompat");
  if (capabilities.dictation.available && scribeChosen(where.config)) return t("call.mode.turnsHintEleven");
  if (pageRecords(capabilities, where.config) && openaiCompatEffective(where.config)) return t("call.mode.turnsHintOpenAiCompat");
  return t(pageRecords(capabilities, where.config) ? "call.mode.turnsHintFish" : "call.mode.turnsHint");
}

/** The call a button starts: the mode the person picked, always. Only someone who never picked one, on a page where
 * taking turns can never listen (a browser, another server's page), starts Live, and only where Live can run. */
export function effectiveCallMode(chosen: CallMode | null, { turnsCanRun, canLive }: { turnsCanRun: boolean; canLive: boolean }): CallMode {
  return chosen ?? (canLive && !turnsCanRun ? "live" : "turns");
}

/** The person's own pick, or null when they never picked. */
export function parseCallMode(value: string | null): CallMode | null {
  return value === "live" || value === "turns" ? value : null;
}

function readStored(): CallMode | null {
  try {
    return parseCallMode(globalThis.localStorage?.getItem(CALL_MODE_KEY) ?? null);
  } catch {
    return null;
  }
}

let current: CallMode | null = readStored();
const watchers = new Set<() => void>();

export function callMode(): CallMode | null {
  return current;
}

/** Keeps the person's pick; null forgets it. */
export function setCallMode(next: CallMode | null): void {
  if (next === current) return;
  current = next;
  try {
    if (next) globalThis.localStorage?.setItem(CALL_MODE_KEY, next);
    else globalThis.localStorage?.removeItem(CALL_MODE_KEY);
  } catch {
  }
  for (const fn of Array.from(watchers)) fn();
}

export function useCallMode(): CallMode | null {
  return useSyncExternalStore(
    (fn) => {
      watchers.add(fn);
      return () => watchers.delete(fn);
    },
    () => current,
    () => current,
  );
}
