import { redactSecretsInText } from "../../../shared/redact.ts";
import { FullScreen } from "../../terminal/full-screen.ts";
import { EXIT, HeadlessError, usageError } from "../args.ts";
import { BOT_SHELL_HINT } from "../bot-shell.ts";
import { resolveTarget, type VerbContext, type VerbOutcome } from "../context.ts";
import { FACE_MS } from "../job-watch.ts";
import { startOfId } from "../view.ts";
import { Workspace } from "../workspace.ts";
import { Chat } from "./chat.ts";
import { whereToBegin, type Place } from "./places.ts";

/** How soon after the last one a screen may be drawn for something the server said; a key draws at once. */
const DRAW_MS = 33;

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

export async function chatVerb(ctx: VerbContext): Promise<VerbOutcome> {
  if (ctx.botShell) throw new HeadlessError("chat is for a person: inside a bot's shell the openmausbot command acts as that bot", EXIT.notAllowed, BOT_SHELL_HINT);
  const terminal = ctx.output.json ? undefined : ctx.io.screen?.out;
  const { keyboard } = ctx.io;
  if (!terminal || !keyboard) throw usageError("chat needs a terminal to draw in", 'in a script, openmausbot run BOT "what to do" sends a message and waits for the answer');
  ctx.output.working("Opening MausBot…");
  const client = await ctx.client();
  const work = new Workspace(client);
  const [environment, since] = await Promise.all([client.json<Record<string, any>>("/.well-known/openmausbot/environment").catch(() => ({} as Record<string, any>)), work.read()]);
  const place = await whereAsked(ctx, work);

  const ended = new AbortController();
  let drawnAt = 0;
  let timer: NodeJS.Timeout | undefined;
  const draw = () => {
    clearTimeout(timer);
    timer = undefined;
    drawnAt = Date.now();
    full.draw(chat.frame(terminal.columns(), terminal.rows(), full.theme, drawnAt));
    full.title(chat.title);
  };
  const soon = (afterMs = DRAW_MS) => { timer ??= setTimeout(draw, Math.max(0, afterMs - (Date.now() - drawnAt))); };
  const chat = new Chat({ client, work, label: redactSecretsInText(String(environment.label ?? "MausBot")), changed: soon, leave: () => ended.abort(), suspend: () => full.suspend() });
  const full = new FullScreen(terminal, keyboard, {
    input: (input) => {
      chat.input(input);
      clearTimeout(timer);
      timer = setTimeout(draw, 0);
    },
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
    chat.close();
    full.close();
  }
  const { threadId } = chat.place ?? {};
  return { result: { ok: true, threadId: threadId ?? null }, exitCode: EXIT.done, human: threadId ? [`openmausbot chat --thread ${startOfId(threadId)} opens this conversation again.`] : [] };
}
