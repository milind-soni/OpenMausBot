// Closed-app phone alerts. A paired phone registers its APNs or FCM device token here; when an approval, a question, a
// sign-in request, a finished reply, a bot's suggestion, what it watches or the brief would reach a phone that holds no
// live event stream, this asks the push relay in the hosted control plane to wake it, with the installation credential
// this server already has; a Cloud home, which has none, asks its Admin to relay instead (phone-push-admin.ts). The push
// carries no message text: kind, a title from names alone, from the line the person wrote for that routine or, for a phone
// that registered `watch: true`, from the title of what a bot watches, and opaque ids. On unless
// `features.phonePush: false` (or OMB_PHONE_PUSH=0). Nothing leaves this server until a paired phone registers: with no
// registered phone there is no relay call, no timer and no connection.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import { COMPANION_INSTALLATION_CREDENTIAL_FIELD, DEFAULT_COMPANION_CONTROL_PLANE_URL } from "../electron/companion-account-service.mjs";
import { companionDevicesFile, readPairedDevices } from "../electron/companion-settings.mjs";
import { normalizeControlPlaneURL } from "../electron/control-plane-client.mjs";
import {
  APNS_TOKEN,
  FCM_TOKEN,
  PAIRING_TAG,
  PHONE_PUSH_RELAY_PATHS,
  PHONE_PUSH_WIRE_VERSION,
  PUSH_BOT_CHANNELS_MAX,
  PUSH_ID,
  PUSH_KINDS,
  PUSH_MUTED_BOTS_MAX,
  PUSH_NAME_MAX,
  PUSH_REGISTRATION_KINDS,
  PUSH_RELAY_ERRORS,
  PUSH_TITLE_MAX,
  isPushKind,
  phonePushCollapseId,
  validPushToken,
  type PhonePushAnswer,
  type PhonePushNotification,
  type PhonePushRegistration,
  type PhonePushState,
  type PhoneRing,
  type PublicPushDevice,
  type PushKind,
} from "../shared/phone-push.ts";
import type { Notification } from "../shared/notification.ts";
import { writeFileAtomic } from "./atomic.ts";
import { URGENT_TITLE, urgencyOf } from "./notify.ts";
import { cloudHomePushAccess, cloudHomePushRequest, type CloudHomePushAccess } from "./phone-push-admin.ts";
import { routinePushLine } from "./routine-push-line.ts";
import { conversationLanguage, serverLine, type ServerLineKey } from "./server-lines.ts";

export const PHONE_PUSH_FILE = "push-devices.json";
export const PHONE_PUSH_ENV = "OMB_PHONE_PUSH";
/** A push-only installation credential, for a server that holds no other (a Cloud home). */
export const PHONE_PUSH_CREDENTIAL_ENV = "OMB_PUSH_CREDENTIAL";
export const PHONE_PUSH_DESKTOP_MESSAGE = "openmausbot:phone-push-access";

const INSTALLATION_CREDENTIAL = /^omb_install_[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/;
/** As routes/phones.ts `phoneKey` mints them. */
export const PUSH_DEVICE_KEY = /^(companion|session):[\w-]{1,128}$/;
export const MAX_PUSH_DEVICES = 50;

/** One push per phone, kind and conversation in this window; the newest waiting one replaces an older one. */
export const PUSH_COALESCE_MS = 10_000;
/** Pushes one phone gets in an hour, alerts and Live Activity changes together: the relay's own per-phone limit. */
export const PUSH_DEVICE_WINDOW_MS = 60 * 60_000;
export const PUSH_DEVICE_WINDOW_MAX = 60;
/** Finished replies, ordinary suggestions and watches, briefs and Live Activity changes stop here, so a noisy bot leaves
 * the rest of the hour for approvals, questions, sign-ins and what is urgent. */
export const PUSH_DEVICE_LOW_MAX = 40;
/** How long one phone is left alone after the relay said it is over a limit, when the relay names no wait. */
export const PUSH_DEVICE_THROTTLE_MS = 60_000;
/** A push still undelivered after this is dropped: the phone shows the news when it next connects. */
export const PUSH_MAX_AGE_MS = 10 * 60_000;
/** Waits before each retry of a push the relay could not take (network, 5xx). */
export const PUSH_RETRY_MS = [5_000, 30_000, 120_000] as const;
/** How long the relay is left alone after it said it cannot push at all (no keys, credential refused). */
export const RELAY_UNAVAILABLE_PAUSE_MS = 60 * 60_000;
const RELAY_TIMEOUT_MS = 10_000;

/** What wakes a closed app. The relay and released phones know only `PushKind`: a suggestion, a watch and a brief go out
 * as `done`. */
type WakeKind = PushKind | "suggestion" | "watch" | "brief";

const TITLES: Record<WakeKind, ServerLineKey> = {
  approval: "server.notify.approval",
  question: "server.notify.question",
  "sign-in": "server.notify.signInWebsite",
  done: "server.notify.done",
  suggestion: "server.notify.suggestion",
  watch: "server.notify.watch",
  brief: "server.notify.brief",
};

const isWakeKind = (kind: string): kind is WakeKind => Object.hasOwn(TITLES, kind);

/** On for every desktop, Cloud home (My Cloud and Team Cloud) and server unless switched off: OMB_PHONE_PUSH=0 or 1 wins
 * over `features.phonePush` in config.json, and `features.phonePush: false` turns it off. Both are an operator's kill
 * switch; there is no setting for it. */
export function phonePushEnabled(cfg: { features?: { phonePush?: boolean } }, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env[PHONE_PUSH_ENV] === "1") return true;
  if (env[PHONE_PUSH_ENV] === "0") return false;
  return cfg.features?.phonePush !== false;
}

const kindsSchema = z.array(z.enum(PUSH_REGISTRATION_KINDS)).max(PUSH_REGISTRATION_KINDS.length);
const botChannelsSchema = z.array(z.string().regex(PUSH_ID)).max(PUSH_BOT_CHANNELS_MAX);
const mutedBotsSchema = z.array(z.string().regex(PUSH_ID)).max(PUSH_MUTED_BOTS_MAX);

export const registrationSchema = z.discriminatedUnion("platform", [
  z.object({ platform: z.literal("apns"), token: z.string().trim().toLowerCase().regex(APNS_TOKEN), environment: z.enum(["production", "sandbox"]).default("production"), pairing: z.string().regex(PAIRING_TAG).optional(), kinds: kindsSchema.optional(), mutedBots: mutedBotsSchema.optional(), routineReports: z.boolean().optional(), suggestions: z.boolean().optional(), watch: z.boolean().optional(), reportsWithoutChat: z.boolean().optional(), ringToken: z.string().trim().toLowerCase().regex(APNS_TOKEN).optional() }).strict(),
  z.object({ platform: z.literal("fcm"), token: z.string().trim().regex(FCM_TOKEN), environment: z.literal("production").optional(), pairing: z.string().regex(PAIRING_TAG).optional(), kinds: kindsSchema.optional(), botChannels: botChannelsSchema.optional(), mutedBots: mutedBotsSchema.optional(), routineReports: z.boolean().optional(), suggestions: z.boolean().optional(), watch: z.boolean().optional(), reportsWithoutChat: z.boolean().optional() }).strict(),
]);

const storedDevice = z.object({
  key: z.string().regex(PUSH_DEVICE_KEY),
  platform: z.enum(["apns", "fcm"]),
  token: z.string(),
  environment: z.enum(["production", "sandbox"]),
  pairing: z.string().regex(PAIRING_TAG).optional(),
  kinds: kindsSchema,
  botChannels: botChannelsSchema.optional(),
  mutedBots: mutedBotsSchema.optional(),
  routineReports: z.literal(false).optional(),
  /** As the phone sent them: only one that sent `true` has its own switch for urgent ones. */
  suggestions: z.boolean().optional(),
  watch: z.boolean().optional(),
  reportsWithoutChat: z.literal(true).optional(),
  /** iPhone: the PushKit VoIP token, kept only while `call` is in `kinds` (Let bots call me). */
  ringToken: z.string().regex(APNS_TOKEN).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
}).refine((device) => validPushToken(device.platform, device.token));
const storedFile = z.object({ version: z.literal(1), devices: z.array(storedDevice).max(MAX_PUSH_DEVICES) });
type StoredDevice = z.infer<typeof storedDevice>;

export interface InstallationPushAccess {
  controlPlane: string;
  credential: string;
}
/** The control plane with an installation credential, or (a Cloud home) its Admin with its bootstrap secret. */
export type PhonePushAccess = InstallationPushAccess | CloudHomePushAccess;

export type PushOutcome = "sent" | "dropped" | "stale" | "live" | "gone" | "failed" | "retry" | "paused" | "throttled";
/** An ask, an urgent suggestion or an urgent watch wakes the person; anything else can wait for the app to open. */
export type PushPriority = "ask" | "other";

export interface PhonePushOptions {
  companionDevicesFile?: string;
  dataDir: string;
  access: () => PhonePushAccess | null;
  enabled: () => boolean;
  /** Whether this phone holds an event stream it is reading right now. */
  live: (key: string) => boolean;
  /** The room a notification came out of, for its name. */
  room: (notification: PushableNotification) => { id: string; name: string } | undefined;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
  timers?: { set(run: () => void, ms: number): unknown; clear(handle: unknown): void };
}

/** The fields a push reads from a `notify` frame's notification: never its `body`. */
export interface PushableNotification {
  kind: string;
  botId: string;
  botName: string;
  threadId: string;
  groupId?: string;
  routine?: true;
  pushLine?: string;
  urgent?: Notification["urgent"];
}

interface Job {
  reaches: (key: string) => boolean;
  key: string;
  slot: string;
  push: PhonePushNotification;
  /** A watch with its own line, for a phone that registered `watch: true`; `push` has the usual words. */
  lined?: PhonePushNotification | null;
  /** What it was before it became the relay's `done`. */
  kind: WakeKind;
  urgent: boolean;
  routine?: true;
  collapseId?: string;
  preview?: string;
  directReplyMark?: symbol;
  queuedAt: number;
  notBefore: number;
  attempts: number;
}

export interface RelayAnswer {
  status: number;
  code?: string;
  retryAfterMs?: number;
}

function clip(value: string, max: number): string {
  const points = [...value.replace(/[\p{Cc}\u2028\u2029]/gu, " ").trim()];
  return points.length > max ? `${points.slice(0, max - 1).join("")}…` : points.join("");
}

function pushableOf(value: unknown): PushableNotification | null {
  if (!value || typeof value !== "object") return null;
  const { kind, botId, botName, threadId, groupId, routine, pushLine, urgent: rawUrgent } = value as Record<string, unknown>;
  if (typeof kind !== "string" || typeof botId !== "string" || typeof botName !== "string" || typeof threadId !== "string") return null;
  const urgent = urgencyOf(kind, rawUrgent);
  return { kind, botId, botName, threadId, ...(typeof groupId === "string" ? { groupId } : {}), ...(routine === true ? { routine: true } : {}), ...(typeof pushLine === "string" ? { pushLine } : {}), ...(urgent ? { urgent } : {}) };
}

/** The phone's own switch for this kind, as it sent it. */
const switchFor = (device: StoredDevice, kind: WakeKind): boolean | undefined =>
  kind === "suggestion" ? device.suggestions : kind === "watch" ? device.watch : undefined;

/** Whether the phone asked for this kind: a suggestion, a watch and a brief count as finished replies, but an urgent one
 * also reaches a phone without those when it has a switch of its own for that kind. */
function wants(device: StoredDevice, job: Pick<Job, "push" | "kind" | "urgent">): boolean {
  return device.kinds.some((kind) => kind === job.push.kind) || (job.urgent && switchFor(device, job.kind) === true);
}

function silenced(device: StoredDevice, job: Pick<Job, "push" | "kind" | "urgent" | "routine">): boolean {
  if (device.mutedBots?.includes(job.push.botId)) return true;
  if (switchFor(device, job.kind) === false) return true;
  if (job.routine) {
    if (device.routineReports === false) return true;
    if (device.reportsWithoutChat) return false;
  }
  return !wants(device, job);
}

/** The push for one notification, or null when it is not a kind a closed app is woken for or an id is not one the
 * relay takes. Reads the kind, the ids and the names; the title is the server's own line for that kind, from names,
 * or the bot's name and the notification's `pushLine`: the person's words on the routine, or what a watch is about. */
export function phonePushNotification(notification: PushableNotification, room?: { id: string; name: string }): PhonePushNotification | null {
  if (!isWakeKind(notification.kind) || !PUSH_ID.test(notification.botId) || !PUSH_ID.test(notification.threadId)) return null;
  const botName = clip(notification.botName, PUSH_NAME_MAX) || "MausBot";
  const roomName = room && PUSH_ID.test(room.id) ? clip(room.name, PUSH_NAME_MAX) : "";
  const language = conversationLanguage(notification.threadId);
  // The lock screen shows the title: the bot's name, then the routine's or the watch's line, or the usual words.
  // Never the room's name, which the app shows once it is open.
  const line = notification.kind === "done" || notification.kind === "watch" ? routinePushLine(notification.pushLine) : undefined;
  return {
    kind: isPushKind(notification.kind) ? notification.kind : "done",
    title: clip(line ? `${botName}: ${line}` : serverLine(language, typeof notification.urgent === "string" ? URGENT_TITLE[notification.urgent] : TITLES[notification.kind], { who: botName }), PUSH_TITLE_MAX),
    botId: notification.botId,
    botName,
    threadId: notification.threadId,
    ...(room && roomName ? { roomId: room.id, roomName } : {}),
  };
}

export class PhonePush {
  private registrations: StoredDevice[] = [];
  private readonly unverified = new WeakSet<StoredDevice>();

  private devices: StoredDevice[] = [];

  private readonly file: string;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly log: (line: string) => void;
  private readonly timers: NonNullable<PhonePushOptions["timers"]>;
  private readonly sent = new Map<string, number[]>();
  private readonly lastBySlot = new Map<string, number>();
  private active?: Job;
  /** One mark per pairing that a direct reply was queued for: a phone that paired again meanwhile is not sent as one. */
  private readonly directReplyMarks = new WeakMap<StoredDevice, symbol>();
  private readonly outbox = new Map<string, Job>();
  private pausedUntil = 0;
  private warnedNoAccount = false;
  /** Phones the relay said were over a limit, until when. Other phones go on. */
  private readonly phonePausedUntil = new Map<string, number>();
  /** A Cloud home's Admin said it relays no push (its switch off, or no relay): until then this home answers `off`. */
  private refusedUntil = 0;
  private timer: unknown = null;
  private draining: Promise<void> | null = null;
  private readonly options: PhonePushOptions;

  constructor(options: PhonePushOptions) {
    this.options = options;
    this.file = join(options.dataDir, PHONE_PUSH_FILE);
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.log = options.log ?? ((line) => console.log(line));
    this.timers = options.timers ?? {
      set: (run, ms) => setTimeout(run, ms).unref(),
      clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      return;
    }
    const parsed = storedFile.safeParse(raw);
    if (!parsed.success) {
      this.log("[phone-push] the saved phone registrations could not be read; phones register again when they connect");
      return;
    }
    // A desktop unpair can outlive a failed write to the push store. No pairing list at that place says nothing about a
    // phone: a companion started on its own may keep its list elsewhere (OMB_COMPANION_DIR, another user's home).
    const devices = parsed.data.devices;
    const pairingFile = options.companionDevicesFile ?? companionDevicesFile();
    const paired = devices.some(({ key }) => key.startsWith("companion:")) && existsSync(pairingFile)
      ? readPairedDevices(pairingFile) : undefined;
    const registrations = devices.filter((device) => {
      if (paired === undefined || !device.key.startsWith("companion:")) return true;
      if (paired === null) {
        // Preserve the record across unrelated writes without admitting it for delivery.
        this.unverified.add(device);
        return true;
      }
      return paired.some((phone) => typeof phone?.tokenHash === "string" && phone.id === device.key.slice("companion:".length));
    });
    this.applyDevices(registrations);
  }

  private unsavedRemoval = false;

  private save(devices: StoredDevice[]): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileAtomic(this.file, `${JSON.stringify({ version: 1, devices }, null, 2)}\n`, { mode: 0o600 });
    this.unsavedRemoval = false;
  }

  private discard(device: StoredDevice): void {
    this.applyDevices(this.registrations.filter((candidate) => candidate !== device));
    this.unsavedRemoval = true;
    this.save(this.registrations);
  }

  private applyDevices(registrations: StoredDevice[]): void {
    this.registrations = registrations;
    this.devices = registrations.filter((device) => !this.unverified.has(device));
    const revoked = (job: Job) => {
      const device = this.devices.find((candidate) => candidate.key === job.key);
      return !device || silenced(device, job);
    };
    for (const [slot, job] of this.outbox) if (revoked(job)) this.outbox.delete(slot);
    if (this.active && revoked(this.active)) this.active = undefined;
  }

  status(): PhonePushState {
    if (!this.options.enabled()) return "off";
    const access = this.options.access();
    if (!access) return "no-account";
    // A Cloud home cannot see its Admin's switch; while the Admin refuses, saying `on` would tell the phone untruly that
    // alerts arrive with the app closed.
    if (!("credential" in access) && this.now() < this.refusedUntil) return "off";
    this.warnedNoAccount = false;
    return "on";
  }

  private publicDevice(key: string): PublicPushDevice | null {
    const device = this.devices.find((candidate) => candidate.key === key);
    if (!device) return null;
    return { platform: device.platform, environment: device.environment, ...(device.pairing ? { pairing: device.pairing } : {}), kinds: [...device.kinds], ...(device.platform === "fcm" ? { botChannels: [...(device.botChannels ?? [])] } : {}), mutedBots: [...(device.mutedBots ?? [])], routineReports: device.routineReports !== false, suggestions: device.suggestions !== false, watch: device.watch !== false, reportsWithoutChat: device.reportsWithoutChat === true, ring: this.canRing(device), updatedAt: device.updatedAt };
  }

  /** Whether a bot can ring this phone now: it listed `call`, an iPhone gave its VoIP token, and the relay is the control
   * plane itself (a Cloud home's Admin has no ring route). */
  private canRing(device: StoredDevice): boolean {
    return device.kinds.includes("call") && (device.platform === "fcm" || Boolean(device.ringToken)) && this.status() === "on" && this.viaInstallation();
  }

  /** The phones a bot can ring now, the one whose registration changed last first. */
  ringable(): string[] {
    return this.devices.filter((device) => this.canRing(device)).sort((a, b) => b.updatedAt - a.updatedAt).map((device) => device.key);
  }

  /** Rings the phone behind `key` through the relay, under its hourly cap as an ask; true when the relay took it. */
  async sendRing(key: string, ring: Omit<PhoneRing, "pairing">): Promise<boolean> {
    const device = this.devices.find((candidate) => candidate.key === key);
    if (!device || !this.canRing(device) || !this.roomFor(key, "ask", this.now())) return false;
    const token = device.platform === "apns" ? device.ringToken! : device.token;
    const body = { v: PHONE_PUSH_WIRE_VERSION, token, platform: device.platform, ring: { ...ring, ...(device.pairing ? { pairing: device.pairing } : {}) } };
    let answer = await this.relay(PHONE_PUSH_RELAY_PATHS.ring, body);
    if (answer?.status === 404 && answer.code === PUSH_RELAY_ERRORS.unknownDevice) {
      const registered = await this.relay(PHONE_PUSH_RELAY_PATHS.register, device.platform === "apns" ? this.ringRegisterBody(device) : this.registerBody(device));
      if (registered && registered.status < 300) answer = await this.relay(PHONE_PUSH_RELAY_PATHS.ring, body);
    }
    if (answer?.status === 429) this.throttle(key, answer.retryAfterMs);
    if (!answer || answer.status >= 300) return false;
    this.noteSent(key, this.now());
    return true;
  }

  /** The device token a phone registered, for the Live Activity and ongoing-notification pushes that share its relay. */
  deviceOf(key: string): { platform: "apns" | "fcm"; token: string; environment: "production" | "sandbox" } | undefined {
    const device = this.devices.find((candidate) => candidate.key === key);
    return device ? { platform: device.platform, token: device.token, environment: device.environment } : undefined;
  }

  isLive(key: string): boolean {
    return this.options.live(key);
  }

  /** One relay call, as this server's installation; null when the relay could not be reached or there is no account. */
  call(path: string, body: unknown): Promise<RelayAnswer | null> {
    return this.relay(path, body);
  }

  /** One push for the phone behind `key` (a Live Activity or ongoing-notification change), under the same hourly cap as
   * its alerts, at the lower priority unless it tells the person a bot needs them; "capped" when there is no room for it,
   * or the relay asked to leave that phone alone. */
  async callFor(key: string, path: string, body: unknown, priority: PushPriority = "other"): Promise<RelayAnswer | "capped" | null> {
    if (!this.roomFor(key, priority, this.now())) return "capped";
    const answer = await this.relay(path, body);
    if (answer && answer.status < 300) this.noteSent(key, this.now());
    if (answer?.status === 429) this.throttle(key, answer.retryAfterMs);
    return answer;
  }

  private recent(key: string, now: number): number[] {
    const recent = (this.sent.get(key) ?? []).filter((at) => now - at < PUSH_DEVICE_WINDOW_MS);
    if (recent.length) this.sent.set(key, recent);
    else this.sent.delete(key);
    return recent;
  }

  /** Whether one more push of this priority fits this phone's hour, and the relay has not asked to leave it alone. */
  private roomFor(key: string, priority: PushPriority, now: number): boolean {
    if ((this.phonePausedUntil.get(key) ?? 0) > now) return false;
    return this.recent(key, now).length < (priority === "ask" ? PUSH_DEVICE_WINDOW_MAX : PUSH_DEVICE_LOW_MAX);
  }

  private noteSent(key: string, now: number): void {
    this.sent.set(key, [...this.recent(key, now), now]);
  }

  /** The relay said this phone is over a limit: leave it alone for the wait it named, and drop what waits for it. */
  private throttle(key: string, retryAfterMs: number | undefined): void {
    this.phonePausedUntil.set(key, this.now() + Math.min(Math.max(retryAfterMs ?? PUSH_DEVICE_THROTTLE_MS, 1_000), 60 * 60_000));
    for (const [slot, job] of this.outbox) if (job.key === key) this.outbox.delete(slot);
  }

  answer(key: string): PhonePushAnswer {
    return { push: this.status(), device: this.publicDevice(key) };
  }

  /** The phone behind `key` registers or updates its token. Switched off, nothing is kept. A token belongs to one app on
   * one phone, so the same token under another key (a phone that paired again) moves to this key. */
  async register(key: string, input: PhonePushRegistration): Promise<PhonePushAnswer & { relay: "registered" | "pending" | "off" }> {
    if (!PUSH_DEVICE_KEY.test(key)) throw new Error("not a phone");
    if (!this.options.enabled()) return { ...this.answer(key), relay: "off" };
    const now = this.now();
    const previous = this.registrations.find((device) => device.key === key);
    const others = this.registrations.filter((device) => device.key !== key && device.token !== input.token);
    if (!previous && others.length >= MAX_PUSH_DEVICES) {
      throw Object.assign(new Error(`At most ${MAX_PUSH_DEVICES} phones can get alerts from this computer.`), { status: 409 });
    }
    const next: StoredDevice = {
      key,
      platform: input.platform,
      token: input.token,
      environment: input.platform === "apns" ? input.environment ?? "production" : "production",
      ...(input.pairing ? { pairing: input.pairing } : {}),
      kinds: [...new Set(input.kinds ?? PUSH_KINDS)],
      ...(input.platform === "fcm" && input.botChannels?.length ? { botChannels: [...new Set(input.botChannels)] } : {}),
      ...(input.mutedBots?.length ? { mutedBots: [...new Set(input.mutedBots)] } : {}),
      ...(input.routineReports === false ? { routineReports: false as const } : {}),
      ...(input.suggestions === undefined ? {} : { suggestions: input.suggestions }),
      ...(input.watch === undefined ? {} : { watch: input.watch }),
      ...(input.reportsWithoutChat && input.routineReports !== false ? { reportsWithoutChat: true as const } : {}),
      // A ring token only beside `call`: a phone that said no is never sent a VoIP push it would have to show.
      ...(input.platform === "apns" && input.ringToken && input.kinds?.includes("call") ? { ringToken: input.ringToken } : {}),
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };
    const mark = previous && this.directReplyMarks.get(previous);
    if (mark && previous?.pairing === next.pairing) this.directReplyMarks.set(next, mark);
    const devices = [...others, next];
    // First here, then on disk: what the person just switched off stops now, even when the save fails.
    this.applyDevices(devices);
    this.save(devices);
    if (previous && previous.token !== next.token) this.dropFromRelay(previous);
    if (previous?.ringToken && previous.ringToken !== next.ringToken) await this.dropRingFromRelay(previous);
    if (this.status() !== "on") return { ...this.answer(key), relay: "off" };
    const answer = await this.relay(PHONE_PUSH_RELAY_PATHS.register, this.registerBody(next));
    if (next.ringToken && this.viaInstallation()) await this.relay(PHONE_PUSH_RELAY_PATHS.register, this.ringRegisterBody(next));
    // A Cloud home's Admin that refused makes the answer `off`, so the phone says so and registers again at its next sync.
    return { ...this.answer(key), relay: answer && answer.status < 300 ? "registered" : "pending" };
  }

  /** The phone asked to stop, or was unpaired: drop it here and at the relay. */
  async remove(key: string): Promise<boolean> {
    const device = this.registrations.find((candidate) => candidate.key === key);
    if (!device) {
      if (this.unsavedRemoval) this.save(this.registrations);
      return false;
    }
    try {
      this.discard(device);
    } finally {
      await this.dropFromRelay(device);
      await this.dropRingFromRelay(device);
    }
    return true;
  }

  /** A paired phone was revoked or its session expired. */
  forget(key: string): void {
    void this.remove(key).catch(() => this.log("[phone-push] could not save a phone revocation"));
  }

  private async dropFromRelay(device: StoredDevice): Promise<void> {
    if (this.registrations.some((other) => other.token === device.token)) return;
    await this.relay(PHONE_PUSH_RELAY_PATHS.unregister, { v: PHONE_PUSH_WIRE_VERSION, platform: device.platform, token: device.token });
  }

  private async dropRingFromRelay(device: StoredDevice): Promise<void> {
    if (!device.ringToken || this.registrations.some((other) => other.ringToken === device.ringToken)) return;
    await this.relay(PHONE_PUSH_RELAY_PATHS.unregister, { v: PHONE_PUSH_WIRE_VERSION, platform: "apns", token: device.ringToken });
  }

  private ringRegisterBody(device: StoredDevice) {
    return { v: PHONE_PUSH_WIRE_VERSION, platform: "apns", purpose: "call", token: device.ringToken, environment: device.environment };
  }

  private registerBody(device: StoredDevice) {
    return device.platform === "apns"
      ? { v: PHONE_PUSH_WIRE_VERSION, platform: "apns", token: device.token, environment: device.environment }
      : { v: PHONE_PUSH_WIRE_VERSION, platform: "fcm", token: device.token };
  }

  /** A live frame as the phone behind `key` takes it. Released phone apps hide an alert's words, when the person asked for
   * that, only on a finished reply, so a watch goes as one to a phone that never sent the `watch` field. */
  frameFor(key: string | undefined, payload: Record<string, unknown> | null): Record<string, unknown> | null {
    const alert = payload?.kind === "notify" ? payload.notification as Notification : undefined;
    if (!key || alert?.kind !== "watch" || this.devices.some((device) => device.key === key && device.watch !== undefined)) return payload;
    const { urgent: _urgent, pushLine: _pushLine, ...rest } = alert;
    return { ...payload, notification: { ...rest, kind: "done" } };
  }

  /**
   * A `notify` frame left this server as frame `seq`. Each registered phone that holds no live stream, wants this kind
   * and would have been shown the frame (`reaches`, the event stream's own audience rule) gets a push queued. Never
   * throws. With no account, the phone's registration is kept for a later send.
   */
  offer(frame: { notification: unknown; seq: number; directReply?: boolean }, reaches: (key: string) => boolean): void {
    try {
      if (!this.devices.length) return;
      const status = this.status();
      if (status === "off" || (status === "no-account" && this.warnedNoAccount)) return;
      const notification = pushableOf(frame.notification);
      if (!notification || !isWakeKind(notification.kind)) return;
      const room = this.options.room(notification), watched = notification.kind === "watch";
      const push = phonePushNotification(watched ? { ...notification, pushLine: undefined } : notification, room);
      if (!push) return;
      const lined = watched ? phonePushNotification(notification, room) : null;
      const collapseId = phonePushCollapseId(push.threadId, frame.seq);
      const { kind } = notification, urgent = notification.urgent !== undefined;
      // Each run of the server numbers its frames from another start. A reply uses its unique notification log id
      // so a delayed alert can never fetch a later message from the same thread.
      const id = (frame.notification as { id?: unknown }).id;
      const reply = kind === "done" && !notification.routine && !notification.pushLine
        && typeof id === "string" && z.uuidv4().safeParse(id).success ? id : undefined;
      const directReply = !!reply && frame.directReply === true && !room && notification.groupId === undefined;
      const job = { push, lined, kind, urgent, ...(kind === "done" && notification.routine ? { routine: true as const } : {}) };
      const now = this.now();
      for (const device of this.devices) {
        if (silenced(device, job) || (this.phonePausedUntil.get(device.key) ?? 0) > now || this.options.live(device.key) || !reaches(device.key)) continue;
        const slot = `${device.key}|${urgent ? `urgent ${kind}` : kind}|${push.threadId}`;
        const waiting = this.outbox.get(slot);
        if (!waiting && now - (this.lastBySlot.get(slot) ?? -Infinity) < PUSH_COALESCE_MS) continue;
        if (status === "no-account") {
          if (!this.roomFor(device.key, push.kind === "done" ? "other" : "ask", now)) continue;
          this.warnedNoAccount = true;
          this.log("[phone-push] A phone alert was skipped because no relay account is available. For serve --relay, run openmausbot account login --relay. For other serve modes, run openmausbot account login. On desktop, turn on Anywhere in Settings → Devices.");
          return;
        }
        let directReplyMark: symbol | undefined;
        if (directReply && device.pairing) {
          directReplyMark = this.directReplyMarks.get(device) ?? Symbol();
          this.directReplyMarks.set(device, directReplyMark);
        }
        this.outbox.set(slot, { ...job, reaches, key: device.key, slot, preview: reply, directReplyMark, ...(collapseId ? { collapseId } : {}), queuedAt: now, notBefore: waiting?.notBefore ?? now, attempts: waiting?.attempts ?? 0 });
      }
      if (status === "on") this.kick();
    } catch (error) {
      this.log(`[phone-push] could not queue a push: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Resolves once every push that is due has been tried. */
  async flush(): Promise<void> {
    while (this.draining) await this.draining;
  }

  /** Pushes waiting for a retry or the relay's pause. */
  pending(): number {
    return this.outbox.size;
  }

  private kick(): void {
    if (this.draining) return;
    this.draining = this.drain().finally(() => {
      this.draining = null;
      this.schedule();
    });
  }

  private schedule(): void {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
    if (!this.outbox.size) return;
    const due = Math.max(this.pausedUntil, Math.min(...[...this.outbox.values()].map((job) => job.notBefore)));
    if (due <= this.now()) {
      this.kick();
      return;
    }
    this.timer = this.timers.set(() => {
      this.timer = null;
      this.kick();
    }, Math.max(due - this.now(), 0));
  }

  private async drain(): Promise<void> {
    for (;;) {
      const now = this.now();
      if (now < this.pausedUntil) return;
      const job = [...this.outbox.values()].find((candidate) => candidate.notBefore <= now);
      if (!job) return;
      this.outbox.delete(job.slot);
      this.active = job;
      const outcome = await this.attempt(job, now).catch((error: unknown) => {
        this.log(`[phone-push] could not push: ${error instanceof Error ? error.message : String(error)}`);
        return "failed" as const;
      });
      const revoked = this.active !== job;
      this.active = undefined;
      if (!revoked && outcome === "retry") {
        const wait = PUSH_RETRY_MS[job.attempts];
        if (wait !== undefined && !this.outbox.has(job.slot)) this.outbox.set(job.slot, { ...job, attempts: job.attempts + 1, notBefore: this.now() + wait });
      }
      if (outcome === "paused") this.outbox.clear();
    }
  }

  private sendNotification(device: StoredDevice, job: Job) {
    const body = {
      v: PHONE_PUSH_WIRE_VERSION,
      token: device.token,
      ...(device.pairing ? { pairing: device.pairing } : {}),
      ...(job.collapseId ? { collapseId: job.collapseId } : {}),
      ...(device.botChannels?.includes(job.push.botId) && this.viaInstallation() ? { botChannel: true } : {}),
      notification: device.watch === true ? job.lined ?? job.push : job.push,
    };
    const preview = device.platform === "apns" && device.pairing ? job.preview : undefined;
    return this.relay(PHONE_PUSH_RELAY_PATHS.send, body, preview, !!job.directReplyMark && job.directReplyMark === this.directReplyMarks.get(device));
  }

  private async attempt(job: Job, now: number): Promise<PushOutcome> {
    const device = this.devices.find((candidate) => candidate.key === job.key);
    if (!device || !this.options.enabled()) return "gone";
    // The person switched this alert off on the phone while the push waited.
    if (silenced(device, job) || !job.reaches(job.key)) return "dropped";
    if (now - job.queuedAt > PUSH_MAX_AGE_MS) return "stale";
    // The phone connected while this waited: its stream delivers the frame itself.
    if (this.options.live(job.key)) return "live";
    // Near the hour's cap a finished reply gives way, so the asks and the urgent ones still get through.
    if (!this.roomFor(job.key, job.push.kind === "done" && !job.urgent ? "other" : "ask", now)) return "dropped";
    let target = device;
    let answer = await this.sendNotification(target, job);
    if (answer?.status === 404 && answer.code === PUSH_RELAY_ERRORS.unknownDevice) {
      if (this.active !== job || !job.reaches(job.key)) return "dropped";
      if (!this.devices.includes(device)) return "retry";
      const registered = await this.relay(PHONE_PUSH_RELAY_PATHS.register, this.registerBody(device));
      if (registered && registered.status < 300) {
        // The phone may have gone, or switched this alert off, while it registered again.
        const current = this.devices.find((candidate) => candidate.key === job.key);
        if (!current || !this.options.enabled()) return "gone";
        if (this.active !== job || silenced(current, job) || !job.reaches(job.key)) return "dropped";
        if (this.options.live(job.key)) return "live";
        if (current.token !== device.token) return "retry";
        target = current;
        answer = await this.sendNotification(target, job);
      }
    }
    if (!answer) return "retry";
    if (answer.status < 300) {
      this.noteSent(job.key, now);
      this.lastBySlot.set(job.slot, now);
      if (this.lastBySlot.size > 2_000) this.lastBySlot.clear();
      return "sent";
    }
    if (answer.status === 410 || answer.code === PUSH_RELAY_ERRORS.unregistered) {
      if (this.devices.includes(target)) this.discard(target);
      return "gone";
    }
    if (answer.status === 404 && answer.code === PUSH_RELAY_ERRORS.unknownDevice) return "retry";
    if (answer.code === PUSH_RELAY_ERRORS.unavailable || answer.status === 401 || answer.status === 404) return this.pause(RELAY_UNAVAILABLE_PAUSE_MS);
    // Over a limit: only this phone waits. Should the limit be the home's or the fleet's, each phone learns so once.
    if (answer.status === 429) {
      if (!this.devices.some(({ key, token }) => key === job.key && token === target.token)) return "dropped";
      this.throttle(job.key, answer.retryAfterMs);
      return "throttled";
    }
    if (answer.status >= 500) return "retry";
    return "failed";
  }

  private pause(ms: number): PushOutcome {
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + Math.min(Math.max(ms, 1_000), 6 * 60 * 60_000));
    return "paused";
  }

  /** Whether relay calls go to the control plane itself. A Cloud home's Admin checks the send body against its own copy
   * of the schema, which does not take `botChannel`. */
  private viaInstallation(): boolean {
    const access = this.options.access();
    return !!access && "credential" in access;
  }

  /** One POST to the relay; null when it could not be reached. The credential travels only in the Authorization header,
   * to the control plane's own origin, and is never logged. A Cloud home's goes to its Admin, signed with its bootstrap
   * secret, which never leaves this process: the same body, the same answers. */
  private async relay(path: string, body: unknown, preview?: string, directReply?: boolean): Promise<RelayAnswer | null> {
    const access = this.options.access();
    if (!access) return null;
    const request = "credential" in access
      ? { url: `${access.controlPlane}${path}`, init: { method: "POST", headers: { authorization: `Bearer ${access.credential}`, "content-type": "application/json", ...(preview ? { "x-omb-reply-preview": preview } : {}), ...(preview && directReply ? { "x-omb-direct-reply": "1" } : {}) }, body: JSON.stringify(body) } }
      : cloudHomePushRequest(access, path, body, this.now());
    if (!request) return null;
    try {
      const response = await this.fetchImpl(request.url, { ...request.init, redirect: "error", signal: AbortSignal.timeout(RELAY_TIMEOUT_MS) });
      const payload = await response.json().catch(() => null) as { error?: unknown } | null;
      const retryAfter = Number(response.headers.get("retry-after"));
      const code = typeof payload?.error === "string" ? payload.error : undefined;
      if (!("credential" in access) && (code === PUSH_RELAY_ERRORS.unavailable || (response.status === 404 && code !== PUSH_RELAY_ERRORS.unknownDevice))) {
        this.refusedUntil = this.now() + RELAY_UNAVAILABLE_PAUSE_MS;
      }
      return {
        status: response.status,
        ...(typeof payload?.error === "string" ? { code: payload.error } : {}),
        ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterMs: retryAfter * 1_000 } : {}),
      };
    } catch (error) {
      this.log(`[phone-push] the relay could not be reached: ${error instanceof Error ? error.name : "error"}`);
      return null;
    }
  }
}

/** A validated access pair, or null. */
export function phonePushAccess(controlPlane: unknown, credential: unknown): InstallationPushAccess | null {
  const origin = typeof controlPlane === "string" ? normalizeControlPlaneURL(controlPlane) : "";
  if (!origin || typeof credential !== "string" || !INSTALLATION_CREDENTIAL.test(credential)) return null;
  return { controlPlane: origin, credential };
}

/** Where this server's control-plane access comes from, first match wins: the desktop app's private message (its
 * credential lives in the OS store this process cannot read), OMB_PUSH_CREDENTIAL, a fleet's
 * OMB_INSTALLATION_CREDENTIAL, `openmausbot login`'s tunnel-account.json. OMB_CONTROL_PLANE_URL overrides the origin.
 * Last, a Cloud home (server/cloud-home.ts) with none of those: its Admin relays, signed with its bootstrap secret. */
export class PhonePushAccessSource {
  private desktop: InstallationPushAccess | null | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly options: { tunnelFile: string; defaultControlPlane?: string };
  private readonly cloudHome: CloudHomePushAccess | null;

  constructor(options: { env?: NodeJS.ProcessEnv; tunnelFile: string; defaultControlPlane?: string; cloudHome?: { adminOrigin: string; machineId: string; bootstrapSecret: string } | null }) {
    this.env = options.env ?? process.env;
    this.options = options;
    this.cloudHome = cloudHomePushAccess(options.cloudHome);
  }

  /** The desktop app's message: true when it was one. */
  receive(message: unknown): boolean {
    if (!message || typeof message !== "object" || (message as { type?: unknown }).type !== PHONE_PUSH_DESKTOP_MESSAGE) return false;
    const access = (message as { access?: unknown }).access;
    this.desktop = access && typeof access === "object"
      ? phonePushAccess((access as { controlPlane?: unknown }).controlPlane, (access as { credential?: unknown }).credential)
      : null;
    return true;
  }

  private controlPlane(): string {
    if (Object.hasOwn(this.env, "OMB_CONTROL_PLANE_URL")) return normalizeControlPlaneURL(this.env.OMB_CONTROL_PLANE_URL ?? "");
    return this.options.defaultControlPlane ?? DEFAULT_COMPANION_CONTROL_PLANE_URL;
  }

  current(): PhonePushAccess | null {
    if (this.desktop !== undefined) return this.desktop;
    const fromEnv = this.env[PHONE_PUSH_CREDENTIAL_ENV]?.trim() || this.env.OMB_INSTALLATION_CREDENTIAL?.trim();
    if (fromEnv) return phonePushAccess(this.controlPlane(), fromEnv);
    let document: unknown;
    try {
      document = JSON.parse(readFileSync(this.options.tunnelFile, "utf8"));
    } catch {
      return this.cloudHome;
    }
    const credential = document && typeof document === "object" ? (document as Record<string, unknown>)[COMPANION_INSTALLATION_CREDENTIAL_FIELD] : undefined;
    return phonePushAccess(this.controlPlane(), credential) ?? this.cloudHome;
  }
}
