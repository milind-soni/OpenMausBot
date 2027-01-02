import { redactSecretsInText } from "../../../shared/redact.ts";
import { copyText } from "../../terminal/clipboard.ts";
import { FACE_MS } from "../../terminal/faces.ts";
import { FullScreen } from "../../terminal/full-screen.ts";
import { EXIT, HeadlessError, usageError } from "../args.ts";
import { BOT_SHELL_HINT } from "../bot-shell.ts";
import type { HeadlessClient } from "../client.ts";
import { resolveTarget, type VerbContext, type VerbOutcome } from "../context.ts";
import { desktopApp, loginVerb } from "../login.ts";
import { startOfId } from "../view.ts";
import { Workspace } from "../workspace.ts";
import { Chat } from "./chat.ts";
import { isNew, whereToBegin, type Place } from "./places.ts";

/** How soon after the last one a screen may be drawn for something the server said; a key draws at once. */
const DRAW_MS = 33;
/** Leaving waits this long at most for the server to hear what was seen. */
const GOODBYE_MS = 400;

async function whereAsked(ctx: VerbContext, work: Workspace): Promise<Place | undefined> {
  const { bot, channel, thread } = ctx.flags;
  if (!ctx.positionals[0] && !bot && !channel && !thread) return whereToBegin(work, Date.now());
  const target = await resolveTarget(ctx, ctx.positionals[0]);
  const room = target.type === "channel";
  const owner = (room ? work.rooms : work.bots).find((one) => one.id === target.id);
  if (!owner) throw usageError(`no ${room ? "group chat" : "bot"} with id ${target.id}`, "openmausbot bots and openmausbot channels list them");
  const threadId = target.taskId ?? owner.threadId;
  if (!work.owner(threadId)[room ? "room" : "bot"]) throw usageError(`${owner.name} has no conversation with id ${threadId}`, `openmausbot threads list "${owner.name}" lists them`);
  return { owner: owner.id, room, threadId };
}

type Read = { client: HeadlessClient; work: Workspace; environment: Record<string, any>; since: string | undefined };

async function read(client: HeadlessClient): Promise<Read> {
  const work = new Workspace(client);
  const [environment, since] = await Promise.all([client.json<Record<string, any>>("/.well-known/openmausbot/environment").catch(() => ({} as Record<string, any>)), work.read()]);
  return { client, work, environment, since };
}

/** Signs this terminal in first where nothing could be read, or nothing written: the desktop app takes no change from a program that is not signed in. */
async function readSignedIn(ctx: VerbContext): Promise<Read> {
  const { saved } = ctx;
  const client = await ctx.client();
  const { baseUrl, identity } = client;
  if (!saved || identity.kind === "token") return read(client);
  const signIn = async () => {
    const { current } = saved.list();
    await loginVerb({ ...ctx, positionals: [baseUrl], flags: identity.kind === "saved" ? { name: identity.name } : {} });
    if (current) saved.use(current);
    ctx.output.working("Opening MausBot…");
    return read(await ctx.client(true));
  };
  try {
    const found = await read(client);
    return identity.kind === "none" && desktopApp(found.environment) ? await signIn() : found;
  } catch (error) {
    if ((error as { status?: unknown }).status === 401) return signIn();
    throw error;
  }
}

export async function chatVerb(ctx: VerbContext): Promise<VerbOutcome> {
  if (ctx.botShell) throw new HeadlessError("chat is for a person: inside a bot's shell the openmausbot command acts as that bot", EXIT.notAllowed, BOT_SHELL_HINT);
  const terminal = ctx.output.json ? undefined : ctx.io.screen?.out;
  const { keyboard } = ctx.io;
  if (!terminal || !keyboard) throw usageError("chat needs a terminal to draw in", 'in a script, openmausbot run BOT "what to do" sends a message and waits for the answer');
  ctx.output.working("Opening MausBot…");
  const { client, work, environment, since } = await readSignedIn(ctx);
  const place = await whereAsked(ctx, work);

  const ended = new AbortController();
  let broke: { error: unknown } | undefined;
  /** An error of the chat's own leaves it the way every other end does. */
  const safely = <Given extends unknown[]>(does: (...given: Given) => void) => (...given: Given): void => {
    try {
      does(...given);
    } catch (error) {
      broke ??= { error };
      ended.abort();
    }
  };
  let drawnAt = 0;
  let timer: NodeJS.Timeout | undefined;
  const draw = safely(() => {
    clearTimeout(timer);
    timer = undefined;
    drawnAt = Date.now();
    full.draw(chat.frame(terminal.columns(), terminal.rows(), full.theme, drawnAt));
    full.title(chat.title);
  });
  const soon = (afterMs = DRAW_MS) => { timer ??= setTimeout(draw, Math.max(0, afterMs - (Date.now() - drawnAt))); };
  const chat = new Chat({ client, work, label: redactSecretsInText(String(environment.label ?? "MausBot").replace(/\.local$/, "")), changed: soon, leave: () => ended.abort(), suspend: () => full.suspend(), repaint: () => full.repaint(),
    copy: (text) => copyText(text, terminal) });
  const full = new FullScreen(terminal, keyboard, {
    input: safely((input) => {
      chat.input(input);
      clearTimeout(timer);
      timer = setTimeout(draw, 0);
    }),
    invalidate: () => chat.invalidate(), painted: (frame, columns, rows) => chat.painted(frame, columns, rows),
    redraw: () => soon(0), gone: () => ended.abort(),
  });
  if (place) chat.open(place);
  ctx.output.settle();
  full.open();
  const moving = setInterval(() => { if (chat.moving) soon(); }, FACE_MS);
  try {
    await Promise.race([full.ready, new Promise((resolve) => ended.signal.addEventListener("abort", resolve, { once: true }))]);
    draw();
    for await (const frame of work.frames(ended.signal, { since, onDrop: () => chat.dropped() })) chat.take(frame);
  } finally {
    clearInterval(moving);
    clearTimeout(timer);
    full.close();
    await Promise.race([chat.close(), new Promise((resolve) => { setTimeout(resolve, GOODBYE_MS).unref(); })]);
  }
  if (broke) throw new HeadlessError(`the chat closed on an error of its own: ${broke.error instanceof Error ? broke.error.message : String(broke.error)}`, EXIT.failed, "your bots keep working; openmausbot chat opens it again");
  const threadId = chat.place && !isNew(chat.place) ? chat.place.threadId : undefined;
  return { result: { ok: true, threadId: threadId ?? null }, exitCode: EXIT.done, human: threadId ? [`openmausbot chat --thread ${startOfId(threadId)} opens this conversation again.`] : [] };
}
