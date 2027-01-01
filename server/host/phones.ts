import { desktopLocation } from "../phones/desktop-location.ts";
// The owner's paired phones as bot tools, wired once by server/index.ts: the registry and the jobs a phone polls, which
// sends came from a phone, whose turn may reach the phones, what a turn mounts and is told, and the /api/phones routes.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { ownWindowLine, settingsSessionLine } from "../own-window-sends.ts";
import { cloudHomeOwnTurnRefusal, cloudHomeLendingRefusal, createCloudRoutineAuthors, type CloudLendingRefusal, type CloudLendingTurn } from "../cloud-lending.ts";
import { lendingPerson, OWN_SERVER_LENDER, personKey, type OwnServer } from "../person-key.ts";
import type { PhoneBot, PhonePlace } from "../phones/access.ts";
import { createPhoneHost } from "../phones/host.ts";
import { PhoneJobs } from "../phones/jobs.ts";
import { NotificationInbox } from "../phones/notifications.ts";
import { adoptExistingRoutines, desktopLendingTurn, desktopPhonesOffered } from "../phones/owner.ts";
import { PhoneRegistry } from "../phones/registry.ts";
import { createPhoneSends } from "../phones/sends.ts";
import type { LoopbackTrust, RequestAuth } from "../request-auth.ts";
import type { Routine } from "../routines.ts";
import { createPhoneRoutes, PHONE_ACCESS_CHANGED, phoneKey } from "../routes/phones.ts";
import type { SessionRegistry } from "../sessions.ts";
import type { BotRecord, Store } from "../store.ts";
import type { PromptPart } from "../system-prompt.ts";

type Turn = { botId: string; threadId: string; generation: string };

/** The owner of a desktop's phones: whoever works at this machine or holds an admin session. */
const DESKTOP_OWNER = "owner";

/** Why a turn is not the owner's own: a server several people share, a service-trust machine, or the lent-computer verdict. */
export type TurnOwnerRefusal = "shared" | "service" | CloudLendingRefusal | "memory-changed" | "memory-changed-here";

export interface PhonesDeps {
  dataDir: string;
  /** A Team Cloud or a hosted workspace: several people share it, so no phone is anyone's. */
  shared: boolean;
  cloudHome: boolean;
  /** The Cloud home owner's key; null off a Cloud home. */
  cloudOwnerKey: string | null;
  loopbackTrust: LoopbackTrust;
  sharedMembership(): boolean;
  /** Single-owner self-hosted server (own-home.ts oneOwner) with no guests, or null on shared/hosted/Cloud servers. */
  ownServer?(): OwnServer;
  store: Pick<Store, "appendMessage" | "bot" | "groupByThread" | "messagesFor">;
  sessions: Pick<SessionRegistry, "list" | "isLive" | "onSessionRevoked">;
  routines(): { listRoutines(): Routine[]; routineHeld?(id: string): Readonly<Routine> | undefined } | null;
  ownerOrAdmin(auth: RequestAuth): boolean;
  cloudOwnerSession(auth: RequestAuth): boolean;
  /** The lent-Mac test on a Cloud home: null when the turn may use the owner's things. */
  cloudLendingRefusal(turn: Turn): CloudLendingRefusal | "memory-changed" | "memory-changed-here" | null;
  cloudLendingTurn(turn: Turn): CloudLendingTurn;
  /** The harness's record says this turn's work came from the user. */
  originIsUser(turn: Turn): boolean;
  /** The thread's latest direct request: the line it answers, a routine's trigger, where its work came from. */
  request(threadId: string): { generation?: string; kind?: string; personLine?: true; messageId?: string; automation?: unknown; origin?: { kind: string } } | undefined;
  /** Nudges the owner's open apps: a job is waiting for a phone. */
  nudge(frame: { kind: "device.job"; phone: string; id: string }): void;
  /** Mints the turn's device capability. */
  mint(botId: string, turn: { threadId: string; generation: string }): string;
  harnessUrl: string;
  active(turn: Turn): boolean;
}

export type Phones = ReturnType<typeof createPhones>;

export function createPhones(deps: PhonesDeps) {
  const { store } = deps;
  const registry = new PhoneRegistry(join(deps.dataDir, "phones.json"));
  const sends = createPhoneSends();
  const jobs = new PhoneJobs((phone, id) => deps.nudge({ kind: "device.job", phone, id }));
  const inbox = new NotificationInbox(join(deps.dataDir, "phone-notifications.json"));
  const pruneInbox = () => { try { inbox.prune(); } catch {} };
  pruneInbox();
  const pruning = setInterval(pruneInbox, 60 * 60_000);
  pruning.unref();
  const unsubscribe = deps.sessions.onSessionRevoked((id) => {
    const key = `session:${id}`;
    try { registry.remove(key); } catch {}
    try { inbox.remove(key); } catch {}
    jobs.drop(key, PHONE_ACCESS_CHANGED);
  });
  const ownerRoutinesFile = join(deps.dataDir, "owner-routines.json");
  const routineRecordsExisted = existsSync(ownerRoutinesFile);
  /** Off a Cloud home: the routines the desktop owner wrote, so their runs and reports keep the owner's phones. */
  const routineAuthors = deps.cloudHome ? null : createCloudRoutineAuthors(ownerRoutinesFile);
  const desktopPhones = () => desktopPhonesOffered({ sharedMembership: deps.sharedMembership(), loopbackTrust: deps.loopbackTrust });
  /** Whose phones this server offers at all, before any turn is looked at. */
  const owner = () => (deps.shared ? null : deps.cloudHome ? deps.cloudOwnerKey : desktopPhones() ? DESKTOP_OWNER : null);

  function ownerOf(auth: RequestAuth): string | null {
    if (deps.shared) return null;
    if (deps.cloudHome) return deps.cloudOwnerSession(auth) ? deps.cloudOwnerKey : null;
    return desktopPhones() && deps.ownerOrAdmin(auth) ? DESKTOP_OWNER : null;
  }

  /** Whose phones a turn may use: on a Cloud home the owner's, when the lent Mac would allow the turn; elsewhere the desktop owner's. */
  function turnOwner(turn: Turn): string | null {
    if (turnOwnerRefusal(turn) !== null) return null;
    return deps.cloudHome ? deps.cloudOwnerKey : DESKTOP_OWNER;
  }

  /** Null when the turn is the owner's own (turnOwner); otherwise why not. */
  function turnOwnerRefusal(turn: Turn): TurnOwnerRefusal | null {
    if (deps.shared) return "shared";
    if (deps.cloudHome) return deps.cloudLendingRefusal(turn);
    if (!desktopPhones()) return deps.sharedMembership() ? "shared" : "service";
    return desktopRefusal(turn, (session) => session.scopes.includes("admin"));
  }

  /** turnOwnerRefusal, naming the case where only devices signed in here for chat and approvals made the conversation
   * someone else's: for the refusal's words only, the turn stays refused. */
  function turnOwnerRefusalWords(turn: Turn): TurnOwnerRefusal | "chat-only-device" | null {
    const why = turnOwnerRefusal(turn);
    if (why === "service") {
      const own = singleOwnerServer();
      if (!own) return why;
      const serviceWhy = cloudHomeLendingRefusal(ownServerTurn(turn, own));
      if (serviceWhy === "someone-else") {
        return cloudHomeLendingRefusal(ownServerTurn(turn, own, true)) === null ? "chat-only-device" : serviceWhy;
      }
      return serviceWhy ?? "service";
    }
    if (why !== "someone-else" || deps.shared || deps.cloudHome) return why;
    return desktopRefusal(turn, (session) => session.scopes.includes("admin") || mayBeOwnersDevice(session)) === null ? "chat-only-device" : why;
  }

  function singleOwnerServer(): OwnServer {
    return !deps.shared && !deps.cloudHome && !deps.sharedMembership() ? (deps.ownServer?.() ?? null) : null;
  }

  /** A chat-only device that may be the owner's own: never a guest's, a team member's or someone's email sign-in, so they
   * are not told to pair again with full access. */
  function mayBeOwnersDevice(session: ReturnType<PhonesDeps["sessions"]["list"]>[number]): boolean {
    return session.audience !== "guest" && session.teamRole === undefined && !session.token && !session.email;
  }

  function desktopRefusal(turn: Turn, counts: (session: ReturnType<PhonesDeps["sessions"]["list"]>[number]) => boolean): TurnOwnerRefusal | null {
    return cloudHomeLendingRefusal(desktopTurn(turn, counts));
  }

  function desktopTurn(turn: Turn, counts: (session: ReturnType<PhonesDeps["sessions"]["list"]>[number]) => boolean) {
    return desktopLendingTurn({ ...deps.cloudLendingTurn(turn), thread: store.messagesFor(turn.threadId) }, {
      adminPersons: () => new Set(deps.sessions.list().filter(counts).map((session) => personKey(session))),
      originIsUser: () => deps.originIsUser(turn),
      ownerWrote: (id) => {
        const manager = deps.routines(), routine = manager?.routineHeld ? manager.routineHeld(id) : manager?.listRoutines().find((candidate) => candidate.id === id);
        return Boolean(routine && routineAuthors?.authored(routine.id, routine));
      },
    });
  }

  function ownServerTurn(turn: Turn, own: NonNullable<OwnServer>, includeChatDevices = false) {
    return desktopLendingTurn({ ...deps.cloudLendingTurn(turn), thread: store.messagesFor(turn.threadId) }, {
      unnamedIsOwner: false,
      adminPersons: () => {
        const live = deps.sessions.list();
        const keys = new Set<string>();
        if (own.admin !== null) keys.add(personKey({ id: "", email: own.admin }));
        for (const session of live) {
          const key = personKey(session);
          if (lendingPerson(key, own, () => live) === OWN_SERVER_LENDER || (includeChatDevices && mayBeOwnersDevice(session))) {
            keys.add(key);
          }
        }
        return keys;
      },
      originIsUser: () => deps.originIsUser(turn),
      ownerWrote: (id) => {
        const manager = deps.routines(), routine = manager?.routineHeld ? manager.routineHeld(id) : manager?.listRoutines().find((candidate) => candidate.id === id);
        return Boolean(routine && routineAuthors?.authored(routine.id, routine));
      },
    });
  }

  function ownerAfterPeer(turn: Turn): boolean {
    const { threadId, generation } = turn;
    const request = deps.request(threadId);
    const why = turnOwnerRefusal(turn);
    const own = why === "service" ? singleOwnerServer() : null;
    if (!request?.personLine || request.kind !== "person" || request.generation !== generation || request.automation !== undefined
      || !deps.originIsUser(turn) || store.groupByThread(threadId) || (why !== "someone-else" && !own)) return false;
    const lines = store.messagesFor(threadId);
    const index = lines.findIndex(line => line.id === request.messageId);
    const line = lines[index];
    if (!line || line.role !== "user" || line.kind !== "text" || line.peerAsk || line.relayed || line.via || line.aside
      || line.automated || line.steered || !line.sendId || !line.text) return false;
    if (line.sender?.id ? !settingsSessionLine(threadId, line.sendId, line.text, line.sender.id)
      : deps.cloudHome || own !== null || !ownWindowLine(threadId, line)) return false;
    if (own && lendingPerson(line.sender?.id ?? null, own, () => deps.sessions.list()) !== OWN_SERVER_LENDER) return false;

    const base = deps.cloudLendingTurn(turn);
    if (base.botOpened || base.request?.messageId !== line.id) return false;
    const judged = deps.cloudHome ? base : own ? ownServerTurn(turn, own) : desktopTurn(turn, session => session.scopes.includes("admin"));
    // Only earlier teammate lines may be omitted. Never drop card answers, outside reports or a new hand-off.
    const peers = new Set(lines.slice(0, index).filter(prior => prior.role === "user" && prior.peerAsk?.botId
      && !prior.sender && !prior.card && !prior.relayed && !prior.via && !prior.automated && !prior.webhookPost).map(prior => prior.id));
    const thread = judged.thread.filter(message => !peers.has(message.id));
    return (own !== null || peers.size > 0) && cloudHomeOwnTurnRefusal({ ...judged, thread }) === null;
  }

  const fromPhone = (auth: RequestAuth): boolean => {
    const key = phoneKey(auth);
    return key !== null && registry.get(key) !== undefined;
  };

  const host = createPhoneHost({
    desktopLocation: deps.shared || deps.cloudHome ? undefined : desktopLocation,
    registry, jobs, inbox, dataDir: deps.dataDir, bot: (id) => store.bot(id), turnOwner, owner,
    inRoom: (threadId) => Boolean(store.groupByThread(threadId)),
    appendMessage: (threadId, message) => { store.appendMessage(threadId, message as Parameters<typeof store.appendMessage>[1]); },
    active: deps.active,
  });

  return {
    canTranscribeMemo(auth: RequestAuth): boolean {
      if (!ownerOf(auth) || !phoneKey(auth)) return false;
      if (auth.kind === "loopback") return !deps.cloudHome;
      return deps.cloudHome && auth.via === "bearer" && !auth.session.installation && deps.sessions.isLive(auth.session.id);
    },
    routineAuthors,
    fromPhone,
    noteSend: (sendId: string) => sends.note(sendId),
    /** A fresh send id, known as the phone's when one of the owner's registered phones made the send. */
    sendIdFor(auth: RequestAuth): string {
      const sendId = randomUUID().replaceAll("-", "");
      if (fromPhone(auth)) sends.note(sendId);
      return sendId;
    },
    turnOwner,
    turnOwnerRefusal,
    turnOwnerRefusalWords,
    ownerAfterPeer,
    /** Where the person is, from where the turn came from: the phone's send, the person at the computer, or nobody. */
    place(threadId: string, personAsked: boolean): PhonePlace {
      const request = deps.request(threadId);
      const line = request?.messageId ? store.messagesFor(threadId).find((message) => message.id === request.messageId) : undefined;
      if (sends.has(line?.sendId)) return "phone";
      return personAsked && !request?.automation && request?.origin?.kind === "user" ? "computer" : "unattended";
    },
    /** Mounted whenever the bot could use the owner's phones; each call is still decided for its own turn. */
    integration(bot: BotRecord, turn: { threadId: string; generation: string }) {
      return host.integration(bot, turnOwner({ botId: bot.id, ...turn }) ?? owner(), () => deps.mint(bot.id, turn), deps.harnessUrl);
    },
    /** A turn's phone parts: what it may use and where the person is, or why the owner's phone is not the turn's to use. */
    promptParts(bot: PhoneBot, input: { mounted: boolean; widgets?: boolean; offered: boolean; turn: Turn; place: PhonePlace }): PromptPart[] {
      const ownerKey = turnOwner(input.turn);
      const parts = input.mounted && ownerKey !== null
        ? host.parts(bot, ownerKey, input.place)
        : [{ id: "device", label: "Phone", text: input.offered ? host.withheld(bot, owner()) : "" }];
      if (input.place === "phone" && input.widgets) {
        parts.push({
          id: "phone-reports", label: "Reports on phones",
          text: " For structured reports in this phone chat, prefer a native show_widget Card. " +
            "For metrics use a Row of Cols, each with Caption then Title. For simple tables use Table with equal-length Table.Row children, " +
            "each containing Table.Cell nodes. Set header:true on the first row with plain Text in each cell. " +
            "Add Chart or Button as needed. Reserve show_html, when available, for custom layouts and interactions.",
        });
      }
      return parts;
    },
    /** The bot settings preview: the owner's phone as a turn at the computer would see it. */
    previewParts(bot: PhoneBot, offered: boolean): PromptPart[] {
      const phoneOwner = owner();
      return offered && host.mounts(bot, phoneOwner) ? host.parts(bot, phoneOwner, "computer") : [];
    },
    handle: host.handle,
    toolListing: host.toolListing,
    routes: createPhoneRoutes({ registry, jobs, inbox, owner: ownerOf, isAdmin: deps.ownerOrAdmin, live: (auth) => auth.kind !== "session" || deps.sessions.isLive(auth.session.id) }),
    /** How many phones run the phone app here. */
    paired: (): number => registry.list(null, () => false).length,
    /** Routines written before records were kept are the owner's on a single-person desktop: record them once. */
    adoptRoutines() {
      if (!routineAuthors) return;
      adoptExistingRoutines({
        recordsExisted: routineRecordsExisted, offered: desktopPhones() || singleOwnerServer() !== null,
        otherPeople: deps.sessions.list().some((session) => !session.scopes.includes("admin")),
        routines: deps.routines()?.listRoutines() ?? [],
        record: (routine) => routineAuthors.record(routine.id, routine), persist: () => routineAuthors.persist(),
      });
    },
    /** Anyone else's edit makes the routine no longer the owner's; the owner's keeps or renews it. */
    routineEdited(auth: RequestAuth, routine: Routine, ownersAgain: boolean) {
      if (!routineAuthors) return;
      if (!deps.ownerOrAdmin(auth)) routineAuthors.forget(routine.id);
      else if (ownersAgain) routineAuthors.record(routine.id, routine);
    },
    /** An unpaired phone takes the notifications it shared with it. */
    forgetShared: (key: string) => { inbox.remove(key); },
    close: () => { clearInterval(pruning); unsubscribe(); jobs.close(); },
  };
}
