import type { ZodString } from "zod";
import type { BotAccessLevel } from "../../shared/bot-access.ts";
import { CLOUD_COMPUTER_BUSY_ERROR } from "../../shared/computer-contention.ts";
import { DESKTOP_VIEWER_TARGET, viewerTargetId } from "../../shared/desktop-viewer.ts";
import * as boat from "../boat.ts";
import type { ComputerControl, ControlSnapshot } from "../computer-control.ts";
import type { ComputerIdleTimer } from "../computer-idle.ts";
import { localVmMode, type AppConfig } from "../config.ts";
import { perBotLocalVmTarget } from "../container-computer.ts";
import { memberPerBotControlAllowed, memberPerBotViewerCloseAllowed } from "../desktop-viewer-targets.ts";
import { resetBotCloudComputer } from "../host/cloud-computer-reset.ts";
import type { createSharedVmControl } from "../host/shared-vm-control.ts";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import type { SessionRegistry } from "../sessions.ts";
import type { BotRecord, Store } from "../store.ts";
import { teamComputerOwner, type TeamComputerRecord } from "../team-computers.ts";
import { userError } from "../user-errors.ts";
import * as vps from "../vps-computer.ts";
import { vpsConfigForBot } from "../vps-hosts.ts";
import type { RemoteComputerProvider } from "./config.ts";
import { desktopViewerUrl } from "./desktop-viewer.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface BotCloudComputerRouteDeps {
  store: Pick<Store, "bot" | "projectBotForTask">;
  cfg: AppConfig;
  sessions: Pick<SessionRegistry, "isLive">;
  cloudHome: boolean;
  controlLeaseIdSchema: ZodString;
  boatLifecycleBusyBots: Pick<Set<string>, "has">;
  computerProviderConfigTransitions: Pick<Set<RemoteComputerProvider>, "has">;
  providerTransitionMessage(provider: RemoteComputerProvider): string;
  botHasActiveTurn(botId: string): boolean;
  computerPreviewBot(botId: string, url: URL): BotRecord | null;
  computerPreviewSurface(bot: BotRecord, threadId?: string): Promise<string | undefined>;
  inheritedTeamComputer(bot: BotRecord): TeamComputerRecord | undefined;
  botComputerControlKey(bot: BotRecord): string;
  levelOf(auth: RequestAuth, botId: string): BotAccessLevel;
  placeForTurn(bot: BotRecord, threadId?: string): string | undefined;
  hidesTarget(auth: RequestAuth, threadId: string): boolean;
  sharedVm: Pick<ReturnType<typeof createSharedVmControl>, "shown" | "botSnapshot" | "release" | "check" | "holdKey" | "takeRefusal" | "armed" | "computerKind">;
  computerControl: Pick<ComputerControl, "snapshot" | "release" | "take" | "acquireLease" | "releaseLease" | "beat">;
  desktopViewerCloseForOwner(sessionId: string, botId: string): number;
  cloudComputerPower: {
    used(owner: string): void;
    renew(owner: string): void;
  };
  computerPreviews: {
    capture<T>(computer: string, shoot: () => Promise<T>): Promise<T>;
  };
  claimTeamComputerLifecycle(computer: TeamComputerRecord): () => void;
  claimBotComputerLifecycle(botId: string, allowPreview?: boolean): () => void;
  managedBoatOwners(): boat.ManagedBoatOwner[];
  claimManagedBoatMutation(instance: boat.ManagedBoatInventoryInstance): () => void;
  vpsJoinRequests: Map<string, Promise<void>>;
  vpsIdles: Pick<Map<string, Pick<ComputerIdleTimer, "touch">>, "get">;
  activeVpsThreads: Pick<Set<string>, "has">;
  touchVpsIdle(bot: BotRecord): void;
  cancelVpsIdle(botId: string): number;
}

export function createBotCloudComputerRoutes(deps: BotCloudComputerRouteDeps): RouteHandler {
  const {
    store, cfg, sessions, cloudHome, controlLeaseIdSchema, boatLifecycleBusyBots, computerProviderConfigTransitions,
    providerTransitionMessage, botHasActiveTurn, computerPreviewBot, computerPreviewSurface,
    inheritedTeamComputer, botComputerControlKey, levelOf, placeForTurn, hidesTarget, sharedVm, computerControl,
    desktopViewerCloseForOwner, cloudComputerPower, computerPreviews, claimTeamComputerLifecycle,
    claimBotComputerLifecycle, managedBoatOwners, claimManagedBoatMutation, vpsJoinRequests,
    vpsIdles, activeVpsThreads, touchVpsIdle, cancelVpsIdle,
  } = deps;

  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    let m = path.match(/^\/api\/bots\/([\w-]+)\/computer$/);
    if (m && method === "GET") {
      const bot = computerPreviewBot(m[1]!, url);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const surface = url.searchParams.has("threadId") ? await computerPreviewSurface(bot, bot.threadId) : "cloud";
      if (surface !== "cloud") return json(res, 200, { surface, configured: false, backend: bot.cloudBackend === "vps" ? "vps" : "box" });
      const teamComputer = inheritedTeamComputer(bot);
      if (teamComputer) return json(res, 200, { surface, backend: "box", teamComputer: { id: teamComputer.id, name: teamComputer.name }, ...(await boat.boatStatus(cfg, teamComputerOwner(teamComputer.id))) });
      return bot.cloudBackend === "vps"
        ? json(res, 200, { surface, backend: "vps", ...(await vps.vpsComputerStatus(vpsConfigForBot(cfg, bot), bot.id)) })
        : json(res, 200, { surface, backend: "box", ...(await boat.boatStatus(cfg, bot.id)) });
    }

    // The person's take and release; the bot has no verb here, only a sign-in request its card settles.
    m = path.match(/^\/api\/bots\/([\w-]+)\/computer\/control$/);
    if (m) {
      const botId = m[1]!;
      const named = url.searchParams.get("threadId"), gone = Boolean(named && store.bot(botId) && !store.projectBotForTask(botId, named));
      if (gone && method === "POST") url.searchParams.delete("threadId");
      if (!computerPreviewBot(botId, url)) return json(res, 404, { error: "no such bot" });
      if (method === "POST" && !String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
        return json(res, 415, { error: "content-type must be application/json" });
      }
      const body = method === "POST" ? await readBody(req) : undefined;
      if (auth.kind === "session" && !sessions.isLive(auth.session.id)) return json(res, 401, userError("serverError.auth.sessionExpired"));
      const bot = computerPreviewBot(botId, url);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const threadId = url.searchParams.get("threadId") ?? undefined;
      if (!memberPerBotControlAllowed(auth, { cloudHome, mode: localVmMode(cfg), cloudBackend: bot.cloudBackend, hidden: bot.hidden, level: levelOf(auth, bot.id), teamComputer: Boolean(inheritedTeamComputer(bot)), place: placeForTurn(bot, threadId) })) {
        return json(res, 403, { error: "forbidden: this session lacks the admin scope" });
      }
      const shown = <T extends ControlSnapshot>(snapshot: T) => sharedVm.shown(snapshot, bot.id, (id) => hidesTarget(auth, id));
      if (method === "GET") return json(res, 200, shown(sharedVm.botSnapshot(bot.id)));
      if (method === "POST") {
        const action = String(body.action ?? "");
        const currentBot = store.bot(bot.id);
        if (!currentBot) return json(res, 404, { error: "no such bot" });
        const boatKey = botComputerControlKey(currentBot);
        const leaseResult =
          body.controlLeaseId === undefined
            ? null
            : controlLeaseIdSchema.safeParse(body.controlLeaseId);
        if (leaseResult && !leaseResult.success) {
          return json(res, 400, { error: "controlLeaseId is invalid" });
        }
        const controlLeaseId = leaseResult?.data;
        // A viewer's lease outlives the conversation it was taken through, so only its release is still served.
        if (gone && !(action === "release" && controlLeaseId)) return json(res, 404, { error: "no such task" });
        if (action === "release") cloudComputerPower.renew(boatKey);
        if (action === "release" && controlLeaseId) {
          const result = ownerOrAdmin(auth) ? sharedVm.release(bot, threadId, controlLeaseId) : computerControl.releaseLease(bot.id, controlLeaseId);
          return json(res, 200, { ...shown(result.snapshot), released: result.released });
        }
        if (action === "check" && controlLeaseId) {
          const checked = ownerOrAdmin(auth) ? sharedVm.check(bot, threadId, controlLeaseId) : { ...computerControl.snapshot(bot.id), owned: computerControl.beat(bot.id, controlLeaseId) };
          return json(res, 200, shown(checked));
        }
        if (action !== "take" && action !== "release") return json(res, 400, { error: "action must be take, release, or check" });
        if (body.target !== undefined && (typeof body.target !== "string" || !DESKTOP_VIEWER_TARGET.test(body.target))) return json(res, 400, { error: "target is not a desktop" });
        if (!ownerOrAdmin(auth) && body.target !== undefined && body.target !== viewerTargetId(perBotLocalVmTarget(bot.id))) return json(res, 403, { error: "forbidden: this session lacks the admin scope" });
        const controlKey = sharedVm.holdKey(bot, threadId, body.target);
        if (controlKey === null) return json(res, 409, { error: "This conversation does not show that desktop" });
        if (!ownerOrAdmin(auth) && controlKey !== bot.id) return json(res, 403, { error: "forbidden: this session lacks the admin scope" });
        if (action === "release") return json(res, 200, shown(computerControl.release(controlKey)));
        if (boatLifecycleBusyBots.has(bot.id) || boatLifecycleBusyBots.has(boatKey)) {
          return json(res, 409, { error: "this bot's cloud computer is being changed — wait before taking control" });
        }
        const refusal = sharedVm.takeRefusal(controlKey);
        if (refusal) return json(res, 409, { error: refusal });
        const phoneVm = sharedVm.armed(auth, bot, threadId, controlKey, body.target);
        if (!controlLeaseId) return phoneVm ? json(res, 400, { error: "A phone's take of a Local VM needs a controlLeaseId, so its hold can lapse when the phone goes away" }) : json(res, 200, shown(computerControl.take(controlKey, sharedVm.computerKind(bot, threadId, controlKey, body.target))));
        const result = computerControl.acquireLease(controlKey, controlLeaseId, { armed: phoneVm, computer: sharedVm.computerKind(bot, threadId, controlKey, body.target) });
        return json(res, 200, { ...shown(result.snapshot), owned: result.owned, acquired: result.acquired, observed: result.observed });
      }
      return json(res, 405, { error: "method not allowed" });
    }

    m = path.match(/^\/api\/bots\/([\w-]+)\/computer\/viewer-close$/);
    if (m && method === "POST") {
      const bot = computerPreviewBot(m[1]!, url);
      if (!bot) return json(res, 404, { error: "no such bot" });
      if (!memberPerBotViewerCloseAllowed(auth, { cloudHome, mode: localVmMode(cfg), cloudBackend: bot.cloudBackend, hidden: bot.hidden, level: levelOf(auth, bot.id) })) {
        return json(res, 403, { error: "forbidden: this session lacks the admin scope" });
      }
      if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
        return json(res, 415, { error: "content-type must be application/json" });
      }
      const closedViewers = auth.kind === "session" ? desktopViewerCloseForOwner(auth.session.id, bot.id) : 0;
      if (ownerOrAdmin(auth) && bot.cloudBackend === "vps") return json(res, 200, vps.closeVpsDesktopTunnel(bot.id));
      return json(res, 200, { closed: closedViewers > 0 });
    }

    m = path.match(/^\/api\/bots\/([\w-]+)\/computer\/(provision|join|sleep|exec|screenshot|remove)$/);
    if (m && method === "POST") {
      const botId = m[1]!;
      const actionVerb = m[2]! as "provision" | "join" | "sleep" | "exec" | "screenshot" | "remove";
      const previewOnly = actionVerb === "screenshot" || actionVerb === "join";
      const bot = previewOnly ? computerPreviewBot(botId, url) : store.bot(botId);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const threadPreview = previewOnly && url.searchParams.has("threadId");
      if (threadPreview && await computerPreviewSurface(bot, bot.threadId) !== "cloud") {
        return json(res, 409, { error: "This conversation is not using the cloud computer" });
      }
      // JSON only makes every computer mutation a non-simple request: a hostile page cannot submit it with a form.
      if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
        return json(res, 415, { error: "content-type must be application/json" });
      }
      if (actionVerb === "join" && bot.cloudBackend === "vps") {
        for (let pending; (pending = vpsJoinRequests.get(botId));) await pending;
      }
      const remoteProvider: RemoteComputerProvider = bot.cloudBackend === "vps" ? "vps" : "box";
      if (computerProviderConfigTransitions.has(remoteProvider)) {
        return json(res, 409, { error: providerTransitionMessage(remoteProvider) });
      }
      if (boatLifecycleBusyBots.has(botId)) {
        return json(res, 409, { error: "this bot's cloud computer is being changed — wait for it to finish" });
      }
      const teamComputer = inheritedTeamComputer(bot);
      if (teamComputer) {
        const key = teamComputerOwner(teamComputer.id);
        if (boatLifecycleBusyBots.has(key)) return json(res, 409, { error: "This team computer is being changed; wait for it to finish" });
        if (actionVerb === "provision" || actionVerb === "remove") return json(res, 409, { error: "Manage this shared computer from the Team map" });
        if (actionVerb === "exec") return json(res, 409, { error: "Use the bot's scoped computer tools for this shared desktop" });
        if (actionVerb === "join" && !computerControl.snapshot(key).held) return json(res, 409, { error: "Take control before opening this shared desktop" });
        if (actionVerb === "screenshot") {
          res.setHeader("cache-control", "private, no-store");
          try { return json(res, 200, await computerPreviews.capture(key, () => boat.screenshotBoat(cfg, key))); }
          finally { cloudComputerPower.used(key); }
        }
        const release = actionVerb === "sleep" ? claimTeamComputerLifecycle(teamComputer) : claimBotComputerLifecycle(key, true);
        try {
          if (actionVerb === "join") return json(res, 200, await boat.joinReadyBoat(cfg, key));
          return json(res, 200, await boat.sleepBoat(cfg, key));
        } finally { release(); if (actionVerb !== "sleep") cloudComputerPower.used(key); }
      }
      if (bot.cloudBackend === "vps") {
        if (actionVerb === "screenshot") {
          res.setHeader("cache-control", "private, no-store");
          return json(res, 200, await computerPreviews.capture(botId, () => vps.vpsComputerScreenshot(vpsConfigForBot(cfg, bot), botId)));
        }
        const releaseComputerLifecycle = claimBotComputerLifecycle(botId, actionVerb === "join");
        // Settles only after the lane is released, so a waiter can claim it.
        let joinSettled: (() => void) | undefined;
        if (actionVerb === "join") vpsJoinRequests.set(botId, new Promise(resolve => { joinSettled = resolve; }));
        try {
          if (actionVerb === "exec") {
            return json(res, 409, { error: "the VPS console is available to the bot through its scoped computer tools" });
          }
          if (actionVerb === "provision" && bot.computer !== "cloud" && !bot.autoStartVps) {
            return json(res, 409, { error: "Auto may start this VPS only after Start VPS automatically is enabled" });
          }
          if ((actionVerb === "sleep" || actionVerb === "remove") && (bot.busy || activeVpsThreads.has(botId))) {
            return json(res, 409, { error: "the VPS computer is being used by this bot — interrupt the turn first" });
          }
          if (actionVerb === "join") {
            const remote = auth.kind !== "loopback";
            const result = await vps.vpsComputerJoin(vpsConfigForBot(cfg, bot), botId, undefined, remote,
              () => vpsIdles.get(botId)?.touch());
            touchVpsIdle(bot);
            return json(res, 200, { ...result, joinUrl: remote
              ? desktopViewerUrl(`vps/${botId}`, bot.threadId) : result.joinUrl });
          }
          const action = actionVerb === "provision" ? "provision" : actionVerb === "remove" ? "remove" : "stop";
          const status = await vps.vpsComputerAction(action, vpsConfigForBot(cfg, bot), botId);
          if (status.container === "running") touchVpsIdle(bot); else cancelVpsIdle(botId);
          return json(res, 200, status);
        } finally {
          releaseComputerLifecycle();
          if (joinSettled) {
            vpsJoinRequests.delete(botId);
            joinSettled();
          }
        }
      }
      const activeBoatTurn = botHasActiveTurn(botId);
      if (["provision", "sleep"].includes(actionVerb) && activeBoatTurn) {
        return json(res, 409, {
          error: CLOUD_COMPUTER_BUSY_ERROR,
        });
      }
      let boatCommand: string | undefined;
      if (actionVerb === "exec") {
        const body = await readBody(req);
        boatCommand = String(body?.command ?? "");
        if (boatCommand.length > boat.MAX_REMOTE_COMMAND_LENGTH) {
          return json(res, 400, {
            error: `command is too long (maximum ${boat.MAX_REMOTE_COMMAND_LENGTH} characters)`,
          });
        }
      }
      if (bot.computer !== "cloud" && !threadPreview) {
        return json(res, 409, {
          error: "Choose Cloud computer before changing or opening this cloud computer. Auto only checks existing computer state.",
        });
      }
      if (actionVerb === "remove") return json(res, 202, await resetBotCloudComputer(cfg, botId, managedBoatOwners(), claimManagedBoatMutation));
      if (actionVerb === "screenshot") {
        res.setHeader("cache-control", "private, no-store");
        try { return json(res, 200, await computerPreviews.capture(botId, () => boat.screenshotBoat(cfg, botId))); }
        finally { cloudComputerPower.used(botId); }
      }
      const releaseComputerLifecycle = claimBotComputerLifecycle(botId, actionVerb === "join");
      try {
        switch (actionVerb) {
          case "provision":
            return json(res, 200, await boat.provisionBoat(cfg, botId, bot.name));
          case "join":
            return json(res, 200, await (activeBoatTurn || (threadPreview && bot.computer !== "cloud") ? boat.joinReadyBoat(cfg, botId) : boat.joinBoat(cfg, botId)));
          case "sleep":
            return json(res, 200, await boat.sleepBoat(cfg, botId));
          case "exec":
            return json(res, 200, await boat.execOnBoat(cfg, botId, boatCommand ?? ""));
        }
      } finally {
        releaseComputerLifecycle();
        if (actionVerb !== "sleep") cloudComputerPower.used(botId);
      }
    }

    return PASS;
  };
}
