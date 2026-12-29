// A paired phone's Live Activity (iPhone) and ongoing "working" notifications (Android) while its app is closed. The
// phone registers its activity tokens and its own words; when a bot it would see starts needing the person, starts or
// stops working, and the phone holds no live stream, this asks the push relay to start, update or end what the phone
// shows: an iPhone's one Live Activity shows the bot that most needs the person, Android keeps a notification per bot.
// Names, kind, the phone's headline and, for a phone that answers from the activity, the waiting card's own choices;
// never the question or any other message text. It rides phone push's switch, store rules and relay access, and its
// per-phone hourly cap. Not on a Team Cloud: a bot's state there (busy, waiting on an ask) is everyone's, not one
// person's, so it would show one person another's private work.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import {
  ACTIVITY_ANSWER_MAX,
  ACTIVITY_ANSWERS_MAX,
  APNS_TOKEN,
  FCM_TOKEN,
  PHONE_ACTIVITY_RELAY_PATH,
  PHONE_PUSH_RELAY_PATHS,
  PHONE_PUSH_WIRE_VERSION,
  PUSH_ID,
  PUSH_NAME_MAX,
  PUSH_RELAY_ERRORS,
  type ActivityAnswer,
  type ActivityAsk,
  type ActivityKind,
  type ActivityRequest,
  type ActivityVisual,
  type PhoneActivityRegistration,
  type PushRelayActivityRequest,
} from "../shared/phone-push.ts";
import { writeFileAtomic } from "./atomic.ts";
import { PUSH_DEVICE_KEY, type PhonePush, type PushPriority } from "./phone-push.ts";

export const PHONE_ACTIVITY_FILE = "push-activity.json";
export const MAX_ACTIVITY_PHONES = 50;
export const MAX_ACTIVITIES = 10;
export const MAX_VISUALS = 60;
const HEADLINE_MAX = 120;
/** How long a phone has to register the activity a push started before another start may go out. */
export const START_WAIT_MS = 60_000;

const hex = z.string().regex(/^#[0-9A-Fa-f]{6}$/);
const visualSchema = z.object({ color: hex, gradient: z.array(hex).min(1).max(4), body: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/) }).strict();
const headline = z.string().min(1).max(HEADLINE_MAX).refine((value) => value.includes("{name}") && !/[\p{Cc}\u2028\u2029]/u.test(value));

const status = z.string().min(1).max(80).refine((value) => value.trim() === value && !/[\p{Cc}\u2028\u2029]/u.test(value));

export const activityRegistrationSchema = z.object({
  scheme: z.enum(["openmausbot", "openmausbot-dev", "openmausbot-next"]),
  headlines: z.object({ needsYou: headline, working: headline }).strict(),
  startToken: z.string().trim().toLowerCase().regex(APNS_TOKEN).optional(),
  activities: z.array(z.object({ botId: z.string().regex(PUSH_ID), token: z.string().trim().toLowerCase().regex(APNS_TOKEN) }).strict()).max(MAX_ACTIVITIES).optional(),
  visuals: z.record(z.string().regex(PUSH_ID), visualSchema).refine((value) => Object.keys(value).length <= MAX_VISUALS).optional(),
  fallbackVisual: visualSchema.optional(),
  ongoing: z.boolean().optional(),
  kinds: z.array(z.enum(["needsYou", "working"])).max(2).optional(),
  statuses: z.object({
    working: status,
    needsYou: z.object({ approval: status, question: status, signIn: status, other: status }).strict(),
  }).strict().optional(),
  answers: z.boolean().optional(),
}).strict();

const storedSchema = z.object({ version: z.literal(1), phones: z.array(z.object({ key: z.string().regex(PUSH_DEVICE_KEY), registration: activityRegistrationSchema, updatedAt: z.number() })).max(MAX_ACTIVITY_PHONES) });
type Stored = z.infer<typeof storedSchema>["phones"][number];

/** The neutral look of a pushed activity for a bot the phone never drew. */
export const FALLBACK_VISUAL: ActivityVisual = { color: "#7C5CFF", gradient: ["#B9A9FF", "#7C5CFF", "#48369A"], body: "cursor" };

/** The options the phone app draws quiet and answers a permission with as a denial. */
const REFUSALS: ReadonlySet<string> = new Set(["deny", "cancel", "dismiss", "skip"]);

const answerLabel = z.string().min(1).refine((label) => label.trim() === label && [...label].length <= ACTIVITY_ANSWER_MAX && !/[\p{Cc}\u2028\u2029]/u.test(label));
const answerableCard = z.object({
  requestId: z.string().regex(PUSH_ID),
  options: z.array(answerLabel).min(1),
  tool: z.string().optional(),
  skillRequest: z.undefined().optional(),
});

/** A card a pushed activity's buttons can answer, and its first choices. */
export interface ActivityChoices {
  request: ActivityRequest;
  answers: ActivityAnswer[];
}

/** The choices of a waiting card, where its every option is a short single line. Undefined for anything else (a skill
 * request, a long option), which the person answers in the chat. */
export function cardChoices(threadId: string, card: unknown): ActivityChoices | undefined {
  const parsed = answerableCard.safeParse(card);
  if (!parsed.success || !PUSH_ID.test(threadId)) return undefined;
  return {
    request: { threadId, requestId: parsed.data.requestId, permission: parsed.data.tool !== undefined },
    answers: parsed.data.options.slice(0, ACTIVITY_ANSWERS_MAX).map((label) => ({ label, refusal: REFUSALS.has(label.toLowerCase()) })),
  };
}

/** What a bot waits on the person for now. */
export interface PhoneAsk {
  /** This wait and no other, so a new one is told from the one already shown. */
  id: string;
  kind: ActivityAsk;
  /** The conversation it waits in. */
  threadId: string;
  /** When it was asked; absent where nothing recorded it. */
  at?: number;
  /** Where a button can answer it. */
  choices?: ActivityChoices;
}

interface BotState {
  kind: ActivityKind;
  since: number;
  name: string;
  threadId: string;
  /** What it waits on, while it needs the person. */
  ask?: PhoneAsk & { at: number };
}

/** What an iPhone's one Live Activity was last sent: whose it is, its kind, the ask it shows and how many bots wait. */
interface Slot {
  botId: string;
  kind: ActivityKind;
  askId?: string;
  waiting?: number;
}

const sameSlot = (left: Slot | null, right: Slot | null): boolean =>
  left?.botId === right?.botId && left?.kind === right?.kind && left?.askId === right?.askId && left?.waiting === right?.waiting;

/** The island's order, the phone app's own: a card to answer, then any other wait, newest ask first; then working, longest first. */
function pressing(left: BotState, right: BotState): number {
  const tier = (bot: BotState) => (!bot.ask ? 2 : bot.ask.choices ? 0 : 1);
  return tier(left) - tier(right) || (left.ask && right.ask ? right.ask.at - left.ask.at : left.since - right.since);
}

export interface PhoneActivityOptions {
  dataDir: string;
  push: PhonePush;
  /** The newest thing a bot waits on the person for: a card, a sign-in, a password, an app to connect or a question it rests on. */
  ask: (botId: string) => PhoneAsk | undefined;
  /** Every bot here now. */
  botIds: () => readonly string[];
  /** Security invariant: whether the phone behind `key` is shown this bot and, where one is named, this conversation. */
  sees: (key: string, botId: string, threadId?: string) => boolean;
  /** The bot as it is now: its name, whether any of its conversations is working, and which. */
  bot: (botId: string) => { name: string; busy: boolean; threadId: string } | undefined;
  /** The bot a conversation belongs to. */
  botOfThread: (threadId: string) => string | undefined;
  /** False where activities are not offered at all (a Team Cloud): nothing is kept and nothing is pushed. */
  available?: () => boolean;
  now?: () => number;
  log?: (line: string) => void;
  /** Frames for one bot gather this long before its state is read again. */
  settleMs?: number;
  timers?: { set(run: () => void, ms: number): unknown; clear(handle: unknown): void };
}

/** The runtime events that change whether a bot is working or waiting on the person. */
const STATE_EVENTS: ReadonlySet<string> = new Set(["turn.started", "turn.completed", "turn.retrying", "turn.wait_started", "turn.wait_ended", "request.opened", "request.resolved", "session.exited"]);

function headlineFor(template: string, name: string): string {
  const filled = template.replace("{name}", name).replace(/[\p{Cc}\u2028\u2029]/gu, " ").trim();
  const points = [...filled];
  return points.length > HEADLINE_MAX ? `${points.slice(0, HEADLINE_MAX - 1).join("")}…` : filled;
}

function clipName(name: string): string {
  const points = [...name.replace(/[\p{Cc}\u2028\u2029]/gu, " ").trim()];
  return (points.length > PUSH_NAME_MAX ? `${points.slice(0, PUSH_NAME_MAX - 1).join("")}…` : points.join("")) || "MausBot";
}

export class PhoneActivity {
  private phones: Stored[] = [];
  private readonly file: string;
  private readonly options: PhoneActivityOptions;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  /** What each bot that works or waits is doing now. */
  private readonly bots = new Map<string, BotState>();
  /** Whether `bots` covers every bot: false once a frame passed unread. */
  private complete = false;
  /** Each bot's last known name and conversation, for an end that comes after its state is gone. */
  private readonly seen = new Map<string, { name: string; threadId: string }>();
  /** What each iPhone's one activity was last sent (null: nothing); absent while unknown, as after its app connected. */
  private readonly slots = new Map<string, Slot | null>();
  /** The ask each iPhone's activity was last started for by push, and whether the phone has registered that activity since. */
  private readonly starts = new Map<string, { askId: string; at: number; registered: boolean }>();
  /** What each Android phone's ongoing notifications were last sent, one per bot. */
  private readonly shown = new Map<string, Map<string, ActivityKind>>();
  /** The bots each Android phone has been told about since its app last connected; any other may still show what the app drew. */
  private readonly told = new Map<string, Set<string>>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly pending = new Map<string, unknown>();

  constructor(options: PhoneActivityOptions) {
    this.options = options;
    this.file = join(options.dataDir, PHONE_ACTIVITY_FILE);
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((line) => console.log(line));
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      return;
    }
    const parsed = storedSchema.safeParse(raw);
    if (parsed.success) this.phones = parsed.data.phones;
  }

  private persist(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileAtomic(this.file, `${JSON.stringify({ version: 1, phones: this.phones }, null, 2)}\n`, { mode: 0o600 });
  }

  /** A registration as the phone may read it back: never a token. `answers` is always listed, so a phone sends its
   * own only to a computer that takes it. */
  registration(key: string): { scheme: string; headlines: Record<ActivityKind, string>; ongoing: boolean; kinds: ActivityKind[]; activities: string[]; canStart: boolean; answers: boolean } | null {
    const found = this.phones.find((phone) => phone.key === key)?.registration;
    if (!found) return null;
    return {
      scheme: found.scheme,
      headlines: found.headlines,
      ongoing: found.ongoing === true,
      kinds: found.kinds ?? ["needsYou", "working"],
      activities: (found.activities ?? []).map(({ botId }) => botId),
      canStart: Boolean(found.startToken),
      answers: found.answers === true,
    };
  }

  /** Replaces this phone's registration. Switched off, nothing is kept. Tokens it no longer lists are unregistered. */
  async register(key: string, input: z.infer<typeof activityRegistrationSchema>): Promise<"off" | "saved"> {
    if (!PUSH_DEVICE_KEY.test(key)) throw new Error("not a phone");
    if (this.options.push.status() === "off" || this.options.available?.() === false) return "off";
    const previous = this.phones.find((phone) => phone.key === key);
    const others = this.phones.filter((phone) => phone.key !== key);
    if (!previous && others.length >= MAX_ACTIVITY_PHONES) throw Object.assign(new Error("Too many phones"), { status: 409 });
    const phone: Stored = { key, registration: input, updatedAt: this.now() };
    this.phones = [...others, phone];
    this.persist();
    const start = this.starts.get(key);
    const startAnswered = start !== undefined && !start.registered && (input.activities?.length ?? 0) > 0;
    if (startAnswered) start.registered = true;
    // The phone said which activities it holds: what this sent its island before may be gone.
    else this.slots.delete(key);
    const environment = this.options.push.deviceOf(key)?.environment ?? "production";
    const tokens = (registration: PhoneActivityRegistration | undefined) => new Map<string, "activity" | "activity-start">([
      ...(registration?.startToken ? [[registration.startToken, "activity-start"] as const] : []),
      ...(registration?.activities ?? []).map(({ token }) => [token, "activity"] as const),
    ]);
    const before = tokens(previous?.registration);
    const after = tokens(input);
    for (const token of before.keys()) {
      if (!after.has(token)) void this.options.push.call(PHONE_PUSH_RELAY_PATHS.unregister, { v: PHONE_PUSH_WIRE_VERSION, platform: "apns", token });
    }
    if (this.options.push.status() === "on") {
      // In the queue, so nothing is sent to a token before the relay knows it.
      const registered = this.enqueue(async () => {
        for (const [token, purpose] of after) {
          if (!before.has(token)) await this.options.push.call(PHONE_PUSH_RELAY_PATHS.register, { v: PHONE_PUSH_WIRE_VERSION, platform: "apns", purpose, token, environment });
        }
      });
      // What changed since the push that started this activity goes to it now.
      if (startAnswered && !this.options.push.isLive(key)) {
        this.readBots();
        this.settleIsland(phone);
      }
      await registered;
    }
    return "saved";
  }

  async remove(key: string): Promise<void> {
    const previous = this.phones.find((phone) => phone.key === key);
    if (!previous) return;
    this.phones = this.phones.filter((phone) => phone.key !== key);
    this.slots.delete(key);
    this.starts.delete(key);
    this.shown.delete(key);
    this.told.delete(key);
    this.persist();
    const tokens = [previous.registration.startToken, ...(previous.registration.activities ?? []).map(({ token }) => token)].filter((token): token is string => Boolean(token));
    await Promise.all(tokens.map((token) => this.options.push.call(PHONE_PUSH_RELAY_PATHS.unregister, { v: PHONE_PUSH_WIRE_VERSION, platform: "apns", token })));
  }

  forget(key: string): void {
    void this.remove(key).catch((error) => this.log(`[phone-activity] could not forget a phone: ${error instanceof Error ? error.message : String(error)}`));
  }

  /** Resolves once every change offered so far has been sent (or given up). */
  async flush(): Promise<void> {
    await this.queue;
  }

  /**
   * A `bot`, `notify` or `runtime` frame left the server. After its bot's frames settle, what the bot is doing is read
   * again and, for each registered phone with no live stream that is shown it, the change is pushed. Never throws, and
   * does nothing while phone push is off.
   */
  offer(payload: Record<string, unknown>): void {
    try {
      if (!this.phones.length || this.options.push.status() !== "on" || this.options.available?.() === false) {
        this.complete = false;
        return;
      }
      const botId = this.botOf(payload);
      if (!botId) return;
      if (this.pending.has(botId)) return;
      const timers = this.options.timers ?? { set: (run: () => void, ms: number) => setTimeout(run, ms).unref(), clear: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>) };
      this.pending.set(botId, timers.set(() => {
        this.pending.delete(botId);
        this.settle(botId);
      }, this.options.settleMs ?? 250));
    } catch (error) {
      this.log(`[phone-activity] could not queue: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** The bot a frame is about; null for a frame that changes no activity. */
  private botOf(payload: Record<string, unknown>): string | null {
    const known = (botId: unknown): string | null => (typeof botId === "string" && PUSH_ID.test(botId) ? botId : null);
    if (payload.kind === "notify") return known((payload.notification as Record<string, unknown> | undefined)?.botId);
    if (payload.kind === "bot") return known((payload.bot as Record<string, unknown> | undefined)?.id);
    if (payload.kind !== "runtime") return null;
    const event = payload.event as Record<string, unknown> | undefined;
    if (typeof event?.type !== "string" || !STATE_EVENTS.has(event.type) || typeof event.threadId !== "string") return null;
    // A room is no bot's own: its event is about the bot whose ask waits there.
    return known(this.options.botOfThread(event.threadId) ?? [...this.bots].find(([, bot]) => bot.ask?.threadId === event.threadId)?.[0]);
  }

  /** Reads what a bot is doing now, and every other bot where frames passed unread: an island shows one of them all. */
  private readBots(changed?: string): void {
    const here = this.options.botIds().filter((botId) => PUSH_ID.test(botId));
    const known = new Set(here);
    for (const botId of this.bots.keys()) if (!known.has(botId)) this.bots.delete(botId);
    for (const botId of this.complete ? [] : here) if (botId !== changed) this.read(botId);
    if (changed !== undefined) this.read(changed);
    this.complete = true;
  }

  private read(botId: string): void {
    const now = this.now();
    const bot = this.options.bot(botId);
    const ask = bot ? this.options.ask(botId) : undefined;
    if (bot) this.remember(botId, bot.name, ask?.threadId ?? bot.threadId);
    if (!bot || !(ask || bot.busy)) {
      this.bots.delete(botId);
      return;
    }
    const kind: ActivityKind = ask ? "needsYou" : "working";
    const previous = this.bots.get(botId);
    this.bots.set(botId, {
      kind,
      since: previous?.kind === kind ? previous.since : now,
      name: bot.name,
      threadId: ask?.threadId ?? bot.threadId,
      ...(ask ? { ask: { ...ask, at: ask.at ?? (previous?.ask?.id === ask.id ? previous.ask.at : now) } } : {}),
    });
  }

  /** What the bot does now, as far as this phone may see it. */
  private stateFor(key: string, botId: string): BotState | undefined {
    const state = this.bots.get(botId);
    return state && this.options.sees(key, botId, state.threadId) ? state : undefined;
  }

  /** Reads what the bot is doing now and pushes each phone the change, if any. */
  private settle(botId: string): void {
    try {
      if (this.options.push.status() !== "on") {
        this.complete = false;
        return;
      }
      this.readBots(botId);
      for (const phone of this.phones) {
        if (this.options.push.isLive(phone.key)) {
          // Its app draws its own activities while connected; after, the server starts from nothing.
          this.slots.delete(phone.key);
          this.shown.delete(phone.key);
          this.told.delete(phone.key);
          continue;
        }
        if (!this.options.sees(phone.key, botId)) continue;
        if (phone.registration.ongoing) this.settleOngoing(phone, botId);
        else this.settleIsland(phone);
      }
    } catch (error) {
      this.log(`[phone-activity] could not push: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** An iPhone keeps one activity, around the camera (iOS sets a second one apart from it): the most pressing bot's. */
  private settleIsland(phone: Stored): void {
    const { key, registration } = phone;
    const kinds = registration.kinds ?? ["needsYou", "working"];
    const shown = [...this.bots]
      .filter(([botId, bot]) => kinds.includes(bot.kind) && this.stateFor(key, botId))
      .sort(([, left], [, right]) => pressing(left, right));
    const waiting = shown.filter(([, bot]) => bot.ask).length;
    const [botId, state] = shown[0] ?? [];
    const next: Slot | null = botId !== undefined && state
      ? { botId, kind: state.kind, ...(state.ask ? { askId: state.ask.id } : {}), ...(registration.statuses ? { waiting } : {}) }
      : null;
    const last = this.slots.get(key);
    if (last !== undefined && sameSlot(last, next)) return;
    this.slots.set(key, next);
    void this.enqueue(() => this.sendIsland(phone, next, last, state, waiting));
  }

  /** Android draws one ongoing notification per bot. */
  private settleOngoing(phone: Stored, botId: string): void {
    const shown = this.shown.get(phone.key) ?? new Map<string, ActivityKind>();
    this.shown.set(phone.key, shown);
    const told = this.told.get(phone.key) ?? new Set<string>();
    this.told.set(phone.key, told);
    const firstNews = !told.has(botId);
    told.add(botId);
    const state = this.stateFor(phone.key, botId);
    const wanted = state && (phone.registration.kinds ?? ["needsYou", "working"]).includes(state.kind) ? state.kind : undefined;
    const was = shown.get(botId);
    if (wanted === was) {
      // The app may have drawn this bot before it went quiet: end what it left, once.
      if (firstNews && !wanted) void this.enqueue(() => this.sendOngoing(phone, botId, "end", "working", undefined));
      return;
    }
    if (wanted) shown.set(botId, wanted);
    else shown.delete(botId);
    void this.enqueue(() => this.sendOngoing(phone, botId, wanted ? "update" : "end", wanted ?? was ?? "working", state));
  }

  /** Runs every settle that is waiting now, then waits for the sends. */
  async flushNow(): Promise<void> {
    const timers = this.options.timers;
    for (const [botId, handle] of this.pending) {
      timers?.clear(handle);
      this.pending.delete(botId);
      this.settle(botId);
    }
    await this.queue;
  }

  private remember(botId: string, name: string, threadId: string): void {
    this.seen.delete(botId);
    this.seen.set(botId, { name, threadId });
    for (const oldest of this.seen.keys()) {
      if (this.seen.size <= 500) break;
      this.seen.delete(oldest);
    }
  }

  private enqueue(run: () => Promise<void>): Promise<void> {
    const sent = this.queue.then(run).catch((error: unknown) => {
      this.log(`[phone-activity] could not push: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.queue = sent;
    return sent;
  }

  private activityBody(registration: PhoneActivityRegistration, botId: string, kind: ActivityKind, state?: BotState, waiting = 0): PushRelayActivityRequest["activity"] {
    const visual = registration.visuals?.[botId] ?? registration.fallbackVisual ?? FALLBACK_VISUAL;
    const known = state ?? this.seen.get(botId);
    const name = clipName(known?.name ?? botId);
    const statuses = registration.statuses;
    const ask: ActivityAsk = (kind === "needsYou" && state?.ask?.kind) || "other";
    return {
      botId,
      botName: name,
      kind,
      headline: headlineFor(registration.headlines[kind], name),
      since: state?.since ?? this.now(),
      link: `${registration.scheme}://chat/${encodeURIComponent(known?.threadId ?? botId)}`,
      ...visual,
      // Content state version 1 only for a phone that registered its words for it.
      ...(statuses ? {
        version: 1 as const,
        ask,
        status: kind === "working" ? statuses.working : statuses.needsYou[ask],
        waiting,
        ...(kind === "needsYou" && registration.answers ? state?.ask?.choices : {}),
      } : {}),
    };
  }

  /** Shows `next` on the phone's activity, whichever bot it was started for, or ends it when nothing is left to show. */
  private async sendIsland(phone: Stored, next: Slot | null, last: Slot | null | undefined, state: BotState | undefined, waiting: number): Promise<void> {
    const { key, registration } = phone;
    // A send that waited past a new registration or the app's return would go to what the phone no longer holds.
    if (!this.phones.includes(phone) || this.options.push.isLive(key)) {
      this.slots.delete(key);
      return;
    }
    const activities = registration.activities ?? [];
    const running = activities.find((entry) => entry.botId === next?.botId) ?? activities.find((entry) => entry.botId === last?.botId) ?? activities[0];
    let reached = true;
    // A phone app that kept an activity per bot is brought down to the one.
    for (const entry of activities.filter((other) => other !== running || !next)) {
      const ended = entry === running && last ? last : { botId: entry.botId, kind: this.bots.get(entry.botId)?.kind ?? "working" };
      const end = await this.post(key, { v: PHONE_PUSH_WIRE_VERSION, token: entry.token, event: "end", activity: this.activityBody(registration, ended.botId, ended.kind) }, "apns", "other");
      if (end === "sent") this.dropActivity(key, entry.token);
      else if (end !== "gone") reached = false;
    }
    if (next && !await this.sendSlot(phone, next, last, running?.token, this.activityBody(registration, next.botId, next.kind, state, waiting))) reached = false;
    // What did not reach the phone is tried again with the next frame.
    if (!reached) this.slots.delete(key);
  }

  /** Updates the phone's activity to `next`, or starts one for an ask where none runs. False when the phone was not told. */
  private async sendSlot(phone: Stored, next: Slot, last: Slot | null | undefined, token: string | undefined, activity: PushRelayActivityRequest["activity"]): Promise<boolean> {
    const { key, registration } = phone;
    const newAsk = next.askId !== undefined && next.askId !== last?.askId;
    if (token !== undefined) {
      // An update never alerts: that lights the screen and expands the Dynamic Island. The person hears of the ask from
      // the closed-app notification.
      const updated = await this.post(key, { v: PHONE_PUSH_WIRE_VERSION, token, event: "update", activity }, "apns", newAsk ? "ask" : "other");
      // An activity the phone ended without saying so has a dead token: a new ask starts another.
      if (updated !== "gone") return updated === "sent";
    }
    const before = this.starts.get(key);
    if (next.askId === undefined || !newAsk || !registration.startToken || before?.askId === next.askId) return true;
    const now = this.now();
    // The first activity's token is on its way: a second start would show two, so `register` brings that one up to date.
    if (before && !before.registered && now - before.at < START_WAIT_MS) return false;
    this.starts.set(key, { askId: next.askId, at: now, registered: false });
    // Only an ask is started remotely, with the alert ActivityKit requires for that.
    if (await this.post(key, { v: PHONE_PUSH_WIRE_VERSION, token: registration.startToken, event: "start", alert: true, activity }, "apns", "ask") === "sent") return true;
    this.starts.delete(key);
    return false;
  }

  private async sendOngoing(phone: Stored, botId: string, event: "update" | "end", kind: ActivityKind, state: BotState | undefined): Promise<void> {
    const device = this.options.push.deviceOf(phone.key);
    if (device?.platform !== "fcm" || !FCM_TOKEN.test(device.token)) return;
    await this.post(phone.key, { v: PHONE_PUSH_WIRE_VERSION, token: device.token, event, activity: this.activityBody(phone.registration, botId, kind, state) }, "fcm", kind === "needsYou" && event !== "end" ? "ask" : "other");
  }

  /** "capped": no room for it in the phone's hour. "gone": the provider or the relay no longer knows the token. */
  private async post(key: string, body: PushRelayActivityRequest, via: "apns" | "fcm", priority: PushPriority): Promise<"sent" | "capped" | "gone" | "failed"> {
    let answer = await this.options.push.callFor(key, PHONE_ACTIVITY_RELAY_PATH, body, priority);
    if (answer !== "capped" && answer?.status === 400 && body.activity.answers) {
      // A relay from before pushed choices refuses the fields: the ask still reaches the island, without its buttons.
      const { request: _request, answers: _answers, ...activity } = body.activity;
      answer = await this.options.push.callFor(key, PHONE_ACTIVITY_RELAY_PATH, { ...body, activity }, priority);
    }
    if (answer === "capped") return "capped";
    if (answer && answer.status < 300) return "sent";
    if (answer && (answer.status === 410 || answer.code === PUSH_RELAY_ERRORS.unregistered || answer.code === PUSH_RELAY_ERRORS.unknownDevice)) {
      if (via === "apns") {
        if (body.event === "start") this.dropStartToken(key);
        else this.dropActivity(key, body.token);
      }
      return "gone";
    }
    return "failed";
  }

  private dropActivity(key: string, token: string): void {
    const phone = this.phones.find((candidate) => candidate.key === key);
    const activities = phone?.registration.activities;
    if (!phone || !activities?.some((entry) => entry.token === token)) return;
    phone.registration = { ...phone.registration, activities: activities.filter((entry) => entry.token !== token) };
    this.persist();
    void this.options.push.call(PHONE_PUSH_RELAY_PATHS.unregister, { v: PHONE_PUSH_WIRE_VERSION, platform: "apns", token });
  }

  private dropStartToken(key: string): void {
    const phone = this.phones.find((candidate) => candidate.key === key);
    if (!phone?.registration.startToken) return;
    const { startToken: _dropped, ...rest } = phone.registration;
    phone.registration = rest;
    this.persist();
  }
}
