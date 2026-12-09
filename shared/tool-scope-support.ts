import { narrowsNativeTools, parseToolScope, type ToolScope } from "./tool-scope.ts";

/** Native contracts and app-supplied MCP gates are separate capabilities. */
export const TOOL_SCOPE_SUPPORT = {
  grok: "native-and-mcp", grokBuild: "native-and-mcp", grokAgent: "native-and-mcp", piAgent: "native-and-mcp",
  "openai-compat": "native-and-mcp", mistral: "native-and-mcp", minimax: "native-and-mcp", cerebras: "native-and-mcp", groq: "native-and-mcp", greenference: "native-and-mcp", modelgo: "native-and-mcp", meta: "native-and-mcp",
  // Claude Code 2.1.336 removes the built-in tools --disallowedTools names; it cannot list the ones a turn keeps.
  claudeAgent: "native-deny-and-mcp", codex: "mcp", geminiAgent: "mcp", kimiAgent: "mcp", droidAgent: "mcp",
  // mcode also loads its own mcp.json and .mcp.json servers, which a scope cannot filter.
  minimaxCodeAgent: "none",
  // Qoder also loads MCP servers from its own settings, which a scope cannot filter.
  qoderAgent: "none",
  opencodeGo: "mcp", qwenAgent: "mcp", hermesAgent: "mcp", clineAgent: "mcp", copilotAgent: "mcp", commandCodeAgent: "mcp", kiroAgent: "mcp", devinAgent: "mcp", ompAgent: "mcp", mistralVibeAgent: "mcp", deepseekAgent: "mcp", customAcp: "mcp", antigravityAgent: "mcp", museCode: "mcp",
} as const;

function namesNativeDenies(scope: ToolScope): boolean {
  return (scope.allow === undefined || scope.allow.includes("native:*")) && !scope.deny?.includes("native:*");
}

/** Why an engine cannot run a selection, or undefined when it can: what the drivers and the settings card both read. */
export function toolScopeRefusal(engine: string, value: unknown): "engine" | "native" | "named-native" | undefined {
  const parsed = parseToolScope(value);
  if (!parsed.ok) return "engine";
  const scope = parsed.scope;
  if (scope === undefined) return undefined;
  const support: (typeof TOOL_SCOPE_SUPPORT)[keyof typeof TOOL_SCOPE_SUPPORT] | undefined =
    TOOL_SCOPE_SUPPORT[engine as keyof typeof TOOL_SCOPE_SUPPORT];
  if (support === "native-and-mcp") return undefined;
  if (support === undefined || support === "none") return scope.allow !== undefined || scope.deny?.length ? "engine" : undefined;
  if (!narrowsNativeTools(scope)) return undefined;
  if (support !== "native-deny-and-mcp") return "native";
  return namesNativeDenies(scope) ? undefined : "named-native";
}

export function assertToolScopeSupported(engine: string, value: unknown): ToolScope | undefined {
  const parsed = parseToolScope(value);
  if (!parsed.ok) throw new Error(parsed.error);
  const refusal = toolScopeRefusal(engine, parsed.scope);
  if (refusal === "engine") throw new Error(`${engine}: tool selection is not supported by this engine. Choose a supported engine.`);
  if (refusal === "native") throw new Error(`${engine}: native tool selection is not supported by this engine. Keep native:* in the selection or choose a supported engine.`);
  if (refusal === "named-native") throw new Error(`${engine}: this engine excludes native tools by name only. Keep native:* in Allow and name each tool to exclude instead of native:*.`);
  return parsed.scope;
}
