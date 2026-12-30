// What the app-watch engine (server/app-watch/) stands on here: whose chats it follows, which account an email went out
// from, what a bot may read, and which AI answers it.
import { connectorAccessDecision } from "../../shared/connector-scopes.ts";
import { appWatchOn } from "../../shared/app-watch.ts";
import type { EmailDraftCardData } from "../../shared/email-draft.ts";
import type { ConnectorCall } from "../../shared/outbound.ts";
import { ROUTINE_PUSH_LINE_MAX } from "../../shared/routines.ts";
import type { TurnKind } from "../agents-turn.ts";
import type { AppWatchDeps } from "../app-watch/context.ts";
import { watchedApp } from "../app-watch/apps/index.ts";
import { createAppWatch } from "../app-watch/engine.ts";
import { createSendFrom, type Services } from "../app-watch/send-from.ts";
import { sentDraft, sentMailFrom } from "../app-watch/sent-mail.ts";
import { errorName } from "../app-watch/state.ts";
import type { SentMail } from "../app-watch/types.ts";
import { isOthersLine, isOwnersLine, ownersChat } from "../bot-suggestions/material.ts";
import type { AppConfig } from "../config.ts";
import { createConnectedReads } from "../connected-reads.ts";
import { evaluateConnectorTools } from "../connector-verdict.ts";
import { draftShown, openSession, type DraftConnection, type EmailDraftPresses } from "../email-draft-card.ts";
import { buildNotification } from "../notify.ts";
import type { BotRecord, Store } from "../store.ts";
import { loadMemory } from "../workspace.ts";
import { clip } from "./text-clip.ts";
import { ownerJudge, ownersOwnChat, type SuggestionsHostDeps } from "./suggestions-host.ts";

const MINUTE = 60_000;

type Connected = { services: Services; complete: boolean };
/** Who asked for a turn. */
type TurnRequest = { kind?: TurnKind; personLine?: true; messageId?: string; stopped?: boolean };
const active = (one: { status: string }) => /^active$/i.test(one.status);

export interface AppWatchHostDeps extends SuggestionsHostDeps {
  store: Store;
  features(): AppConfig["features"];
  /** The bots that are neither paused nor held. */
  workingBots(): readonly BotRecord[];
  /** The owner's Rules. */
  appAllowed(app: string): boolean;
  /** The connected accounts; `complete`: none are missing from the answer. */
  connected(): Promise<Connected>;
  /** The accounts as last read, without a read; undefined: not known. */
  held(): Services | undefined;
  /** The connected-apps service as this place reaches it, also with a Composio key of the person's own. */
  relay: Extract<DraftConnection, { ok: true }>["relay"];
  /** Runs a press on a draft card here. */
  pressDraft: EmailDraftPresses;
  watchesChanged(): void;
  /** Saves the setting as on, as a change of the person's own. */
  turnedOn(): void;
}

/** What only the proactive part knows. */
export interface AppWatchPlace extends Pick<AppWatchDeps, "dataDir" | "timeZone" | "language"> {
  /** The place moves, has moved, or is being backed up. */
  stopped(): boolean;
  /** A run that may only read and draft works in this chat. */
  confines(threadId: string): boolean;
  mainThread(botId: string): string | undefined;
  toldElsewhere: AppWatchDeps["toldElsewhere"];
  /** How many connections were started, removed or seen to change here. */
  connectionChanges?(): number;
  schedule?: (ms: number, run: () => void) => void;
}

export function createAppWatchHost(deps: AppWatchHostDeps, place: AppWatchPlace) {
  const { store } = deps;
  const isOwner = ownerJudge(deps), ownChat = ownersOwnChat(deps);
  const on = () => appWatchOn(deps.features());
  /** As last read. Not `complete`: an account that is not in it may be connected all the same. */
  let connected: Connected = { services: {}, complete: false };
  /** The last look failed, so `connected` is from before it. */
  let failed = false;
  /** An email's account could not be told from `connected`. */
  let unknown = false;
  let looking = 0;
  /** While accounts stay unknown they are asked for again ever later. */
  let lookedAt = 0, pause = 0;
  /** Bots another home works for now, whose watching here is off though that is not saved yet.
   *  shortcut: only until this server stops; a file that still cannot be written then needs the person anyway. */
  const halted = new Set<string>();
  /** What the service was last told to listen to. */
  let told = "[]";
  /** The connection changes at the last look for accounts that were connected again. */
  let changes = 0;

  /** With the bots unreadable, every watch and follow would look like one of a bot that is gone. */
  const stopped = () => place.stopped() || store.botsUnreadable;

  /** Its bot lives in another place now, or is on its way there or here. */
  const movedTo = (botId: string) => (store.bot(botId) as { movedTo?: { back?: true } } | null)?.movedTo;
  const moved = (botId: string) => Boolean(movedTo(botId));

  /** Security invariant: a bot's Access and the owner's Rules hold for what is read for it, with nobody there to ask, and
   *  for what the person sends from its message with `tool`. */
  function mayUse(botId: string, app: string, account: string, tool?: string): boolean {
    const reads = watchedApp(app)?.tools(app);
    return reads !== undefined && mayCall(botId, app, account, [...reads, ...(tool ? [tool] : [])]);
  }
  function mayCall(botId: string, app: string, account: string, tools: string[]): boolean {
    const bot = store.bot(botId);
    if (!bot || bot.composio === false || !deps.appAllowed(app)) return false;
    return connectorAccessDecision(bot.connectorScopes, tools.map((slug) => ({ slug, account })), [app]).ok && evaluateConnectorTools(tools, bot.connectorTools, [app]).allowed;
  }

  async function lookUp(): Promise<void> {
    looking += 1;
    try {
      connected = await deps.connected();
      failed = false;
    } catch (error) {
      connected = { ...connected, complete: false };
      failed = true;
      console.warn(`app watch: the connected accounts could not be read: ${errorName(error)}`);
    } finally {
      looking -= 1;
      lookedAt = Date.now();
    }
  }

  const engine = createAppWatch({
    store, dataDir: place.dataDir, on, timeZone: place.timeZone, language: place.language, mayUse, appAllowed: deps.appAllowed,
    turnOn() { if (deps.features()?.appWatch === undefined) deps.turnedOn(); },
    paused: (botId) => stopped() || halted.has(botId) || moved(botId) || !deps.workingBots().some((bot) => bot.id === botId),
    mayFollow: (botId, threadId) => !place.confines(threadId) && ownChat(botId, threadId),
    accountId(_botId, app, named) {
      // The answer is on its way, and the one before it may be out of date.
      if (looking) return undefined;
      const accounts = connected.services[app]?.accounts ?? [], name = named?.trim().toLowerCase();
      // Composio refuses a call that names no account when the app has several, so one that ran used the only one.
      const working = accounts.filter(active);
      if (!name && !failed && working.length > 1) return null;
      const found = !name && failed ? undefined : name ? accounts.find((one) => one.id.toLowerCase() === name) ?? accounts.find((one) => one.alias?.trim().toLowerCase() === name) : working[0];
      if (found || connected.complete) return found?.id ?? null;
      unknown = true;
      return undefined;
    },
    async connected(app) {
      const { services, complete } = await deps.connected(), service = services[app];
      return { accounts: (service?.accounts ?? []).filter(active).map(({ id, alias }) => ({ id, name: alias })), whole: complete && (!service || service.accounts !== undefined) };
    },
    mainThread: (bot) => place.mainThread(bot.id), toldElsewhere: place.toldElsewhere,
    reads: (botId, app, account) => createConnectedReads({
      relay: async (payload, session, signal) => {
        const tools = (payload as { params?: { arguments?: { tools?: { tool_slug: string }[] } } }).params?.arguments?.tools ?? [];
        if (![undefined, ...tools.map((one) => one.tool_slug)].every((tool) => mayUse(botId, app, account, tool))) throw new Error("this bot may not read this account any more");
        return deps.relay(payload, session, signal);
      },
    }).session(botId, { [app]: account }),
    send: async (_botId, _app, account, call, dispatch) => (await openSession({ ok: true, relay: deps.relay }))({ ...call, account }, dispatch),
    writer: (botId) => deps.sideJobs.text("app-watch", botId),
    chat: (botId, threadId) => ownersChat(store, botId, threadId, isOwner).flatMap(({ lines }) => lines.map(({ by, text }) => ({ who: by === "person" ? "person" : "bot", text }))),
    memory: (botId) => (deps.memoryBots().some((bot) => bot.id === botId) ? loadMemory(botId)?.text ?? "" : ""),
    notify: (bot, threadId, title, urgent) => deps.notify(buildNotification("watch", bot, threadId, title, { urgent, pushLine: clip(title, ROUTINE_PUSH_LINE_MAX), avatarUrl: bot.avatarUrl })),
    wrote: deps.wrote, watchesChanged: deps.watchesChanged,
    schedule: place.schedule ?? ((ms, run) => { setTimeout(() => { if (!stopped()) void run(); }, ms).unref(); }),
  });

  const from = createSendFrom({
    store, held: deps.held, connected: deps.connected, mayUse: mayCall, named: engine.named, knownNames: engine.knownNames, language: place.language,
    ownChat: (botId, threadId) => !place.confines(threadId) && ownChat(botId, threadId) && !store.messagesFor(threadId).some((line) => isOthersLine(line, isOwner)),
    isOwners: (message) => isOwnersLine(message, isOwner),
    // In the owner's own chat, on their choice, so it runs as the owner.
    async move(botId, threadId, draftId, account) {
      const message = store.messagesFor(threadId).find(({ emailDraft }) => emailDraft?.draftId === draftId && emailDraft.botId === botId);
      if (!message) return "It has no card in this chat, so nobody knows whether it answers an email. It stays where it is.";
      const { to, cc, bcc, subject, body } = message.emailDraft!, draft = { to, cc, bcc, subject, body };
      const answer = await deps.pressDraft({ kind: "loopback", scopes: ["admin", "client"] }, { action: "from", threadId, messageId: message.id, account, base: draft, draft });
      return "error" in answer.body ? answer.body.error : null;
    },
  });

  /** Follows these emails once it is known which accounts they went out from. */
  function sent(botId: string, threadId: string, mails: SentMail[]): void {
    if (!mails.length) return;
    const looked = lookUp();
    pause = 0;
    engine.sent(botId, threadId, mails);
    void looked.then(() => { engine.accountsKnown(); });
  }

  const quietly = (work: () => void) => {
    if (!on()) return;
    try { work(); } catch (error) { console.warn(`app watch: a sent email was missed: ${errorName(error)}`); }
  };

  const host = {
    ...engine,
    wanted: () => engine.wanted().filter(({ botId, app, accountId }) => !halted.has(botId) && !moved(botId) && mayUse(botId, app, accountId)),
    /** A turn is over. Only after one the owner's own words began, in a chat nobody else wrote in, may a bot offer to watch. */
    turnDone(threadId: string, request: TurnRequest | undefined): void {
      if (!on() || request?.kind !== "person" || !request.personLine || request.stopped) return;
      const bot = store.botByThread(threadId), lines = store.messagesFor(threadId), line = lines.find((one) => one.id === request.messageId);
      if (bot && line && isOwnersLine(line, isOwner) && !lines.some((one) => isOthersLine(one, isOwner))) engine.turnDone(bot.id, threadId);
    },
    /** What it takes along, as it is here; at a place it comes to, what was brought and waits. */
    moves: (botId: string) => engine.moves(botId, place.stopped() || (moved(botId) && !movedTo(botId)!.back)),
    switchOff(botId: string): void {
      halted.add(botId);
      engine.switchOff(botId);
      halted.delete(botId);
    },
    arrive(botId: string, record?: unknown): boolean {
      const read = engine.arrive(botId, record);
      if (read) halted.delete(botId);
      return read;
    },
    known: () => !store.botsUnreadable,
    /** A bot's call to a connected app that ran, and its answer. Never throws. */
    relayed(botId: string, threadId: string, calls: readonly ConnectorCall[], bytes: Uint8Array, id: unknown): void {
      from.drafted(botId, threadId, calls);
      quietly(() => sent(botId, threadId, sentMailFrom(calls, bytes, id, (draftId) => draftShown(store, threadId, draftId, botId))));
    },
    /** The person pressed Send on a draft card, and Gmail sent it. Never throws. */
    draftSent(botId: string, threadId: string, card: EmailDraftCardData, data: unknown): void {
      if (card.from && !card.from.reply) from.chosen(botId, threadId, card.from);
      quietly(() => sent(botId, threadId, [sentDraft(card, data)]));
    },
    sendRefusal: from.refusal, draftFrom: from.draftFrom, sendAccounts: from.accounts, sendChosen: from.chosen, sendsFrom: from.sendsFrom,
    serverPress: ((bot, threadId, messageId, action, auth) => engine.serverPress(bot, threadId, messageId, action, auth) ?? from.serverPress(bot, threadId, messageId, action, auth)) satisfies typeof engine.serverPress,
    pressRecords: ((bot, action) => engine.pressRecords(bot, action) ?? from.pressRecords(bot, action)) satisfies typeof engine.pressRecords,
    forgetAccount(app: string, accountId?: string): void {
      from.forgetAccount(app, accountId);
      engine.forgetAccount(app, accountId);
    },
    async tick(): Promise<void> {
      if (stopped()) return;
      for (const botId of halted) {
        try { host.switchOff(botId); } catch (error) { console.warn(`app watch: ${botId} is off here, and that is not saved yet: ${errorName(error)}`); }
      }
      const connections = place.connectionChanges?.() ?? 0;
      if (connections !== changes) await engine.goOn();
      changes = connections;
      // Whatever changed it: the setting, a bot's Access, a move, or time.
      const now = JSON.stringify(host.wanted());
      if (now !== told) deps.watchesChanged();
      told = now;
      const looks = unknown && Math.abs(Date.now() - lookedAt) >= pause;
      if (looks) {
        await lookUp();
        unknown = false;
      }
      await engine.tick();
      if (looks) pause = unknown ? Math.min(Math.max(pause * 2, MINUTE), 60 * MINUTE) : 0;
    },
    working: () => engine.working() || (on() && looking > 0),
  };
  return host;
}

export type AppWatchHost = ReturnType<typeof createAppWatchHost>;
