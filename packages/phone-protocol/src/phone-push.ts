/** Closed-app phone alerts, version 1: what a paired phone sends its computer or Cloud, what that server sends the push
 * relay in the hosted control plane (cloudflare/control-plane), and what the phone receives from Apple or Google.
 *
 * A push carries the alert's kind, a title built from the bot's and room's names, opaque ids and the phone's own tag for
 * the computer. It never carries message text, a reply, a file path or a secret the server holds. The free texts are the
 * line a person may write on a routine for this, made one line of at most 100 characters and otherwise sent as written,
 * a path or secret included, and, to a phone that registered `watch: true`, the title of what a bot watches, cut the same
 * way. The phone fetches the content from its computer when it opens. */

export const PHONE_PUSH_WIRE_VERSION = 1 as const;

/** The phone's own route on its computer or Cloud: `PUT` registers or updates, `GET` reads back, `DELETE` removes. Keyed
 * by what authenticated the request (a paired session, or the device the companion vouched for), never by the body. */
export const PHONE_PUSH_ROUTE = "/api/push/device";

/** The phone's `PUT`, keyed like `PHONE_PUSH_ROUTE`: whether it reads the event streams it holds open. A new stream is read. */
export const PHONE_PRESENCE_ROUTE = "/api/push/presence";

/** `PUT /api/push/presence`, from the phone: `away` while it is off screen with its stream still open, so it is pushed. */
export interface PhonePresence {
  away: boolean;
}

/** The relay's paths, under the control plane's origin. Each takes `Authorization: Bearer <omb_install_…>`. */
export const PHONE_PUSH_RELAY_PATHS = {
  register: "/v1/installations/self/push/register",
  unregister: "/v1/installations/self/push/unregister",
  send: "/v1/installations/self/push/send",
  ring: "/v1/installations/self/push/ring",
} as const;

export const PUSH_PLATFORMS = ["apns", "fcm"] as const;
export type PushPlatform = (typeof PUSH_PLATFORMS)[number];
export type ApnsEnvironment = "production" | "sandbox";

/** An APNs device token as the phone hands it over: lowercase hex. */
export const APNS_TOKEN = /^[0-9a-f]{64,200}$/;
/** An FCM registration token. */
export const FCM_TOKEN = /^[A-Za-z0-9_:-]{64,4096}$/;
/** The phone's opaque tag for one saved computer, echoed in every push so a tap opens the right one. */
export const PAIRING_TAG = /^[A-Za-z0-9_-]{8,64}$/;
/** The notification identifier a push carries: at most 64 bytes, APNs' limit for `apns-collapse-id`. */
export const PUSH_COLLAPSE_ID = /^[A-Za-z0-9._:-]{1,64}$/;
export const PUSH_ID = /^[\w-]{1,120}$/;
export const PUSH_NAME_MAX = 80;
/** The most bots one registration can name in `botChannels`. Both full lists of UUID ids and the longest FCM token stay
 * inside the 32 KB body the computer takes. */
export const PUSH_BOT_CHANNELS_MAX = 200;
/** The most bots one registration can mute in `mutedBots`, the same bound as `botChannels`. */
export const PUSH_MUTED_BOTS_MAX = 200;
export const PUSH_TITLE_MAX = 200;

/** The kinds a closed app is woken for: a bot waits on the person (approval, question, sign-in), or a reply is ready.
 * A bot's suggestion, what it watches and the brief are sent as `done`. Everything else reaches the phone only while it is connected. */
export const PUSH_KINDS = ["approval", "question", "sign-in", "done"] as const;
export type PushKind = (typeof PUSH_KINDS)[number];
/** What a registration's `kinds` may list: the alert kinds, and `call`, the phone's Let bots call me (see `PhoneRing`). */
export const PUSH_REGISTRATION_KINDS = [...PUSH_KINDS, "call"] as const;
export type PushRegistrationKind = (typeof PUSH_REGISTRATION_KINDS)[number];

/** `PUT /api/push/device`, from the phone. */
export interface PhonePushRegistration {
  platform: PushPlatform;
  token: string;
  /** APNs only: `sandbox` for a development build. */
  environment?: ApnsEnvironment;
  pairing?: string;
  /** The kinds this phone wants pushed, from its own notification switches. Absent: all of `PUSH_KINDS`. Empty: no listed kinds,
   * the registration is kept. `call`: bots may ring this phone (never part of the default). */
  kinds?: PushRegistrationKind[];
  /** APNs only: the app's PushKit VoIP token (hex), sent only while Let bots call me is on and `call` is in `kinds`. The
   * server registers it with the relay as purpose `call`. Android rings through `token`. */
  ringToken?: string;
  /** FCM only: the bots (ids) that have a notification channel of their own on this phone, `bot_messages.<botId>`.
   * A push for one of them is sent on it, so the person can give that bot its own sound. Absent: none. */
  botChannels?: string[];
  /** The bots (ids) whose alerts the person switched off on this phone. No alert push is sent for them (Live Activity
   * and ongoing-notification updates still are). Absent: none. */
  mutedBots?: string[];
  /** `false`: no push for a scheduled routine run's report (a `done` the server marks `routine`), while replies in a
   * chat still follow `kinds`. Absent: true. Send it only to a computer whose readback lists `routineReports`. */
  routineReports?: boolean;
  /** `false`: no push for a bot's suggestion, urgent or not. `true`: an urgent one is pushed even without `done` in
   * `kinds`. Absent: suggestions follow `done`. Send it only to a computer whose readback lists `suggestions`. */
  suggestions?: boolean;
  /** The same for what a bot watches in an app (`watch`), apart from `suggestions`: `false`: no push, urgent or not.
   * `true`: an urgent one is pushed even without `done` in `kinds`. Absent: it follows `done`, and a connected phone
   * gets a `watch` frame as `done`, so an app that knows the kind always sends this. Send it only to a computer whose
   * readback lists `watch`. */
  watch?: boolean;
  /** Explicit opt-in to scheduled reports even without `done` in kinds. Only send to a computer whose device
   * readback lists this field. Never infer consent from routineReports. A false routineReports still wins. */
  reportsWithoutChat?: boolean;
}

/** Whether pushes can leave this server at all: `off` until the owner switches phone push on, `no-account` while it
 * holds no installation credential to reach the relay with. */
export type PhonePushState = "on" | "off" | "no-account";

/** A registration as the phone may read it back: never the token, never another phone's. */
export interface PublicPushDevice {
  platform: PushPlatform;
  environment: ApnsEnvironment;
  pairing?: string;
  kinds: PushRegistrationKind[];
  /** Whether this computer can ring this phone now (it took `call` and, on iPhone, the ring token). A computer that
   * rings always lists it. */
  ring?: boolean;
  /** FCM only: the bots registered with a channel of their own. A computer that takes `botChannels` always lists it
   * (maybe empty), so a phone sends its list only to one that answers with it. */
  botChannels?: string[];
  /** The bots muted on this phone. A computer that takes `mutedBots` always lists it (maybe empty), so a phone sends
   * its list only to one that answers with it. */
  mutedBots?: string[];
  /** Whether scheduled routine run reports are pushed. A computer that takes `routineReports` always lists it, so a phone
   * sends it only to one that answers with it. */
  routineReports?: boolean;
  /** Whether bots' suggestions are pushed (absent from the registration reads as true). A computer that takes
   * `suggestions` always lists it, so a phone sends it only to one that answers with it. */
  suggestions?: boolean;
  /** Whether what bots watch is pushed (absent from the registration reads as true). A computer that takes `watch` always
   * lists it, so a phone sends it only to one that answers with it. */
  watch?: boolean;
  /** Present when this computer supports a separate opt-in for reports while chat replies are muted. */
  reportsWithoutChat?: boolean;
  updatedAt: number;
}

/** What every `/api/push/device` answer carries. */
export interface PhonePushAnswer {
  push: PhonePushState;
  device: PublicPushDevice | null;
}

/** What the push carries beside its title. */
export interface PhonePushNotification {
  kind: string;
  title: string;
  botId: string;
  botName: string;
  threadId: string;
  roomId?: string;
  roomName?: string;
}

export interface PushRelaySendRequest {
  v: typeof PHONE_PUSH_WIRE_VERSION;
  token: string;
  pairing?: string;
  collapseId?: string;
  /** The phone has a channel of the bot's own: a bot message goes on it instead of the shared one (Android only). */
  botChannel?: true;
  notification: PhonePushNotification;
}

/** The data the phone app reads from a push: `body` on both platforms (APNs custom key, FCM data as JSON). */
export interface PhonePushData {
  v: typeof PHONE_PUSH_WIRE_VERSION;
  kind: string;
  botId: string;
  botName: string;
  threadId: string;
  roomId?: string;
  roomName?: string;
  pairing?: string;
}

/** The relay's error codes a server acts on. Anything else is transient. */
export const PUSH_RELAY_ERRORS = {
  unknownDevice: "push_device_unknown",
  unregistered: "push_device_unregistered",
  unavailable: "push_unavailable",
} as const;

/** `openmaus.<threadId>.<seq>`, the identifier the phone gives the notification the live stream would post for the
 * same frame, so a push and that notification replace each other. Undefined when it would not fit. */
export function phonePushCollapseId(threadId: string, seq: number): string | undefined {
  const id = `openmaus.${threadId}.${seq}`;
  return Number.isSafeInteger(seq) && seq >= 0 && PUSH_COLLAPSE_ID.test(id) ? id : undefined;
}

export function isPushKind(kind: string): kind is PushKind {
  return (PUSH_KINDS as readonly string[]).includes(kind);
}

export function validPushToken(platform: PushPlatform, token: string): boolean {
  return platform === "apns" ? APNS_TOKEN.test(token) : FCM_TOKEN.test(token);
}

/** The phone's Live Activity and ongoing-notification registration on its computer or Cloud: `PUT` replaces it whole,
 * `GET` reads it back, `DELETE` removes it. Keyed like `PHONE_PUSH_ROUTE`. */
export const PHONE_ACTIVITY_ROUTE = "/api/push/activity";
export const PHONE_ACTIVITY_RELAY_PATH = "/v1/installations/self/push/activity";

/** What a bot's activity shows: it needs the person, or it is working. */
export type ActivityKind = "needsYou" | "working";
/** What a bot that needs the person waits for, as the phone's content state version 1 names it. */
export type ActivityAsk = "approval" | "question" | "signIn" | "other";
export const ACTIVITY_ASKS: readonly ActivityAsk[] = ["approval", "question", "signIn", "other"];

/** The phone's words for an activity's status line in content state version 1 ("Working", "Needs your approval"):
 * no name, it sits under the bot's name. */
export interface ActivityStatuses {
  working: string;
  needsYou: Record<ActivityAsk, string>;
}
export type ActivityEvent = "start" | "update" | "end";

/** The most choices a pushed activity carries, and the longest: the island draws short pills, and an APNs payload is 4 KB. */
export const ACTIVITY_ANSWERS_MAX = 3;
export const ACTIVITY_ANSWER_MAX = 60;

/** The card a pushed activity's choices answer. */
export interface ActivityRequest {
  threadId: string;
  requestId: string;
  /** A tool permission: a choice allows or denies it. Otherwise the choice's own words are the answer. */
  permission: boolean;
}

/** One of the waiting card's own options, as a button on the pushed activity. */
export interface ActivityAnswer {
  label: string;
  /** It turns the ask down: the phone draws it quiet. */
  refusal: boolean;
}

/** How the phone draws a bot: its colour, body gradient and mascot body, as its own widgets do. */
export interface ActivityVisual {
  color: string;
  gradient: string[];
  body: string;
}

/** `PUT /api/push/activity`, from the phone. */
export interface PhoneActivityRegistration {
  /** The app's URL scheme, for the chat link a pushed activity opens. */
  scheme: "openmausbot" | "openmausbot-dev" | "openmausbot-next";
  /** The phone's own words, with `{name}` where the bot's name goes: "{name} needs you", "{name} is working". */
  headlines: Record<ActivityKind, string>;
  /** iOS: the app's Live Activity push-to-start token (hex). */
  startToken?: string;
  /** iOS: each running Live Activity's own update token (hex), by bot. */
  activities?: Array<{ botId: string; token: string }>;
  /** iOS: how each bot the phone knows is drawn, so a pushed activity looks like the app's own. */
  visuals?: Record<string, ActivityVisual>;
  fallbackVisual?: ActivityVisual;
  /** Android: send the device's FCM token the ongoing "working" notification's data messages. */
  ongoing?: boolean;
  /** Which kinds the phone wants, from its Settings switches. Absent: both. */
  kinds?: ActivityKind[];
  /** The status words for content state version 1. A phone that registers them draws version 1, and a pushed
   * activity is sent in it; without them the earlier shape (`headline`) is sent. */
  statuses?: ActivityStatuses;
  /** The phone answers a card from the buttons of a pushed activity: with `statuses`, a pushed ask carries its
   * `request` and `answers`. */
  answers?: boolean;
}

/** What the server sends the relay for one activity change. */
export interface PushRelayActivityRequest {
  v: typeof PHONE_PUSH_WIRE_VERSION;
  token: string;
  event: ActivityEvent;
  /** A push-to-start `start` only, where ActivityKit requires one. An update or an end never alerts: an alerting
   * update lights the screen and expands the Dynamic Island. */
  alert?: boolean;
  activity: {
    botId: string;
    botName: string;
    kind: ActivityKind;
    headline: string;
    since: number;
    link: string;
    /** Content state version 1, for a phone that registered `statuses`: all four, or none. */
    version?: 1;
    ask?: ActivityAsk;
    status?: string;
    waiting?: number;
    /** Version 1 `needsYou` only, for a phone that registered `answers`: the waiting card and its choices, both or
     * neither. The choices are the card's own option labels, never the question or any other message text. */
    request?: ActivityRequest;
    answers?: ActivityAnswer[];
  } & ActivityVisual;
}

/** A bot rings its owner's phone for a Live call (docs/phone-push.md "Rings"). A ring lasts this long. */
export const RING_MS = 30_000;
/** The phone's answer, `POST /api/live/ring/:id`. An unknown, expired or other phone's ring answers 404. */
export const PHONE_RING_ROUTE = /^\/api\/live\/ring\/([\w-]{1,120})$/;
export const RING_ANSWERS = ["answered", "declined", "missed"] as const;
export type RingAnswer = (typeof RING_ANSWERS)[number];
/** What the bot is told: the phone's answer, or `unavailable` (no ring-capable phone, a limit, the relay refused). */
export type RingOutcome = RingAnswer | "unavailable";

/** `POST /api/live/ring/:id`, from the phone. `answered` is followed by its ordinary `POST /api/live/session`. */
export interface PhoneRingAnswerBody {
  answer: RingAnswer;
}

/** One ring as the relay carries it: names and ids only, never the bot's reason or any message text. */
export interface PhoneRing {
  id: string;
  botId: string;
  botName: string;
  threadId: string;
  pairing?: string;
  /** When the ring is over (epoch ms). */
  expiresAt: number;
}

/** What the server sends the relay for one ring (`PHONE_PUSH_RELAY_PATHS.ring`). */
export interface PushRelayRingRequest {
  v: typeof PHONE_PUSH_WIRE_VERSION;
  token: string;
  platform: PushPlatform;
  ring: PhoneRing;
}

/** What the phone reads: APNs `omb` (a PushKit VoIP push), or FCM `body` as JSON beside `type: "call"`. */
export interface PhoneRingData extends PhoneRing {
  v: typeof PHONE_PUSH_WIRE_VERSION;
  kind: "call";
}
