import { viewersDefaultBot } from "../../shared/default-bot.ts";
import { deleteAttachment, saveImage } from "../attachments.ts";
import { withoutAttachmentTags } from "../bot-api.ts";
import { sniffRaster } from "../generated-image.ts";
import { atLeast } from "../../shared/bot-access.ts";
import { memberAudience } from "../audience.ts";
import type { AppConfig } from "../config.ts";
import { personKey } from "../person-key.ts";
import type { SessionRecord } from "../sessions.ts";
import { owner, type TelegramViewer } from "../telegram-messages.ts";
import type { TelegramMember, TelegramRoute } from "../telegram-store.ts";
import { telegramVoice } from "../telegram-voice.ts";
import { redactSecretsInText } from "../redact.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "../routes/pass.ts";
import { onSteeredQueueChange, queuedSteeredMessage } from "../steer-queue.ts";
import { createTelegram } from "../telegram.ts";
import { TelegramError } from "../telegram-api.ts";
import { telegramStore } from "../telegram-store.ts";
import { teamSlackLines, teamSlackPhase, teamSlackShared, type TeamSlackHostDeps } from "./team-slack-host.ts";

type LinkedPerson = Pick<TelegramMember, "session" | "person">;

type MessagingDeps = Pick<TeamSlackHostDeps, "store" | "cloudHome" | "dataDir" | "messages" | "visibleFor" | "sender" | "trigger" |
  "actor" | "audienceOf" | "starters" | "send" | "busy" | "handedOn">;

export function createTelegramHost(deps: MessagingDeps & {
  available(): boolean;
  personal(auth: RequestAuth): boolean;
  session(id: string): SessionRecord | null;
  config(): AppConfig;
  cloudOwner: string | null;
  ensureOwnBot(email: string): void;
  shareTelegram(id: string, person: string): void;
  claim(): () => void;
}) {
  const { store } = deps;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const team = Boolean(deps.cloudHome?.team);
  function viewer(auth: RequestAuth): TelegramViewer | undefined {
    if (!team) return deps.personal(auth) ? owner : undefined;
    if (auth.kind !== "session") return;
    const session = auth.session;
    if (session.membershipAuthority !== "team" || !session.email || !session.teamRole || session.moveIn || session.token) return;
    const manager = session.scopes.includes("admin") && (session.teamRole === "admin" || session.teamRole === "owner");
    return { person: personKey(session), session: session.id, manager };
  }
  function access(member: LinkedPerson): RequestAuth | undefined {
    if (!team || !member.session) return;
    const session = deps.session(member.session);
    if (!session) return;
    const auth: RequestAuth = { kind: "session", session, via: session.cookieOnly ? "cookie" : "bearer", scopes: session.scopes };
    return viewer(auth)?.person === member.person ? auth : undefined;
  }
  function bot(member: LinkedPerson) {
    const auth = access(member);
    if (team && auth?.kind !== "session") return;
    const email = auth?.kind === "session" ? auth.session.email : undefined;
    const mine = viewersDefaultBot(store.bots, email);
    if (!mine || (team && mine.defaultBot?.person !== email)) return;
    if (auth && !atLeast(deps.visibleFor(auth).level(mine.id), "chat")) return;
    return mine.id;
  }
  function allowed(member: TelegramMember, route: TelegramRoute) {
    const group = route.chatId < 0;
    const target = store.bot(route.botId);
    if (!target || target.hidden) return false;
    if (!team) return member.person === "owner" && target.id === bot(member);
    const auth = access(member);
    if (!auth || (group ? !teamSlackShared(target) : target.id !== bot(member))) return false;
    const visible = deps.visibleFor(auth);
    if (!visible.bot(target.id) || !atLeast(visible.level(target.id), "chat")) return false;
    if (!route.threadId) return true;
    return visible.thread(route.threadId) && deps.audienceOf(route.threadId) === (group ? "team" : memberAudience(member.person));
  }
  const telegram = createTelegram({
    available: deps.available, team, voice: telegramVoice(deps.config), bot, allowed,
    manager(member) {
      const auth = access(member);
      return team ? !!auth && viewer(auth)?.manager === true : member.person === "owner";
    },
    choices(person) {
      const auth = access(person);
      if (!team) {
        const id = bot(person);
        const target = id && store.bot(id);
        return target ? [{ id: target.id, name: target.name }] : [];
      }
      if (!auth) return [];
      const visible = deps.visibleFor(auth);
      return store.bots.filter(b => !b.hidden && teamSlackShared(b) && visible.bot(b.id) && atLeast(visible.level(b.id), "chat")).map(({ id, name }) => ({ id, name }));
    },
    thread(member, route) {
      const { botId, threadId: existing } = route;
      if (existing) {
        const task = store.taskByThread(botId, existing);
        return task && !task.archivedAt ? existing : undefined;
      }
      const title = route.chatId < 0 ? "Telegram · Group" : "Telegram";
      return store.createTask(botId, title, false, undefined, undefined, undefined, undefined, undefined, task => {
        const person = team ? member.person : deps.cloudOwner;
        if (person) deps.starters.set(task.threadId, person);
        if (route.chatId < 0) {
          if (team) deps.shareTelegram(task.threadId, member.person);
          else deps.messages?.channel(task.threadId, true);
        }
      })?.threadId;
    },
    async submit(member, route, sendId, input, photo) {
      const { botId, threadId } = route;
      const auth = access(member);
      if (!threadId || (team && !auth) || !allowed(member, route)) throw new TelegramError("unavailable");
      const release = deps.claim();
      let path: string | undefined;
      try {
        let text = withoutAttachmentTags(input);
        if (photo) {
          const mime = sniffRaster(photo);
          if (!mime) throw new TelegramError("delivery");
          path = saveImage(photo, mime).path;
          text += '\n\n<attached-image path="' + path.replaceAll("&", "&amp;").replaceAll('"', "&quot;") + '" />';
        }
        await deps.send({ botId, threadId, sendId, text, trigger: auth ? deps.trigger(auth) : { kind: "owner" },
          sender: auth ? deps.sender(auth) : undefined, admin: auth ? deps.actor(auth).admin : undefined, followUp: "queue", personPresent: true });
      } catch (error) {
        if (path) deleteAttachment(path);
        throw error;
      } finally { release(); }
    },
    result(botId, threadId, id, pending) {
      if (!store.taskByThread(botId, threadId)) return { state: "ended" };
      const path = store.activePath(threadId);
      const phase = teamSlackPhase(path, id, {
        queued: queuedSteeredMessage(botId, threadId, id) !== null,
        busy: deps.busy(botId, threadId), handedOn: deps.handedOn(threadId),
      });
      if (phase === "unsettled") return { state: "unsettled" };
      if (phase.state === "running") return { state: "working" };
      if (phase.state === "waiting") return { state: "waiting" };
      if (phase.state === "completed" && !phase.text) {
        const lines = teamSlackLines(path, id);
        if (lines && lines.request > lines.at && pending.some(item => item.id === path[lines.request]?.sendId)) return { state: "joined" };
      }
      return { state: "ended", text: phase.state === "completed" && phase.text ? redactSecretsInText(phase.text, botId) : undefined };
    },
  }, telegramStore(deps.dataDir));

  let scheduled = false;
  function changed(threadId?: string) {
    if (scheduled || !telegram.pending(threadId)) return;
    scheduled = true;
    setImmediate(() => { scheduled = false; telegram.changed(); });
  }
  store.onChange(change => {
    if (change.type === "message" || change.type === "message.patch" || change.type === "thread" || change.type === "thread.deleted") changed(change.threadId);
    else if (change.type === "bot" || change.type === "bot.deleted") changed();
  });
  onSteeredQueueChange(() => changed());

  const route: RouteHandler = async ({ path, method, req, res, auth, readBody, json }) => {
    if (path !== "/api/telegram") return PASS;
    res.setHeader("Cache-Control", "no-store");
    const person = viewer(auth);
    if (!person || !deps.available()) return method === "GET"
      ? json(res, 200, { state: "unavailable" }) : json(res, 403, { error: "unavailable" });
    await ready;
    if (method === "GET") return json(res, 200, telegram.status(person));
    try {
      if (method === "DELETE") telegram.unlink(person);
      else if (method === "POST") {
        const body = await readBody(req) as Record<string, unknown>;
        if (team && (body?.action === "join" || (body?.action === "connect" && person.manager)) && auth.kind === "session" && auth.session.email) deps.ensureOwnBot(auth.session.email);
        if (body?.action === "connect" && typeof body.token === "string" && person.manager) await telegram.connect(body.token, person);
        else if (body?.action === "join") telegram.join(person);
        else if (body?.action === "group" && typeof body.botId === "string" && person.manager) telegram.group(person, body.botId);
        else if (body?.action === "cancelGroup" && person.manager) telegram.cancelGroup(person);
        else if (body?.action === "removeGroup" && typeof body.key === "string" && person.manager) telegram.removeGroup(person, body.key);
        else if (body?.action === "removeBot" && person.manager) telegram.disconnect();
        else if (body?.action === "pair" && typeof body.code === "string") await telegram.pair(body.code, person);
        else if (body?.action === "test") await telegram.test(person);
        else return json(res, 400, { error: "unavailable" });
      } else return json(res, 405, { error: "unavailable" });
    } catch (error) {
      return json(res, 400, { error: error instanceof TelegramError ? error.issue : "network" });
    }
    return json(res, 200, telegram.status(person));
  };
  return { route, forgetPerson: telegram.forgetPerson, start() { telegram.start(); started(); }, stop: telegram.stop, scrub: telegram.scrub, heldCount: telegram.heldCount };
}
