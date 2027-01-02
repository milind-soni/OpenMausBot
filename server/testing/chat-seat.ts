import { Chat } from "../headless/chat/chat.ts";
import type { Place } from "../headless/chat/places.ts";
import { loadMcp, type HeadlessClient } from "../headless/client.ts";
import { Workspace } from "../headless/workspace.ts";
import { KeyReader } from "../terminal/keys.ts";
import { Painter } from "../terminal/paint.ts";
import { themeOn, type Theme } from "../terminal/theme.ts";
import { person } from "./headless-workspace.ts";

type Rec = Record<string, any>;

export const CTRL = (letter: string): string => String.fromCharCode(letter.charCodeAt(0) & 31);
export const KEYS = { enter: "\r", escape: "\u001b", up: "\u001b[A", down: "\u001b[B", left: "\u001b[D", right: "\u001b[C", tab: "\t", backspace: "\u007f", pageUp: "\u001b[5~", pageDown: "\u001b[6~", home: "\u001b[H", end: "\u001b[F",
  altUp: "\u001b[1;3A", altDown: "\u001b[1;3B", altEnter: "\u001b\r", paste: (text: string) => `\u001b[200~${text}\u001b[201~` };

let count = 0;
/** A message of a conversation, one second after the last. */
export const line = (extra: Rec = {}): Rec => ({ id: `m${++count}`, at: Date.parse("2026-12-25T10:00:00") + count * 1_000, role: "bot", kind: "text", ...extra });
export const lines = (words: readonly string[]): Rec[] => words.map((text) => line({ text }));

/** A chain, each message the child of the one before, as the server keeps them. */
export const chain = (messages: readonly Rec[]): Rec[] => messages.map((message, at) => ({ ...message, parentId: at > 0 ? messages[at - 1]!.id : null }));

export interface SeatOptions {
  columns?: number;
  rows?: number;
  theme?: Theme;
  bots: Rec[];
  rooms?: Rec[];
  sections?: string[];
  /** The messages of each conversation, all of them; pages are cut from these. */
  threads?: Record<string, Rec[]>;
  /** Answers instead of the workspace's own. */
  answer?(path: string, init: RequestInit): unknown;
  at?: Place;
}

/** Someone at the chat: what they type goes in, what the server says goes in, and `see` is what is on their screen. */
export async function seat({ columns = 100, rows = 24, theme = themeOn(0x101216, 0xe8e8e8), bots, rooms = [], sections = [], threads = {}, answer, at }: SeatOptions) {
  const calls: Array<{ method: string; path: string; body?: Rec }> = [];
  const request = async (path: string, init: RequestInit = {}): Promise<any> => {
    calls.push({ method: init.method ?? "GET", path, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
    const said = await answer?.(path, init);
    if (said !== undefined) return said;
    if (path === "/api/bots?messages=0") return { cursor: "s:1", bots, groups: rooms, sections };
    if (path === "/api/paused") return { heldBots: [] };
    if (path === "/api/instances") return { instances: [{ instanceId: "claude", capabilities: { queueing: true }, models: { options: [{ id: "sonnet", label: "Sonnet 5.6" }] } }] };
    const page = /^\/api\/threads\/([\w-]+)\/messages\?limit=(\d+)(?:&before=([\w-]+))?$/.exec(path);
    if (page) {
      const all = threads[page[1]!] ?? [];
      const end = page[3] ? all.findIndex((message) => message.id === page[3]) : all.length;
      const start = Math.max(0, end - Number(page[2]));
      return structuredClone({ messages: all.slice(start, end), hasMore: start > 0, activeLeafId: all.at(-1)?.id ?? null });
    }
    if (init.method && init.method !== "GET") return { ok: true };
    throw new Error(`unexpected path ${path}`);
  };
  const client: HeadlessClient = { baseUrl: "http://127.0.0.1:19999", explicit: true, identity: { kind: "none" }, json: request, raw: async () => new Response(null, { status: 503 }), tool: async () => ({}) };
  await loadMcp();
  const { screen, terminal } = person(columns, rows);
  const work = new Workspace(client);
  await work.read();
  const events: string[] = [];
  const chat = new Chat({ client, work, label: "Studio", changed: () => undefined, leave: () => events.push("leave"), suspend: () => events.push("suspend"), repaint: () => events.push("repaint"),
    copy: async (text) => { events.push(`copy ${text}`); return "copied"; } });
  const [painter, keys] = [new Painter(), new KeyReader()];
  const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
  const see = () => {
    const frame = chat.frame(screen.columns, screen.rows, theme);
    terminal.write(painter.paint(frame, screen.columns, screen.rows, 24));
    chat.painted(frame, screen.columns, screen.rows);
    return screen.text();
  };
  if (at) chat.open(at);
  await settled();
  see();
  return {
    chat, work, screen, calls, events, see, settled, theme,
    /** Types these bytes, each as its own press, and shows what comes of it. */
    async press(...pressed: string[]) {
      for (const bytes of pressed) {
        for (const input of [...keys.feed(bytes), ...keys.settle()]) chat.input(input);
        see();
        await settled();
      }
      return see();
    },
    /** The server says something. */
    async hear(...frames: Rec[]) {
      for (const frame of frames) {
        work.note(frame);
        chat.take(frame);
      }
      await settled();
      return see();
    },
    resize(to: { columns: number; rows: number }) {
      screen.resize(to.columns, to.rows);
      return see();
    },
  };
}
