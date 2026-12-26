import { helperModelAllowed, type WireBot } from "../../shared/wire.ts";
import { freshLook, NEW_BOT_FINISH } from "../bot-look.ts";
import { botLimitRefusal } from "../bot-limit.ts";
import type { hostedModelPolicy } from "../hosted-models.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord, Store } from "../store.ts";
import { userError } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface BotDuplicateRouteDeps {
  store: Pick<Store, "bot" | "bots" | "createBot" | "patchBot" | "messagesFor" | "activeLeaf">;
  maxWorkspaceBots: number;
  hostedModels: ReturnType<typeof hostedModelPolicy>;
  paused(botId: string): boolean;
  wireBot(bot: BotRecord): WireBot;
  /** Whether this request may see the bot; a bot it cannot see is answered as missing. */
  sees(auth: RequestAuth, botId: string): boolean;
}

/**
 * `POST /api/bots/:id/duplicate`: a copy of a bot made here with the desktop's own Duplicate rules (src/lib/bot-duplicate.ts):
 * "<name> copy", its words, model, look, where it works and its restrictions (audience, tool scope, no helper model).
 * Everything comes from the source, so a copy is never more than its source.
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
    if (deps.hostedModels && !deps.hostedModels.allows(source.modelSelection)) return json(res, 400, { error: deps.hostedModels.error() });
    if (store.bots.length >= deps.maxWorkspaceBots) return json(res, 409, { error: botLimitRefusal(deps.maxWorkspaceBots) });
    // Security: This computer is chosen at the desktop only, so a phone's copy of a bot that works there starts on the default.
    const fromPhone = req.headers["x-openmausbot-companion"] === "1";
    const look = freshLook(store.bots);
    const bot = store.createBot({
      name: `${source.name} copy`, title: source.title, description: source.description, soul: source.soul, modelSelection: source.modelSelection,
      color: look.color, mascotBody: look.mascotBody, mascotMaterial: NEW_BOT_FINISH,
      ...(Object.hasOwn(source, "toolScope") ? { toolScope: source.toolScope } : {}),
      ...(source.visibility && source.visibility !== "everyone" ? { visibility: source.visibility } : {}),
    }, { settle: (made) => {
      store.patchBot(made.id, {
        notifications: source.notifications,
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
