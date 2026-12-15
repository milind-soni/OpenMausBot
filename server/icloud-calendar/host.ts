// What server/index.ts needs from the iCloud Calendar connector, in one object: the per-turn mount, the prompt part, the
// internal MCP handler (per-bot verdict, decision rows) and the Cloud health merge. The tools run here, in the server: the
// box gets a turn's capability, never the Apple ID's password or a way to iCloud.
import { ICLOUD_CALENDAR_MCP_SERVER, ICLOUD_CALENDAR_READ_TOOL_NAMES, ICLOUD_CALENDAR_SLUG } from "../../shared/icloud-calendar.ts";
import { connectorAccessDecision, describeConnectorScopes, type ConnectorScopes } from "../../shared/connector-scopes.ts";
import type { ConnectorToolGrant } from "../../shared/wire.ts";
import { connectorRefusalText, connectorScopeRefusalText, evaluateConnectorTools } from "../connector-verdict.ts";
import { appendDecision } from "../decision-log.ts";
import { harnessMcpTokenEnv } from "../harness-mcp-token.ts";
import { AGENTS_NODE_FLAG, SPAWNED_PROXIES } from "../proxy-paths.ts";
import { ICLOUD_CALENDAR_INSTRUCTIONS, ICLOUD_CALENDAR_PROMPT, ICLOUD_CALENDAR_TO_CONNECT_PROMPT } from "./instructions.ts";
import type { ICloudCalendarService } from "./service.ts";
import { callICloudCalendarTool, ICLOUD_CALENDAR_TOOLS, iCloudCalendarToolCallProblem, isICloudCalendarToolName, type ICloudCalendarToolResult } from "./tools.ts";

export const ICLOUD_CALENDAR_INTERNAL_MCP_PATH = "/api/internal/icloudcalendar/mcp";

export interface ICloudCalendarBot {
  id: string;
  name: string;
  composio?: boolean;
  connectorTools?: Record<string, ConnectorToolGrant>;
  connectorScopes?: ConnectorScopes;
}

export interface ICloudCalendarHostDeps {
  service: ICloudCalendarService;
  dataDir: string;
  bot(id: string): ICloudCalendarBot | undefined | null;
  /** An organisation's policy can keep this app off. */
  appAllowed?(): boolean;
}

/** Whether this bot gets the iCloud Calendar tools at all: off with connected apps off, or with a scope or grant record that
 * leaves it out. */
export function iCloudCalendarAllowedFor(bot: Pick<ICloudCalendarBot, "composio" | "connectorScopes" | "connectorTools">): boolean {
  if (bot.composio === false) return false;
  if (bot.connectorScopes && !Object.hasOwn(bot.connectorScopes.apps, ICLOUD_CALENDAR_SLUG)) return false;
  if (bot.connectorTools !== undefined && !Object.hasOwn(bot.connectorTools, ICLOUD_CALENDAR_SLUG)) return false;
  return true;
}

const action = (name: string) => {
  const words = name.replace(/^ICLOUDCALENDAR_/u, "").replace(/_+/gu, " ").toLowerCase();
  return words ? words[0]!.toUpperCase() + words.slice(1) : name;
};

type Verdict = { ok: true; rule: string } | { ok: false; text: string; rule: string };

export function iCloudCalendarAccess(bot: ICloudCalendarBot, name: string): Verdict {
  const refused = (reason: Parameters<typeof connectorScopeRefusalText>[1]) => connectorScopeRefusalText({ kind: "tools", invoked: name, names: [name] }, reason, bot.name, "iCloud Calendar", action(name));
  if (!iCloudCalendarAllowedFor(bot)) return { ok: false, rule: `scope:${ICLOUD_CALENDAR_SLUG}:app`, text: refused("app") };
  const verdict = evaluateConnectorTools([name], bot.connectorTools, [ICLOUD_CALENDAR_SLUG]);
  if (!verdict.allowed) return { ok: false, rule: `connectorTools.${ICLOUD_CALENDAR_SLUG}`, text: connectorRefusalText(verdict.denials) };
  const access = connectorAccessDecision(bot.connectorScopes, [{ slug: name }], [ICLOUD_CALENDAR_SLUG]);
  if (!access.ok) return { ok: false, rule: `scope:${ICLOUD_CALENDAR_SLUG}:${access.reason}`, text: refused(access.reason) };
  return { ok: true, rule: verdict.legacy ? `scope:${ICLOUD_CALENDAR_SLUG}` : verdict.rule };
}

const failed = (text: string): ICloudCalendarToolResult => ({ content: [{ type: "text", text }], isError: true });

export function createICloudCalendarHost(deps: ICloudCalendarHostDeps) {
  const { service } = deps;
  const allowedHere = () => deps.appAllowed?.() ?? true;
  const mounts = (bot: ICloudCalendarBot) => allowedHere() && service.mounted() && iCloudCalendarAllowedFor(bot);

  return {
    mounts,
    /** iCloud Calendar is connected here, so a bot can be given its tools. */
    available: () => allowedHere() && service.mounted(),
    integration(bot: ICloudCalendarBot, mint: () => string, harnessUrl: string): { command: string; args: string[]; env: Record<string, string> } | null {
      if (!mounts(bot)) return null;
      return { command: process.execPath, args: [SPAWNED_PROXIES.harnessMcp, ICLOUD_CALENDAR_MCP_SERVER], env: { ...AGENTS_NODE_FLAG, [harnessMcpTokenEnv(ICLOUD_CALENDAR_MCP_SERVER)]: mint(), OMB_HARNESS_URL: harnessUrl } };
    },
    prompt(bot: ICloudCalendarBot): string {
      if (!allowedHere() || service.status().state === "unavailable" || !iCloudCalendarAllowedFor(bot)) return "";
      const account = service.store.get();
      if (!account) return ICLOUD_CALENDAR_TO_CONNECT_PROMPT;
      const scopes = bot.connectorScopes ? { apps: { [ICLOUD_CALENDAR_SLUG]: bot.connectorScopes.apps[ICLOUD_CALENDAR_SLUG]! } } : undefined;
      const grant = bot.connectorTools?.[ICLOUD_CALENDAR_SLUG];
      const granted = grant && grant.tools !== "*" ? ` Of the iCloud Calendar tools, this bot was granted only: ${grant.tools.join(", ")}.` : "";
      return ICLOUD_CALENDAR_PROMPT(account.appleId) + granted + describeConnectorScopes(scopes);
    },
    toolListing: () => (service.status().state === "unavailable" ? null : { [ICLOUD_CALENDAR_MCP_SERVER]: ICLOUD_CALENDAR_TOOLS.map(({ name, description }) => ({ name, description })) }),

    /** The JSON-RPC entry the harness proxy reaches: tools/list (what this bot may run) and tools/call (validate, verdict,
     * run). `readOnly`: only the reading tools, and what any other answers (work from the person's other place,
     * server/bot-link/far-side.ts). */
    async handle(body: unknown, capability: { botId: string; threadId: string }, assertActive: () => void, signal?: AbortSignal, readOnly?: string): Promise<{ tools: typeof ICLOUD_CALENDAR_TOOLS[number][]; instructions: string } | ICloudCalendarToolResult> {
      const request = (body ?? {}) as { method?: unknown; params?: unknown };
      // Re-read the live bot on every call, so a permission change wins over a request authenticated under the old one.
      const bot = deps.bot(capability.botId);
      const verdict = (name: string): Verdict => {
        if (!allowedHere()) return { ok: false, text: "iCloud Calendar is turned off here by your organisation.", rule: `policy:${ICLOUD_CALENDAR_SLUG}` };
        if (!bot) return { ok: false, text: "This bot no longer exists.", rule: "bot" };
        if (readOnly !== undefined && !(ICLOUD_CALENDAR_READ_TOOL_NAMES as readonly string[]).includes(name)) return { ok: false, text: readOnly, rule: "read-only" };
        return iCloudCalendarAccess(bot, name);
      };
      if (request.method === "tools/list") {
        assertActive();
        return { tools: ICLOUD_CALENDAR_TOOLS.filter((tool) => verdict(tool.name).ok), instructions: ICLOUD_CALENDAR_INSTRUCTIONS };
      }
      if (request.method !== "tools/call") throw Object.assign(new Error("unsupported iCloud Calendar method"), { status: 400 });
      const params = (request.params && typeof request.params === "object" ? request.params : {}) as { name?: unknown; arguments?: unknown };
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const problem = iCloudCalendarToolCallProblem(params.name, args);
      if (problem || !isICloudCalendarToolName(params.name)) return failed(problem ?? "Unknown iCloud Calendar tool.");
      const name = params.name;
      assertActive();
      const allowed = verdict(name);
      appendDecision(deps.dataDir, { threadId: capability.threadId, botId: capability.botId, ...(bot ? { botName: bot.name } : {}), tool: name, decision: allowed.ok ? "auto-approved" : "auto-denied", source: "connector-scope", rule: allowed.rule });
      if (!allowed.ok) return failed(allowed.text);
      const held = service.store.secretValues();
      const result = await callICloudCalendarTool(service, name, args, signal);
      assertActive();
      return { ...result, content: result.content.map((part) => ({ ...part, text: service.scrub(part.text, held) })) };
    },

    /** Merges {icloudcalendar:{connected}} into the Cloud health connectors report, only while it is connected. */
    health(base: Promise<Record<string, { connected: boolean; pending?: boolean }>> | null) {
      if (!service.mounted()) return base;
      const own = { connected: !service.store.get()?.problem };
      return (base ?? Promise.resolve({})).then((connectors) => ({ ...connectors, [ICLOUD_CALENDAR_SLUG]: own }), () => ({ [ICLOUD_CALENDAR_SLUG]: own }));
    },
  };
}

export type ICloudCalendarHost = ReturnType<typeof createICloudCalendarHost>;
