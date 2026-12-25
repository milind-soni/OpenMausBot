import type { ToolBudget } from "../../shared/tool-budget.ts";
import { canUseMcpServer } from "../../shared/tool-scope.ts";
import { toolScopeRefusal } from "../../shared/tool-scope-support.ts";
import type { WireBot } from "../../shared/wire.ts";
import { EXIT, HeadlessError, requiredFlag, usageError } from "./args.ts";
import type { VerbContext, VerbOutcome } from "./context.ts";

type Server = { name: string; enabled: boolean; on: boolean; offFor?: boolean };
type Instance = { instanceId: string; driverKind: string; snapshot: { state: "available" | "unavailable" } };

export async function botDoctor(ctx: VerbContext): Promise<VerbOutcome> {
  const botId = requiredFlag(ctx.flags, "bot");
  const threadId = ctx.flags.thread === undefined ? undefined : requiredFlag(ctx.flags, "thread");
  if (["host", "data", "fix", "recover", "data-dir", "domain", "wait"].some(key => ctx.flags[key] !== undefined)) {
    throw usageError("use doctor --bot ID [--thread ID] separately from --host, --data or --wait");
  }
  const client = await ctx.client();
  const { bots } = await client.json<{ bots: WireBot[] }>("/api/bots?messages=0");
  const bot = bots.find(candidate => candidate.id === botId);
  if (!bot) throw new HeadlessError("no such bot", EXIT.notFound, "openmausbot bots lists the ids");
  const task = threadId && bot.tasks?.find(candidate => candidate.threadId === threadId);
  if (threadId && !task) throw new HeadlessError("no such thread for this bot", EXIT.notFound);
  const { instanceId } = (task && task.modelSelection) || bot.modelSelection;
  const path = `/api/bots/${encodeURIComponent(bot.id)}`;
  const [{ instances }, list, { budget }] = await Promise.all([
    client.json<{ instances: Instance[] }>("/api/instances"),
    client.json<{ servers: Server[] }>(`${path}/mcp-servers`),
    client.json<{ budget: ToolBudget | null }>(`${path}/tool-budget`),
  ]);
  const instance = instances.find(candidate => candidate.instanceId === instanceId);
  const engine = instance?.snapshot.state ?? "missing";
  const scopeRefusal = instance ? toolScopeRefusal(instance.driverKind, bot.toolScope) ?? null : null;
  const toolScope = bot.toolScope ?? null;
  const servers = list.servers.map(({ name, enabled, on, offFor }) => ({
    name, status: !enabled ? "disabled" : !on ? "off" : !canUseMcpServer(bot.toolScope, name) ? "excluded"
      : offFor ? "unavailable" : "unverified",
  }));
  const lastBotBudget = budget ? { listed: budget.listed, limit: budget.limit } : null;
  const ok = engine === "available" && !scopeRefusal;
  return {
    result: { ok, botId, threadId, instanceId, engine, scopeRefusal, toolScope, servers, lastBotBudget },
    exitCode: ok ? EXIT.done : EXIT.failed,
    human: [
      `Engine ${instanceId}: ${engine}`,
      ...(scopeRefusal ? [`Tool selection refused (${scopeRefusal}). See docs/tool-selection.md.`] : []),
      `Tool selection: ${toolScope ? JSON.stringify(toolScope) : "everything"}`,
      ...servers.map(server => `MCP ${server.name}: ${server.status}`),
      ...(lastBotBudget ? [`Last recorded chat turn for this bot: ${lastBotBudget.listed} tools listed`] : []),
      "Settings only. No session or connection was tested.",
    ],
  };
}
