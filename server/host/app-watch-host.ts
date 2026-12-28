// What the app-watch engine (server/app-watch/) stands on here: whose chats it follows, which account an email went out
// from, what a bot may read, and which AI answers it.
import { connectorAccessDecision } from "../../shared/connector-scopes.ts";
import { appWatchOn } from "../../shared/app-watch.ts";
import type { EmailDraftCardData } from "../../shared/email-draft.ts";
import type { ConnectorCall } from "../../shared/outbound.ts";
import type { AppWatchDeps } from "../app-watch/context.ts";
import { watchedApp } from "../app-watch/apps/index.ts";
import { createAppWatch } from "../app-watch/engine.ts";
import { sentDraft, sentMailFrom } from "../app-watch/sent-mail.ts";
import { errorName } from "../app-watch/state.ts";
import type { SentMail } from "../app-watch/types.ts";
import { ownersChat } from "../bot-suggestions/material.ts";
import type { AppConfig } from "../config.ts";
import { createConnectedReads, type ConnectedReadDeps } from "../connected-reads.ts";
import { evaluateConnectorTools } from "../connector-verdict.ts";
import { draftShown } from "../email-draft-card.ts";
import { buildNotification } from "../notify.ts";
import type { BotRecord, Store } from "../store.ts";
import { loadMemory } from "../workspace.ts";
import { ownerJudge, ownersOwnChat, type SuggestionsHostDeps } from "./suggestions-host.ts";

type Connected = { services: Record<string, { accounts?: readonly { id: string; alias?: string; status: string }[] }>; complete: boolean };

export interface AppWatchHostDeps extends SuggestionsHostDeps {
  store: Store;
  features(): AppConfig["features"];
  /** The bots that are neither paused nor held. */
  workingBots(): readonly BotRecord[];
  /** The owner's Rules. */
  appAllowed(app: string): boolean;
  /** The connected accounts; `complete`: none are missing from the answer. */
  connected(): Promise<Connected>;
  /** The connected-apps service as this place reaches it, also with a Composio key of the person's own. */
  relay: ConnectedReadDeps["relay"];
  watchesChanged(): void;
}

/** What only the proactive part knows. */
export interface AppWatchPlace extends Pick<AppWatchDeps, "dataDir" | "timeZone" | "language"> {
  /** The place moves, has moved, or is being backed up. */
  stopped(): boolean;
  /** A run that may only read and draft works in this chat. */
  confines(threadId: string): boolean;
  schedule?: (ms: number, run: () => void) => void;
}

export function createAppWatchHost(deps: AppWatchHostDeps, place: AppWatchPlace) {
  const { store } = deps;
  const isOwner = ownerJudge(deps), ownChat = ownersOwnChat(deps);
  const on = () => appWatchOn(deps.features());
  /** As last read. Not `complete`: an account that is not in it may be connected all the same. */
  let connected: Connected = { services: {}, complete: false };
  /** An email's account could not be told from `connected`. */
  let unknown = false;
  let looking = 0;
  /** What the service was last told to listen to. */
  let told = "[]";

  /** Its bot lives in another place now, or is on its way there. */
  const moved = (botId: string) => Boolean((store.bot(botId) as { movedTo?: unknown } | null)?.movedTo);

  /** Security invariant: a bot's Access and the owner's Rules hold for what is read for it, with nobody there to ask. */
  function mayUse(botId: string, app: string, account: string): boolean {
    const bot = store.bot(botId), tools = watchedApp(app)?.tools(app);
    return Boolean(bot && tools) && bot!.composio !== false && deps.appAllowed(app)
      && connectorAccessDecision(bot!.connectorScopes, tools!.map((slug) => ({ slug, account })), [app]).ok && evaluateConnectorTools([...tools!], bot!.connectorTools, [app]).allowed;
  }

  async function lookUp(): Promise<void> {
    looking += 1;
    try {
      connected = await deps.connected();
    } catch (error) {
      connected = { ...connected, complete: false };
      console.warn(`app watch: the connected accounts could not be read: ${errorName(error)}`);
    } finally {
      looking -= 1;
    }
  }

  const engine = createAppWatch({
    store, dataDir: place.dataDir, on, timeZone: place.timeZone, language: place.language, mayUse,
    paused: (botId) => place.stopped() || moved(botId) || !deps.workingBots().some((bot) => bot.id === botId),
    mayFollow: (botId, threadId) => !place.confines(threadId) && ownChat(botId, threadId),
    accountId(_botId, app, named) {
      const accounts = connected.services[app]?.accounts ?? [], name = named?.trim().toLowerCase();
      // Composio refuses a call that names no account when the app has several, so one that ran used the only one.
      const active = accounts.filter((one) => /^active$/i.test(one.status));
      const found = name ? accounts.find((one) => one.id.toLowerCase() === name) ?? accounts.find((one) => one.alias?.trim().toLowerCase() === name) : active.length === 1 ? active[0] : undefined;
      if (connected.complete || (name && found)) return found?.id ?? null;
      unknown = true;
      throw new Error("the connected accounts are not known now");
    },
    reads: (botId, app, account) => createConnectedReads({
      relay: async (payload, session, signal) => {
        if (!mayUse(botId, app, account)) throw new Error("this bot may not read this account any more");
        return deps.relay(payload, session, signal);
      },
    }).session(botId, { [app]: account }),
    writer: (botId) => deps.sideJobs.text("app-watch", botId),
    chat: (botId, threadId) => ownersChat(store, botId, threadId, isOwner).flatMap(({ lines }) => lines.map(({ by, text }) => ({ who: by === "person" ? "person" : "bot", text }))),
    memory: (botId) => (deps.memoryBots().some((bot) => bot.id === botId) ? loadMemory(botId)?.text ?? "" : ""),
    notify: (bot, threadId, title, urgent) => deps.notify(buildNotification("watch", bot, threadId, title, { urgent, avatarUrl: bot.avatarUrl })),
    wrote: deps.wrote, watchesChanged: deps.watchesChanged,
    schedule: place.schedule ?? ((ms, run) => { setTimeout(() => { if (!place.stopped()) void run(); }, ms).unref(); }),
  });

  /** Follows these emails once it is known which accounts they went out from. */
  function sent(botId: string, threadId: string, mails: SentMail[]): void {
    if (!mails.length) return;
    const at = Date.now();
    void lookUp().then(() => { engine.sent(botId, threadId, mails, at); });
  }

  const quietly = (work: () => void) => {
    if (!on()) return;
    try { work(); } catch (error) { console.warn(`app watch: a sent email was missed: ${errorName(error)}`); }
  };

  const host = {
    ...engine,
    wanted: () => engine.wanted().filter(({ botId, app, accountId }) => !moved(botId) && mayUse(botId, app, accountId)),
    /** A bot's call to a connected app that ran, and its answer. Never throws. */
    relayed: (botId: string, threadId: string, calls: readonly ConnectorCall[], bytes: Uint8Array, id: unknown) =>
      quietly(() => sent(botId, threadId, sentMailFrom(calls, bytes, id, (draftId) => draftShown(store, threadId, draftId, botId)))),
    /** The person pressed Send on a draft card, and Gmail sent it. Never throws. */
    draftSent: (botId: string, threadId: string, card: EmailDraftCardData, data: unknown) => quietly(() => sent(botId, threadId, [sentDraft(card, data)])),
    async tick(): Promise<void> {
      if (place.stopped()) return;
      // Whatever changed it: the setting, a bot's Access, a move, or time.
      const now = JSON.stringify(host.wanted());
      if (now !== told) deps.watchesChanged();
      told = now;
      if (unknown) await lookUp();
      unknown = false;
      await engine.tick();
    },
    working: () => on() && (looking > 0 || engine.working()),
  };
  return host;
}

export type AppWatchHost = ReturnType<typeof createAppWatchHost>;
