import { ownerEmail } from "../../shared/bot-owner.ts";
import * as boat from "../boat.ts";
import type { BoatRecovery } from "../boat-recovery.ts";
import { wakeMissOf } from "../boat-wake.ts";
import type { AppConfig } from "../config.ts";
import type { BotRecord, Store } from "../store.ts";
import type { RemoteComputerProvider } from "./config.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface CloudComputerAsideRouteDeps {
  store: Pick<Store, "bot">;
  cfg: AppConfig;
  managedBoatOwners(): boat.ManagedBoatOwner[];
  boatRecovery: Pick<BoatRecovery, "takeBack" | "opened" | "openedAwake">;
  computerProviderConfigTransitions: Pick<Set<RemoteComputerProvider>, "has">;
  providerTransitionMessage(provider: RemoteComputerProvider): string;
  botHasActiveTurn(botId: string): boolean;
  cloudComputerOwner(bot: BotRecord): string;
  claimBotComputerLifecycle(botId: string, allowPreview?: boolean): () => void;
  claimBoatInventoryRequest(boxId: string): () => void;
  claimManagedBoatMutation(instance: boat.ManagedBoatInventoryInstance): () => void;
  /** A cloud computer was just woken, created or opened: its idle window starts again. */
  cloudComputerUsed(owner: string): void;
}

const NOT_ASIDE = "Only a cloud desktop set aside from a bot that still exists can be opened or taken back here.";
const MEMBERS_OWN = "Only the member whose own MausBot this is can open or take back its set-aside desktop.";

/** POST /api/computers/boxes/:id/open and /take-back, for a computer set aside from a bot that still exists (Settings →
 * Desktops & browser → Desktops). Open wakes it and gives its desktop's link: the relay checks a set-aside computer's wake
 * against the plan's computers at once first, and its refusal is said as it is. Take back makes it the bot's computer again,
 * setting the bot's computer until then aside in its place (boat-recovery.ts takeBack). Admin-only like every computer route. */
export function createCloudComputerAsideRoutes(deps: CloudComputerAsideRouteDeps): RouteHandler {
  /** Its desktop's link and the date it is kept until; null when it did not wake in time. */
  async function openAside(botId: string, boxId: string) {
    // Recorded before the wake: kept at least seven days from now, never deleted within a day (the sweep never races the
    // wake), and put back to sleep in an hour, also when the wake outlasts this request.
    const until = deps.boatRecovery.opened(botId, boxId), asked = Date.now();
    try {
      const opened = await boat.openBoatDesktop(deps.cfg, boxId);
      return opened && { ...opened, ...(until === null ? {} : { asideUntil: until }) };
    } finally {
      const missed = wakeMissOf(boxId, asked);
      if (!missed || missed.accepted) deps.boatRecovery.openedAwake(boxId);
    }
  }

  return async ({ req, res, path, method, auth, json, readBody }) => {
    const m = path.match(/^\/api\/computers\/boxes\/([\w-]+)\/(open|take-back)$/);
    if (!m || method !== "POST") return PASS;
    const boxId = m[1]!, action = m[2]!;
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      return json(res, 415, { error: "content-type must be application/json" });
    }
    const body = await readBody(req);
    if (deps.computerProviderConfigTransitions.has("box")) return json(res, 409, { error: deps.providerTransitionMessage("box") });
    const release = deps.claimBoatInventoryRequest(boxId);
    try {
      const inventory = await boat.listManagedBoats(deps.cfg, deps.managedBoatOwners());
      if (!inventory.available) throw boat.inventoryFailure(inventory);
      const instance = inventory.instances.find((candidate) => candidate.boxId === boxId);
      if (!instance) return json(res, 404, { error: "that OpenMaus-managed cloud computer no longer exists" });
      if (!instance.asideFor) return json(res, 409, { error: NOT_ASIDE });
      const bot = deps.store.bot(instance.asideFor.botId);
      if (!bot) return json(res, 404, { error: "no such bot" });
      // A Team Cloud member's own MausBot's files are theirs: an admin who is not that member neither opens nor takes it back.
      const member = bot.defaultBot?.person?.trim();
      if (member && !(auth.kind === "session" && auth.session.email && ownerEmail(auth.session.email) === ownerEmail(member))) {
        return json(res, 403, { error: MEMBERS_OWN });
      }
      // A deletion of it that was tried and not confirmed: neither opened nor made the bot's (its existing 409).
      boat.assertBoatNotDeleting(boxId);
      if (action === "open") {
        const releaseBox = deps.claimManagedBoatMutation(instance);
        try {
          const opened = await openAside(bot.id, boxId);
          if (!opened) return json(res, 409, { error: "the cloud computer did not wake in time — try again" });
          return json(res, 200, opened);
        } catch (error) {
          // The relay's refusal (the plan's computers at once, say), in its own words.
          const refused = error as Error & { boatStatus?: number; boatCode?: string };
          if (typeof refused.boatStatus !== "number") throw error;
          return json(res, refused.boatStatus >= 400 && refused.boatStatus < 600 ? refused.boatStatus : 502, { error: refused.message, ...(refused.boatCode ? { code: refused.boatCode } : {}) });
        } finally {
          releaseBox();
        }
      }
      if (typeof body?.confirmName !== "string" || body.confirmName !== instance.name) {
        return json(res, 409, { error: "cloud computer confirmation no longer matches — refresh and try again" });
      }
      if (bot.cloudBackend === "vps") return json(res, 409, { error: "This bot uses a VPS, not a cloud computer." });
      if (deps.cloudComputerOwner(bot) !== bot.id) return json(res, 409, { error: "Manage this shared computer from the Team map" });
      // As Sleep and Delete refuse for the bot's computer: a turn, a routine run or a person's control.
      if (deps.botHasActiveTurn(bot.id) || deps.managedBoatOwners().some((owner) => owner.botId === bot.id && owner.inUse)) {
        return json(res, 409, { error: "this cloud computer is in use — stop its bot's work first" });
      }
      const releaseBot = deps.claimBotComputerLifecycle(bot.id);
      try {
        return json(res, 200, await deps.boatRecovery.takeBack(bot.id, boxId));
      } finally {
        releaseBot();
        // The one taken back may be awake (the person opened it): its idle window starts.
        deps.cloudComputerUsed(bot.id);
      }
    } finally {
      release();
    }
  };
}
