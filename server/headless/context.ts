import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

import { EXIT, flag, HeadlessError, oneOf, parseDuration, usageError, type Flags } from "./args.ts";
import type { HeadlessClient } from "./client.ts";
import { didYouMean } from "./closest.ts";
import type { HeadlessIo, Output, Shown } from "./output.ts";
import type { SavedServers } from "./saved-servers.ts";

export interface VerbContext {
  verb: string;
  flags: Flags;
  positionals: string[];
  env: NodeJS.ProcessEnv;
  io: HeadlessIo;
  output: Output;
  /** `again` opens another one, once a sign-in was saved. */
  client(again?: boolean): Promise<HeadlessClient>;
  signal: AbortSignal;
  defaultWaitMs: number;
  /** Running in a bot's own shell: it acts as that bot (bot-shell.ts). */
  botShell: boolean;
  /** What `openmausbot login` saved; null in a bot's shell. */
  saved: SavedServers | null;
  /** Someone is at a terminal to answer a question. */
  interactive: boolean;
  /** Asks a yes-or-no question on the terminal; only called when `interactive`. */
  confirm(question: string): Promise<boolean>;
  /** Opens a web page in the person's browser; false when it could not. */
  openBrowser(url: string): Promise<boolean>;
  /** Replaces the test message of `platform provision` (platform-try.ts) in tests. */
  tryBot?: typeof import("./platform-try.ts").tryBot;
}

export interface VerbOutcome extends Shown {
  exitCode: number;
  human: string[];
  printed?: true;
}

export interface Target {
  type: "bot" | "channel";
  id: string;
  name?: string;
  taskId?: string;
}

type Fleet = { bots?: Array<Record<string, any>>; groups?: Array<Record<string, any>> };

const SHORTEST_ID = 6;

/** The one id that is `wanted` or starts with it, so the short ids the lists show can be typed back. */
export function wholeId(ids: Iterable<string>, wanted: string): string | undefined {
  const all = new Set(ids);
  if (all.has(wanted) || wanted.length < SHORTEST_ID) return all.has(wanted) ? wanted : undefined;
  const starting = [...all].filter((id) => id.startsWith(wanted));
  if (starting.length > 1) throw usageError(`${starting.length} conversations have an id that starts with ${wanted}`, "type more of it");
  return starting[0];
}

const threadIds = (record: Record<string, any>): string[] => [record.threadId, ...(record.tasks ?? []).map((task: { threadId?: string }) => task.threadId)].filter(Boolean);

const owns = (record: Record<string, any>, threadId: string) =>
  record.threadId === threadId || (Array.isArray(record.tasks) && record.tasks.some((task: { threadId?: string }) => task.threadId === threadId));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]+$/i;
const named = (records: readonly Record<string, any>[], wanted: string) => records.filter((record) => String(record.name).trim().toLowerCase() === wanted.toLowerCase());

/** `--bot` and `--channel` take an id or a name. A UUID is one already; anything the list does not settle goes to the
 * server as it was typed, which answers for ids the list leaves out. */
async function flagged(ctx: VerbContext, type: Target["type"], wanted: string): Promise<Target> {
  const asTyped: Target = { type, id: wanted };
  if (UUID.test(wanted)) return asTyped;
  const fleet = await ctx.client().then((client) => client.json<Fleet>("/api/bots?messages=0")).catch((): Fleet => ({}));
  const records = (type === "bot" ? fleet.bots : fleet.groups?.filter((group) => !group.dm)) ?? [];
  if (records.some((record) => record.id === wanted)) return asTyped;
  const matches = named(records, wanted);
  if (matches.length === 1) return { type, id: matches[0]!.id, name: matches[0]!.name };
  const lists = `openmausbot ${type === "bot" ? "bots lists the bots" : "channels lists the rooms"}`;
  if (matches.length) throw usageError(`"${wanted}" names ${matches.length} ${type === "bot" ? "bots" : "rooms"}: ${matches.map((record) => record.id).join(", ")}`, "use the id");
  const hint = didYouMean(wanted, records.map((record) => String(record.name)), lists);
  if (hint !== lists) throw new HeadlessError(`no ${type === "bot" ? "bot" : "room"} named "${wanted}"`, EXIT.notFound, hint);
  return asTyped;
}

export async function resolveTarget(ctx: VerbContext, positional: string | undefined,
  allow: "bot" | "channel" | "any" = "any"): Promise<Target> {
  const bot = flag(ctx.flags, "bot")?.trim();
  const channel = flag(ctx.flags, "channel")?.trim();
  const thread = flag(ctx.flags, "thread")?.trim();
  const ways = [bot, channel, thread, positional?.trim()].filter(Boolean).length;
  const what = allow === "bot" ? "a bot" : allow === "channel" ? "a room" : "a bot or room";
  if (ways !== 1) {
    throw usageError(ways ? `name exactly one ${what.slice(2)}` : `${what} is required`,
      `openmausbot ${ctx.verb} NAME, or --bot ID${allow === "bot" ? "" : ", --channel ID"} or --thread ID`);
  }
  const task = flag(ctx.flags, "task")?.trim();
  const withTask = (target: Target): Target => {
    if (allow !== "any" && target.type !== allow) throw usageError(`${ctx.verb} needs ${what}; that is ${target.type === "bot" ? "a bot" : "a room"}`);
    return task && !target.taskId ? { ...target, taskId: task } : target;
  };
  if (bot) return withTask(await flagged(ctx, "bot", bot));
  if (channel) return withTask(await flagged(ctx, "channel", channel));
  const fleet = await (await ctx.client()).json<Fleet>("/api/bots?messages=0");
  const bots = fleet.bots ?? [];
  const rooms = (fleet.groups ?? []).filter((group) => !group.dm);
  if (thread) {
    const taskId = wholeId([...bots, ...rooms].flatMap(threadIds), thread) ?? thread;
    const owner = bots.find((candidate) => owns(candidate, taskId));
    const room = owner ? undefined : rooms.find((candidate) => owns(candidate, taskId));
    if (!owner && !room) throw usageError(`no conversation with id ${thread}`, "run openmausbot bots or openmausbot channels");
    return withTask(owner ? { type: "bot", id: owner.id, name: owner.name, taskId } : { type: "channel", id: room!.id, name: room!.name, taskId });
  }
  const wanted = positional!.trim();
  const byId = bots.find((candidate) => candidate.id === wanted) ?? rooms.find((candidate) => candidate.id === wanted);
  if (byId) return withTask({ type: bots.includes(byId) ? "bot" : "channel", id: byId.id, name: byId.name });
  const among = { bot: allow === "channel" ? [] : bots, channel: allow === "bot" ? [] : rooms };
  const matches = [
    ...named(among.bot, wanted).map((record) => ({ record, type: "bot" as const })),
    ...named(among.channel, wanted).map((record) => ({ record, type: "channel" as const })),
  ];
  if (matches.length === 0) {
    throw usageError(`no ${allow === "channel" ? "room" : allow === "bot" ? "bot" : "bot or room"} named "${wanted}"`,
      didYouMean(wanted, [...among.bot, ...among.channel].map((record) => String(record.name)), "run openmausbot bots or openmausbot channels for the names"));
  }
  if (matches.length > 1) {
    throw usageError(`"${wanted}" names ${matches.length} ${allow === "any" ? "bots or rooms" : `${what.slice(2)}s`}: ${matches
      .map(({ record, type }) => `${record.name} (${type === "bot" ? "bot" : "room"}, id ${record.id})`).join("; ")}`, "use --bot ID or --channel ID");
  }
  const [{ record, type }] = matches as [typeof matches[number]];
  return withTask({ type, id: record.id, name: record.name });
}

export async function conversationFor(client: HeadlessClient, target: Target, task: string, title = "Headless run", sendId?: string): Promise<string> {
  if (task === "new") {
    const created = await client.tool("create_task", {
      target_type: target.type, target_id: target.id, title, ...(sendId !== undefined ? { send_id: sendId } : {}),
    });
    if (created.retryWarning) {
      throw new Error(`${created.retryWarning} Use --task ${created.task.taskId} with the same --send-id to send your message.`);
    }
    return created.task.taskId;
  }
  if (task !== "current") return task;
  const fleet = await client.json<Fleet>("/api/bots?messages=0");
  const owner = (target.type === "bot" ? fleet.bots : fleet.groups)?.find((record) => record.id === target.id);
  if (!owner) throw usageError(`no ${target.type === "bot" ? "bot" : "room"} with id ${target.id}`);
  return owner.threadId;
}

/** --title, else the message's first line. */
export const conversationTitle = (ctx: VerbContext, text: string): string =>
  (flag(ctx.flags, "title") ?? text.split("\n")[0]!).trim().slice(0, 80) || "Headless run";

export async function readMessage(ctx: VerbContext, positional: string | undefined): Promise<string> {
  const text = flag(ctx.flags, "text");
  const file = flag(ctx.flags, "message-file");
  const sources = [positional !== undefined, text !== undefined, file !== undefined].filter(Boolean).length;
  if (sources !== 1) {
    throw usageError(sources ? "give the message one way: TEXT, --text TEXT, --message-file FILE or -" : "a message is required",
      `openmausbot ${ctx.verb} TARGET "what to do", or --message-file FILE, or - to read it from stdin`);
  }
  let message: string;
  if (file !== undefined) {
    try {
      message = readFileSync(file, "utf8");
    } catch (error) {
      throw usageError(`--message-file ${file} could not be read (${(error as NodeJS.ErrnoException).code ?? "error"})`);
    }
  } else if (positional === "-") {
    message = await ctx.io.readStdin();
  } else {
    message = (text ?? positional)!;
  }
  if (!message.trim()) throw usageError("the message is empty");
  return message.trim();
}

/** A send id this command makes up, so a retried send is never a second message. */
export const newSendId = () => `cli-${randomBytes(12).toString("base64url")}`;

export const waitPolicy = (ctx: VerbContext) => ({
  onInput: oneOf(flag(ctx.flags, "on-input"), "--on-input", ["exit", "wait", "stop"] as const, "exit"),
  onTimeout: oneOf(flag(ctx.flags, "on-timeout"), "--on-timeout", ["leave", "stop"] as const, "leave"),
  strict: ctx.flags.strict === true,
  timeoutMs: flag(ctx.flags, "timeout") ? parseDuration(flag(ctx.flags, "timeout")!, "--timeout") : ctx.defaultWaitMs,
});
