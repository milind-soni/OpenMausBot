import type { ToolScope } from "../../shared/tool-scope.ts";

/** The built-in tools a bot's selection excludes, as Claude Code's own names.
 *
 * `--disallowedTools` takes a rule list: names separated by commas or spaces, each optionally narrowed by a
 * `Tool(specifier)` (Claude Code 2.1.336). A selector is forwarded only when it names a tool and nothing else, so a
 * selection can never turn one exclusion into a rule the CLI reads as something else. */
export function claudeNativeDenies(scope: ToolScope | undefined): string[] {
  const names = (scope?.deny ?? []).filter((selector) => selector.startsWith("native:")).map((selector) => selector.slice("native:".length));
  const rule = names.find((name) => !/^[A-Za-z0-9_-]+$/.test(name));
  if (rule !== undefined) throw new Error(`claudeAgent: native:${rule} is not a tool name. Exclude a built-in tool by its name alone.`);
  return names;
}
