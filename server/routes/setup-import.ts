import { join } from "node:path";

import { z } from "zod";

import { claudeUserMcpEnabled, DATA_DIR, type AppConfig } from "../config.ts";
import { disabledEngineSet } from "../disabled-engines.ts";
import { importGrokAssets, type GrokAssetsHost } from "../grok-assets.ts";
import { importGrokHistory, type GrokHistoryStore } from "../grok-history.ts";
import { lookForGrokBot, removeOldCursorSignIn } from "../grok-local.ts";
import { createGrokMove, GROK_CONNECTOR_KEY_FILE, type GrokMove, type GrokMoveHost } from "../grok-link.ts";
import type { RequestAuth } from "../request-auth.ts";
import { isLinkSecret } from "../../shared/grok-link.ts";
import { applySetupImport, detectSetup, thisMachine, type SetupHost, type SetupMachine } from "../setup-import.ts";
import type { BusyFlag } from "./config.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface SetupImportRouteDeps {
  /** True only on the desktop app's own server. Never on `openmausbot serve`, where any local process, a bot's shell
   * among them, is the owner's loopback; nor on a Cloud home or a hosted organization server, whose files are not the
   * person's own. */
  local: boolean;
  cfg: Pick<AppConfig, "mcpServers" | "features" | "disabledEngines">;
  store: GrokHistoryStore & GrokAssetsHost["store"];
  grokAssets: Omit<GrokAssetsHost, "store">;
  mcpConfigBusy: BusyFlag;
  mcpPolicyRefusal(name: string, server: object): string | undefined;
  persistMcpServers(next: Record<string, unknown>): void;
  /** The computer whose files are read; tests point it at a fixture home. */
  machine?: () => SetupMachine;
  dataDir?: string;
  grokMove?: GrokMove;
  /** Where the Grok Bot connector hands tasks. Absent, the connector only moves Bots. */
  grokHost?: GrokMoveHost;
  /** This server keeps an MCP link of its own: the desktop app's server, a personal Cloud home, and a self-hosted server
   * (`openmausbot serve`), where an admin reaches it with a session, never over loopback. `owner` is who may read and
   * change it; `brokerUrl`, where its address lives when not the desktop app's; `hold`, a frozen server's lifecycle
   * (grok-link.ts). Absent, the link route refuses (mcp-link-place.ts says which servers keep one). */
  link?: { owner(auth: RequestAuth): boolean; brokerUrl?(): string; hold?(start: () => void, stop: () => void): void };
}

export const SETUP_IMPORT_PATH = "/api/setup-import";
export const GROK_LOOK_PATH = "/api/setup-import/grok";
export const GROK_CONNECTOR_PATH = "/api/setup-import/grok/connector";
export const GROK_HISTORY_PATH = "/api/setup-import/grok/history";
export const GROK_ASSETS_PATH = "/api/setup-import/grok/assets";
/** What a handed-over link is answered: taken over, or why not. */
const ADOPTED = { adopted: 200, kept: 409, ended: 410, unavailable: 503 } as const;
const ADOPT_REFUSED = {
  kept: "This server already has an MCP link of its own.",
  ended: "That MCP link was turned off here.",
  unavailable: "This server has no service to hold an MCP link.",
} as const;
const LOCAL_ONLY = "Only the desktop app on the computer running OpenMausBot can bring in that computer's skills and tools.";
const requestSchema = z.object({ skills: z.boolean().optional(), tools: z.boolean().optional() }).strict();
const historySchema = z.object({ botId: z.string().min(1).max(200), grokName: z.string().trim().min(1).max(500) }).strict();

/** GET finds what is new here; POST brings in the chosen kinds. The Grok Bot connector: POST turns the link on (its
 * address is on the connected-apps service, which relays each call to this server over a socket this server opens) or,
 * with `taken`, lets go of what the person imported, with `adopt`, takes over a moved computer's link (200, or 409 /
 * 410 / 503 with the `code` saying why not), and with `release`, lets go of that link for the computer its bots went
 * home to (410 when it was turned off here); GET reads the link, what arrived and the last handoffs; DELETE turns it off.
 * The link is only its owner's (`deps.link`: mcp-link-place.ts). POST …/grok/history brings a moved Bot's chat over
 * from the Grok Bot app on this computer. POST …/grok/assets writes the pages and files that arrived for a moved Bot
 * into its folder and lets go of them. A link left on comes back on as the server starts, unless a move froze it. The
 * rest only for the desktop app's owner's own loopback, never a paired device, a browser elsewhere, a bot's shell on a
 * service server, a Cloud home or a hosted server. */
export function createSetupImportRoutes(deps: SetupImportRouteDeps): RouteHandler {
  removeOldCursorSignIn(deps.dataDir ?? DATA_DIR);
  const machine = deps.machine ?? thisMachine;
  const grokMove = deps.grokMove
    ?? createGrokMove({ host: deps.grokHost, ...(deps.link ? { keyFile: join(deps.dataDir ?? DATA_DIR, GROK_CONNECTOR_KEY_FILE), hold: deps.link.hold } : {}),
      ...(deps.link?.brokerUrl ? { brokerUrl: deps.link.brokerUrl } : {}) });
  const host: SetupHost = {
    mcpServers: () => deps.cfg.mcpServers ?? {},
    mcpPolicyRefusal: deps.mcpPolicyRefusal,
    persistMcpServers: deps.persistMcpServers,
    mcpConfigBusy: deps.mcpConfigBusy,
    claudeUserMcp: () => claudeUserMcpEnabled(deps.cfg),
    disabledEngines: () => disabledEngineSet(deps.cfg),
  };
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    if (path === GROK_LOOK_PATH) {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      if (!deps.local || auth.kind !== "loopback" || auth.trust === "service") return json(res, 403, { error: LOCAL_ONLY });
      res.setHeader("Cache-Control", "no-store");
      return json(res, 200, lookForGrokBot(machine()));
    }
    if (path === GROK_CONNECTOR_PATH) {
      if (method !== "GET" && method !== "POST" && method !== "DELETE") return json(res, 405, { error: "method not allowed" });
      if (!deps.link?.owner(auth)) return json(res, 403, { error: LOCAL_ONLY });
      res.setHeader("Cache-Control", "no-store");
      // As for POST below: a page in a browser cannot send this type across origins.
      if (method === "POST" && !String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
        return json(res, 415, { error: "content-type must be application/json" });
      }
      const after = Number(url.searchParams.get("after") ?? "0");
      if (!Number.isSafeInteger(after) || after < 0) return json(res, 400, { error: "after must be a number" });
      try {
        if (method !== "POST") return json(res, 200, method === "DELETE" ? await grokMove.end() : grokMove.look(after));
        const body = await readBody(req, 4_096) as { taken?: unknown; adopt?: unknown; release?: unknown } | null;
        // A computer whose bots moved here hands over its link, so the agents it was added to keep working.
        if (body?.adopt !== undefined) {
          if (!isLinkSecret(body.adopt)) return json(res, 400, { error: "adopt must be a link secret" });
          const { outcome, connector } = await grokMove.adopt(body.adopt);
          return json(res, ADOPTED[outcome], outcome === "adopted" ? connector : { error: ADOPT_REFUSED[outcome], code: outcome });
        }
        // Its bots went home again: that computer holds the link once more, so this server lets go of it.
        if (body?.release !== undefined) {
          if (typeof body.release !== "string" || body.release.length > 2_048) return json(res, 400, { error: "release must be the link's address" });
          const released = await grokMove.release(body.release);
          return released === "ended" ? json(res, 410, { error: ADOPT_REFUSED.ended, code: "ended" }) : json(res, 200, { released: released === "released" });
        }
        const taken = body?.taken;
        if (taken === undefined) return json(res, 200, await grokMove.connect());
        if (!Number.isSafeInteger(taken) || (taken as number) < 0) return json(res, 400, { error: "taken must be a number" });
        return json(res, 200, grokMove.taken(taken as number));
      } catch (error) {
        return json(res, 502, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (path === GROK_HISTORY_PATH || path === GROK_ASSETS_PATH) {
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      if (!deps.local || auth.kind !== "loopback" || auth.trust === "service") return json(res, 403, { error: LOCAL_ONLY });
      res.setHeader("Cache-Control", "no-store");
      if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
        return json(res, 415, { error: "content-type must be application/json" });
      }
      const parsed = historySchema.safeParse(await readBody(req, 4_096));
      if (!parsed.success) return json(res, 400, { error: "Name the bot and its Grok Bot." });
      const { botId, grokName } = parsed.data;
      if (path === GROK_HISTORY_PATH) {
        const answer = importGrokHistory(deps.store, machine(), botId, grokName);
        return answer ? json(res, 200, answer) : json(res, 404, { error: "bot not found" });
      }
      const assets = grokMove.assetsFor(grokName);
      const answer = await importGrokAssets({ ...deps.grokAssets, store: deps.store }, botId, assets);
      if (!answer) return json(res, 404, { error: "bot not found" });
      grokMove.dropAssets(assets.map((asset) => asset.seq));
      return json(res, 200, answer);
    }
    if (path !== SETUP_IMPORT_PATH) return PASS;
    if (method !== "GET" && method !== "POST") return json(res, 405, { error: "method not allowed" });
    if (!deps.local || auth.kind !== "loopback" || auth.trust === "service") return json(res, 403, { error: LOCAL_ONLY });
    res.setHeader("Cache-Control", "no-store");
    if (method === "GET") return json(res, 200, detectSetup(machine(), host));
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      return json(res, 415, { error: "content-type must be application/json" });
    }
    const parsed = requestSchema.safeParse(await readBody(req, 4_096));
    if (!parsed.success || (!parsed.data.skills && !parsed.data.tools)) {
      return json(res, 400, { error: "Choose skills, tools or both." });
    }
    return json(res, 200, applySetupImport(machine(), host, parsed.data));
  };
}
