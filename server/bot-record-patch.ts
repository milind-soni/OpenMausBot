import { reshowWhenMoved } from "../shared/default-bot.ts";
import { parseToolScope, toolScopeWidens } from "../shared/tool-scope.ts";
import { parseConnectorTools } from "./connector-tools.ts";
import type { BotRecord } from "./store.ts";

export function prepareBotPatch(bot: BotRecord, input: Partial<BotRecord>): {
  patch: Partial<BotRecord>;
  durable: Partial<BotRecord> | undefined;
} {
  const patch = { ...reshowWhenMoved(bot, input) };
  if (patch.modelSelection) patch.newThreadModel = undefined;
  if (patch.connectorTools !== undefined) {
    const parsed = parseConnectorTools(patch.connectorTools);
    if (!parsed.ok) throw new Error(parsed.error);
    patch.connectorTools = parsed.grants;
  }
  const durable: Partial<BotRecord> = {};
  if (Object.hasOwn(patch, "toolScope")) {
    const parsed = parseToolScope(patch.toolScope);
    if (!parsed.ok) throw new Error(parsed.error);
    if (toolScopeWidens(bot.toolScope, parsed.scope)) {
      durable.toolScope = parsed.scope;
      delete patch.toolScope;
    } else {
      patch.toolScope = parsed.scope;
    }
  }
  for (const key of ["section", "hidden"] as const) {
    if (!Object.hasOwn(patch, key) || patch[key] === bot[key]) continue;
    Object.assign(durable, { [key]: patch[key] });
    delete patch[key];
  }
  for (const key of ["mcpServers", "mcpOptIns"] as const) {
    if (!Object.hasOwn(patch, key)) continue;
    durable[key] = patch[key];
    delete patch[key];
  }
  // Grants beside a list count for nothing, and must not start to count because the list goes.
  if (Object.hasOwn(durable, "mcpServers") && !durable.mcpServers && bot.mcpServers && !Object.hasOwn(durable, "mcpOptIns")) durable.mcpOptIns = undefined;
  return { patch, durable: Object.keys(durable).length ? durable : undefined };
}
