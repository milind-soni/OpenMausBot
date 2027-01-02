import { MAX_CUSTOM_ANSWER } from "../../../shared/ask-question.ts";
import { resolveFollowUp } from "../../../shared/follow-up.ts";
import { openPersonWait, overtakenQuestions, personWait, type PersonWait } from "../../../shared/person-wait.ts";
import { redactSecretsInText } from "../../../shared/redact.ts";
import { face, FACE_MS } from "../../terminal/faces.ts";
import type { Input, Key } from "../../terminal/keys.ts";
import type { Frame as Screenful } from "../../terminal/paint.ts";
import { clip, lineWidth, over, span, type Line, type Style } from "../../terminal/style.ts";
import { oneLineOf } from "../../terminal/text.ts";
import type { Theme } from "../../terminal/theme.ts";
import { explain, type HeadlessClient } from "../client.ts";
import { newSendId } from "../context.ts";
import type { Frame } from "../follow.ts";
import { stepWords } from "../live.ts";
import { typed } from "../transcript.ts";
import type { TranscriptLook } from "../transcript.ts";
import { elapsed } from "../view.ts";
import type { Queued, Workspace } from "../workspace.ts";
import type { Card, Said } from "./card.ts";
import { COMMANDS, commandIn, commandNamed, type CommandName } from "./commands.ts";
import { layoutComposer } from "./composer.ts";
import { Conversation } from "./conversation.ts";
import { centred, ends, faceOf, hintLine, quieted, sidebarLines } from "./draw.ts";
import { keysPanel } from "./keys-panel.ts";
import { Menu, Skills, type Choice } from "./menu.ts";
import { Outbox, type Outgoing } from "./outbox.ts";
import { Pane, type Asked } from "./pane.ts";
import { chatsOf, isNew, listed, listedChat, neighbour, newIn, NEW_TITLE, placeOf, sidebarRows, whereToBegin, type Listed, type Place } from "./places.ts";
import { Switcher } from "./switcher.ts";

type Rec = Record<string, any>;
/** What a key pressed a second time does. */
type Twice = "leave" | "stop" | "answer";

const WIDEST = 104;
const SIDEBAR = { from: 90, least: 60 };
/** From this height a row stays free at the top. */
const AIRY = 24;
/** Below this one the box to type in has no edges. */
const TIGHT = 16;
const MOST_KEPT = 12;
const MOST_QUEUED = 3;
const TWICE_MS = 2_000;
const LOADING_MS = 300;
/** Long enough to have looked at it, so stepping past a conversation does not read it. */
const READ_MS = 700;
const NOTICE_MS = 5_000;
/** A line written while a question comes up was meant for something else. */
const JUST_ASKED_MS = 1_500;
/** Rows of the conversation that stay above a card. */
const LEAST_ABOVE = 4;

export interface ChatHost {
  client: HeadlessClient;
  work: Workspace;
  /** The server's own name. */
  label: string;
  changed(): void;
  leave(): void;
  suspend(): void;
  /** Draws every row again. */
  repaint(): void;
  copy(text: string): Promise<"copied" | "asked">;
}

/** What goes on in the open conversation. */
interface Going {
  running: boolean;
  /** Who works, or whose conversation it is. */
  bot: Rec | undefined;
  since: number | undefined;
  /** The turn takes a line while it runs. */
  steers: boolean;
  /** What waits for the person and is answered here. */
  asked: Asked;
  /** What waits for them in the app. */
  wait: PersonWait | undefined;
  queued: readonly Queued[];
}

/** The chat: which conversation is open, what the keys do to it, and what all of it looks like. */
export class Chat {
  private pane: Pane | undefined;
  private readonly host: ChatHost;
  private readonly outbox: Outbox;
  private readonly menu: Menu;
  private readonly skills: Skills;
  private readonly panes = new Map<string, Pane>();
  /** The new conversation of each bot or room nothing was sent in yet. */
  private readonly blank = new Map<string, Place>();
  private readonly last = new Map<string, string>();
  private switcher: Switcher | undefined;
  private showsKeys = false;
  private sidebar: boolean | undefined;
  private showSteps = false;
  private openedAt = 0;
  /** A key that asks for itself a second time. */
  private again: { to: Twice; until: number } | undefined;
  private notice: { words: string; bad: boolean; until: number } | undefined;
  private stopping: string | undefined;
  private reconnecting = false;
  /** Whether the person looks at this window, once the terminal has said it tells. */
  private watching: boolean | undefined;
  private reading: { threadId: string; timer: NodeJS.Timeout } | undefined;
  private readonly models = new Map<string, string>();
  private readonly steering = new Set<string>();

  constructor(host: ChatHost) {
    this.host = host;
    this.outbox = new Outbox(host.client);
    this.skills = new Skills(host.client, host.work, host.changed);
    this.menu = new Menu(host.work, this.skills);
    void host.client.json<Rec>("/api/instances").then(({ instances = [] }) => {
      for (const { instanceId, models, capabilities } of instances) {
        if (capabilities?.queueing === true) this.steering.add(instanceId);
        for (const { id, label } of models?.options ?? []) this.models.set(`${instanceId}/${id}`, label);
      }
      host.changed();
    }).catch(() => undefined);
  }

  get place(): Place | undefined {
    return this.pane?.place;
  }

  private ownerOf(place: Place | undefined): Rec | undefined {
    const { work } = this.host;
    return place && (place.room ? work.rooms.find((room) => room.id === place.owner) : work.bot(place.owner));
  }

  private get owner(): Rec | undefined {
    return this.ownerOf(this.place);
  }

  private get task(): Rec | undefined {
    return this.owner?.tasks?.find((task: Rec) => task.threadId === this.place?.threadId);
  }

  private get about(): Listed | undefined {
    return this.owner && listed(this.host.work, this.owner, this.place!.room);
  }

  /** What the window is called. */
  get title(): string {
    return this.about ? `${this.about.name} · MausBot` : "MausBot";
  }

  /** Something moves on the screen without anything new to show. */
  get moving(): boolean {
    return this.pane?.conversation.state === "loading" || this.again !== undefined || this.notice !== undefined || this.host.work.bots.some((bot) => bot.busy) || this.host.work.rooms.some((room) => room.working);
  }

  private get going(): Going {
    const { owner, task, pane } = this;
    const { work } = this.host;
    if (!owner || !pane) return { running: false, bot: undefined, since: undefined, steers: false, asked: { open: [], at: 0, card: undefined, since: 0 }, wait: undefined, queued: [] };
    const { room, threadId } = pane.place;
    const running = !isNew(pane.place) && (Boolean(room ? task?.working ?? owner.working : task?.busy) || work.turns.of(threadId) !== undefined);
    const bot = room ? work.bot(task?.busyBotId ?? owner.busyBotId) : owner;
    const { shown } = pane.conversation;
    const asked = pane.asked(Date.now());
    return {
      running, bot, since: task?.turnStartedAt ?? owner.turnStartedAt,
      steers: this.steering.has((room ? bot?.modelSelection : task?.modelSelection ?? bot?.modelSelection)?.instanceId),
      asked, wait: openPersonWait(shown as any, new Set([...overtakenQuestions(shown as any, room), ...asked.open.map(({ id }) => id)])),
      queued: this.outbox.waiting(!room ? work.queues[threadId] ?? [] : running ? this.outbox.queued(threadId) : []),
    };
  }

  /** What was looked at counts as seen, also when the person leaves right away. */
  async close(): Promise<void> {
    clearTimeout(this.reading?.timer);
    if (this.reading && this.pane) await this.outbox.seen(this.pane.place).catch(() => undefined);
  }

  private say(words: string, bad = false): void {
    this.notice = { words, bad, until: Date.now() + (bad ? NOTICE_MS * 2 : NOTICE_MS) };
    this.host.changed();
  }

  open(place: Place, now = Date.now()): void {
    const pane = this.panes.get(place.threadId) ?? new Pane(place, new Conversation(this.host.client, place));
    const fresh = !this.panes.delete(place.threadId);
    this.panes.set(place.threadId, pane);
    this.turnTo(undefined);
    this.pane = pane;
    if (isNew(place)) this.blank.set(place.owner, place);
    else this.last.set(place.owner, place.threadId);
    this.openedAt = now;
    this.switcher = undefined;
    this.again = undefined;
    this.notice = undefined;
    if (!isNew(place) && (fresh || pane.conversation.state === "failed")) this.load(pane);
    for (const [threadId, kept] of [...this.panes].slice(0, -MOST_KEPT)) if (kept.draft.empty) this.panes.delete(threadId);
    this.read();
    this.host.changed();
  }

  private load({ conversation }: Pane): void {
    void conversation.load().then(() => this.host.changed());
  }

  /** Tells the server the open conversation was seen, once it has been open for a moment. */
  private read(): void {
    const { place } = this;
    if (!place || this.reading?.threadId === place.threadId || this.watching === false || !this.task?.unread) return;
    clearTimeout(this.reading?.timer);
    const timer = setTimeout(() => {
      this.reading = undefined;
      if (this.place?.threadId === place.threadId) void this.outbox.seen(place).catch(() => undefined);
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
    switch (frame.kind) {
      case "hello":
        this.reconnecting = false;
        if (frame.resumed === false) this.readAgain();
        break;
      case "message": case "message.patch": case "thread": this.note(frame); break;
      case "group":
        for (const { threadId, working } of frame.group.tasks ?? [frame.group]) if (working === false) this.outbox.drained(threadId);
        break;
      default:
    }
    if (this.pane && !this.owner) this.pane = undefined;
    if (!this.pane) {
      const place = whereToBegin(this.host.work, Date.now());
      if (place) this.open(place);
    }
    if (this.stopping && !this.going.running) this.stopping = undefined;
    if (this.watching) this.read();
    this.host.changed();
  }

  private note(frame: Frame): void {
    const pane = this.panes.get(frame.threadId);
    pane?.conversation.note(frame);
    if (frame.kind !== "message") return;
    this.outbox.arrived(frame.threadId, frame.message);
    if (frame.message.sendId) pane?.draft.arrived(frame.message.sendId);
  }

  /** Frames were missed: what is not on the screen is read when it is opened next. */
  private readAgain(): void {
    for (const [threadId, pane] of this.panes) if (pane !== this.pane && pane.draft.empty && !isNew(pane.place)) this.panes.delete(threadId);
    for (const pane of this.panes.values()) if (!isNew(pane.place) && pane.conversation.state !== "loading") this.load(pane);
  }

  private pending: { frame: Screenful; columns: number; rows: number; card: Card } | undefined;

  invalidate(): void {
    this.pending = undefined;
    this.turnedTo?.invalidate?.();
  }

  painted(frame: Screenful, columns: number, rows: number): void {
    const pending = this.pending;
    if (pending?.frame !== frame || pending.columns !== columns || pending.rows !== rows || pending.card !== this.turnedTo) return this.invalidate();
    pending.card.painted?.();
  }

  input(input: Input, now = Date.now()): void {
    if (input.kind === "focus") {
      this.invalidate();
      this.watching = input.here;
      if (input.here) this.read();
      return;
    }
    if (input.kind === "paste") {
      if (this.switcher) this.switcher.typed.insert(input.text.replace(/\s+/g, " "));
      else {
        this.turnTo(undefined);
        this.pane?.draft.paste(input.text);
      }
    }
    if (input.kind === "key") this.key(input, now);
    this.host.changed();
  }

  private key(key: Key, now: number): void {
    if (key.ctrl || key.alt) this.invalidate();
    this.read();
    const asked = this.again && now < this.again.until ? this.again.to : undefined;
    this.again = undefined;
    if (key.ctrl && key.name === "c") this.interrupt(asked === "leave", now);
    else if (key.ctrl && key.name === "z") this.host.suspend();
    else if (key.ctrl && key.name === "l") this.host.repaint();
    else if (this.showsKeys) this.showsKeys = false;
    else if (this.switcher) this.switcherKey(this.switcher, key, now);
    else if (key.ctrl && key.name === "k") this.switcher = new Switcher(this.host.work, this.place, this.last);
    else if (this.pane) this.paneKey(this.pane, key, asked, now);
    else if (key.ctrl && key.name === "d") this.host.leave();
  }

  /** Ctrl-C closes what is open, then empties the draft, then leaves when it is pressed twice. */
  private interrupt(asked: boolean, now: number): void {
    if (this.switcher || this.showsKeys) {
      this.switcher = undefined;
      this.showsKeys = false;
    } else if (this.turnedTo) this.turnTo(undefined);
    else if (this.pane && !this.pane.draft.empty) this.pane.draft.clear();
    else if (asked) this.host.leave();
    else this.again = { to: "leave", until: now + TWICE_MS };
  }

  private switcherKey(switcher: Switcher, key: Key, now: number): void {
    if (key.name === "escape" || (key.ctrl && key.name === "k")) this.switcher = undefined;
    else {
      const chosen = switcher.key(key, now);
      if (typeof chosen === "object") this.open(chosen, now);
    }
  }

  /** The card the keys go to. */
  private turnedTo: Card | undefined;

  private turnTo(card: Card | undefined): void {
    if (this.turnedTo) this.turnedTo.focused = false;
    this.turnedTo = card;
    if (!card) return;
    card.focused = true;
    this.notice = undefined;
  }

  /** Whether the card the person turned to took the key. One that was settled or changed since takes it too, and does nothing with it. */
  private cardKey(pane: Pane, key: Key): boolean {
    const [card, { card: open }] = [this.turnedTo, this.going.asked];
    if (!card || key.ctrl || key.alt) return false;
    if (card !== open) {
      this.turnTo(undefined);
      return true;
    }
    const said = card.key(key);
    if (typeof said === "object") this.answer(pane, card, said);
    if (said === "taken" || typeof said === "object") return true;
    this.turnTo(undefined);
    pane.answering = said !== "back" && card.takesWords;
    return said !== "typing";
  }

  /** Sends the answer to a card; one's own words come back to the box when it does not go through. */
  private answer(pane: Pane, card: Card, said: Said, written?: string): void {
    card.sending = said.behavior;
    pane.answering = false;
    this.notice = undefined;
    void this.outbox.answer(pane.place, card.requestId, said).then(({ outcome }) => {
      if (outcome === "unavailable") this.say("That was settled already");
      this.host.changed();
    }).catch((error) => {
      card.sending = undefined;
      if (written) pane.draft.putBack(written);
      return this.refused("Not answered", error);
    });
  }

  private paneKey(pane: Pane, key: Key, twice: Twice | undefined, now: number): void {
    if (this.cardKey(pane, key)) return;
    const { draft } = pane;
    const chosen = this.menu.key(key, draft, pane.place, now);
    if (typeof chosen === "object") this.choose(pane, chosen.choice, chosen.from, chosen.run, now);
    else if (!chosen && !this.chatKey(pane, key, twice, now)) draft.editor.key(key);
  }

  /** A key that is no part of the text; false for one that is. */
  private chatKey(pane: Pane, key: Key, twice: Twice | undefined, now: number): boolean {
    const { draft } = pane;
    const page = Math.max(1, pane.height - 2);
    if (key.ctrl) {
      switch (key.name) {
        case "d": if (draft.editor.empty) this.host.leave(); return draft.editor.empty;
        case "\\": this.sidebar = !(this.sidebar ?? true); return true;
        case "o": this.showSteps = !this.showSteps; return true;
        case "r": if (pane.conversation.state === "failed") this.load(pane); return true;
        case "t": this.begin(now); return true;
        case "j": draft.editor.insert("\n"); return true;
        case "p": this.earlier(pane, 1); return true;
        case "n": this.earlier(pane, -1); return true;
        default:
      }
    }
    const held = key.ctrl || key.alt || key.shift;
    switch (key.name) {
      case "enter": this.enter(pane, key, now); return true;
      case "tab": {
        const { asked: { card }, running } = this.going;
        if (card?.choices && !card.sending && (draft.empty || !pane.place.room)) {
          if (draft.empty || twice === "answer") this.turnTo(card);
          else {
            this.notice = undefined;
            this.again = { to: "answer", until: now + TWICE_MS };
          }
        } else if (!draft.empty && running) this.send(pane, true, now);
        return true;
      }
      case "up": case "down": {
        const by = key.name === "up" ? -1 : 1;
        if (held) this.step(by, now);
        else if (!draft.editor.move(by, this.typingColumns)) pane.scroll(by);
        return true;
      }
      case "pageup": pane.scroll(-page); return true;
      case "pagedown": pane.scroll(page); return true;
      case "home": case "end":
        if (!draft.editor.empty && !key.ctrl) return false;
        pane.scroll(key.name === "home" ? -Infinity : Infinity);
        return true;
      case "escape": this.escape(pane, twice === "stop", now); return true;
      case "f1": this.showsKeys = true; return true;
      default: return false;
    }
  }

  private typingColumns = 80;

  private step(by: -1 | 1, now: number): void {
    const next = neighbour(sidebarRows(this.host.work, this.place, now, this.last), by);
    if (next) this.open(next, now);
  }

  /** Back to the end; from there, twice stops the turn that runs. */
  private escape(pane: Pane, asked: boolean, now: number): void {
    const { running } = this.going;
    if (pane.answering) pane.answering = false;
    else if (pane.above(undefined) !== "no") pane.toEnd();
    else if (running && asked) this.stop(pane);
    else if (running) this.again = { to: "stop", until: now + TWICE_MS };
  }

  private stop({ place }: Pane): void {
    this.stopping = place.threadId;
    void this.outbox.stop(place, this.host.work.turns.of(place.threadId)?.turnId).catch((error) => {
      this.stopping = undefined;
      return this.refused("Not stopped", error);
    });
  }

  private async refused(what: string, error: unknown): Promise<void> {
    const { client } = this.host;
    const { message } = await explain(error, client.baseUrl, { identity: client.identity });
    this.say(`${what}: ${redactSecretsInText(oneLineOf(message))}`, true);
  }

  private enter(pane: Pane, key: Key, now: number): void {
    const { editor } = pane.draft;
    if (key.alt || key.shift) editor.insert("\n");
    else if (editor.text[editor.at - 1] === "\\") {
      editor.key({ kind: "key", name: "backspace" });
      editor.insert("\n");
    } else this.send(pane, key.ctrl === true, now);
  }

  /** Sends the draft, or does what its command says. `other` is the other way to meet a turn that runs. */
  private send(pane: Pane, other: boolean, now: number): void {
    const { draft, place } = pane;
    const { message } = draft;
    const { running, steers, asked: { card, since }, wait, queued } = this.going;
    if (!message) {
      if (running && steers && queued[0]) void this.outbox.steer(place, queued[0].queueId, true).catch((error) => this.refused("It stays queued", error));
      return;
    }
    const command = commandIn(message, place.room);
    if (command) {
      this.run(pane, command.name, command.words, now);
      return;
    }
    if (card?.takesWords && !card.sending && (!place.room || pane.answering)) {
      if (now - since < JUST_ASKED_MS) this.say("This question just came up. Enter answers it", true);
      else if (message.length > MAX_CUSTOM_ANSWER) this.say(`An answer has at most ${MAX_CUSTOM_ANSWER.toLocaleString("en")} characters`, true);
      else {
        const { text } = draft.editor;
        const said = card.words(message);
        draft.clear();
        if (said !== "taken") this.answer(pane, card, said, text);
      }
      return;
    }
    if (!place.room && card) {
      this.say(card.sending ? "Your answer is on its way" : card.kind === "approval" ? "Approve or decline first: press Tab" : "Answer the question first: press Tab", true);
      this.again = { to: "answer", until: now + NOTICE_MS };
      return;
    }
    if (!place.room && (wait?.kind === "approval" || wait?.kind === "question")) {
      this.say(`${this.about?.name} waits for your answer in MausBot first`, true);
      return;
    }
    this.post(pane, { text: message, mentions: draft.mentions, followUp: place.room && running && !steers ? "queue" : resolveFollowUp({ running, alternate: other, canSteer: steers }) });
  }

  /** Sends a line; what was written for it comes back when it does not go through. */
  private post(pane: Pane, line: Omit<Outgoing, "sendId">, { written, sendId } = pane.draft.take(newSendId)): void {
    const known = pane.conversation.shown.some((message) => personWait(message as any) !== null);
    pane.toEnd();
    this.notice = undefined;
    void this.outbox.send(pane.place, { ...line, sendId, pastCards: known }, (place, answer) => this.began(pane, place, answer)).then((answer) => {
      if (answer.message) this.note({ kind: "message", threadId: pane.place.threadId, message: answer.message });
      this.host.changed();
    }).catch((error) => {
      pane.draft.putBack(written, sendId);
      return this.refused("Not sent", error);
    });
    this.read();
  }

  /** The server has opened the conversation a first line began. */
  private began(pane: Pane, place: Place, answer: Rec): void {
    this.panes.delete(pane.place.threadId);
    this.blank.delete(place.owner);
    pane.begin(place, new Conversation(this.host.client, place));
    this.panes.set(place.threadId, pane);
    this.last.set(place.owner, place.threadId);
    if (Array.isArray(answer.bot?.tasks)) this.host.work.note({ kind: "bot", bot: answer.bot });
    else if (Array.isArray(answer.group?.tasks)) this.host.work.note({ kind: "group", group: answer.group });
    this.load(pane);
    this.host.changed();
  }

  /** Opens a conversation that begins with what is written next. */
  private begin(now: number): Pane | undefined {
    const { place } = this;
    if (!place) return undefined;
    this.open(this.blank.get(place.owner) ?? newIn(place), now);
    return this.pane;
  }

  /** One step through what the person sent here before. A line still in the queue comes back out of it first. */
  private earlier(pane: Pane, by: 1 | -1): void {
    const { draft, place, conversation } = pane;
    const last = this.going.queued.findLast(({ queueId, sender }) => !sender || this.outbox.sentHere(queueId));
    if (by === 1 && draft.empty && last) {
      void this.outbox.takeBack(place, last.queueId).then(() => {
        draft.putBack(last.text);
        this.host.changed();
      }).catch((error) => this.refused("It is on its way already", error));
      return;
    }
    const sent = conversation.shown.filter((message) => message.role === "user" && message.kind === "text" && message.text?.trim() && !message.automated && !message.peerAsk && !message.reaction)
      .map((message) => String(message.text)).reverse();
    draft.step(sent.filter((text, at) => text !== sent[at - 1]), by);
  }

  private choose(pane: Pane, choice: Choice, from: number, run: boolean, now: number): void {
    const { draft } = pane;
    switch (choice.kind) {
      case "command":
        if (run && !choice.command.words && !choice.command.sent) {
          draft.clear();
          this.run(pane, choice.command.name, "", now);
        } else draft.replace(from, `/${choice.command.name} `);
        return;
      case "skill": draft.replace(from, `/${choice.skill.name} `); return;
      case "bot": draft.mention(from, { id: choice.listed.place.owner, name: choice.listed.name }); return;
      case "everyone": draft.replace(from, "@everyone "); return;
    }
  }

  private run(pane: Pane, name: CommandName, words: string, now: number): void {
    const { draft, place } = pane;
    const { running } = this.going;
    const needsWords = COMMANDS.find((command) => command.name === name)?.words;
    if (needsWords && !words) {
      this.say(name === "goal" ? "Write what to finish after /goal" : "Write the new name after /rename", true);
      return;
    }
    if ((name === "rename" || name === "archive" || name === "compact") && isNew(place)) {
      this.say("Nothing was said here yet", true);
      return;
    }
    if ((name === "archive" || name === "compact") && running) {
      this.say(name === "archive" ? "Stop this conversation before archiving it" : "Stop this bot's turn first", true);
      return;
    }
    if (name === "goal") {
      this.post(pane, { text: words, mentions: draft.mentions, goal: true });
      return;
    }
    const { mentions } = draft;
    draft.clear();
    switch (name) {
      case "new": {
        const next = this.begin(now);
        if (next && words) this.post(next, { text: words, mentions }, { written: words, sendId: newSendId() });
        return;
      }
      case "compact": void this.outbox.compact(place).then(() => this.say("Compacting…")).catch((error) => this.refused("Not compacted", error)); return;
      case "rename": void this.outbox.change(place, { title: oneLineOf(words) }).then(() => this.say("Renamed")).catch((error) => this.refused("Not renamed", error)); return;
      case "archive": this.archive(place, now); return;
      case "copy": void this.copy(pane); return;
      case "keys": this.showsKeys = true; return;
      case "quit": this.host.leave(); return;
      default:
    }
  }

  private archive(place: Place, now: number): void {
    const owner = this.ownerOf(place);
    void this.outbox.change(place, { archivedAt: now }).then(() => {
      const next = owner && chatsOf(owner, undefined, now).find((task) => task.threadId !== place.threadId);
      if (this.place?.threadId === place.threadId) this.open(next ? placeOf(owner, place.room, next.threadId) : newIn(place));
      this.say("Conversation archived");
    }).catch((error) => this.refused("Not archived", error));
  }

  private async copy({ conversation }: Pane): Promise<void> {
    const answer = conversation.shown.findLast((message) => message.role === "bot" && message.kind === "text" && message.text?.trim());
    if (!answer) this.say("There is no answer to copy yet", true);
    else this.say(await this.host.copy(String(answer.text)) === "copied" ? "Copied the last answer" : "Copied the last answer, if this terminal allows it");
  }

  /** What the whole window shows. */
  frame(columns: number, rows: number, theme: Theme, now = Date.now()): Screenful {
    this.pending = undefined;
    if (this.again && now >= this.again.until) this.again = undefined;
    if (this.notice && now >= this.notice.until) this.notice = undefined;
    const tick = Math.floor(now / FACE_MS);
    const aside = (this.sidebar ?? columns >= SIDEBAR.from) && columns >= SIDEBAR.least ? Math.max(24, Math.min(32, Math.floor(columns * 0.25))) : 0;
    const main = this.main(columns - aside, rows, theme, now, tick);
    const list = aside ? sidebarLines(sidebarRows(this.host.work, this.place, now), { columns: aside, watching: this.watching !== false, height: rows, above: rows < AIRY ? 0 : 1, theme, tick, label: this.host.label }) : [];
    const lines = Array.from({ length: rows }, (_, at): Line => [...(list[at] ?? []), ...(main.lines[at] ?? [])]);
    const top = this.switcher?.draw(columns, rows, theme, now, tick) ?? (this.showsKeys ? keysPanel(columns, rows, theme) : undefined);
    if (!top) {
      const frame = { rows: lines, cursor: main.cursor && { row: main.cursor.row, column: aside + main.cursor.column } };
      if (this.watching !== false && this.turnedTo?.kind === "approval") this.pending = { frame, columns, rows, card: this.turnedTo };
      return frame;
    }
    const [row, column] = [Math.max(0, Math.floor((rows - top.lines.length) * 0.25)), Math.floor((columns - top.width) / 2)];
    return { rows: lines.map((line, at) => { const back = quieted(line, theme); return top.lines[at - row] ? over(back, column, top.lines[at - row]!) : back; }),
      cursor: top.cursor && { row: row + top.cursor.row, column: column + top.cursor.column } };
  }

  private main(columns: number, rows: number, theme: Theme, now: number, tick: number): { lines: Line[]; cursor?: { row: number; column: number } } {
    const { pane, about, going } = this;
    const { asked } = going;
    if (this.turnedTo && this.turnedTo !== asked.card) this.turnTo(undefined);
    const width = Math.min(WIDEST, columns);
    const margin = Math.floor((columns - width) / 2);
    const inset = (line: Line): Line => (margin && line.length ? [span(" ".repeat(margin)), ...line] : line);
    const hints = () => this.hints(width, theme, going, now);
    if (!pane || !about) {
      const words: Line[] = [[span("No bots yet", theme.strong)], [span("Make one with openmausbot new-bot NAME, or in MausBot", theme.muted)]];
      return { lines: [...fill(centred(words, columns, rows - 1), rows - 1), inset(hints())] };
    }
    const tight = rows < TIGHT;
    const gap: Line[] = rows < AIRY ? [] : [[]];
    this.typingColumns = Math.max(1, width - 5);
    const box = layoutComposer(pane.draft, { columns: width, theme, tight, most: tight ? 3 : Math.max(3, Math.min(10, Math.floor(rows / 4))),
      commands: [...COMMANDS.filter(({ name }) => commandNamed(name, pane.place.room)).map(({ name }) => name), ...(pane.draft.editor.text.startsWith("/") ? this.skills.of(pane.place, now).map(({ name }) => name) : [])],
      names: ["everyone", ...this.host.work.bots.map((bot) => String(bot.name))] });
    const queued = going.queued.slice(0, tight ? 1 : MOST_QUEUED).map(({ text, why }, at): Line => ends([span(" ↳ ", theme.muted), span(redactSecretsInText(oneLineOf(typed({ text }).text)))],
      [span(`  ${why ?? (at === MOST_QUEUED - 1 && going.queued.length > MOST_QUEUED ? `and ${going.queued.length - MOST_QUEUED} more` : "queued")} `, theme.muted)], width));
    const head = [...gap, ...this.header(about, columns, theme, tick)];
    const others = head.length + gap.length + queued.length + 1 + box.height + 1;
    const card = asked.card?.draw({ columns: width, most: rows - others - (asked.card.focused || tight ? 1 : LEAST_ABOVE), theme, tight, ...this.askerOf(pane, asked, about),
      place: asked.open.length > 1 ? `${asked.at + 1} of ${asked.open.length}` : "" }) ?? [];
    const composer = box.lines(this.placeholder(pane, about, going));
    const foot = [...gap, ...queued, this.status(pane, about, going, width, theme, now, tick), ...card, ...composer, hints()].map(inset);
    const height = Math.max(1, rows - head.length - foot.length);
    const lines = [...head, ...this.transcript(pane, about, { columns: width, height, theme, now, elsewhere: card.length ? asked.open.map((message) => String(message.card.requestId)) : [] }).map(inset), ...foot].slice(-rows);
    const boxAt = rows - 1 - box.height;
    const menu = this.turnedTo?.kind === "approval" ? [] : this.menu.draw(pane.draft, pane.place, width, theme, now, tick, boxAt - 4);
    menu.forEach((line, at) => { lines[boxAt - menu.length + at] = inset(line); });
    return { lines, ...(asked.card?.focused ? {} : { cursor: { row: boxAt + box.cursor.row, column: margin + box.cursor.column } }) };
  }

  private askerOf({ place }: Pane, { open, at }: Asked, about: Listed): { name: string; face: Line } {
    const bot = open[at]!.from?.botId as string | undefined;
    const { name, colour } = bot && place.room ? this.host.work.speaker(bot) : { name: about.name, colour: about.colours[0]! };
    return { name, face: face(colour, "waiting") };
  }

  private header(about: Listed, columns: number, theme: Theme, tick: number): Line[] {
    const { owner, task, place } = this;
    const { model, instanceId } = (task?.modelSelection ?? owner?.modelSelection ?? {}) as { model?: string; instanceId?: string };
    const title = isNew(place!) ? NEW_TITLE : owner?.tasks?.length > 1 && task ? listedChat(this.host.work, owner!, about.kind === "room", task).name : about.about;
    const right = model ? [span(this.models.get(`${instanceId}/${model}`) ?? model, theme.muted), span(" ")] : [];
    return [ends([span(" "), ...faceOf(about, tick), span(" "), span(about.name, theme.strong), span(`  ${title}`, theme.muted)], columns < 50 ? [] : [span("  "), ...right], columns),
      [span("─".repeat(columns), theme.rule)]];
  }

  private transcript(pane: Pane, about: Listed, { columns, height, theme, now, elsewhere }: { columns: number; height: number; theme: Theme; now: number; elsewhere: readonly string[] }): Line[] {
    const { conversation, place } = pane;
    const { work } = this.host;
    const speaker = { name: about.name, colour: about.colours[0]! };
    const look: TranscriptLook = { columns, theme, room: place.room, open: this.showSteps, now, elsewhere, bot: (id) => (id && (place.room || id !== place.owner) ? work.speaker(id) : speaker) };
    const names = work.bots.map((bot) => `${bot.name}/${bot.color}/${bot.mascotBodyColor ?? ""}`).join();
    const key = [columns, JSON.stringify(theme.muted), this.showSteps, new Date(now).toDateString(), elsewhere, names].join();
    const waiting = this.outbox.of(place.threadId).filter(({ sendId, queueId }) => !queueId && !conversation.shown.some((message) => message.sendId === sendId));
    const rows = pane.rows({ transcript: look, key, height }, { turn: work.turns.of(place.threadId), waiting }, this.host.changed);
    if (!rows.length) return fill(centred(this.nothing(conversation, about, theme, now), columns, height), height);
    // A short conversation stands on the line below it, where the person types.
    return [...fill([], height - rows.length), ...rows];
  }

  private nothing(conversation: Conversation, about: Listed, theme: Theme, now: number): Line[] {
    if (conversation.state === "loading") return now - this.openedAt < LOADING_MS ? [] : [[span("Opening…", theme.muted)]];
    if (conversation.state === "failed") return [[span("This conversation could not be read", theme.strong)], [span(conversation.refusal, theme.muted)], [], hintLine([["Ctrl+R", "try again"]], 60, theme)];
    return [faceOf(about), [span(about.name, theme.strong)], [span(about.about, theme.muted)]];
  }

  private placeholder({ conversation, place, answering }: Pane, { name }: Listed, { running, steers, queued, bot, asked: { card }, wait }: Going): string {
    if (card?.focused) return "";
    if (card && (!place.room || answering)) return card.sending ? "Your answer is on its way" : answering ? "Write your answer" : card.placeholder(name);
    if (!place.room && wait?.kind === "approval") return "Answer the approval in MausBot to continue";
    if (running) {
      const who = bot?.name ?? name;
      if (!steers) return place.room ? `${who} is working. Enter queues your message` : `${who} is working. Enter changes the running task`;
      return queued.length ? `${who} is working. Enter sends the queued message into the running turn` : `${who} is working. Enter sends this into the running turn`;
    }
    return conversation.state === "ready" && !conversation.shown.length && !place.room ? `Ask ${name} anything` : `Message ${name}`;
  }

  /** What the bot does right now, above the line where the person types. */
  private status(pane: Pane, about: Listed, { running, bot, since, asked: { card }, wait }: Going, columns: number, theme: Theme, now: number, tick: number): Line {
    const { task } = this;
    const { work } = this.host;
    const { room, owner, threadId } = pane.place;
    const turn = work.turns.of(threadId);
    const above = pane.above(turn);
    const newer = above === "no" ? [] : [span(above === "new" ? "↓ New messages" : "↓ Latest", theme.accent), span("  End ", theme.muted)];
    const quiet = (words: string, style = theme.muted): Line => ends([span(" "), span(words, style)], newer, columns);
    if (this.stopping === threadId) return quiet("Stopping…");
    if (!running || task?.activity === "waiting-on-you" || card?.kind === "approval") {
      if (card) {
        if (!card.resize) return quiet("");
        const hint = `Make this window ${card.resize}`;
        const full = `${hint} to answer`;
        const message = [span(" "), span(full.length < columns ? full : hint, theme.warn)];
        return ends(message, lineWidth(message) + lineWidth(newer) <= columns ? newer : [], columns);
      }
      if (wait) return quiet(`${wait.botId ? work.speaker(wait.botId).name : about.name} is waiting for your answer in MausBot`, theme.warn);
    }
    if (running) {
      const face = bot ? { colours: [work.speaker(bot.id).colour], state: "working" as const } : { ...about, state: "working" as const };
      return ends([span(" "), ...faceOf(face, tick), span(" "), ...(room && bot ? [span(work.speaker(bot.id).name, theme.strong), span("  ")] : []),
        span(turn ? redactSecretsInText(stepWords(turn.step)) : "Working"), span(since ? `  ${elapsed(now - since, true)}` : "", theme.muted)], newer, columns);
    }
    if (!room && work.held?.has(owner)) return quiet("Paused");
    return quiet(task?.waitingForTeammates ? "Waiting on teammates" : "");
  }

  /** The last row: what was just asked for or refused, else what the keys do now. */
  private hints(columns: number, theme: Theme, { running, steers, asked: { card } }: Going, now: number): Line {
    // The last cell of the window stays free.
    const width = columns - 1;
    const said = (words: string, style: Style, more = ""): Line => clip([span(" "), span(words, style), span(more, theme.muted)], width);
    if (this.again?.to === "leave") return said("Ctrl+C again to leave", theme.warn, "  Your bots keep working");
    if (this.again?.to === "stop") return said("Esc again to stop", theme.warn);
    if (this.notice) return said(this.notice.words, this.notice.bad ? theme.warn : theme.muted);
    if (this.again?.to === "answer") return said("Tab again to answer", theme.warn, "  What you wrote stays");
    const right = this.reconnecting ? [span("Reconnecting… ", theme.warn)] : [];
    const { draft, place, answering } = this.pane ?? {};
    const listed = this.pane && this.menu.shows(this.pane.draft, this.pane.place, now);
    const asks = card && !card.sending ? card : undefined;
    const answers = asks?.takesWords && (!place?.room || answering);
    const keys: Array<[string, string]> = asks?.focused ? asks.hints() : listed ? [["↑↓", "choose"], ["Enter", listed === "names" ? "add" : "run"], ["Tab", "complete"], ["Esc", "close"]] : draft && !draft.empty
      ? [...(answers ? [["Enter", "answer"], ...asks!.hints()] : asks && !place?.room ? asks.hints() : !running ? [["Enter", "send"]] : steers ? [["Enter", "send now"], ["Tab", "send after this turn"]] : place?.room ? [["Enter", "queue"]] : [["Enter", "change task"], ["Tab", "queue"]]) as Array<[string, string]>, ["Ctrl+J", "new line"], ["Ctrl+C", "clear"]]
      : [...(asks?.hints() ?? []), ...(running ? [["Esc", "stop"]] as Array<[string, string]> : []), ["/", "commands"], ["Ctrl+K", "go to"], ["Ctrl+T", "new"], ["Ctrl+O", this.showSteps ? "fold steps" : "show steps"], ["F1", "all keys"]];
    return ends([span(" "), ...hintLine(keys, width - lineWidth(right) - 1, theme)], right, width);
  }
}

const fill = (lines: readonly Line[], height: number): Line[] => Array.from({ length: Math.max(0, height) }, (_, at) => lines[at] ?? []);
