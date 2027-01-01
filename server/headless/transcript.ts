import { isStoppedTurnName } from "../../shared/client-cancel.ts";
import { failedTurnCause } from "../../shared/failed-turn.ts";
import { cardKind } from "../../shared/live-approval.ts";
import type { OptionCardData } from "../../shared/wire.ts";
import { face, FACE_WIDTH } from "../terminal/faces.ts";
import { markdown } from "../terminal/markdown.ts";
import { hang, lineWidth, restyle, span, type Line, type Style } from "../terminal/style.ts";
import { oneLineOf, plainLines } from "../terminal/text.ts";
import type { Theme } from "../terminal/theme.ts";
import { cardTitle, cardVerdict } from "./card-words.ts";
import { stepCount, toolWords } from "./live.ts";
import { dayName, elapsed, READABLE } from "./view.ts";

type Rec = Record<string, any>;

export interface Speaker { name: string; colour: number }

export interface TranscriptLook {
  columns: number;
  theme: Theme;
  /** The bot with this id, or the conversation's own. */
  bot(id?: string): Speaker;
  /** A room: each reply says whose it is. */
  room?: boolean;
  /** The steps of a turn one by one instead of folded. */
  open?: boolean;
  /** Says when it was, seen from this moment, above the first message, each new day and after a quiet spell. */
  now?: number;
  /** The open cards that stand elsewhere on the screen, by request id; any other one waits for the app, and says so. */
  elsewhere?: readonly string[];
}

export interface Block {
  /** The message it shows, or `steps:` and the first of them. */
  id: string;
  lines: Line[];
}

/** Where a bot's words start: past its face. */
export const GUTTER = FACE_WIDTH + 2;
const MARGIN: Line = [span(" ".repeat(GUTTER))];

const isStep = (message: Rec): boolean => {
  const name = message.kind === "activity" ? message.tool?.name as string | undefined : undefined;
  return name !== undefined && !message.comm && !/^(?:notice|recovery):/.test(name) && !isStoppedTurnName(name) && failedTurnCause(name) === null;
};

export type Item =
  | { kind: "message"; message: Rec }
  | { kind: "steps"; id: string; label: string; steps: Rec[] };

/** The steps a turn took go behind one line: "Worked for 29s" once it has its answer, how many so far until then. */
export function itemsOf(messages: readonly Rec[]): Item[] {
  const items: Item[] = [];
  const answers = new Map<string, Rec>();
  for (const message of messages) if (message.role === "bot" && message.kind === "text" && message.turnTerminal && message.turnId) answers.set(message.turnId, message);
  const folds = new Map<string, Extract<Item, { kind: "steps" }>>();
  let asked: number | undefined;
  for (const message of messages) {
    if (message.role === "user") asked = message.at;
    if (!isStep(message)) {
      items.push({ kind: "message", message });
      continue;
    }
    const answer = message.turnId ? answers.get(message.turnId) : undefined;
    const last = items.at(-1);
    const fold = answer ? folds.get(message.turnId) : last?.kind === "steps" && !answers.has(last.steps[0]!.turnId) ? last : undefined;
    if (fold) {
      fold.steps.push(message);
      if (!answer) fold.label = stepCount(fold.steps.length);
      continue;
    }
    const spent = answer ? answer.at - (asked ?? message.at) : 0;
    const steps: Extract<Item, { kind: "steps" }> = { kind: "steps", id: `steps:${message.id}`, steps: [message],
      label: answer ? spent >= 1_000 ? `Worked for ${elapsed(spent, true)}` : "Worked" : stepCount(1) };
    if (answer) folds.set(message.turnId, steps);
    items.push(steps);
  }
  return items;
}

const ATTACHED = /^<attached-(image|file)[\t ]+path="([^"\r\n]*)"(?:[\t ]+name="([^"\r\n]*)")?[\t ]*\/>[\t ]*$/;
const PASTE = /^\s*<\/?pasted-text[^>]*>\s*$/i;
const PEER_NOTE = /^\[(?:From @|Message from @|Delegated by @|Thread opened by @)[^\]]*\]\s*/;
const fileName = (path: string): string => path.split(/[\\/]/).at(-1) || path;

/** What the person typed, and the names of the files they sent with it. */
export function typed(message: Rec): { text: string; files: string[] } {
  const files: string[] = [];
  const kept = plainLines(String(message.text ?? "")).filter((line) => {
    const tag = ATTACHED.exec(line);
    if (tag) files.push(tag[3] || fileName(tag[2]!));
    return !tag && !PASTE.test(line);
  });
  return { text: kept.join("\n").trim(), files };
}

const files = (names: readonly string[], style: Style): Line[] => names.map((name) => [span(`▣ ${name}`, style)]);
const attached = (message: Rec): string[] => (message.attachments ?? []).filter((file: Rec) => !file.fromTool)
  .map((file: Rec) => file.name ?? (file.kind === "image" ? "Image" : file.kind === "audio" ? "Voice note" : fileName(String(file.path ?? "File"))));

/** Your own words: on their own ground at the right edge, or behind a mark where the terminal's ground is unknown. */
function own(message: Rec, { columns, theme }: TranscriptLook): Line[] {
  const { text, files: sent } = typed(message);
  const rows: Line[] = [...(text ? text.split("\n").map((line): Line => [span(line)]) : []), ...files([...sent, ...attached(message)], theme.muted)];
  const from = message.sender?.name as string | undefined;
  if (theme.raised.bg === undefined) {
    const wrapped = rows.flatMap((row) => hang([], [], row, columns - 4));
    return [...(from ? [[span(` ${from}`, theme.muted)]] : []), ...wrapped.map((row, at): Line => [span(at === 0 ? " › " : "   ", theme.accent), ...restyle(row, theme.strong)])];
  }
  const wrapped = rows.flatMap((row) => hang([], [], row, Math.max(20, Math.floor((columns - 4) * 0.75))));
  const width = Math.max(...wrapped.map(lineWidth));
  const left = Math.max(0, columns - width - 3);
  return [
    ...(from ? [[span(" ".repeat(Math.max(0, columns - lineWidth([span(from)]) - 2))), span(from, theme.muted)]] : []),
    ...wrapped.map((row): Line => [span(" ".repeat(left)), span(" ", theme.raised), ...restyle(row, theme.raised), span(" ".repeat(width - lineWidth(row) + 1), theme.raised)]),
  ];
}

const aside = (words: string, look: TranscriptLook, style: Style = look.theme.muted): Line[] => hang(MARGIN, MARGIN, [span(words, style)], look.columns - 1);

/** A bot's words behind its face; `lead` false when the lines above are its own already. */
export function said(speaker: Speaker, body: Line[], look: TranscriptLook, lead = true): Line[] {
  const gutter: Line = lead ? [span(" "), ...face(speaker.colour), span(" ")] : MARGIN;
  if (lead && look.room) return [[...gutter, span(speaker.name, look.theme.strong)], ...body.map((line) => (line.length ? [...MARGIN, ...line] : []))];
  return body.map((line, at) => (at === 0 ? [...gutter, ...line] : line.length ? [...MARGIN, ...line] : []));
}

export const measure = (look: TranscriptLook): number => Math.max(20, Math.min(READABLE, look.columns - GUTTER - 1));

/** A card nobody has to answer: its options are things to say, and saying one is sending a message like any other. */
const suggests = (message: Rec): boolean => message.kind === "options" && message.card !== undefined && !message.card.requestId;

/** Whether a bot's next words go on from this line. */
export const speaks = (message: Rec | undefined): boolean => message?.role === "bot" && (message.kind === "text" || suggests(message));

function suggestion({ title, subtitle, options = [] }: OptionCardData, look: TranscriptLook, open: boolean): Line[] {
  const { theme } = look;
  const columns = measure(look);
  const things = open ? options.flatMap((option) => hang([span("· ", theme.muted)], [span("  ")], [span(option, theme.muted)], columns)) : [];
  return [...(title ? hang([], [], [span(title, theme.strong)], columns) : []), ...(subtitle ? markdown(subtitle, columns, theme) : []), ...(things.length ? [[], ...things] : [])];
}

/** What a card asks, or how it was settled. */
function card(data: OptionCardData, look: TranscriptLook, name: string): Line[] {
  const { theme, elsewhere } = look;
  const kind = cardKind(data);
  const title = cardTitle(data, name);
  const asked = data.subtitle || (kind === "question" ? data.title : "");
  const verdict = cardVerdict(data);
  if (verdict) {
    const about = kind === "review" || data.outboundRequest ? title : asked || title;
    return hang([...MARGIN, span(verdict.good ? "✓ " : "✗ ", verdict.good ? theme.good : theme.muted)], [...MARGIN, span("  ")],
      [span(oneLineOf(verdict.words)), span(`  ${oneLineOf(about)}`, theme.muted)], look.columns - 1).slice(0, 2);
  }
  if (data.requestId && elsewhere?.includes(data.requestId)) return [];
  const edge = span("▌ ", theme.warn);
  const inside = look.columns - GUTTER - 4;
  const rows = [hang([], [], [span(title, theme.strong)], inside), ...(asked ? plainLines(asked) : []).slice(0, 12).map((line) => hang([], [], [span(line)], inside)),
    ...(kind === "question" ? (data.options ?? []).map((option) => hang([span("· ", theme.muted)], [span("  ")], [span(option)], inside)) : []),
    ...(elsewhere ? [[[span(kind === "review" ? "Review it in MausBot" : "Answer it in MausBot", theme.muted)]]] : [])].flat();
  return rows.map((row) => [...MARGIN, edge, ...row]);
}

function step(message: Rec, look: TranscriptLook): Line[] {
  const { theme } = look;
  const { tool } = message;
  const detail = tool.step?.detail ?? tool.summary;
  const words = toolWords(tool);
  const mark = tool.ok === false ? span("✗ ", theme.bad) : tool.ok ? span("✓ ", theme.good) : span("· ", theme.muted);
  return hang([...MARGIN, mark], [...MARGIN, span("  ")], [span(words), ...(detail && !words.includes(detail) ? [span(`  ${oneLineOf(detail)}`, theme.muted)] : [])], look.columns - 1);
}

function connect(message: Rec, look: TranscriptLook): Line[] {
  const { connector, secret, signIn } = message;
  if (connector?.dismissed || connector?.superseded) return [];
  const what = connector ? connector.status === "connected" ? `Connected ${connector.label}` : connector.signedOut ? `${connector.label} is signed out. Reconnect it in the app` : `Connect ${connector.label} in the app to go on`
    : secret ? `Enter ${secret.label ?? "a credential"} in the app to go on` : `Sign in to ${signIn?.site ?? signIn?.label ?? "a website"} in the app to go on`;
  return aside(what, look, connector?.status === "connected" ? look.theme.muted : look.theme.warn);
}

function messageLines(message: Rec, look: TranscriptLook, before: Rec | undefined, passed: boolean): Line[] {
  const { theme } = look;
  const name = message.tool?.name as string | undefined;
  const lead = !speaks(before) || before!.from?.botId !== message.from?.botId;
  switch (message.kind) {
    case "text":
    case "widget":
    case "app": {
      if (message.role === "user") {
        if (message.reaction) return [];
        if (message.peerAsk) return aside(`${message.peerAsk.name} asked: ${oneLineOf(String(message.text ?? "").replace(PEER_NOTE, ""))}`, look).slice(0, 2);
        return message.automated ? aside(oneLineOf(String(message.text ?? "")), look).slice(0, 2) : own(message, look);
      }
      const body = [...(message.text?.trim() ? markdown(String(message.text), measure(look), theme) : []), ...files(attached(message), theme.muted)];
      return body.length ? said(look.bot(message.from?.botId), body, look, lead) : [];
    }
    case "activity": {
      if (!name) return [];
      if (message.comm) return aside(`Messaged ${message.comm.withName}`, look);
      const cause = failedTurnCause(name);
      if (cause !== null) return hang([...MARGIN, span("✗ ", theme.bad)], [...MARGIN, span("  ")], [span(cause)], Math.min(READABLE, look.columns - 1));
      return aside(name.replace(/^(?:notice|recovery|stopped):\s*/, ""), look);
    }
    case "options": {
      const speaker = look.bot(message.from?.botId);
      if (suggests(message)) return said(speaker, suggestion(message.card, look, !passed && !message.card.answered && !message.card.dismissed), look, lead);
      return message.card ? card(message.card, look, speaker.name) : [];
    }
    case "connector": case "secret": case "signin": return connect(message, look);
    case "compaction": return aside("Earlier context summarized", look);
    case "screen": return aside("▣ Screen", look);
    case "digest": case "subagent": return [];
    default: return message.text?.trim() ? aside(oneLineOf(message.text), look).slice(0, 2) : [];
  }
}

const stepLines = ({ label, steps }: Extract<Item, { kind: "steps" }>, look: TranscriptLook): Line[] =>
  [[...MARGIN, span(`${look.open ? "▾" : "▸"} ${label}`, look.theme.muted)], ...(look.open ? steps.flatMap((message) => step(message, look)) : [])];

const QUIET_MS = 15 * 60_000;

function stamp(at: number, before: number | undefined, look: TranscriptLook): Block[] {
  const { now, columns } = look;
  const [then, last] = [new Date(at), new Date(before ?? 0)];
  const newDay = before === undefined || then.toDateString() !== last.toDateString();
  if (now === undefined || !(at > 0) || (!newDay && at - before < QUIET_MS)) return [];
  const words = `${newDay ? `${dayName(at, now)} ` : ""}${then.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
  return [{ id: `at:${at}`, lines: [[span(" ".repeat(Math.max(0, Math.floor((columns - words.length) / 2)))), span(words, look.theme.muted)]] }];
}

/** The conversation as blocks, in order; a caller puts one empty row between two. */
export function blocksOf(messages: readonly Rec[], look: TranscriptLook): Block[] {
  let before: Rec | undefined;
  let at: number | undefined;
  const passed = new Set(messages.slice(0, messages.findLastIndex((message) => message.role === "user" && message.kind === "text") + 1));
  return itemsOf(messages).flatMap((item) => {
    const message = item.kind === "steps" ? item.steps[0]! : item.message;
    const lines = item.kind === "steps" ? stepLines(item, look) : messageLines(message, look, before, passed.has(message));
    before = item.kind === "steps" ? undefined : message;
    if (!lines.length) return [];
    const when = stamp(message.at, at, look);
    at = message.at ?? at;
    return [...when, { id: item.kind === "steps" ? item.id : message.id, lines }];
  });
}

export const spaced = (blocks: readonly Block[]): Line[] => blocks.flatMap((block, at) => (at > 0 ? [[], ...block.lines] : block.lines));
