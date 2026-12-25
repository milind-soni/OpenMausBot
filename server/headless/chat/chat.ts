import { markdown } from "../../terminal/markdown.ts";
import type { Input, Key } from "../../terminal/keys.ts";
import type { Frame as Screenful } from "../../terminal/paint.ts";
import { lineWidth, over, span, type Line } from "../../terminal/style.ts";
import type { Theme } from "../../terminal/theme.ts";
import type { HeadlessClient } from "../client.ts";
import type { Frame } from "../follow.ts";
import { FACE_MS } from "../job-watch.ts";
import { stepWords } from "../live.ts";
import { blocksOf, measure, said, type Block, type TranscriptLook } from "../transcript.ts";
import { elapsed } from "../view.ts";
import type { Workspace } from "../workspace.ts";
import { Conversation } from "./conversation.ts";
import { centred, ends, faceOf, hintLine, quieted, sidebarLines } from "./draw.ts";
import { listed, neighbour, sidebarRows, whereToBegin, type Listed, type Place } from "./places.ts";
import { Switcher } from "./switcher.ts";
import { anchorAt, stacked, topOf, type Anchor, type Rows } from "./viewport.ts";

type Rec = Record<string, any>;

const WIDEST = 104;
const SIDEBAR = { from: 90, least: 60 };
/** From this height a row stays free at the top. */
const AIRY = 24;
const MOST_KEPT = 12;
/** Older messages are asked for this many rows before the first one shows. */
const AHEAD = 30;
const TWICE_MS = 2_000;
const LOADING_MS = 300;
/** Long enough to have looked at it, so stepping past a conversation does not read it. */
const READ_MS = 700;

export interface ChatHost {
  client: HeadlessClient;
  work: Workspace;
  /** The server's own name. */
  label: string;
  changed(): void;
  leave(): void;
  suspend(): void;
}

interface Kept {
  place: Place;
  conversation: Conversation;
  /** Where the person scrolled to; none while the end is followed. */
  anchor: Anchor | null;
  /** The end as it was when they scrolled up. */
  end: string | undefined;
  drawn?: { of: readonly Rec[]; key: string; blocks: Block[] };
}

interface Drawn { rows: Rows; top: number; height: number; look: TranscriptLook; key: string }

/** The chat: which conversation is open, what the keys do to it, and what all of it looks like. */
export class Chat {
  place: Place | undefined;
  private readonly host: ChatHost;
  private readonly kept = new Map<string, Kept>();
  private readonly last = new Map<string, string>();
  private drawn: Drawn | undefined;
  private switcher: Switcher | undefined;
  private sidebar: boolean | undefined;
  private showSteps = false;
  private openedAt = 0;
  private leavingUntil = 0;
  private reconnecting = false;
  /** Whether the person looks at this window, once the terminal has said it tells. */
  private watching: boolean | undefined;
  private reading: { threadId: string; timer: NodeJS.Timeout } | undefined;
  private readonly models = new Map<string, string>();

  constructor(host: ChatHost) {
    this.host = host;
    void host.client.json<Rec>("/api/instances").then(({ instances = [] }) => {
      for (const { instanceId, models } of instances) for (const { id, label } of models?.options ?? []) this.models.set(`${instanceId}/${id}`, label);
      host.changed();
    }).catch(() => undefined);
  }

  private get owner(): Rec | undefined {
    const { work } = this.host;
    return this.place && (this.place.room ? work.rooms.find((room) => room.id === this.place!.owner) : work.bot(this.place.owner));
  }

  private get task(): Rec | undefined {
    return this.owner?.tasks?.find((task: Rec) => task.threadId === this.place?.threadId);
  }

  private get current(): Kept | undefined {
    return this.place && this.kept.get(this.place.threadId);
  }

  /** What the window is called. */
  get title(): string {
    return this.owner ? `${this.owner.name} · MausBot` : "MausBot";
  }

  close(): void {
    clearTimeout(this.reading?.timer);
  }

  /** Something moves on the screen without anything new to show. */
  get moving(): boolean {
    return this.current?.conversation.state === "loading" || this.leavingUntil > 0 || this.host.work.bots.some((bot) => bot.busy) || this.host.work.rooms.some((room) => room.working);
  }

  open(place: Place, now = Date.now()): void {
    this.place = place;
    this.last.set(place.owner, place.threadId);
    this.openedAt = now;
    this.switcher = undefined;
    this.leavingUntil = 0;
    const kept = this.kept.get(place.threadId) ?? { place, conversation: new Conversation(this.host.client, place.threadId, place.room), anchor: null, end: undefined };
    const fresh = this.kept.delete(place.threadId) === false;
    this.kept.set(place.threadId, kept);
    if (fresh || kept.conversation.state === "failed") this.load(kept);
    for (const threadId of [...this.kept.keys()].slice(0, -MOST_KEPT)) this.kept.delete(threadId);
    this.read();
    this.host.changed();
  }

  private load({ conversation }: Kept): void {
    void conversation.load().then(() => this.host.changed());
  }

  /** Tells the server the open conversation was seen, once it has been open for a moment. */
  private read(): void {
    const { place } = this;
    if (!place || this.reading?.threadId === place.threadId || this.watching === false || !this.task?.unread) return;
    clearTimeout(this.reading?.timer);
    const timer = setTimeout(() => {
      this.reading = undefined;
      if (this.place?.threadId !== place.threadId) return;
      void this.host.client.json(`/api/${place.room ? "groups" : "bots"}/${encodeURIComponent(place.owner)}/read`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId: place.threadId, reason: "seen" }),
      }).catch(() => undefined);
    }, READ_MS);
    timer.unref();
    this.reading = { threadId: place.threadId, timer };
  }

  dropped(): void {
    this.reconnecting = true;
    this.host.changed();
  }

  /** Takes a frame of the server, once the workspace has. */
  take(frame: Frame): void {
    if (frame.kind === "hello") {
      this.reconnecting = false;
      if (frame.resumed === false) this.readAgain();
    } else if (frame.kind === "message" || frame.kind === "message.patch" || frame.kind === "thread") this.kept.get(frame.threadId)?.conversation.note(frame);
    if (this.place && !this.owner) this.place = undefined;
    if (!this.place) {
      const place = whereToBegin(this.host.work, Date.now());
      if (place) this.open(place);
    }
    if (this.watching) this.read();
    this.host.changed();
  }

  /** Frames were missed: what is not on the screen is read when it is opened next. */
  private readAgain(): void {
    const { current } = this;
    for (const threadId of this.kept.keys()) if (threadId !== current?.place.threadId) this.kept.delete(threadId);
    if (current && current.conversation.state !== "loading") this.load(current);
  }

  input(input: Input, now = Date.now()): void {
    if (input.kind === "focus") {
      this.watching = input.here;
      if (input.here) this.read();
      return;
    }
    if (input.kind === "paste") this.switcher?.typed.insert(input.text.replace(/\s+/g, " "));
    if (input.kind === "key") this.key(input, now);
    this.host.changed();
  }

  private key(key: Key, now: number): void {
    this.read();
    if (key.ctrl && key.name === "c") {
      if (this.switcher) this.switcher = undefined;
      else if (now < this.leavingUntil) this.host.leave();
      else this.leavingUntil = now + TWICE_MS;
      return;
    }
    this.leavingUntil = 0;
    if (key.ctrl && key.name === "z") this.host.suspend();
    else if (this.switcher) this.switcherKey(this.switcher, key, now);
    else this.chatKey(key, now);
  }

  private switcherKey(switcher: Switcher, key: Key, now: number): void {
    if (key.name === "escape" || (key.ctrl && key.name === "k")) this.switcher = undefined;
    else {
      const chosen = switcher.key(key, now);
      if (typeof chosen === "object") this.open(chosen, now);
    }
  }

  private chatKey(key: Key, now: number): void {
    const page = Math.max(1, (this.drawn?.height ?? 2) - 2);
    const held = key.ctrl || key.alt || key.shift;
    if (key.ctrl) {
      switch (key.name) {
        case "d": this.host.leave(); return;
        case "k": this.switcher = new Switcher(this.host.work, this.place, this.last); return;
        case "\\": this.sidebar = !(this.sidebar ?? true); return;
        case "o": this.showSteps = !this.showSteps; return;
        case "r": if (this.current?.conversation.state === "failed") this.load(this.current); return;
        default:
      }
    }
    switch (key.name) {
      case "up": case "down": {
        const by = key.name === "up" ? -1 : 1;
        if (!held) this.scroll(by);
        else {
          const next = neighbour(sidebarRows(this.host.work, this.place, now, this.last), by);
          if (next) this.open(next, now);
        }
        return;
      }
      case "pageup": this.scroll(-page); return;
      case "pagedown": this.scroll(page); return;
      case "home": this.scroll(-Infinity); return;
      case "end": case "escape": this.scroll(Infinity); return;
      default:
    }
  }

  private scroll(by: number): void {
    const { drawn, current } = this;
    if (!drawn || !current) return;
    const last = Math.max(0, drawn.rows.lines.length - drawn.height);
    if (!current.anchor) current.end = this.endOf(current);
    current.anchor = anchorAt(drawn.rows, drawn.height, Math.min(last, Math.max(0, topOf(drawn.rows, drawn.height, current.anchor) + by)));
  }

  private endOf({ conversation, place }: Kept): string {
    return `${conversation.shown.at(-1)?.id} ${this.host.work.turns.of(place.threadId)?.replies.length ?? 0}`;
  }

  private older(kept: Kept, drawn: Drawn): void {
    if (!kept.conversation.more || drawn.top >= AHEAD) return;
    void kept.conversation.older().then((came) => {
      if (!came || this.current !== kept) return;
      const { rows, height, look, key } = this.drawn ?? drawn;
      if (kept.anchor) {
        const fromEnd = rows.lines.length - topOf(rows, height, kept.anchor);
        const grown = stacked(this.blocks(kept, look, key));
        kept.anchor = anchorAt(grown, height, grown.lines.length - fromEnd);
      }
      this.host.changed();
    });
  }

  /** The conversation as blocks, laid out again only when it or its look changed, then what is being written now. */
  private blocks(kept: Kept, look: TranscriptLook, key: string): Block[] {
    const of = kept.conversation.shown;
    if (kept.drawn?.of !== of || kept.drawn.key !== key) kept.drawn = { of, key, blocks: blocksOf(of, look) };
    const live = this.host.work.turns.of(kept.place.threadId)?.replies ?? [];
    if (!live.length) return kept.drawn.blocks;
    const last = of.findLast((message) => message.kind !== "digest" && message.kind !== "subagent");
    return [...kept.drawn.blocks, ...live.flatMap((reply, at): Block[] => {
      const before = at > 0 ? live[at - 1]!.botId : last?.role === "bot" && last.kind === "text" ? last.from?.botId : null;
      return reply.text.trim() ? [{ id: `live:${reply.itemId ?? at}`, lines: said(look.bot(reply.botId), markdown(reply.text, measure(look), look.theme), look, before === null || before !== reply.botId) }] : [];
    })];
  }

  /** What the whole window shows. */
  frame(columns: number, rows: number, theme: Theme, now = Date.now()): Screenful {
    const tick = Math.floor(now / FACE_MS);
    const aside = (this.sidebar ?? columns >= SIDEBAR.from) && columns >= SIDEBAR.least ? Math.max(24, Math.min(32, Math.floor(columns * 0.25))) : 0;
    const main = this.main(columns - aside, rows, theme, now, tick);
    const list = aside ? sidebarLines(sidebarRows(this.host.work, this.place, now), { columns: aside, height: rows, above: rows < AIRY ? 0 : 1, theme, tick, label: this.host.label }) : [];
    const lines = Array.from({ length: rows }, (_, at): Line => [...(list[at] ?? []), ...(main[at] ?? [])]);
    if (!this.switcher) return { rows: lines };
    const { lines: top, width, cursor } = this.switcher.draw(columns, rows, theme, now, tick);
    const [row, column] = [Math.max(0, Math.floor((rows - top.length) * 0.25)), Math.floor((columns - width) / 2)];
    return { rows: lines.map((line, at) => { const back = quieted(line, theme); return top[at - row] ? over(back, column, top[at - row]!) : back; }), cursor: { row: row + cursor.row, column: column + cursor.column } };
  }

  private main(columns: number, rows: number, theme: Theme, now: number, tick: number): Line[] {
    const { owner, current, place } = this;
    const width = Math.min(WIDEST, columns);
    const margin = Math.floor((columns - width) / 2);
    const inset = (line: Line): Line => (margin && line.length ? [span(" ".repeat(margin)), ...line] : line);
    const foot = [this.status(width, theme, now, tick), this.hints(width, theme, now)].map(inset);
    if (!owner || !current || !place) {
      const words: Line[] = [[span("No bots yet", theme.strong)], [span("Make one with openmausbot new-bot NAME, or in MausBot", theme.muted)]];
      return [...fill(centred(words, columns, rows - foot.length), rows - foot.length), ...foot];
    }
    const about = listed(this.host.work, owner, place.room);
    const head = [...(rows < AIRY ? [] : [[]]), ...this.header(about, columns, theme, tick)];
    const height = Math.max(1, rows - head.length - foot.length);
    return [...head, ...this.transcript(current, about, { columns: width, height, theme, now }).map(inset), ...foot];
  }

  private header(about: Listed, columns: number, theme: Theme, tick: number): Line[] {
    const { model, instanceId } = (this.task?.modelSelection ?? this.owner?.modelSelection ?? {}) as { model?: string; instanceId?: string };
    const title = this.owner?.tasks?.length > 1 ? String(this.task?.title || "Untitled") : about.about;
    const right = model ? [span(this.models.get(`${instanceId}/${model}`) ?? model, theme.muted), span(" ")] : [];
    return [ends([span(" "), ...faceOf(about, tick), span(" "), span(about.name, theme.strong), span(`  ${title}`, theme.muted)], columns < 50 ? [] : [span("  "), ...right], columns),
      [span("─".repeat(columns), theme.rule)]];
  }

  private transcript(kept: Kept, about: Listed, { columns, height, theme, now }: { columns: number; height: number; theme: Theme; now: number }): Line[] {
    const { conversation, place } = kept;
    const speaker = { name: about.name, colour: about.colours[0]! };
    const look: TranscriptLook = { columns, theme, room: place.room, open: this.showSteps, now, bot: (id) => (id && (place.room || id !== place.owner) ? this.host.work.speaker(id) : speaker) };
    const names = this.host.work.bots.map((bot) => `${bot.name}/${bot.color}/${bot.mascotBodyColor ?? ""}`).join();
    const key = [columns, JSON.stringify(theme.muted), this.showSteps, new Date(now).toDateString(), names].join();
    const blocks = this.blocks(kept, look, key);
    if (!blocks.length) return fill(centred(this.nothing(conversation, about, theme, now), columns, height), height);
    const rows = stacked(blocks);
    const top = topOf(rows, height, kept.anchor);
    if (kept.anchor && top >= rows.lines.length - height) kept.anchor = null;
    this.drawn = { rows, top, height, look, key };
    this.older(kept, this.drawn);
    const shown = rows.lines.slice(top, top + height);
    // A short conversation stands on the line below it, where the person types.
    return [...fill([], height - shown.length), ...shown];
  }

  private nothing(conversation: Conversation, about: Listed, theme: Theme, now: number): Line[] {
    if (conversation.state === "loading") return now - this.openedAt < LOADING_MS ? [] : [[span("Opening…", theme.muted)]];
    if (conversation.state === "failed") return [[span("This conversation could not be read", theme.strong)], [span(conversation.refusal, theme.muted)], [], hintLine([["Ctrl+R", "try again"]], 60, theme)];
    return [faceOf(about), [span(about.name, theme.strong)], [span(about.about, theme.muted)]];
  }

  /** What the bot does right now, above the line where the person types. */
  private status(columns: number, theme: Theme, now: number, tick: number): Line {
    const { owner, place, task, current } = this;
    if (!owner || !place) return [];
    const { work } = this.host;
    const turn = work.turns.of(place.threadId);
    const newer = current?.anchor ? [span(this.endOf(current) === current.end ? "↓ Latest" : "↓ New messages", theme.accent), span("  End ", theme.muted)] : [];
    const state = place.room ? task?.working ?? owner.working : task?.busy;
    const busyBot = place.room ? work.bot(task?.busyBotId ?? owner.busyBotId) : owner;
    const quiet = (words: string, style = theme.muted): Line => ends([span(" "), span(words, style)], newer, columns);
    if (task?.activity === "waiting-on-you") return quiet(`${owner.name} is waiting for your answer in MausBot`, theme.warn);
    if (state || turn) {
      const since = task?.turnStartedAt ?? owner.turnStartedAt;
      const working: Line = [span(" "), ...faceOf({ colours: busyBot ? [work.speaker(busyBot.id).colour] : listed(work, owner, place.room).colours, state: "working" }, tick), span(" "),
        ...(place.room && busyBot ? [span(busyBot.name, theme.strong), span("  ")] : []), span(turn ? stepWords(turn.step) : "Working"), span(since ? `  ${elapsed(now - since, true)}` : "", theme.muted)];
      return ends(working, newer, columns);
    }
    if (!place.room && work.held?.has(owner.id)) return quiet("Paused");
    return task?.waitingForTeammates ? quiet("Waiting on teammates") : quiet("");
  }

  private hints(columns: number, theme: Theme, now: number): Line {
    if (now < this.leavingUntil) return [span(" "), span("Ctrl+C again to leave", theme.warn), span("  Your bots keep working", theme.muted)];
    const right = this.reconnecting ? [span("Reconnecting… ", theme.warn)] : [];
    return ends([span(" "), ...hintLine([["Ctrl+K", "go to"], ["Alt+↑↓", "next chat"], ["PgUp PgDn", "scroll"], ["Ctrl+O", this.showSteps ? "fold steps" : "show steps"], ["Ctrl+C", "leave"]], columns - lineWidth(right) - 1, theme)], right, columns);
  }
}

const fill = (lines: readonly Line[], height: number): Line[] => Array.from({ length: Math.max(0, height) }, (_, at) => lines[at] ?? []);
