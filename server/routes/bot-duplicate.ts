import { approvalModeFor } from "../../shared/approval-mode.ts";
import { helperModelAllowed, type WireBot } from "../../shared/wire.ts";
import { freshLook, NEW_BOT_FINISH } from "../bot-look.ts";
import { botLimitRefusal } from "../bot-limit.ts";
import type { hostedModelPolicy } from "../hosted-models.ts";
import { teamCreator } from "../new-bot-sharing.ts";
import { fromPairedDevice, type RequestAuth } from "../request-auth.ts";
import type { BotRecord, Store } from "../store.ts";
import type { RuleRefusal } from "../team-rules.ts";
import { userError } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface BotDuplicateRouteDeps {
  store: Pick<Store, "bot" | "bots" | "createBot" | "patchBot" | "messagesFor" | "activeLeaf">;
  maxWorkspaceBots: number;
  /** The server has an operator who can raise the limit. */
  botLimitRaisable?: boolean;
  /** A shared company workspace, where Full access comes only from the operator's policy. */
  hostedWorkspace: boolean;
  /** Why the team's rules keep this person from making a bot, or null. */
  makeRefusal?(auth: RequestAuth): RuleRefusal | null;
  hostedModels: ReturnType<typeof hostedModelPolicy>;
  paused(botId: string): boolean;
  wireBot(bot: BotRecord): WireBot;
  /** Whether this request may see the bot; a bot it cannot see is answered as missing. */
  sees(auth: RequestAuth, botId: string): boolean;
}

/**
 * `POST /api/bots/:id/duplicate`: a copy of a bot made here with the desktop's own Duplicate rules (src/lib/bot-duplicate.ts):
 * "<name> copy", its words, model, look, where it works, its approval level and its restrictions (audience, tool scope,
 * no helper model). Known limit, as on the desktop: tools switched off, app grants, MCP servers, phone apps and outbound
 * rules are not copied, so the copy starts with a new bot's own.
 */
export function createBotDuplicateRoutes(deps: BotDuplicateRouteDeps): RouteHandler {
  const { store } = deps;
  return async ({ req, res, path, method, auth, json }) => {
    const m = method === "POST" ? /^\/api\/bots\/([\w-]+)\/duplicate$/.exec(path) : null;
    if (!m) return PASS;
    const source = store.bot(m[1]!);
    if (!source || source.movedTo || !deps.sees(auth, source.id)) return json(res, 404, { error: "no such bot" });
    // shortcut: a team member's own Duplicate still builds its copy on the desktop; here only an admin or the owner's devices copy.
    if (auth.kind === "session" && !auth.scopes.includes("admin")) return json(res, 403, userError("serverError.auth.lacksScope", { scope: "admin" }));
    const refused = deps.makeRefusal?.(auth);
    if (refused) return json(res, 403, refused);
    if (deps.hostedModels && !deps.hostedModels.allows(source.modelSelection)) return json(res, 400, { error: deps.hostedModels.error() });
    if (store.bots.length >= deps.maxWorkspaceBots) return json(res, 409, { error: botLimitRefusal(deps.maxWorkspaceBots, deps.botLimitRaisable) });
    // Security: This computer is chosen at the desktop only, so a phone's copy of a bot that works there starts on the default.
    const fromPhone = fromPairedDevice(req, auth);
    // Security: Custom comes only through the desktop's private channel.
    const level = approvalModeFor(source), approvalMode = level === "custom" || (level === "full" && deps.hostedWorkspace) ? "ask" : level;
    const look = freshLook(store.bots);
    const bot = store.createBot({
      name: `${source.name} copy`, title: source.title, description: source.description, soul: source.soul, modelSelection: source.modelSelection,
      color: look.color, mascotBody: look.mascotBody, mascotMaterial: NEW_BOT_FINISH,
      ...(Object.hasOwn(source, "toolScope") ? { toolScope: source.toolScope } : {}),
      ...(source.visibility && source.visibility !== "everyone" ? { visibility: source.visibility } : {}),
      ...teamCreator(auth),
    }, { settle: (made) => {
      store.patchBot(made.id, {
        notifications: source.notifications, approvalMode, autoApprove: approvalMode === "auto",
        ...(fromPhone && source.computer === "local" ? {} : { computer: source.computer }),
        cloudBackend: source.cloudBackend, autoStartVps: source.autoStartVps, vpsAlias: source.vpsAlias,
        avatarUrl: source.avatarUrl, avatarCrop: source.avatarCrop, avatarZoom: source.avatarZoom, avatarFocusX: source.avatarFocusX, avatarFocusY: source.avatarFocusY,
        ...(helperModelAllowed(source) ? {} : { helperModel: false }),
      } as Partial<BotRecord>);
    } });
    return json(res, 201, {
      ...(deps.paused(bot.id) ? { paused: true } : {}),
      bot: { ...deps.wireBot(store.bot(bot.id) ?? bot), messages: store.messagesFor(bot.threadId), activeLeafId: store.activeLeaf(bot.threadId) },
    });
  };
}
