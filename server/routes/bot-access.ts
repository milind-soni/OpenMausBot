// PATCH /api/bots/<id>/access { everyone?, people? }: one change to a Team Cloud bot's sharing. It sets only what it
// names, so two people sharing at once both succeed; the app's dialogs and their Undo send this. PUT { everyone, people }
// sets the sharing whole, as phones, older apps, the command line and the SDK send it. Security: client-scoped, so this
// handler is the gate: only someone who can edit the bot changes it, a new person must be a member of the team, and the
// bot's visibility follows in the same write so the rest of the server's "who sees it" checks stay true.
import type { BotAccess } from "../../shared/bot-access.ts";
import { changedAccess, levelRank, sameAccess, visibilityFromAccess } from "../../shared/bot-access.ts";
import { botOwner } from "../../shared/bot-owner.ts";
import type { WireBot } from "../../shared/wire.ts";
import { accessOf, parseBotAccess, parseBotAccessChange, sameAudience } from "../bot-visibility.ts";
import type { CloudTeam } from "../cloud-team.ts";
import { refusalFor } from "../host/bot-access-gate.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord, GroupRecord, Store } from "../store.ts";
import type { TeamPeople } from "../team-people.ts";
import type { RuleRefusal } from "../team-rules.ts";
import { userError } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

const ONE_BOT = /^\/api\/bots\/([\w-]{1,128})\/access$/;

export interface BotAccessRouteDeps {
  team: CloudTeam | null;
  people: Pick<TeamPeople, "has"> | null;
  store: Pick<Store, "bot" | "patchBot" | "groups" | "sections">;
  levelOf(auth: RequestAuth, botId: string): string;
  wireBot(bot: BotRecord): WireBot;
  publicGroupState(group: GroupRecord): unknown;
  broadcast(payload: Record<string, unknown>): void;
  /** Read right before a bot's sharing is written; what it returns ends the streams of whoever that changed. */
  sharingChange(botId: string): () => void;
  /** Settings → Activity: the request is client-scoped, so the admin audit never sees it. */
  record?(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
  /** Why the team's rules let this person open no bot to everyone, or null. */
  openRefusal?(auth: RequestAuth): RuleRefusal | null;
  /** The sharing was written: what ran for someone who may no longer use the bot stops. */
  accessChanged?(): void;
  /** The sharing was written: whoever it newly names is told. */
  shared?(auth: RequestAuth, bot: BotRecord, before: BotAccess, after: BotAccess): void;
}

/** The bot's sharing with `next` applied: the owner is never listed (they always edit), and nobody new comes in from
 * outside the team. An entry the bot already had (an older list's address or @domain) may stay. */
export function settledAccess(bot: BotRecord, next: BotAccess, member: (email: string) => boolean): { ok: true; access: BotAccess } | { ok: false; error: string } {
  const before = accessOf(bot).people;
  const owner = botOwner(bot);
  const people: BotAccess["people"] = {};
  for (const [entry, level] of Object.entries(next.people)) {
    if (entry === owner) continue;
    if (!Object.hasOwn(before, entry) && !member(entry)) return { ok: false, error: `${entry} isn't in this team. Add people from the team.` };
    people[entry] = level;
  }
  return { ok: true, access: { everyone: next.everyone, people } };
}

/** Stores a bot's sharing with its visibility in the same write, and tells everyone whose view of it changed. */
export function writeAccess(deps: Pick<BotAccessRouteDeps, "store" | "publicGroupState" | "broadcast" | "sharingChange">, bot: BotRecord, access: BotAccess): BotRecord | null {
  const visibility = visibilityFromAccess(access, botOwner(bot));
  const audienceMoved = sameAudience(bot.visibility, visibility) ? null : deps.sharingChange(bot.id);
  const updated = deps.store.patchBot(bot.id, { access, visibility });
  if (updated && audienceMoved) {
    for (const group of deps.store.groups.filter((candidate) => candidate.memberIds.includes(updated.id))) {
      deps.broadcast({ kind: "group", group: deps.publicGroupState(group) });
    }
    deps.broadcast({ kind: "sections", sections: deps.store.sections });
    audienceMoved();
  }
  return updated;
}

export function createBotAccessRoutes(deps: BotAccessRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const one = method === "PUT" || method === "PATCH" ? ONE_BOT.exec(path) : null;
    if (!one) return PASS;
    const { team, people, store } = deps;
    if (!team || !people) return json(res, 400, { error: "Only a team's bots are shared." });
    const bot = store.bot(one[1]!);
    if (!bot) return json(res, 404, userError("serverError.bot.missing"));
    if (deps.levelOf(auth, bot.id) !== "edit") return json(res, 403, refusalFor(bot.name, "edit"));
    const body = await readBody(req);
    const current = store.bot(bot.id);
    if (!current) return json(res, 404, userError("serverError.bot.missing"));
    const change = method === "PATCH" ? parseBotAccessChange(body) : null;
    if (change?.ok === false) return json(res, 400, { error: change.error });
    const parsed = parseBotAccess(change ? changedAccess(accessOf(current), change.change) : body);
    if (!parsed.ok) return json(res, 400, { error: parsed.error });
    const settled = settledAccess(current, parsed.access, (email) => people.has(email));
    if (!settled.ok) return json(res, 400, { error: settled.error });
    const before = accessOf(current);
    const refused = levelRank(settled.access.everyone) > levelRank(before.everyone) ? deps.openRefusal?.(auth) : null;
    if (refused) return json(res, 403, refused);
    const updated = writeAccess(deps, current, settled.access);
    if (updated && !sameAccess(before, settled.access)) {
      deps.record?.(auth, { category: "visibility", action: "access.update", target: { kind: "bot", id: updated.id, name: updated.name }, before: { access: before }, after: { access: settled.access } });
      deps.accessChanged?.();
      deps.shared?.(auth, updated, before, settled.access);
    }
    return updated ? json(res, 200, { bot: deps.wireBot(updated) }) : json(res, 404, userError("serverError.bot.missing"));
  };
}
