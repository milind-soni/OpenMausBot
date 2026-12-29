// MausBot's browser link, as this place lends the person's Chrome to its bots: where it may, whose Chrome a link is, which
// link a turn uses, and what a download in a bot's tab does. Security: a link is checked when it opens and again on each
// use and each sweep, so turning shared computers off, or the lending rule failing, drops it; a turn uses a Chrome only
// under the rule every lent computer has (cloud-lending.ts judgeCloudTurn).
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";

import { REFUSAL_TEXT } from "../../shared/browser-link.ts";
import { ExtensionEngine } from "../browser/extension/engine.ts";
import { ExtensionLinks, type LinkIdentity, type LiveLink } from "../browser/extension/links.ts";
import type { OwnPages } from "../browser/extension/own-pages.ts";
import { NOT_CONNECTED, pickChrome, WHICH_CHROME } from "../browser/extension/select.ts";
import { lentChromeGuidance } from "../browser/lent-chrome.ts";
import { chromeLinkAllowed, chromeLinkLends, linkLendingRefusal, type ChromeLinkFacts, type CloudLendingRefusal, type CloudLendingTurn, type LinkPlace } from "../cloud-lending.ts";
import type { FillLoginDeps, FillLoginInput, FillLoginOutcome } from "../login-fill.ts";
import { lendingPerson, lendingPersonKey, OWN_SERVER_LENDER, personKey, type OwnServer } from "../person-key.ts";
import { createExtensionLinkRoutes } from "../routes/extension-link.ts";
import type { Upgrades } from "../routes/upgrades.ts";
import type { SessionRecord, SessionRegistry } from "../sessions.ts";
import type { Routine } from "../routines.ts";
import type { BotRecord, Message } from "../store.ts";

type Turn = { botId: string; threadId: string; generation: string };
type Card = Parameters<CloudLendingTurn["cardAnswerer"]>[0];
type Refusal = CloudLendingRefusal | "memory-changed" | "memory-changed-here" | "not-here";
type ChromeFill = (input: FillLoginInput, fill: Pick<FillLoginDeps, "remember" | "emailCode" | "turnActive">) => Promise<FillLoginOutcome>;

export interface ChromeLinkHostDeps {
  /** What kind of place this is. `cloudHome`: a Cloud's; `cloudHomeLender`: its owner's lender key there. */
  place: { team: boolean; hosted: boolean; desktop: boolean; personalCloud: boolean; cloudHome: boolean; cloudHomeLender: string };
  placeVersion: string;
  environmentId: string;
  extensionOrigins(): ReadonlySet<string>;
  ownServer(): OwnServer;
  sharedComputers(): boolean;
  sessions: Pick<SessionRegistry, "isLive" | "record" | "list" | "issueTicket" | "onSessionRevoked">;
  store: { messagesFor(threadId: string): readonly Message[]; bot(id: string): BotRecord | undefined };
  routines(): readonly Routine[];
  /** Whether the person wrote this routine (false for one nobody can prove). */
  routineAuthored(routine: Routine): boolean;
  /** The lending rule's facts of a turn on a Cloud home, which this reads for a Chrome link's person. */
  cloudLendingTurn(turn: Turn): CloudLendingTurn;
  cloudLendingRefusal(turn: Turn): CloudLendingRefusal | "memory-changed" | "memory-changed-here" | null;
  cloudLendingRefusalForBot(turn: Turn): string | null;
  cloudCardAnswerer(card: Card): string | undefined;
  /** A line the desktop's own window sent in this thread. */
  ownWindowLine(threadId: string, line: Message): boolean;
  /** The session the person sent this turn from, if any. */
  typingSession(turn: { threadId: string; generation: string }): string | undefined;
  /** On a Cloud home: the computer that session lends from, if any. */
  typingComputer(session: string): string | null;
  /** This server's own pages, which its bots never use in the person's Chrome. */
  ownPages?: OwnPages;
  /** A bot's turn stopped by a download in a tab of the person's Chrome: stop it and tell the person. */
  downloadStopped(bot: BotRecord, threadId: string): void;
  changed(): void;
}

/** A session that is This computer's owner: MausBot's own session from the desktop card (the person typed its code there),
 * with full access and no address, guest audience or team role. */
function desktopOwnerSession(session: Pick<SessionRecord, "installation" | "scopes" | "email" | "owner" | "teamRole" | "audience" | "token">): boolean {
  return Boolean(session.installation) && session.scopes.includes("admin") && !session.email && !session.owner && !session.teamRole && !session.audience && !session.token;
}

export function createChromeLinkHost(deps: ChromeLinkHostDeps) {
  const { place } = deps;
  const linkPlace = (): LinkPlace => (place.team ? "team" : place.hosted ? "hosted" : "lends");
  const facts = (): ChromeLinkFacts => ({ place: linkPlace(), desktop: place.desktop, personalCloud: place.personalCloud, oneOwner: deps.ownServer() !== null, sharedComputers: deps.sharedComputers() });
  const placeLendsChrome = (): boolean => chromeLinkLends(facts());
  /** On This computer its owner's MausBot counts as its one person whoever else may sign in. */
  const desktopOwner = (session: Parameters<typeof desktopOwnerSession>[0]): boolean => place.desktop && desktopOwnerSession(session);

  /** Whose Chrome a MausBot session links: the Cloud's owner, the one owner's devices (This computer's owner) as one lender,
   * or that session's person. */
  function chromeLinkPerson(session: SessionRecord): string {
    if (place.personalCloud) return place.cloudHomeLender;
    return desktopOwner(session) ? OWN_SERVER_LENDER : lendingPersonKey(session, deps.ownServer());
  }
  function mayLinkChrome(session: SessionRecord): boolean {
    return chromeLinkAllowed(facts(), { admin: session.scopes.includes("admin"), ownLender: chromeLinkPerson(session) === OWN_SERVER_LENDER });
  }
  /** The link's session is live, and its person may still link here now. */
  function linkHolds(sessionId: string): boolean {
    const session = deps.sessions.isLive(sessionId) ? deps.sessions.record(sessionId) : null;
    return session !== null && placeLendsChrome() && mayLinkChrome(session);
  }

  function reportFromOthers(line: Message): boolean {
    if (line.webhookPost) return true;
    const routineId = line.automation?.routineId ?? (line.kind === "routine.run" ? line.routineRun?.routineId : undefined);
    if (!routineId) return false;
    const routine = deps.routines().find((candidate) => candidate.id === routineId);
    return !routine || !deps.routineAuthored(routine);
  }
  /** Who a person key is as lenders are keyed: This computer's owner's MausBot sessions count as its one person too. */
  function lender(key: string | undefined, own: OwnServer): string | undefined {
    if (!key) return undefined;
    if (place.desktop && deps.sessions.list().some((session) => desktopOwnerSession({ ...session, token: session.token }) && personKey(session) === key)) return OWN_SERVER_LENDER;
    return lendingPerson(key, own, () => deps.sessions.list()) ?? undefined;
  }
  /** A turn as the lending rule reads it off a Cloud home, with `person` (a Chrome link's) as the one whose words count: a line
   * the desktop's own window sent is its one owner's, and each sender, starter and card answerer is keyed as lenders are. */
  function chromeLendingTurn(turn: Turn, person: string): CloudLendingTurn {
    const base = deps.cloudLendingTurn(turn), own = deps.ownServer();
    const windowPerson = place.desktop || own ? OWN_SERVER_LENDER : "";
    const lines = deps.store.messagesFor(turn.threadId);
    const thread = lines.map((line) => (line.role === "user" && !line.peerAsk && !line.sender?.id && deps.ownWindowLine(turn.threadId, line)
      ? { ...line, sender: { ...line.sender, id: windowPerson } } : line));
    return {
      ...base, thread,
      reportsFromOthers: lines.some(reportFromOthers),
      ownerPerson: (key) => key !== undefined && key !== "" && (key === person || lender(key, own) === person),
      cardAnswerer: (card) => (card.answeredBy?.kind === "loopback" && place.desktop && !card.answeredBy.person ? OWN_SERVER_LENDER : deps.cloudCardAnswerer(card)),
      routineRun: person === OWN_SERVER_LENDER ? base.routineRun : () => null,
    };
  }
  /** Why this turn may not use `person`'s Chrome through MausBot, or null when it may: the rule every lent computer has. */
  function chromeLinkRefusal(turn: Turn, person: string): Refusal | null {
    if (!placeLendsChrome()) return "not-here";
    if (place.cloudHome) return person === place.cloudHomeLender ? deps.cloudLendingRefusal(turn) : "not-owner";
    return linkLendingRefusal(linkPlace(), chromeLendingTurn(turn, person));
  }
  /** The Chrome this turn uses: of the links that still hold and whose person it may act for, the one on the computer that
   * sent the turn, then the one whose MausBot sent it, then the only one; or the sentence the bot hears instead. */
  function chooseChrome(turn: Turn): { link: LiveLink } | { refusal: string } {
    if (!placeLendsChrome()) return { refusal: REFUSAL_TEXT["link-not-here"] };
    const live = links.links().filter((link) => linkHolds(link.sessionId));
    if (!live.length) return { refusal: NOT_CONNECTED };
    const verdicts = new Map<string, Refusal | null>();
    const verdict = (person: string) => { if (!verdicts.has(person)) verdicts.set(person, chromeLinkRefusal(turn, person)); return verdicts.get(person)!; };
    const allowed = live.filter((link) => verdict(link.person) === null);
    if (!allowed.length) {
      const refused = [...verdicts.values()].find((why) => why !== null) ?? "unproven";
      if (refused === "not-here") return { refusal: REFUSAL_TEXT["link-not-here"] };
      return { refusal: (place.cloudHome ? deps.cloudLendingRefusalForBot(turn) : null) ?? lentChromeGuidance(refused, null) };
    }
    const typing = deps.typingSession(turn) ?? null;
    const computerId = place.cloudHome && typing ? deps.typingComputer(typing) : null;
    const pick = pickChrome(allowed, { computerId, session: typing });
    return "link" in pick ? { link: pick.link } : "ambiguous" in pick ? { refusal: WHICH_CHROME } : { refusal: NOT_CONNECTED };
  }
  /** A page in a tab a bot held started a download MausBot couldn't stop: the conversation that last used that tab stops,
   * and the person is told. */
  function downloadStarted(event: { botId: string | null; threadId: string | null }): void {
    const bot = event.botId ? deps.store.bot(event.botId) : undefined;
    if (bot && event.threadId) deps.downloadStopped(bot, event.threadId);
  }

  const links = new ExtensionLinks({
    placeVersion: deps.placeVersion, environmentId: deps.environmentId, local: place.desktop, live: (sessionId) => deps.sessions.isLive(sessionId), mayStay: linkHolds, ownPages: deps.ownPages,
    onDownload: downloadStarted, changed: deps.changed,
  });
  /** Security: fill_login sends saved secrets in clear to the linked Chrome, which its person fully controls, so only a person
   * who may already view this place's saved logins may receive them. */
  const engine = new ExtensionEngine({
    choose: chooseChrome,
    mayReceiveLogins: (link) => link.person === OWN_SERVER_LENDER || (place.personalCloud && link.person === place.cloudHomeLender) || deps.sessions.record(link.sessionId)?.scopes.includes("admin") === true,
  });

  return {
    links, engine, placeLendsChrome, mayLinkChrome, chromeLinkPerson,
    /** What the browser host needs: the engine, whether this place lends Chrome through MausBot, and whether a turn came
     * from MausBot's side panel over a linked Chrome. */
    browserHost(available: () => boolean) {
      return {
        engine, available, connected: () => links.links().length > 0,
        fromChrome: (turn: { threadId: string; generation: string }) => { const typing = deps.typingSession(turn); return Boolean(typing) && links.links().some((link) => link.sessionId === typing); },
      };
    },
    /** fill_login in the person's Chrome for a turn whose browser is MausBot's: the fill, and the browser session it holds. */
    fillIn(turn: Turn, session: string): { session: string; fill: ChromeFill } {
      return { session, fill: (input, fill) => engine.fillLogin(turn, input, fill) };
    },
    /** The link route; a revoked session's link hears why and closes. */
    routes(upgrades: Upgrades) {
      deps.sessions.onSessionRevoked((sessionId, reason) => links.sessionEnded(sessionId, reason));
      return createExtensionLinkRoutes({
        placeAllows: placeLendsChrome, extensionOrigins: deps.extensionOrigins, mayLink: mayLinkChrome, person: chromeLinkPerson, sessions: deps.sessions,
        accept: (upgrade: { req: IncomingMessage; socket: Socket; head: Buffer }, identity: LinkIdentity) => links.accept(upgrade, identity), upgrades,
      });
    },
  };
}
