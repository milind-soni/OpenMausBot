import type { ReactNode } from "react";
import { History } from "lucide-react";

import { t } from "@/lib/i18n";
import type { ImportAgent } from "@/state/import-agent-session";
import { OpenClawMark } from "./OpenClawMark";
import {
  AntigravityMark,
  ClaudeMark,
  CodexMark,
  DeepSeekMark,
  GrokMark,
  HermesMark,
  OpenCodeMark,
  PiMark,
  PresetProviderMark,
} from "./ProviderIcons";

export interface AgentOption {
  id: ImportAgent;
  label: string;
}

interface AgentCatalogEntry {
  labelKey: Parameters<typeof t>[0];
  renderIcon: () => ReactNode;
  companionAgents?: readonly ImportAgent[];
}

const AGENT_CATALOG: Readonly<Record<string, AgentCatalogEntry>> = {
  claude: { labelKey: "agentSessions.claudeCode", renderIcon: () => <ClaudeMark size={16} /> },
  codex: { labelKey: "agentSessions.codex", renderIcon: () => <CodexMark size={16} /> },
  pi: { labelKey: "agentSessions.pi", renderIcon: () => <PiMark size={16} /> },
  antigravity: { labelKey: "agentSessions.antigravity", renderIcon: () => <AntigravityMark size={16} /> },
  muse: { labelKey: "agentSessions.museCode", renderIcon: () => <PresetProviderMark preset="meta" size={16} /> },
  deepseek: { labelKey: "agentSessions.deepseekHarness", renderIcon: () => <DeepSeekMark size={16} /> },
  grok: { labelKey: "agentSessions.grok", renderIcon: () => <GrokMark size={16} /> },
  hermes: { labelKey: "agentSessions.hermes", renderIcon: () => <HermesMark size={16} /> },
  opencode: {
    labelKey: "agentSessions.opencode",
    renderIcon: () => <OpenCodeMark size={16} />,
    companionAgents: ["opencode2"],
  },
  opencode2: {
    labelKey: "agentSessions.opencode2",
    renderIcon: () => <OpenCodeMark size={16} />,
    companionAgents: ["opencode"],
  },
  openclaw: { labelKey: "agentSessions.openclaw", renderIcon: () => <OpenClawMark size={16} /> },
};

export function getAgentLabel(id: ImportAgent, fallbackLabels?: ReadonlyMap<ImportAgent, string>): string {
  const entry = AGENT_CATALOG[id];
  if (entry) return t(entry.labelKey);
  return fallbackLabels?.get(id) ?? id;
}

export function getAgentIcon(id: ImportAgent): ReactNode {
  const entry = AGENT_CATALOG[id];
  return entry ? entry.renderIcon() : <History size={16} aria-hidden="true" />;
}

export function getDefaultSelectedAgents(nativeAgent: ImportAgent): ImportAgent[] {
  const companions = AGENT_CATALOG[nativeAgent]?.companionAgents;
  if (!companions?.length) return [nativeAgent];
  const group = new Set<ImportAgent>([nativeAgent, ...companions]);
  const ordered = Object.keys(AGENT_CATALOG).filter((id): id is ImportAgent => group.has(id));
  for (const id of group) if (!ordered.includes(id)) ordered.push(id);
  return ordered;
}

export function normalizeAgentOptions(
  raw: ReadonlyArray<ImportAgent | AgentOption> | undefined,
  fallbackId: ImportAgent,
): AgentOption[] {
  const parsed = (raw ?? [])
    .map((entry): AgentOption | null => {
      if (typeof entry === "string" && entry.trim()) return { id: entry, label: getAgentLabel(entry) };
      if (entry && typeof entry === "object" && typeof entry.id === "string" && entry.id.trim()) {
        return {
          id: entry.id,
          label: typeof entry.label === "string" && entry.label.trim() ? entry.label : getAgentLabel(entry.id),
        };
      }
      return null;
    })
    .filter((entry): entry is AgentOption => entry !== null);
  return parsed.length ? parsed : [{ id: fallbackId, label: getAgentLabel(fallbackId) }];
}
