import type { ToolScope } from "../../shared/tool-scope.ts";
import { nativeDenyNames, nativeDenyRule } from "../../shared/tool-scope-support.ts";

/** The built-in tools a bot's selection excludes, as Claude Code's own names. */
export function claudeNativeDenies(scope: ToolScope | undefined): string[] {
  const rule = nativeDenyRule(scope);
  if (rule !== undefined) throw new Error(`claudeAgent: native:${rule} is not a tool name. Exclude a built-in tool by its name alone.`);
  return nativeDenyNames(scope);
}
