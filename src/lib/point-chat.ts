// Show and tell's little chat (src/components/point): which bot it asks, what one send carries, and the reply as the
// live events tell it. The input page is the only sender: it asks in the bot's own quiet Show and tell conversation,
// attaches each capture's picture and sends the words with every capture as one message.
import { composeMessage, type ImageAttachment } from "./composer-attachments";
import { readLastConversation } from "./last-conversation";
import { randomUuid } from "./random-uuid";
import { sameScreenPick, type ScreenPick } from "../../shared/screen-pick";
import type { DemonstrationPick } from "../../shared/demonstration";
import { t } from "./i18n";
import { POINT_LIMITS } from "../../shared/app-frame/point";
import { pictureForUpload, pictureRegion } from "./point-picture";
import { api } from "@/state/api";

export const POINT_BOT_KEY = "openmausbot.pointBot.v1";
/** Each bot's Show and tell conversation, by bot id. */
export const POINT_THREADS_KEY = "openmausbot.pointThreads.v1";
/** Where a new Show and tell exchange goes: the bot's main chat, one reused Show and tell conversation, or a new one. */
export const POINT_DESTINATION_KEY = "openmausbot.pointDestination.v1";

export type PointDestination = "main" | "reused" | "new";
export const POINT_DESTINATIONS: readonly PointDestination[] = ["main", "reused", "new"];

export function readPointDestination(key = POINT_DESTINATION_KEY): PointDestination {
  try {
    const saved = globalThis.localStorage?.getItem(key);
    return saved === "main" || saved === "reused" || saved === "new" ? saved : "reused";
  } catch {
    return "reused";
  }
}

export function rememberPointDestination(destination: PointDestination, key = POINT_DESTINATION_KEY): void {
  try {
    globalThis.localStorage?.setItem(key, destination);
  } catch {
    // A page without storage keeps the default destination next time.
  }
}

export function pointBotKey(scope?: string): string {
  return scope ? `${POINT_BOT_KEY}.${scope}` : POINT_BOT_KEY;
}

export interface PointBot {
  id: string;
  name: string;
  color?: string;
  hidden?: boolean;
  chiefOfStaff?: boolean;
  defaultBot?: { person?: string } | null;
  avatarUrl?: string | null;
  mainThreadId?: string;
  threadId?: string;
  tasks?: Array<{
    threadId: string;
    busy?: boolean;
    activity?: string;
    quiet?: boolean;
    sharedChat?: boolean;
    closed?: boolean;
    archived?: boolean;
    closedBy?: unknown;
    archivedAt?: number;
  }>;
  [key: string]: unknown;
}

/** The bot a point goes to: the one last asked from here, else the one open in the app's window, else MausBot, this
 * computer's own helper, else the Chief. */
export function pointBot<T extends PointBot>(bots: readonly T[], last: string | null = readPointBot(), open: string | null = readLastConversation()): T | null {
  const shown = bots.filter((bot) => !bot.hidden || bot.defaultBot);
  return (last ? shown.find((bot) => bot.id === last) : undefined)
    ?? (open ? shown.find((bot) => bot.id === open) : undefined)
    ?? shown.find((bot) => bot.defaultBot && !bot.defaultBot.person?.trim())
    ?? shown.find((bot) => bot.chiefOfStaff)
    ?? shown[0]
    ?? null;
}

export function readPointBot(key = POINT_BOT_KEY): string | null {
  try {
    return globalThis.localStorage?.getItem(key) || null;
  } catch {
    return null;
  }
}

export function rememberPointBot(id: string, key = POINT_BOT_KEY): void {
  try {
    globalThis.localStorage?.setItem(key, id);
  } catch {
    // A page without storage asks the default bot next time.
  }
}

/** One capture waiting in the input as a chip: its pick, and its picture once the helper made one. */
export interface PointCapture {
  id: number;
  pick: ScreenPick;
  app: string | null;
  icon?: string | null;
  wholeScreen?: boolean;
  picture?: { bytes: Uint8Array; url: string; width: number; height: number };
  /** Why there is no picture: Screen Recording is off, or the capture failed. */
  missing?: "no-access" | "failed";
}

/** A finished screen recording waiting in the input: its pick, the frames its steps name, and its video to play. */
export interface PointRecording {
  id: number;
  pick: DemonstrationPick;
  frames: Array<{ name: string; bytes: Uint8Array; url: string }>;
  video: string | null;
  app: string | null;
}

/** Captures in the order they were made, at most as many as one message may point at. The same thing pointed at
 * again takes the earlier chip's place, with the newer picture. */
export function addCapture(list: readonly PointCapture[], next: PointCapture): PointCapture[] {
  if (list.some((each) => each.id === next.id)) return list.map((each) => (each.id === next.id ? { ...each, ...next } : each));
  const same = list.findIndex((each) => sameScreenPick(each.pick, next.pick));
  if (same >= 0) return list.map((each, index) => (index === same ? next : each));
  return list.length >= POINT_LIMITS.perMessage ? [...list] : [...list, next];
}

/** A picture's file name, which the pick names it by: the app and the capture's number, nothing else. */
export function pictureName(capture: Pick<PointCapture, "id" | "app">): string {
  const app = (capture.app ?? "").normalize("NFKD").replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return `${app || "screen"}-${capture.id}.jpg`;
}

export interface PointThread {
  botId: string;
  threadId: string;
}

function savedThreads(key: string): Record<string, string> {
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(key) ?? "{}") as unknown;
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved as Record<string, string> : {};
  } catch {
    return {};
  }
}

type PointTask = NonNullable<PointBot["tasks"]>[number];

function isOpenTask(task: PointTask): boolean {
  return !task.closed && !task.archived && !task.closedBy && task.archivedAt == null;
}

function reusableQuietThread(bot: Pick<PointBot, "tasks">): string | null {
  const open = bot.tasks?.filter((task) => task.quiet === true && isOpenTask(task));
  return open?.at(-1)?.threadId ?? null;
}

function mainThreadOf(bot: Pick<PointBot, "mainThreadId" | "threadId" | "tasks">): string | null {
  if (typeof bot.mainThreadId === "string" && bot.mainThreadId) return bot.mainThreadId;
  const shared = bot.tasks?.find((task) => task.sharedChat === true && isOpenTask(task))?.threadId;
  if (shared) return shared;
  if (typeof bot.threadId === "string" && bot.threadId) return bot.threadId;
  return null;
}

/** The conversation a Show and tell exchange goes to: the bot's main chat, its reused quiet Show and tell conversation
 * (default on both local and self-hosted servers), or a brand-new quiet conversation each time. */
export async function pointThreadFor(
  bot: Pick<PointBot, "id" | "mainThreadId" | "threadId" | "tasks">,
  sendId: string,
  signal?: AbortSignal,
  key = POINT_THREADS_KEY,
  paired?: import("../../shared/point-and-ask").PointCardBridge["paired"],
  destination: PointDestination = "reused",
): Promise<PointThread> {
  signal?.throwIfAborted();
  if (destination === "main") {
    const main = mainThreadOf(bot);
    if (main) return { botId: bot.id, threadId: main };
  }
  const usesPicker = Boolean(paired?.list || paired?.create);
  if (usesPicker) {
    if (destination !== "new") {
      const quiet = reusableQuietThread(bot);
      if (quiet) return { botId: bot.id, threadId: quiet };
    }
    const threadId = await paired?.create?.(bot.id, sendId);
    signal?.throwIfAborted();
    if (!threadId) throw new PointSendCancelled();
    return { botId: bot.id, threadId };
  }
  if (destination !== "new") {
    const saved = savedThreads(key)[bot.id];
    if (saved && bot.tasks?.some((task) => task.threadId === saved && isOpenTask(task))) {
      return { botId: bot.id, threadId: saved };
    }
    const quiet = reusableQuietThread(bot);
    if (quiet) {
      try {
        globalThis.localStorage?.setItem(key, JSON.stringify({ ...savedThreads(key), [bot.id]: quiet }));
      } catch {
        // Without storage the bot's open quiet thread is still found on the next ask.
      }
      return { botId: bot.id, threadId: quiet };
    }
  }
  const made = await api<{ task?: { threadId?: string } }>(`/api/bots/${encodeURIComponent(bot.id)}/tasks`, {
    method: "POST",
    body: JSON.stringify({ select: false, quiet: true, sendId, title: t("point.thread.title") }),
    timeoutMs: 15_000, signal,
  });
  signal?.throwIfAborted();
  const threadId = made.task?.threadId;
  if (!threadId) throw new Error("no conversation");
  if (destination !== "new") {
    try {
      globalThis.localStorage?.setItem(key, JSON.stringify({ ...savedThreads(key), [bot.id]: threadId }));
    } catch {
      // Without storage the next ask makes another one.
    }
  }
  return { botId: bot.id, threadId };
}

async function upload(capture: PointCapture, uploadId: string, signal: AbortSignal): Promise<ImageAttachment | null> {
  const picture = await pictureForUpload(capture);
  if (!picture) return null;
  const saved = await api<{ path: string; mime: string; bytes: number }>(`/api/attachments?uploadId=${encodeURIComponent(uploadId)}`, {
    method: "POST",
    headers: { "content-type": "image/jpeg" },
    body: picture.bytes as BodyInit,
    timeoutMs: 30_000, signal,
  });
  return { kind: "image", id: randomUuid(), path: saved.path, name: pictureName(capture), size: saved.bytes, mime: saved.mime };
}

/** The words and every capture as one message: each picture attached, each pick naming its picture. */
export interface PointDelivery {
  id: string;
  abort: AbortController;
  uploads: Map<number, { id: string; image?: ImageAttachment | null }>;
  frames: Map<string, { id: string; image?: ImageAttachment }>;
}

export function pointDelivery(): PointDelivery {
  return { id: randomUuid(), abort: new AbortController(), uploads: new Map(), frames: new Map() };
}

async function uploadFrame(frame: PointRecording["frames"][number], uploadId: string, signal: AbortSignal): Promise<ImageAttachment> {
  const saved = await api<{ path: string; mime: string; bytes: number }>(`/api/attachments?uploadId=${encodeURIComponent(uploadId)}`, {
    method: "POST",
    headers: { "content-type": "image/jpeg" },
    body: frame.bytes as BodyInit,
    timeoutMs: 30_000, signal,
  });
  return { kind: "image", id: randomUuid(), path: saved.path, name: frame.name, size: saved.bytes, mime: saved.mime };
}

/** A recording's frames, each uploaded once however often the send is tried, and its pick naming only those that
 * went up. */
async function recordingParts(recording: PointRecording, delivery: PointDelivery): Promise<{ images: ImageAttachment[]; pick: DemonstrationPick }> {
  const images: ImageAttachment[] = [];
  for (const frame of recording.frames) {
    const key = `${recording.id}:${frame.name}`;
    let saved = delivery.frames.get(key);
    if (!saved) { saved = { id: randomUuid() }; delivery.frames.set(key, saved); }
    saved.image ??= await uploadFrame(frame, saved.id, delivery.abort.signal);
    images.push(saved.image);
  }
  const sent = new Set(images.map((image) => image.name));
  return { images, pick: { ...recording.pick, steps: recording.pick.steps.map(({ picture, ...step }) => (picture && sent.has(picture) ? { ...step, picture } : step)) } };
}

export class PointSendCancelled extends Error {}

export async function sendPoint(thread: PointThread, words: string, captures: readonly PointCapture[], delivery: PointDelivery, recording: PointRecording | null = null,
  paired?: import("../../shared/point-and-ask").PointCardBridge["paired"]): Promise<void> {
  if (paired) {
    const { signal } = delivery.abort;
    const pictures: Uint8Array[] = [];
    const pointed: Array<ScreenPick | DemonstrationPick> = [];
    for (const capture of captures) {
      signal.throwIfAborted();
      const picture = await pictureForUpload(capture);
      if (picture) pictures.push(picture.bytes);
      pointed.push(picture ? { ...capture.pick, picture: pictureName(capture),
        ...(picture.region ? { pictureRect: picture.region } : {}) } : capture.pick);
    }
    if (recording) {
      const frames = new Map(recording.frames.map(frame => [frame.name, frame.bytes]));
      const steps = recording.pick.steps.map(({ picture, ...step }) => {
        const bytes = picture && frames.get(picture);
        if (!bytes) return step;
        pictures.push(bytes);
        return { ...step, picture };
      });
      pointed.push({ ...recording.pick, steps });
    }
    signal.throwIfAborted();
    const cancel = () => paired.cancel();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      if (!await paired.send({ ...thread, deliveryId: delivery.id, text: words, pointed, pictures })) throw new PointSendCancelled();
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    return;
  }
  const images = await Promise.all(captures.map(async capture => {
    let saved = delivery.uploads.get(capture.id);
    if (!saved) { saved = { id: randomUuid() }; delivery.uploads.set(capture.id, saved); }
    if (saved.image === undefined) saved.image = await upload(capture, saved.id, delivery.abort.signal);
    return saved.image;
  }));
  const shown = recording ? await recordingParts(recording, delivery) : null;
  const attached = [...images.filter((image): image is ImageAttachment => Boolean(image)), ...(shown?.images ?? [])];
  const pointed: Array<ScreenPick | DemonstrationPick> = captures.map((capture, index) => (images[index] ? { ...capture.pick, picture: images[index]!.name, ...(capture.wholeScreen === false ? { pictureRect: pictureRegion(capture.pick) } : {}) } : capture.pick));
  if (shown) pointed.push(shown.pick);
  delivery.abort.signal.throwIfAborted();
  await api(`/api/bots/${encodeURIComponent(thread.botId)}/messages`, {
    method: "POST",
    body: JSON.stringify({ text: composeMessage(words, attached), threadId: thread.threadId, sendId: delivery.id, ...(pointed.length ? { pointed } : {}) }),
    timeoutMs: 30_000, signal: delivery.abort.signal,
  });
}

/** One line of the little chat. */
export interface PointLine {
  id: string;
  role: "user" | "bot";
  text: string;
  /** The app the person's first capture came from, and its icon, shown beside their line. */
  app?: string | null;
  icon?: string | null;
}

/** What the chat shows about the bot now: working on it (with any words streamed so far), waiting on the person in the
 * app, or done. */
export interface PointReply {
  state: "idle" | "working" | "needs-you" | "failed";
  streaming: string;
}

/** Rows that wait for the person's answer in the app. */
const ASKS: ReadonlySet<string> = new Set(["options", "secret", "signin", "connector"]);

interface Frame {
  kind?: string;
  threadId?: string;
  message?: { id?: string; role?: string; kind?: string; text?: string };
  event?: { type?: string; threadId?: string; streamKind?: string; delta?: string; itemType?: string; text?: string; ok?: boolean };
}

/** The chat after one live frame of its conversation; frames of other conversations change nothing. */
export function pointFrame(lines: PointLine[], reply: PointReply, frame: Frame, threadId: string): { lines: PointLine[]; reply: PointReply } {
  const same = { lines, reply };
  if (frame.kind === "runtime" && frame.event?.threadId === threadId) {
    const event = frame.event;
    if (event.type === "turn.started") return { lines: same.lines, reply: { state: "working", streaming: "" } };
    if (event.type === "content.delta" && event.streamKind === "assistant_text") {
      return { lines: same.lines, reply: { state: "working", streaming: reply.streaming + (event.delta ?? "") } };
    }
    if (event.type === "request.opened") return { lines: same.lines, reply: { ...reply, state: "needs-you" } };
    if (event.type === "turn.completed") return { lines: same.lines, reply: { state: event.ok === false && !reply.streaming ? "failed" : "idle", streaming: "" } };
    return same;
  }
  if ((frame.kind === "message" || frame.kind === "message.patch") && frame.threadId === threadId) {
    const message = frame.message;
    if (!message?.id || message.role !== "bot" || message.kind !== "text" || !message.text?.trim()) {
      // A question or an approval waits for the person: the chat says so and sends them to the app.
      if (message?.role === "bot" && ASKS.has(message.kind ?? "")) return { lines: same.lines, reply: { ...reply, state: "needs-you" } };
      return same;
    }
    const line: PointLine = { id: message.id, role: "bot", text: message.text };
    const at = lines.findIndex((each) => each.id === message.id);
    // An edit to an earlier message of the conversation is not part of this exchange.
    if (at < 0 && frame.kind === "message.patch") return same;
    const next = at >= 0 ? lines.map((each, index) => (index === at ? line : each)) : [...lines, line];
    return { lines: next, reply: { state: reply.state === "needs-you" ? "needs-you" : reply.state, streaming: "" } };
  }
  return same;
}
