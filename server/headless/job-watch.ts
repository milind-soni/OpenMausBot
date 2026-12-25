import { redactSecretsInText } from "../../shared/redact.ts";
import { face, FACE_WIDTH } from "../terminal/faces.ts";
import { markdown } from "../terminal/markdown.ts";
import { clip, fit, hang, lineWidth, span, type Line, type Style } from "../terminal/style.ts";
import { LiveLines, type Terminal } from "../terminal/terminal.ts";
import { BASE_THEME as THEME } from "../terminal/theme.ts";
import { EXIT } from "./args.ts";
import type { HeadlessClient } from "./client.ts";
import { stepWords } from "./live.ts";
import { said, type Speaker } from "./transcript.ts";
import { elapsed, prose, READABLE, startOfId } from "./view.ts";
import { Workspace } from "./workspace.ts";

type Rec = Record<string, any>;

const MOST_TEAMMATES = 8;
const DRAW_MS = 80;
/** How long one frame of a working face lasts. */
export const FACE_MS = 420;

interface Row { depth: number; botId?: string | undefined; name: string; threadId: string; status: string; startedAt: number | null; finishedAt?: number | null; question?: string | undefined }

const words = (row: Row, work: Workspace): { text: string; style: Style } => {
  switch (row.status) {
    case "needs_input": return { text: row.question ? `Asks: ${row.question}` : "Waiting on you", style: THEME.warn };
    case "waiting": return { text: "Waiting on teammates", style: THEME.muted };
    case "queued": return { text: "Waiting for its turn", style: THEME.muted };
    case "completed": return { text: "Done", style: THEME.good };
    case "failed": return { text: "Failed", style: THEME.bad };
    case "cancelled": return { text: "Stopped", style: THEME.muted };
    default: {
      const turn = work.turns.of(row.threadId);
      return { text: turn ? stepWords(turn.step) : "Working", style: {} };
    }
  }
};

/** The teammates in the order they were asked, each under the bot that asked it; finished ones give way first. */
export function teammates(nodes: readonly Rec[]): Rec[] {
  const known = new Set(nodes.map((node) => node.id));
  const below = (parent: string | undefined): Rec[] => nodes.filter((node) => (known.has(node.parentId) ? node.parentId : undefined) === parent).flatMap((node) => [node, ...below(node.id)]);
  const all = below(undefined);
  if (all.length <= MOST_TEAMMATES) return all;
  const open = all.filter((node) => !["completed", "cancelled", "failed"].includes(node.status));
  const room = Math.max(0, MOST_TEAMMATES - open.length);
  const kept = new Set([...open.slice(0, MOST_TEAMMATES), ...all.filter((node) => !open.includes(node)).slice(-room || all.length)]);
  return all.filter((node) => kept.has(node));
}

export interface Watched { targetId: string; name: string; threadId: string | undefined; startedAt: number; reconnecting: boolean; nodes: readonly Rec[]; waiting: Rec | undefined }

/** Who is doing what, a row each, then the end of the reply as it is written. */
export function jobLines(state: Watched, work: Workspace, { columns, rows, now, tick }: { columns: number; rows: number; now: number; tick: number }): Line[] {
  const width = Math.min(READABLE, columns) - 1;
  const own: Row = { depth: 0, botId: state.targetId, name: state.name, threadId: state.threadId ?? "", startedAt: state.startedAt,
    status: state.waiting ? "needs_input" : "running", question: state.waiting?.question };
  const listed: Row[] = [own, ...teammates(state.nodes).map((node) => ({ depth: 1 + Number(node.depth ?? 0), botId: node.botId, name: node.botName, threadId: node.threadId,
    status: node.status, startedAt: node.startedAt ?? null, finishedAt: node.finishedAt ?? null, question: node.question }))];
  const names = Math.min(Math.max(8, Math.floor(width * 0.4)), Math.max(...listed.map((row) => row.depth * 2 + lineWidth([span(row.name)]))));
  const lines = listed.map((row): Line => {
    const says = state.reconnecting && row === own ? { text: "Reconnecting…", style: THEME.muted } : words(row, work);
    const time = row.startedAt ? elapsed((row.finishedAt ?? now) - row.startedAt, true) : "";
    const mood = row.status === "needs_input" ? "waiting" as const : row.status === "failed" ? "failed" as const : row.status === "running" ? "working" as const : "idle" as const;
    const lead: Line = [span(" ".repeat(1 + row.depth * 2)), ...face(work.speaker(row.botId).colour, mood, tick), span(" "),
      ...fit([span(row.name, THEME.strong)], names - row.depth * 2), span("  ")];
    const room = width - lineWidth(lead) - lineWidth([span(time)]) - 2;
    return clip([...lead, ...fit([span(redactSecretsInText(says.text).replace(/\s+/g, " "), says.style)], room), span("  "), span(time, THEME.muted)], width);
  });
  const reply = state.threadId ? work.turns.of(state.threadId)?.replies.at(-1) : undefined;
  const left = Math.min(rows - lines.length - 3, 16);
  if (!reply?.text.trim() || left < 2) return lines;
  const body = markdown(redactSecretsInText(reply.text), width - FACE_WIDTH - 2, THEME).slice(-left);
  return [...lines, [], ...said({ name: "", colour: 0 }, body, { columns, theme: THEME, bot: () => ({ name: "", colour: 0 }) }, false)];
}

export interface JobWatch {
  /** The bot or room the job was given to. */
  speaker(): Speaker;
  job(view: Rec): void;
  reconnecting(): void;
  stop(): void;
}

/** Draws a job while it runs, from the server's live frames and the job as its wait reports it. Only a view: when the
 * frames do not come, the wait goes on and the rows say what the job says. */
export async function watchJob(client: HeadlessClient, terminal: Terminal, target: { id: string; name?: string; threadId?: string; since?: number }): Promise<JobWatch> {
  const work = new Workspace(client);
  const live = new LiveLines(terminal);
  const ended = new AbortController();
  const state: Watched = { targetId: target.id, name: target.name ?? "Bot", threadId: target.threadId, startedAt: target.since ?? Date.now(), reconnecting: false, nodes: [], waiting: undefined };
  let changed = true;
  let drawn = 0;
  let ready: (() => void) | undefined;
  const following = (async () => {
    for await (const _frame of work.frames(ended.signal, { onRead: () => { ready?.(); } })) changed = true;
  })().catch(() => undefined);
  // What is sent next is answered in frames: they have to be coming before it.
  await Promise.race([new Promise<void>((resolve) => { ready = resolve; }), following, new Promise((resolve) => setTimeout(resolve, 1_500))]);
  if (state.name === "Bot") state.name = work.bot(target.id)?.name ?? work.rooms.find((room) => room.id === target.id)?.name ?? state.name;
  const draw = () => {
    const now = Date.now();
    if (!changed && now - drawn < FACE_MS) return;
    changed = false;
    drawn = now;
    live.draw(jobLines(state, work, { columns: terminal.columns(), rows: terminal.rows(), now, tick: Math.floor(now / FACE_MS) }));
  };
  const timer = setInterval(draw, DRAW_MS);
  draw();
  return {
    speaker: () => work.speaker(target.id, state.name),
    job(view) {
      state.threadId ??= view.threadId;
      state.nodes = (view.nodes ?? []).filter((node: Rec) => node.threadId !== state.threadId);
      state.waiting = (view.needsInput ?? []).find((asked: Rec) => asked.threadId === state.threadId);
      state.reconnecting = false;
      changed = true;
    },
    reconnecting() { state.reconnecting = true; changed = true; },
    stop() {
      clearInterval(timer);
      ended.abort();
      live.clear();
    },
  };
}

export interface Answer {
  exitCode: number;
  /** Why it ended, in a sentence. */
  reason: string;
  reply: string | null;
  speaker: Speaker;
  files: string[];
  asks: Array<{ name: string; question: string }>;
  /** What the caller did after the wait: stopped it, wrote it to a folder. */
  notes: string[];
  spent: number | null;
  threadId: string;
  waitAgain: string;
}

/** The reply first, then in one line how it went and what comes next. */
export function answerLines(answer: Answer, terminal: Terminal): Line[] {
  const columns = Math.min(READABLE + FACE_WIDTH + 3, terminal.columns());
  const look = { columns, theme: THEME, bot: () => answer.speaker };
  const inside = columns - FACE_WIDTH - 4;
  const line = (mark: string, style: Style, text: string): Line[] => hang([span(" "), span(mark, style), span(" ")], [span("   ")], prose(redactSecretsInText(text)), columns - 1);
  const next = (text: string): Line[] => hang([span("   ")], [span("   ")], prose(text, THEME.muted), columns - 1);
  const spent = answer.spent === null ? "" : ` in ${elapsed(answer.spent, true)}`;
  const ended = answer.exitCode === EXIT.done
    ? [...line("✓", THEME.good, answer.reply ? `Done${spent}` : `Done${spent}: ${answer.reason}`), ...next(`Reply with openmausbot run --thread ${startOfId(answer.threadId)} "…"`)]
    : answer.exitCode === EXIT.needsInput
      ? [...answer.asks.flatMap((ask) => line("!", THEME.warn, `${ask.name} asks: ${ask.question}`)), ...next(`Answer it in MausBot, then ${answer.waitAgain}`)]
      : answer.exitCode === EXIT.timeout
        ? [...line("·", THEME.muted, `Still working after${spent.replace(" in", "")}. It keeps running.`), ...next(answer.waitAgain)]
        : [...line("✗", THEME.bad, answer.reason), ...next(`openmausbot messages --thread ${startOfId(answer.threadId)} shows what happened`)];
  return [
    ...(answer.reply ? [...said(answer.speaker, markdown(answer.reply, inside, THEME), look), []] : []),
    ...(answer.files.length ? [...answer.files.map((file): Line => [span(`   ▣ ${file}`, THEME.muted)]), []] : []),
    ...ended,
    ...answer.notes.flatMap((note) => line("·", THEME.muted, note)),
  ];
}
