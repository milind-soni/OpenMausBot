import type { CloudComputerAnswering } from "../../shared/cloud-computer-recovery.ts";
import { boatIdOf } from "../boat.ts";
import { boatHealth, type BoatHealth } from "../boat-health.ts";
import { boatReadiness, type BoatReadiness } from "../boat-ready.ts";
import { cloudComputerDisk } from "../cloud-computer-disk.ts";
import type { BoatRecovery } from "../boat-recovery.ts";
import type { BotRecord, Store } from "../store.ts";
import type { RemoteComputerProvider } from "./config.ts";
import { SIMULAR_BOX_ONLY_TOOLS } from "../simular-box.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface CloudComputerRecoveryRouteDeps {
  store: Pick<Store, "bot">;
  boatRecovery: Pick<BoatRecovery, "status" | "restart" | "replace" | "stuck">;
  computerProviderConfigTransitions: Pick<Set<RemoteComputerProvider>, "has">;
  providerTransitionMessage(provider: RemoteComputerProvider): string;
  botHasActiveTurn(botId: string): boolean;
  botComputerControlKey(bot: BotRecord): string;
  claimBotComputerLifecycle(botId: string, allowPreview?: boolean): () => void;
  cloudComputerUsed(owner: string): void;
}

/** Whether a computer this server has used answers its commands; null for one it has not used since it started. */
export function cloudComputerAnswering(
  boxId: string | null, health: Pick<BoatHealth, "notRespondingSince" | "lastAnsweredAt"> = boatHealth, readiness: Pick<BoatReadiness, "waitingOn"> = boatReadiness,
): CloudComputerAnswering | null {
  if (!boxId) return null;
  const lastAnsweredAt = health.lastAnsweredAt(boxId);
  const silentSince = health.notRespondingSince(boxId);
  if (silentSince !== null) return { state: "not-responding", since: silentSince, lastAnsweredAt };
  const waiting = readiness.waitingOn(boxId);
  if (waiting) return { state: waiting.phase, since: waiting.since, lastAnsweredAt };
  return lastAnsweredAt === null ? null : { state: "awake", lastAnsweredAt };
}

/** GET and POST /api/bots/:id/computer/recovery: what MausBot is doing about a bot's cloud computer that stopped answering,
 * whether it answers now, and the computer panel's Restart computer and Replace computer. Admin-only like every computer route. */
export function createCloudComputerRecoveryRoutes(deps: CloudComputerRecoveryRouteDeps): RouteHandler {
  return async ({ req, res, path, method, json, readBody }) => {
    const m = path.match(/^\/api\/bots\/([\w-]+)\/computer\/recovery$/);
    if (!m || (method !== "GET" && method !== "POST")) return PASS;
    const bot = deps.store.bot(m[1]!);
    if (!bot) return json(res, 404, { error: "no such bot" });
    const owner = deps.botComputerControlKey(bot);
    if (method === "GET") {
      res.setHeader("cache-control", "private, no-store");
      return json(res, 200, { recovery: owner === bot.id ? deps.boatRecovery.status(owner) : null, answering: owner === bot.id ? cloudComputerAnswering(boatIdOf(owner)) : null, disk: owner === bot.id ? cloudComputerDisk.panel(boatIdOf(owner)) : null });
    }
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      return json(res, 415, { error: "content-type must be application/json" });
    }
    const action = (await readBody(req))?.action;
    if (action !== "restart" && action !== "replace") return json(res, 400, { error: "action must be restart or replace" });
    if (bot.cloudBackend === "vps") return json(res, 409, { error: "This bot uses a VPS, not a cloud computer." });
    if (bot.cloudBackend === "simular") return json(res, 409, { error: SIMULAR_BOX_ONLY_TOOLS });
    if (owner !== bot.id) return json(res, 409, { error: "Manage this shared computer from the Team map" });
    if (deps.computerProviderConfigTransitions.has("box")) return json(res, 409, { error: deps.providerTransitionMessage("box") });
    // A turn may be waiting on the computer that stopped answering; a working computer is left alone while it is used.
    if (deps.botHasActiveTurn(bot.id) && !deps.boatRecovery.stuck(owner)) {
      return json(res, 409, { error: "this bot is using its cloud computer — interrupt it first" });
    }
    const release = deps.claimBotComputerLifecycle(bot.id, true);
    try {
      return json(res, 200, action === "restart" ? await deps.boatRecovery.restart(owner) : await deps.boatRecovery.replace(owner));
    } finally {
      release();
      deps.cloudComputerUsed(owner);
    }
  };
}
