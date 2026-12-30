// What a person set in Copilot's own `settings.json` that the CLI applies itself but leaves to the host of its runtime.
// The runtime reads the rest on its own: MCP servers, plugins, hooks and instructions.
import type { SandboxConfig } from "@microsoft/copilot-sdk";

type SettingsDocument = Record<string, { value?: unknown; default?: unknown } | undefined>;

export interface CopilotUserSettings {
  sandbox?: SandboxConfig;
  allowedUrls: string[];
  deniedUrls: string[];
  assistedApprovalInstructions?: string;
  disabledSkills: string[];
  skillDirectories: string[];
  memory: boolean;
  coauthor: boolean;
  imageGeneration: boolean;
  programmaticToolCalling?: boolean;
  /** Move to Auto by itself when the chosen model is rate limited. */
  continueOnAutoMode: boolean;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

export function copilotUserSettings(settings: SettingsDocument): CopilotUserSettings {
  const value = (name: string) => settings[name]?.value;
  const strings = (name: string) => {
    const list = value(name);
    return Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === "string") : [];
  };
  const sandbox = record(value("sandbox"));
  const instructions = value("assistedApprovalInstructions");
  const programmatic = value("programmaticToolCalling");
  return {
    ...(sandbox?.enabled === true ? { sandbox: { ...record(settings.sandbox?.default), ...sandbox, enabled: true } as SandboxConfig } : {}),
    allowedUrls: strings("allowedUrls"),
    deniedUrls: strings("deniedUrls"),
    ...(typeof instructions === "string" && instructions.trim() ? { assistedApprovalInstructions: instructions } : {}),
    disabledSkills: strings("disabledSkills"),
    skillDirectories: strings("skillDirectories"),
    memory: value("memory") !== false,
    coauthor: value("includeCoAuthoredBy") !== false,
    imageGeneration: value("imageGeneration") === true,
    ...(typeof programmatic === "boolean" ? { programmaticToolCalling: programmatic } : {}),
    continueOnAutoMode: value("continueOnAutoMode") === true,
  };
}
