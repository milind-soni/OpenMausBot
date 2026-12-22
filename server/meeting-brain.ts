import type { TextSession } from "./contracts.ts";
import type { BlockerCheck } from "./meeting-blocker-notes.ts";
import { addressedChoice, spokenBlockerAction, unclearDecision } from "./meeting-blocker-voice.ts";
import { serverLine } from "./server-lines.ts";
import {
  createDirectorReader, directorCatchUpPrompt, directorLinePrompt, directorSystemPrompt,
  type BlockerResolution, type DirectorAction, type DirectorRoom, type TalkedOver, type TeamAction,
} from "./meeting-director.ts";

/** A line of the meeting's thread, as the director is told it. */
export interface BrainLine {
  id: string;
  speaker: string;
  text: string;
}

type ActiveBlocker = { token: string; botId: string; question: string; choices: string[]; allowsCustom?: boolean };
type PreviousDecision = ActiveBlocker & { answer: string; withdrawn?: boolean };
type LeftOpen = ActiveBlocker & { id: number; fromEarlierMeeting?: true };
type BlockerReply = { pick: number } | { later: true } | { stop: true } | { repeat: true } | { answer: string }
  | { review: number } | { correct: number; pick: number }
  | (BlockerResolution & { words: string });

export interface MeetingBrainDeps {
  blockers?: {
    current(): ActiveBlocker | undefined;
    previous?(): PreviousDecision | undefined;
    /** Questions the person heard and left open; ids count from one and hold for the token. */
    left?(): LeftOpen[];
    /** `reminders`: how a teammate, by id, recalls what was left open when nothing new is waiting. */
    open(target?: string | string[], reminders?: Record<string, string>): boolean | BlockerCheck;
    hear(text: string): boolean | BlockerCheck;
    reply(token: string, action: BlockerReply): void;
    handoff?(token: string, action: BlockerReply, follow: string[] | (() => void), reminders?: Record<string, string>): boolean | BlockerCheck;
    unclear?(): void;
  };
  /** The director's warm conversation, or null when the room's engine keeps none. */
  open(system: string): TextSession | null;
  /** One answer to one prompt on the room's engine, for an engine with no warm conversation. */
  write?: ((prompt: string, signal: AbortSignal) => Promise<string>) | null;
  room(): DirectorRoom;
  language?(): string | undefined;
  /** The meeting's spoken and written lines so far, oldest first. */
  lines(): BrainLine[];
  /** Work taken and still standing. */
  tasks(): Array<{ botId: string; title: string }>;
  /** Posts what a teammate says; returns the line's id. */
  say(botId: string, text: string): string;
  take(botId: string, title: string, brief: string): boolean;
  /** `asked`: none of the bot's work has that title, and the person was asked which one they mean. */
  drop(botId: string, title: string): boolean | "asked";
  /** A teammate answers a question themselves, outside a spoken line's own turn. */
  consult(botId: string, question: string): void;
  /** A held line the director could not answer once the person stayed silent, with no spoken line's turn to hand it to. */
  unanswered?(text: string): void;
  limits: { title: number; brief: number };
  log?(line: string): void;
  now?(): number;
}

export type BrainOutcome =
  | { kind: "done"; consults: Array<{ botId: string; question: string }> }
  | { kind: "cancelled" }
  /** `text`: everything the person said that is still unanswered, this line included. */
  | { kind: "failed"; reason: string; text: string };

/** How long the director may take to write its first action, a cold start included. */
export const DIRECTOR_FIRST_MS = 12_000;
/** Engines with no streaming response must finish the whole script before their first action is visible. */
export const DIRECTOR_WRITE_MS = 30_000;
export const DIRECTOR_TOTAL_MS = 40_000;
/** After the director judged a line unfinished: how long the person may stay silent before it is answered as it stands. */
export const WAIT_PATIENCE_MS = 4_000;
/** A sign that the person is speaking counts for this long. */
const HEARING_FRESH_MS = 3_500;
const WAIT_LIMIT_MS = 60_000;
/** A director's conversation is started afresh after this many lines, so a long meeting stays quick. */
const SESSION_LINES = 120;
/** A director that could not take this many lines in a row is left out for a while. */
const FAILED_LINES = 2;
export const DIRECTOR_RETRY_MS = 60_000;
const CATCH_UP_LINES = 60;
export const DIRECTOR_READY = "[The meeting is starting. Reply only {\"pass\":true}.]";

type ChoiceValue = Extract<DirectorAction, { kind: "choice" }>["value"];

type Run = { controller: AbortController; text: string; quiet: boolean; superseded: boolean };
type LineMode = "line" | "continued" | "complete";
/** `settled`: whose left-open question this line answered; the rest of the line's script still runs. */
type Seen = {
  consults: Array<{ botId: string; question: string }>;
  waits: boolean;
  acted: number;
  token: string | null;
  blocker?: ActiveBlocker;
  previous?: PreviousDecision;
  left: LeftOpen[];
  settled?: string;
  handled?: boolean;
  check?: { read: BlockerCheck; token: string | null };
};

function decisionPart(utterance: string, part: string): string | undefined {
  const words = (s: string) => [...s.matchAll(/[\p{L}\p{M}\p{N}]+/gu)];
  const original = words(utterance), quote = words(part);
  if (!quote.length || quote.length >= original.length ||
      !quote.every((word, i) => word[0].toLocaleLowerCase() === original[i]![0].toLocaleLowerCase())) return;
  const last = original[quote.length - 1]!;
  const end = last.index + last[0].length;
  const boundary = utterance.slice(end, original[quote.length]!.index);
  return utterance.slice(0, end).trim() + (boundary.match(/[?？؟]/u)?.[0] ?? "");
}

function choiceReply(value: ChoiceValue, words: string): BlockerReply {
  if (typeof value === "number") return { pick: value };
  switch (value) {
    case "answer": return { answer: words };
    case "repeat": return { repeat: true };
    case "later": return { later: true };
    case "stop": return { stop: true };
  }
}

export function createMeetingBrain(deps: MeetingBrainDeps) {
  const now = deps.now ?? Date.now;
  let session: TextSession | null = null;
  let remembers = false;
  let asked = 0;
  /** Lines the director's conversation already holds. */
  const known = new Set<string>();
  let running: Run | null = null;
  let last: Promise<unknown> = Promise.resolve();
  let held: { text: string; since: number; timer: ReturnType<typeof setTimeout> } | null = null;
  let heardAt = 0;
  /** Told with the next line the director answers. */
  let cut: TalkedOver | null = null;
  let closed = false;
  let warm: Promise<void> | null = null;
  /** Until when this meeting goes on without its director. */
  let offUntil = 0;
  let failures = 0;

  const note = (line: string) => deps.log?.(`room meetings: ${line}`);
  const reviewToken = () => deps.blockers?.current()?.token ?? deps.blockers?.previous?.()?.token ?? deps.blockers?.left?.()[0]?.token ?? null;

  function drop(): void {
    try { session?.close(); } catch {}
    session = null;
    known.clear();
    asked = 0;
  }

  function leave(why: string): void {
    offUntil = now() + DIRECTOR_RETRY_MS;
    note(`this meeting goes on without its director for now (${why})`);
    drop();
  }

  /** Whether the director is left out; when its time out is over it gets one line to show it works again. */
  function away(): boolean {
    if (!offUntil) return false;
    if (now() < offUntil) return true;
    offUntil = 0;
    failures = FAILED_LINES - 1;
    return false;
  }

  /** The conversation to ask, and whether it starts empty. */
  function conversation(): { ask: TextSession["ask"]; fresh: boolean } | null {
    if (session && (session.closed || asked >= SESSION_LINES)) drop();
    if (session) return { ask: session.ask, fresh: false };
    const room = deps.room();
    const system = directorSystemPrompt(room);
    session = deps.open(system);
    if (session) {
      remembers = true;
      return { ask: session.ask, fresh: true };
    }
    const write = deps.write;
    if (!write) return null;
    remembers = false;
    return {
      fresh: true,
      ask: async (prompt, options = {}) => {
        const answer = await write(`${system}\n\n${prompt}`, options.signal ?? new AbortController().signal);
        options.onDelta?.(answer);
        return answer;
      },
    };
  }

  function catchUp(room: DirectorRoom, except: ReadonlySet<string>): string {
    const names = new Map(room.members.map((member) => [member.id, member.name]));
    return directorCatchUpPrompt({
      person: room.person,
      lines: deps.lines().filter((line) => !except.has(line.id)).slice(-CATCH_UP_LINES),
      tasks: deps.tasks().flatMap((task) => names.has(task.botId) ? [{ name: names.get(task.botId)!, title: task.title }] : []),
    });
  }

  /** Saves work once. The same title again is nothing new; work the meeting cannot hold is said, as the teammate may
   * have agreed to it already. */
  function takeTask(action: Extract<TeamAction, { kind: "task" }>, run: Run, seen: Seen): boolean {
    const title = action.title.toLocaleLowerCase();
    if (deps.tasks().some(task => task.botId === action.botId && task.title.toLocaleLowerCase() === title)) return false;
    if (deps.take(action.botId, action.title, action.brief)) return true;
    teamAction({ kind: "say", botId: action.botId, text: serverLine(deps.language?.(), "server.roomMeetings.workNotSaved", { title: action.title }) }, run, seen);
    return false;
  }

  function teamAction(action: TeamAction, run: Run, seen: Seen): void {
    if (action.kind === "say") {
      run.quiet = false;
      known.add(deps.say(action.botId, action.text));
      seen.acted += 1;
    } else if (action.kind === "task") {
      if (takeTask(action, run, seen)) { run.quiet = false; seen.acted += 1; }
    } else {
      if (!seen.consults.some((one) => one.botId === action.botId)) seen.consults.push({ botId: action.botId, question: action.question });
      seen.acted += 1;
    }
  }

  function followActions(actions: TeamAction[], run: Run, seen: Seen): void {
    const accepted = new Map<string, string[]>();
    for (const action of actions) {
      if (action.kind === "consult") teamAction(action, run, seen);
      if (action.kind !== "task" || !takeTask(action, run, seen)) continue;
      const titles = accepted.get(action.botId) ?? [];
      titles.push(action.title);
      accepted.set(action.botId, titles);
    }
    for (const [botId, titles] of accepted) {
      const line = actions.find(a => a.kind === "say" && a.botId === botId);
      const text = line?.kind === "say" && titles.length === 1 ? line.text
        : serverLine(deps.language?.(), "server.roomMeetings.choiceSaved", { choice: titles.join(", ") });
      teamAction({ kind: "say", botId, text }, run, seen);
    }
  }

  /** Takes the answer to a question left open; without a clear one the question is read again. */
  function settleLeft(id: number, answer: (target: LeftOpen) => BlockerReply | null, run: Run, seen: Seen): void {
    const target = seen.left.find(one => one.id === id);
    if (!target || seen.acted) return;
    const reply = answer(target);
    deps.blockers?.reply(target.token, reply ?? { review: id });
    run.quiet = false;
    seen.acted += 1;
    if (reply && !seen.blocker) seen.settled = target.botId;
    else seen.handled = true;
  }

  function apply(action: DirectorAction, run: Run, seen: Seen): void {
    if (run.superseded || run.controller.signal.aborted || seen.handled) return;
    const current = seen.blocker;
    if (!seen.acted && seen.token !== reviewToken()) {
      run.superseded = true;
      return;
    }
    if (current) {
      if (seen.acted) return;
      if (action.kind === "task" || action.kind === "drop" || (action.kind !== "blockers" && "botId" in action && action.botId !== current.botId)) return;
    }
    if (seen.settled && action.kind === "say" && action.botId === seen.settled) return;
    switch (action.kind) {
      case "blockers": {
        const review = (!seen.acted || seen.settled) && deps.blockers?.open(action.botIds ?? action.botId, action.left);
        if (review) {
          if (typeof review === "object") seen.check = { read: review, token: reviewToken() };
          else run.quiet = false;
          seen.handled = true;
          seen.acted += 1;
        }
        return;
      }
      case "handoff": {
        if (seen.acted || !current || !deps.blockers?.handoff) return;
        const { decision, follow, part } = action;
        const words = part === undefined ? run.text.replace(/[?？؟]+\s*$/u, "") : decisionPart(run.text, part);
        const owners = "botIds" in follow ? follow.botIds : follow.actions.map(a => a.botId);
        const later = decision.kind === "choice" && decision.value === "later";
        // Leaving a question open to hear the others settles nothing, so any wording will do.
        const checksOthers = later && "botIds" in follow;
        const simple = words && spokenBlockerAction(words, current.choices);
        if (!words || owners.includes(current.botId) ||
            (decision.kind === "resolve" ? !current.allowsCustom
              : unclearDecision(words) && !checksOthers && !(later && simple && "later" in simple))) {
          deps.blockers.unclear?.();
        } else {
          const reply = decision.kind === "resolve"
            ? { resolve: decision.resolve, as: decision.as, text: decision.text, words }
            : choiceReply(decision.value, words.replace(/^my answer is[,:]?\s+/i, ""));
          const result = deps.blockers.handoff(current.token, reply, "botIds" in follow ? follow.botIds
            : () => followActions(follow.actions, run, seen), "botIds" in follow ? follow.left : undefined);
          if (typeof result === "object") seen.check = { read: result, token: reviewToken() };
        }
        run.quiet = false;
        seen.acted += 1;
        seen.handled = true;
        return;
      }
      case "resolve": {
        if (seen.acted || !deps.blockers) return;
        const { resolve, as, text } = action;
        if (typeof resolve === "number") {
          const words = action.part === undefined ? run.text : decisionPart(run.text, action.part) ?? run.text;
          settleLeft(resolve, target => target.allowsCustom ? { resolve, as, text, words } : null, run, seen);
          return;
        }
        const target = resolve === "current" ? current : seen.previous;
        if (!target?.allowsCustom || (as === "add" && seen.previous?.withdrawn)) deps.blockers.unclear?.();
        else deps.blockers.reply(target.token, { resolve, as, words: run.text, text });
        run.quiet = false;
        seen.acted += 1;
        seen.handled = true;
        return;
      }
      case "choice": {
        if (!current || seen.acted) return;
        const reply = choiceReply(action.value, run.text);
        if (!("repeat" in reply) && (unclearDecision(run.text) || addressedChoice(run.text, deps.room().members)?.ambiguous)) deps.blockers?.unclear?.();
        else deps.blockers?.reply(current.token, reply);
        run.quiet = false;
        seen.acted += 1;
        seen.handled = true;
        return;
      }
      case "reopen": {
        const { id, pick, part } = action;
        const words = part === undefined ? run.text : decisionPart(run.text, part) ?? run.text;
        settleLeft(id, () => pick && !unclearDecision(words) ? { correct: id - 1, pick } : null, run, seen);
        return;
      }
      case "say":
      case "task":
      case "consult":
        return teamAction(action, run, seen);
      case "drop": {
        const dropped = deps.drop(action.botId, action.title);
        if (!dropped) return;
        run.quiet = false;
        seen.acted += 1;
        if (dropped === "asked") seen.handled = true;
        return;
      }
      case "wait":
        seen.waits = true;
        return;
      case "pass":
        seen.acted += 1;
        return;
    }
  }

  async function reviewWork(check: BlockerCheck, run: Run, target: string | null): Promise<BrainOutcome> {
    const stopped = () => closed || run.controller.signal.aborted || run.superseded || target !== reviewToken();
    let talk: ReturnType<typeof conversation> = null;
    try {
      if (!stopped() && !away()) talk = conversation();
    } catch {
      note("could not start checking work for open questions");
    }
    const timeoutMs = remembers ? DIRECTOR_FIRST_MS : DIRECTOR_WRITE_MS;
    const signal = AbortSignal.any([run.controller.signal, AbortSignal.timeout(timeoutMs)]);
    const read = async (prompt: string) => {
      if (!talk || stopped() || signal.aborted) return;
      try {
        asked += 1;
        const reply = await talk.ask(prompt, { signal, timeoutMs });
        if (!signal.aborted) return reply;
      } catch {
        if (!stopped()) note("could not finish checking work for open questions");
      }
    };
    const reply = await read(check.prompt);
    if (!stopped()) {
      const retry = check.complete(reply, note);
      if (retry) {
        note("retrying unverified work replies");
        const second = await read(retry.prompt);
        if (!stopped()) retry.complete(second, note);
      }
      run.quiet = false;
    }
    return { kind: "done", consults: [] };
  }

  /** One spoken line with what the director needs beside it; every line of the thread counts as told from here on. */
  function linePrompt(text: string, at: { room: DirectorRoom; lineIds: readonly string[]; mode: LineMode; fresh: boolean; blocker?: ActiveBlocker; previous?: PreviousDecision; left: LeftOpen[] }): string {
    const { room, mode, fresh, blocker, previous } = at;
    const mine = new Set(at.lineIds);
    const everything = deps.lines();
    const before = fresh ? catchUp(room, mine) : "";
    const since = fresh ? [] : everything.filter((line) => !known.has(line.id) && !mine.has(line.id));
    for (const line of everything) known.add(line.id);
    const context = (question: ActiveBlocker) => ({
      name: room.members.find(member => member.id === question.botId)?.name ?? "",
      question: question.question, choices: question.choices, allowsCustom: question.allowsCustom === true,
    });
    const line = directorLinePrompt({
      person: room.person, text, since,
      ...(cut ? { talkedOver: cut } : {}),
      blocker: blocker && context(blocker),
      previous: previous && { ...context(previous), answer: previous.answer, withdrawn: previous.withdrawn },
      left: at.left.map(one => ({ id: one.id, ...context(one), ...(one.fromEarlierMeeting ? { fromEarlierMeeting: true as const } : {}) })),
      ...(mode === "line" ? {} : { note: mode }),
    });
    return [before, line].filter(Boolean).join("\n");
  }

  async function direct(run: Run, lineIds: readonly string[], mode: LineMode, outer?: AbortSignal, target = reviewToken(), check?: BlockerCheck): Promise<BrainOutcome> {
    const stop = () => run.controller.abort(outer?.reason);
    if (outer?.aborted) return { kind: "cancelled" };
    outer?.addEventListener("abort", stop, { once: true });
    try {
      if (check) return await reviewWork(check, run, target);
      for (let attempt = 0; ; attempt++) {
        if (target !== reviewToken()) return { kind: "done", consults: [] };
        const talk = conversation();
        if (!talk) return { kind: "failed", reason: "no_model", text: run.text };
        const room = deps.room();
        const blocker = deps.blockers?.current();
        const previous = deps.blockers?.previous?.();
        const left = deps.blockers?.left?.() ?? [];
        const told = cut;
        const prompt = linePrompt(run.text, { room, lineIds, mode, fresh: talk.fresh || !remembers, blocker, previous, left });
        const reader = createDirectorReader(room.members, deps.limits);
        const seen: Seen = { consults: [], waits: false, acted: 0, token: target, blocker, previous, left };
        let streamed = false;
        const first = setTimeout(() => run.controller.abort(new DOMException("the director did not start answering", "TimeoutError")), remembers ? DIRECTOR_FIRST_MS : DIRECTOR_WRITE_MS);
        try {
          asked += 1;
          const whole = await talk.ask(prompt, {
            signal: run.controller.signal,
            timeoutMs: DIRECTOR_TOTAL_MS,
            onDelta: (chunk) => {
              streamed = true;
              for (const action of reader.push(chunk)) {
                clearTimeout(first);
                apply(action, run, seen);
              }
            },
          });
          if (!streamed) for (const action of reader.push(whole)) apply(action, run, seen);
          for (const action of reader.end()) apply(action, run, seen);
        } catch (error) {
          if (run.superseded) return { kind: "done", consults: [] };
          if (outer?.aborted || closed) return { kind: "cancelled" };
          if (seen.check) {
            if (seen.check.token === reviewToken()) seen.check.read.complete();
            return { kind: "done", consults: [] };
          }
          const reason = error instanceof Error ? error.message : String(error);
          const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
          const budget = code === "spend_cap";
          const timedOut = run.controller.signal.aborted || (error instanceof Error && error.name === "TimeoutError");
          // What was already said stands; the same line is not asked twice once a teammate spoke.
          if (seen.acted || attempt > 0 || budget || timedOut || code === "model_unavailable") {
            if (!seen.acted) drop();
            note(`the director stopped (${reason})`);
            return seen.acted ? { kind: "done", consults: seen.consults } : { kind: "failed", reason: budget ? "cap" : "failed", text: run.text };
          }
          note(`the director is started again (${reason})`);
          drop();
          run.controller = new AbortController();
          if (outer?.aborted) return { kind: "cancelled" };
          continue;
        } finally {
          clearTimeout(first);
        }
        if (run.superseded) return { kind: "done", consults: [] };
        if (seen.check) return await reviewWork(seen.check.read, run, seen.check.token);
        if (seen.waits && !seen.acted && mode !== "complete") {
          holdFor(run.text);
          return { kind: "done", consults: [] };
        }
        if (seen.acted && told === cut) cut = null;
        if (!seen.acted) {
          if (attempt > 0) return { kind: "failed", reason: "unreadable", text: run.text };
          note("the director's answer could not be read; asking again");
          drop();
          continue;
        }
        return { kind: "done", consults: seen.consults };
      }
    } finally {
      outer?.removeEventListener("abort", stop);
    }
  }

  function release(): void {
    if (held) clearTimeout(held.timer);
    held = null;
  }

  function holdFor(text: string): void {
    release();
    const since = now();
    const arm = (delay: number): ReturnType<typeof setTimeout> => {
      const timer = setTimeout(() => {
        if (!held || held.since !== since || closed) return;
        const quietFor = now() - heardAt;
        if (quietFor < HEARING_FRESH_MS && now() - since < WAIT_LIMIT_MS) {
          held.timer = arm(HEARING_FRESH_MS - quietFor + 250);
          return;
        }
        const waiting = held;
        held = null;
        void settle(waiting.text);
      }, delay);
      timer.unref?.();
      return timer;
    };
    held = { text, since, timer: arm(WAIT_PATIENCE_MS) };
  }

  /** The person never finished the line the director was waiting on: it is answered as it stands. */
  async function settle(text: string): Promise<void> {
    const run: Run = { controller: new AbortController(), text, quiet: true, superseded: false };
    running = run;
    const outcome = away() ? { kind: "failed", reason: "no_model", text } satisfies BrainOutcome
      : counted(await enqueue(() => direct(run, [], "complete")));
    if (running === run) running = null;
    if (closed) return;
    if (outcome.kind === "done") for (const one of outcome.consults) deps.consult(one.botId, one.question);
    else if (outcome.kind === "failed") deps.unanswered?.(outcome.text);
  }

  /** After a few lines in a row that it could not take, the meeting goes on without the director for a while. */
  function counted(outcome: BrainOutcome): BrainOutcome {
    if (outcome.kind === "failed") failures += 1;
    else if (outcome.kind === "done") failures = 0;
    if (failures >= FAILED_LINES && !offUntil) leave("it could not take the last lines");
    return outcome;
  }

  function enqueue<T>(job: () => Promise<T>): Promise<T> {
    const next = last.then(job, job);
    last = next.catch(() => {});
    return next;
  }

  return {
    /** Starts the director's conversation ahead of the first line, so that line finds it warm. Settles once it is. */
    async prepare(): Promise<void> {
      if (closed) return;
      if (warm) return warm;
      const talk = conversation();
      if (!talk || !remembers) return;
      asked += 1;
      warm = talk.ask(DIRECTOR_READY, { timeoutMs: DIRECTOR_TOTAL_MS }).then((answer) => {
        const reader = createDirectorReader([], deps.limits);
        if (![...reader.push(answer), ...reader.end()].some((action) => action.kind === "pass")) throw new Error("it did not answer as a director");
      }).catch((error) => {
        leave(error instanceof Error ? error.message : String(error));
      });
      last = warm;
      return warm;
    },

    /** The person is speaking (or a new line of theirs was just taken). A line the director is still silently thinking
     * about is given up, and its words are kept to go with what comes next. */
    hearing(): void {
      heardAt = now();
      if (away()) return;
      const current = running;
      if (!current || !current.quiet || current.superseded) return;
      current.superseded = true;
      current.controller.abort(new DOMException("the person kept talking", "AbortError"));
      holdFor(current.text);
    },

    talkedOver(what: TalkedOver): void { cut = what; },

    /** One spoken line, joined to what the person said just before it when that never got an answer. */
    async hear(lineId: string, text: string, signal: AbortSignal): Promise<BrainOutcome> {
      if (closed || signal.aborted) return { kind: "cancelled" };
      const parts = [held?.text, text].filter((part): part is string => Boolean(part?.trim()));
      release();
      const check = deps.blockers?.hear(parts.join(" "));
      if (check === true) {
        cut = null;
        return { kind: "done", consults: [] };
      }
      const target = reviewToken();
      // Running from here on, so words that follow while the director still starts are joined to this line.
      const run: Run = { controller: new AbortController(), text: parts.join(" "), quiet: true, superseded: false };
      running = run;
      try {
        await warm;
        if (closed || signal.aborted) return { kind: "cancelled" };
        if (run.superseded || target !== reviewToken()) return { kind: "done", consults: [] };
        if (!check && away()) return { kind: "failed", reason: "no_model", text: run.text };
        return counted(await enqueue(() => run.superseded ? Promise.resolve<BrainOutcome>({ kind: "done", consults: [] }) : direct(run, [lineId], parts.length > 1 ? "continued" : "line", signal, target, check || undefined)));
      } finally {
        if (running === run) running = null;
      }
    },

    /** Whether the director is waiting for the rest of an unfinished line. */
    get waiting() { return held !== null; },

    discardSpeech(): void {
      release();
      if (running) {
        running.superseded = true;
        running.controller.abort(new DOMException("answered in the call window", "AbortError"));
      }
    },

    close(): void {
      closed = true;
      release();
      running?.controller.abort(new DOMException("the meeting ended", "AbortError"));
      drop();
    },
  };
}

export type MeetingBrain = ReturnType<typeof createMeetingBrain>;
