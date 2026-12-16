import type { BotAccessLevel } from "../shared/bot-access.ts";
import { viewerTargetId } from "../shared/desktop-viewer.ts";
import {
  perBotLocalVmTarget,
  poolLocalVmTarget,
  SHARED_LOCAL_VM_TARGET,
  type ContainerComputerStatus,
  type LocalVmTarget,
} from "./container-computer.ts";
import { ownerOrAdmin, type RequestAuth } from "./request-auth.ts";
import { desktopViewerUrl, type DesktopConnection, type DesktopTarget } from "./routes/desktop-viewer.ts";

/** Native owner windows keep the existing direct viewer and cookie isolation. */
export function localVmViewerStatus<T extends { target_key: string; viewer_url: string }>(status: T, auth: RequestAuth): T {
  const viewer = auth.kind === "loopback" ? status : {
    ...status,
    viewer_url: status.viewer_url ? desktopViewerUrl(viewerTargetId({ key: status.target_key })) : "",
  };
  if (ownerOrAdmin(auth)) return viewer;
  return {
    ...viewer,
    ...("workspace_path" in viewer ? { workspace_path: "" } : {}),
    ...("viewer_port" in viewer ? { viewer_port: null } : {}),
    ...("problem" in viewer && viewer.problem ? { problem: "Local VM is unavailable. Ask a server admin to check Local VM status." } : {}),
  };
}

/** Non-admin members never receive host filesystem paths or shell setup commands for Local VMs. */
export function localVmSetupCommandsForAuth<T extends Record<string, unknown>>(commands: T, auth: RequestAuth): T {
  if (ownerOrAdmin(auth)) return commands;
  return {
    install: null,
    runtimeStart: null,
    pull: null,
    run: null,
    start: null,
    stop: null,
    remove: null,
    view: "",
  } as unknown as T;
}

export function localDesktopTarget(target: LocalVmTarget, deps: {
  status: (target: LocalVmTarget) => Promise<ContainerComputerStatus>;
  touch: (target: LocalVmTarget) => void;
}): DesktopTarget {
  return {
    key: target.key,
    async resolve() {
      const status = await deps.status(target);
      if (!status.managed || !status.imageMatches || status.network !== "loopback" || status.container !== "running"
        || !status.viewer_url) {
        throw Object.assign(new Error("Local VM unavailable"), { status: 409 });
      }
      return {
        port: status.viewer_port ?? 0,
        password: new URLSearchParams(new URL(status.viewer_url).hash.slice(1)).get("password"),
        touch: () => deps.touch(target),
      };
    },
  };
}

export function desktopViewerTargets(deps: {
  bots: () => ReadonlyArray<{ id: string; cloudBackend?: string; hidden?: boolean }>;
  bot: (id: string) => { id: string; cloudBackend?: string; hidden?: boolean } | undefined | null;
  cloudHome: boolean;
  localVmMode: () => "shared" | "per-bot" | "pool";
  localVmMaxInstances: () => number;
  status: (target: LocalVmTarget) => Promise<ContainerComputerStatus>;
  touch: (target: LocalVmTarget) => void;
  vpsConnection: (botId: string) => DesktopConnection | null | undefined;
  levelOf: (auth: RequestAuth, botId: string) => BotAccessLevel;
}): {
  target: (id: string) => DesktopTarget | undefined;
  targetBotId: (id: string) => string | undefined;
  authorize: (id: string, auth: RequestAuth) => boolean;
} {
  const perBotVmOwner = (id: string) => deps.bots().find((bot) => viewerTargetId(perBotLocalVmTarget(bot.id)) === id);
  return {
    target: (id) => {
      if (id.startsWith("vps/")) {
        const botId = id.slice(4);
        if (deps.bot(botId)?.cloudBackend !== "vps") return;
        return {
          key: id,
          resolve: async () => {
            const connection = deps.vpsConnection(botId);
            if (!connection) throw Object.assign(new Error("VPS viewer is not open"), { status: 409 });
            return connection;
          },
        };
      }
      const targets = [
        SHARED_LOCAL_VM_TARGET,
        ...deps.bots().map((bot) => perBotLocalVmTarget(bot.id)),
        ...Array.from({ length: deps.localVmMaxInstances() }, (_, seat) => poolLocalVmTarget(seat)),
      ];
      const target = targets.find((candidate) => viewerTargetId(candidate) === id);
      return target && localDesktopTarget(target, { status: deps.status, touch: deps.touch });
    },
    targetBotId: (id) => (id.startsWith("local/bot-") ? perBotVmOwner(id)?.id : undefined),
    authorize: (id, auth) => {
      if (deps.cloudHome || deps.localVmMode() !== "per-bot") return false;
      if (auth.kind !== "session" || !auth.session.email?.trim()) return false;
      const bot = perBotVmOwner(id);
      if (!bot || bot.hidden) return false;
      const level = deps.levelOf(auth, bot.id);
      return level === "chat" || level === "edit";
    },
  };
}

export function memberPerBotControlAllowed(
  auth: RequestAuth,
  ctx: { cloudHome: boolean; mode: "shared" | "per-bot" | "pool"; cloudBackend?: string; hidden?: boolean; level?: BotAccessLevel; teamComputer: boolean; place?: string },
): boolean {
  if (ownerOrAdmin(auth)) return true;
  const hasLevel = ctx.level === undefined || ctx.level === "chat" || ctx.level === "edit";
  return !ctx.cloudHome && ctx.mode === "per-bot" && auth.kind === "session" && Boolean(auth.session.email?.trim())
    && !ctx.hidden && hasLevel && ctx.cloudBackend !== "vps" && !ctx.teamComputer && ctx.place !== "cloud" && ctx.place !== "local";
}

export function memberPerBotViewerCloseAllowed(
  auth: RequestAuth,
  ctx: { cloudHome: boolean; mode: "shared" | "per-bot" | "pool"; cloudBackend?: string; hidden?: boolean; level?: BotAccessLevel },
): boolean {
  if (ownerOrAdmin(auth)) return true;
  const hasLevel = ctx.level === undefined || ctx.level === "chat" || ctx.level === "edit";
  return !ctx.cloudHome && ctx.mode === "per-bot" && auth.kind === "session" && Boolean(auth.session.email?.trim())
    && !ctx.hidden && hasLevel && ctx.cloudBackend !== "vps";
}
