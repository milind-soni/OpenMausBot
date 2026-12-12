// Point and ask's little chat (src/components/point): which bot it asks, what one send carries, and the reply as the
// live events tell it. The input page is the only sender: it makes a new quiet conversation, attaches each capture's
// picture and sends the words with every capture as one message.
import { composeMessage, type ImageAttachment } from "./composer-attachments";
import { readLastConversation } from "./last-conversation";
import { randomUuid } from "./random-uuid";
import { sameScreenPick, screenPickTitle, type ScreenPick } from "../../shared/screen-pick";
import { POINT_LIMITS } from "../../shared/app-frame/point";
import { api } from "@/state/api";

export const POINT_BOT_KEY = "openmausbot.pointBot.v1";

export interface PointBot {
  id: string;
  name: string;
  color?: string;
  hidden?: boolean;
  chiefOfStaff?: boolean;
  defaultBot?: { person?: string } | null;
  avatarUrl?: string | null;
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

export function readPointBot(): string | null {
  try {
    return globalThis.localStorage?.getItem(POINT_BOT_KEY) || null;
  } catch {
    return null;
  }
}

export function rememberPointBot(id: string): void {
  try {
    globalThis.localStorage?.setItem(POINT_BOT_KEY, id);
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
  picture?: { bytes: Uint8Array; url: string; width: number; height: number };
  /** Why there is no picture: Screen Recording is off, or the capture failed. */
  missing?: "no-access" | "failed";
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

/** A new conversation for this point, titled "App: element", that the app's window does not switch to. */
export async function openPointThread(botId: string, first: ScreenPick | undefined, sendId: string): Promise<PointThread> {
  const title = first ? screenPickTitle(first) : "";
  const made = await api<{ task?: { threadId?: string } }>(`/api/bots/${encodeURIComponent(botId)}/tasks`, {
    method: "POST",
    body: JSON.stringify({ select: false, sendId, ...(title ? { title } : {}) }),
    timeoutMs: 15_000,
  });
  const threadId = made.task?.threadId;
  if (!threadId) throw new Error("no conversation");
  return { botId, threadId };
}

async function upload(capture: PointCapture): Promise<ImageAttachment | null> {
  if (!capture.picture) return null;
  const saved = await api<{ path: string; mime: string; bytes: number }>(`/api/attachments?uploadId=${encodeURIComponent(randomUuid())}`, {
    method: "POST",
    headers: { "content-type": "image/jpeg" },
    body: capture.picture.bytes as BodyInit,
    timeoutMs: 30_000,
  });
  return { kind: "image", id: randomUuid(), path: saved.path, name: pictureName(capture), size: saved.bytes, mime: saved.mime };
}

/** The words and every capture as one message: each picture attached, each pick naming its picture. */
export async function sendPoint(thread: PointThread, words: string, captures: readonly PointCapture[], sendId: string): Promise<void> {
  const images = await Promise.all(captures.map(upload));
  const attached = images.filter((image): image is ImageAttachment => Boolean(image));
  const pointed = captures.map((capture, index) => (images[index] ? { ...capture.pick, picture: images[index]!.name } : capture.pick));
  await api(`/api/bots/${encodeURIComponent(thread.botId)}/messages`, {
    method: "POST",
    body: JSON.stringify({ text: composeMessage(words, attached), threadId: thread.threadId, sendId, ...(pointed.length ? { pointed } : {}) }),
    timeoutMs: 30_000,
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
export function pointFrame(lines: readonly PointLine[], reply: PointReply, frame: Frame, threadId: string): { lines: PointLine[]; reply: PointReply } {
  const same = { lines: [...lines], reply };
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
    const next = at >= 0 ? lines.map((each, index) => (index === at ? line : each)) : [...lines, line];
    return { lines: next, reply: { state: reply.state === "needs-you" ? "needs-you" : reply.state, streaming: "" } };
  }
  return same;
}
