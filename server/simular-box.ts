// A bot whose cloud desktop comes from Simular Box works on the person's own Box account through Box's official remote
// MCP server, added and signed in (OAuth) on its card in Plugins like any hosted MCP app. This app holds no Box
// credential of its own, creates, wakes and stops nothing there, and never treats Box as a per-bot computer: every bot
// and AI app the person connects shares that one desktop. Box's own tools reach the engine as one of the turn's MCP
// servers; nothing here calls Box.
import { SIMULAR_BOX_LIVE_URL } from "../shared/simular-box.ts";

/** Box's hosted MCP endpoint (https://box.simular.ai/docs/mcp, read 2026-12-03). */
export const SIMULAR_BOX_MCP_URL = "https://mcp.box.simular.ai/mcp";
export const SIMULAR_BOX_BILLING_URL = "https://box.simular.ai/billing";

export const SIMULAR_BOX_ONLY_TOOLS =
  "This bot's cloud desktop is your own Simular Box, which this app doesn't start, stop or open. Watch it at " +
  `${SIMULAR_BOX_LIVE_URL}; the bot reaches it through Box's own tools.`;

interface ServerAddress { type?: string; url?: string; enabled?: boolean }

/** Box's server, by exact address only: streamable HTTP at its own origin and path, no query, hash or user info. */
export function isSimularBoxServer(entry: unknown): boolean {
  const server = entry && typeof entry === "object" ? entry as ServerAddress : undefined;
  if (!server || (server.type !== undefined && server.type !== "http") || typeof server.url !== "string") return false;
  let address: URL;
  try { address = new URL(server.url); } catch { return false; }
  const own = new URL(SIMULAR_BOX_MCP_URL);
  return !address.search && !address.hash && !address.username && !address.password && address.origin === own.origin
    && (address.pathname === own.pathname || address.pathname === `${own.pathname}/`);
}

/** The names of the configured servers that are Box's. */
export function simularBoxServerNames(servers: Readonly<Record<string, unknown>> | undefined): string[] {
  return Object.entries(servers ?? {}).filter(([, server]) => isSimularBoxServer(server)).map(([name]) => name);
}

/** Boat is this bot's cloud desktop provider: neither a self-hosted VPS nor the person's own Simular Box. */
export const usesBoat = (bot: { cloudBackend?: string }): boolean => bot.cloudBackend !== "vps" && bot.cloudBackend !== "simular";

/** What the Screen panel reads for such a bot: nothing to start, wake or show here. */
export const simularComputerStatus = (surface: string) => ({ surface, backend: "simular" as const, configured: true, box: null });

/** Box's servers this turn mounted, or why the bot can't work on its cloud desktop. */
export function simularTurnServers(
  botName: string,
  mounted: Readonly<Record<string, unknown>> | undefined,
  configured: Readonly<Record<string, unknown>> | undefined,
): string[] {
  const names = simularBoxServerNames(configured).filter((name) => Object.hasOwn(mounted ?? {}, name));
  if (names.length) return names;
  const known = simularBoxServerNames(configured).length > 0;
  throw new Error(known
    ? `${botName}'s cloud desktop comes from Simular Box, but its Simular Box server isn't on for ${botName} this turn. Sign in on the Simular Box card in Plugins › MCP servers and keep it ticked in ${botName}'s MCP servers`
    : `${botName}'s cloud desktop comes from Simular Box, which isn't connected. Connect it on the Simular Box card in Plugins › MCP servers; it needs a Simular account`);
}

/** The turn's words for the model: where its desktop is, and that it is shared. */
export function simularTurnNote(names: readonly string[]): string {
  if (!names.length) return "";
  const servers = names.map((name) => `\`${name}\``).join(" or ");
  return ` This turn's cloud desktop is the person's own Simular Box, reached through the ${servers} MCP server's tools ` +
    "(screenshot, computer_state, computer_act, shell, read_file, write_file, browser_navigate and the rest); this app's own cloud computer tools " +
    "are not mounted. It is one Ubuntu desktop the person shares with their other bots and AI apps, not a computer of your own: leave windows, " +
    "tabs and files you didn't open or make as they are, and work in a folder of your own under /workspace. Never ask for a password. When a step " +
    `needs the person (a sign-in, 2FA, a captcha or a payment), give them ${SIMULAR_BOX_LIVE_URL} to watch and take control, and wait. ` +
    `If Box says its credits are used up, tell the person to top up at ${SIMULAR_BOX_BILLING_URL}. Don't create, upgrade, save, restore or delete boxes.`;
}
