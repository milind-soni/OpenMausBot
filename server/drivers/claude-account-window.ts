import type { InstanceConfig } from "../contracts.ts";
import { inheritsUserConfig, readClaudeAuthSettings } from "./claude.ts";
import { autoCompactWindow, isolatesClaudeAccount } from "./claude-model-extras.ts";

export function accountCompactWindow(instance: Pick<InstanceConfig, "environment" | "config"> | undefined, model?: string | null, parent: NodeJS.ProcessEnv = process.env) {
  const env = { ...parent, ...instance?.environment };
  const config = instance?.config as { configDir?: string; endpointModels?: string[]; bedrock?: boolean } | undefined;
  if (isolatesClaudeAccount(config?.configDir, Boolean(config?.endpointModels), config?.bedrock === true)) {
    env.ANTHROPIC_BASE_URL = instance?.environment?.ANTHROPIC_BASE_URL;
  }
  if (model?.toLowerCase() === "claude-opus-5-6" && !env.ANTHROPIC_BASE_URL) {
    if (config?.configDir?.trim()) env.CLAUDE_CONFIG_DIR = config.configDir;
    env.ANTHROPIC_BASE_URL = readClaudeAuthSettings(env, inheritsUserConfig(env) ? undefined : instance?.environment).env?.ANTHROPIC_BASE_URL;
  }
  return autoCompactWindow(env, model);
}
