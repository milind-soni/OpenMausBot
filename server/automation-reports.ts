// A bot's automations report into the chat they belong to. A run still works in its own hidden conversation with a
// fresh session; when it ends with something to say, its last reply lands in that chat as one bot message named after
// the automation, and a run with nothing to tell writes nothing. A card a run waits on is copied there, and answering
// the copy answers the run. A widget the run showed is copied whole under that line. Nothing is written into a chat
// while a turn runs or settles in it: a line waits for the next flush, which the server runs whenever it releases what
// was queued behind a turn, ahead of that queue. A routine that delivers to the brief posts no line: its answer goes to
// the brief, which reads it as a small JSON result. A run that already posted into a room or another thread said its
// piece there: its closing words post no second copy here.
import { liveCardKind } from "../shared/live-approval.ts";
import type { AutomationLine } from "../shared/routine-run.ts";
import { ROUTINE_HANDOFF_WAIT, type RoutineRunReport } from "../shared/routines.ts";
import { signInWaits } from "../shared/sign-in-request.ts";
import { intlLocale } from "./language.ts";
import { cardLineSearch, optionCopyRows, type FoundMessage } from "./message-db-card-copies.ts";
import { needsInputQuestion } from "./runtime-coordinator.ts";
import type { RoutineManager, RoutineRun } from "./routines.ts";
import { serverLine } from "./server-lines.ts";
import type { BotRecord, Message, Store } from "./store.ts";
import { hostTimeZone } from "./turn-clock.ts";
import { AUTHORITY, fromNote, routineWho } from "./provenance-label.ts";

type PostedNotice = Extract<RoutineRunReport, { state: "posted" }>["notice"];

/** The notice a posted report carries when the line itself was not the run's alert. */
function reportNotice(report: { failure?: boolean; postedElsewhere?: boolean; question?: boolean; recovered?: boolean; noteOnly?: boolean }): PostedNotice {
  if (report.failure) return "failure";
  if (report.postedElsewhere) return undefined;
  if (report.question) return "question";
  if (report.recovered) return "recovery";
  if (report.noteOnly) return "note";
  return undefined;
}

const QUIET = /^[\s*_`"'.!-]*nothing new[\s*_`"'.!-]*$/i;
/** The answer the app's own checks give when nothing matters, which bots also put into automation instructions: alone
 * on the last line it means the same as NOTHING NEW. */
const QUIET_JSON = /^[\s`]*\{\s*"quiet"\s*:\s*true\s*\}[\s`]*$/;
const NEEDS_INPUT = /^\s*needs input:\s*/i;

export type RunReply = { quiet: true } | { quiet: false; text: string; question?: string };

/** What a run's last reply says to the person. Its last line alone being NOTHING NEW or {"quiet": true} keeps it quiet. */
export function readRunReply(text: string, attached = false): RunReply {
  const lines = text.trim().split(/\r?\n/);
  const last = lines.at(-1) ?? "";
  if (QUIET.test(last) || QUIET_JSON.test(last) || (!text.trim() && !attached)) return { quiet: true };
  const question = needsInputQuestion(text);
  if (question === undefined) return { quiet: false, text: text.trim() };
  const at = lines.findLastIndex((line) => NEEDS_INPUT.test(line));
  return { quiet: false, text: [...lines.slice(0, at), lines[at]!.replace(NEEDS_INPUT, ""), ...lines.slice(at + 1)].join("\n").trim(), question };
}

/** A run puts its chat under To review only when the person is needed: it failed or was missed, waits on them (not on teammates), or ended on a question. */
export function routineRunNeedsReview(run: Pick<RoutineRun, "status" | "attention" | "output">, reply?: string): boolean {
  if (run.status === "failed" || run.status === "missed") return true;
  if (run.status === "waiting") return run.attention !== ROUTINE_HANDOFF_WAIT;
  return run.status === "completed" && needsInputQuestion(reply ?? run.output ?? "") !== undefined;
}

export function routineRunPushLine(run: Pick<RoutineRun, "partial" | "deliver" | "pushLine">): string | undefined {
  return run.partial || run.deliver === "brief" ? undefined : run.pushLine;
}

function inHostZone(at: number, locale: string, options: Intl.DateTimeFormatOptions): string {
  const format = (timeZone: string) => new Intl.DateTimeFormat(locale, { ...options, timeZone }).format(at);
  try { return format(hostTimeZone()); } catch { return format("UTC"); }
}

const localTime = (at: number) =>
  inHostZone(at, "en-CA", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).replace(",", "");

// ICU 72+ puts a narrow no-break space (U+202F) before AM/PM.
const clockTime = (at: number, language?: string) =>
  inHostZone(at, intlLocale(language), { hour: "numeric", minute: "2-digit", timeZoneName: "short" }).replace(/\s/g, " ");

/** The line a run with nothing new posts when the automation's line before it in the chat said a run failed, in the
 * language of the chat's person. */
export function recoveredText(name: string, at: number, language?: string): string {
  return serverLine(language, "server.runs.recovered", { name, time: clockTime(at, language) });
}

/** How the chat's own session reads an automation's line: as its own report, named and dated. */
export function automationContextText(line: AutomationLine, at: number, text: string): string {
  const what = line.partial ? "was partly done" : line.failed ? "could not finish" : line.needsYou ? "asked" : line.recovered ? "recovered" : "reported";
  return `${fromNote(routineWho(line.name), `run, ${what} at ${localTime(at)}`, AUTHORITY.info)}\n${text}`;
}

/** A sign-in, connection or credential card still waiting on the person, in plain words in their language; null once
 * it is settled. */
export function waitingCardText(message: Pick<Message, "kind" | "signIn" | "connector" | "secret">, language?: string): string | null {
  const { signIn, connector, secret } = message;
  if (message.kind === "signin" && signIn && signInWaits(signIn) && !signIn.resumed && !signIn.stopped) {
    const reason = signIn.reason?.trim();
    return reason ? serverLine(language, "server.connect.signInWhy", { site: signIn.site, reason: /[.!?]$/.test(reason) ? reason : `${reason}.` })
      : serverLine(language, "server.connect.signIn", { site: signIn.site });
  }
  if (message.kind === "connector" && connector && connector.status !== "connected" && !connector.dismissed && !connector.resumed && !connector.stopped) {
    return serverLine(language, "server.connect.app", { app: connector.label });
  }
  if (message.kind === "secret" && secret && !secret.provided && !secret.dismissed && !secret.superseded && !secret.resumed && !secret.stopped) {
    return serverLine(language, "server.connect.secret", { label: secret.label });
  }
  return null;
}

/** The newest line of each automation: whatever else is dropped for room, the chat's session always gets these. */
export function newestAutomationLines(messages: readonly Pick<Message, "id" | "automation">[]): Set<string> {
  const newest = new Map<string, string>();
  for (const message of messages) if (message.automation) newest.set(message.automation.routineId, message.id);
  return new Set(newest.values());
}

const saidLine = (message: Message) => message.role === "bot" && message.kind === "text";
const turnOfLine = (message: Message) => message.turnId ?? message.sentInTurn;
const settledOptionCard = (message: Message) => {
  const card = message.card;
  return message.kind === "options" && !message.automation
    && card?.requestId && !liveCardKind(card) ? card : undefined;
};

type Waiting =
  /** `messageId`: the line the run's reply is read from; null when its last turn said and sent nothing, absent when it is
   * unknown (a report still waiting after a restart). */
  | { kind: "reply"; run: RoutineRun; messageId?: string | null }
  | { kind: "failure"; run: RoutineRun; detail: string }
  | { kind: "card"; run: RoutineRun; threadId: string; messageId: string };

export interface AutomationReportDeps {
  allowReport?(run: RoutineRun): boolean;
  store: Pick<Store, "activePath" | "appendMessage" | "bot" | "botByThread" | "message" | "messagesFor" | "onChange" | "patchMessage" | "patchTask" | "taskByThread">;
  routines(): Pick<RoutineManager, "listRuns" | "noteReport" | "runForThread"> | null;
  /** A turn runs or settles in this conversation. */
  busy(botId: string, threadId: string): boolean;
  /** After a line this conversation's session did not write: it reaches the next turn. The chat is marked unread here. */
  wrote(bot: BotRecord, threadId: string): void;
  /** `run`: the routine run this notice reports on. */
  notify(kind: "done" | "question", bot: BotRecord, threadId: string, detail: string, run: RoutineRun): void;
  /** A run that delivers to the brief completed: its answer is the brief's to read. */
  brief?(run: RoutineRun, turnId?: string): void;
  /** The language a line in this conversation is written in (server/server-lines.ts); absent, English. */
  threadLanguage?(threadId: string): string | undefined;
  /** A line the app adds under a run's reply or its failure line, in the language of the chat it reports to, taken once
   * (host/refused-lending.ts, host/no-terminal.ts): it is said even when the bot's reply is quiet. */
  notes?: { has(runId: string): boolean; take(runId: string, language: string | undefined): string | null };
}

/** The reply with the app's own line under it, apart from the bot's words. */
const withNote = (reply: RunReply, note: string | null): RunReply =>
  !note ? reply : reply.quiet ? { quiet: false, text: note } : { ...reply, text: `${reply.text}\n\n${note}` };

/** Rows a start reads of what it can check later, before the event loop gets a turn. */
const ROWS_AT_ONCE = 200;
/** Does the first step now and each later one in a turn of the event loop of its own. */
function inSteps(work: Generator<void, void, void>, failed: () => void): void {
  try { if (!work.next().done) setImmediate(inSteps, work, failed); }
  catch (error) { console.error("automations: a start could not check every copied card:", error); failed(); }
}
/** Looks a start takes for the lines to put right: a backup that closes the database in the middle ends one. */
const LOOKS_AT_MOST = 3;

/** Run `a` came before run `b` of the same automation: scheduled earlier, or for the same time, started earlier. */
const ranBefore = (a: Pick<RoutineRun, "scheduledFor" | "startedAt">, b: Pick<RoutineRun, "scheduledFor" | "startedAt">) =>
  a.scheduledFor < b.scheduledFor || (a.scheduledFor === b.scheduledFor && a.startedAt !== undefined && b.startedAt !== undefined && a.startedAt < b.startedAt);

export function createAutomationReports(deps: AutomationReportDeps) {
  const { store } = deps;
  const waiting = new Map<string, Waiting>();
  /** Runs that posted into a room or another thread while they worked, and runs told to keep a refused post's detail
   * in their own reply. */
  const delivered = new Set<string>();
  const kept = new Set<string>();
  const clearMarks = (runId: string) => { delivered.delete(runId); kept.delete(runId); };
  const markable = (run: RoutineRun | null): run is RoutineRun => run?.target === "bot" && (run.status === "running" || run.status === "waiting");
  let resumed = false;
  let flushing = false;
  /** Runs still waiting for their chat whose question a later quiet run of the same automation already answered. */
  const settled = new Set<string>();

  const destination = (run: Pick<RoutineRun, "botId" | "threadId" | "resultsThreadId">): { bot: BotRecord; threadId: string } | null => {
    const bot = run.resultsThreadId && run.resultsThreadId !== run.threadId ? store.bot(run.botId) : undefined;
    const task = bot && !bot.hidden ? store.taskByThread(bot.id, run.resultsThreadId!) : undefined;
    return bot && task && !task.routineRunId && !task.archivedAt && !task.closedBy ? { bot, threadId: task.threadId } : null;
  };

  const lineOf = (run: RoutineRun, extra: Pick<AutomationLine, "needsYou" | "question" | "failed" | "partial" | "recovered" | "copyOf">): AutomationLine => ({
    routineId: run.routineId, runId: run.id, name: run.routineName, trigger: run.eventSource ?? run.triggerSource ?? (run.manual ? "manual" : "schedule"),
    executionThreadId: run.threadId!, scheduledFor: run.scheduledFor, ...extra,
  });

  /** The reply a run ends with: its last turn's last text, or after a restart the last line of the last turn that
   * settled or sent a file. */
  const replyOf = (run: RoutineRun, messageId?: string | null) => {
    const path = run.threadId ? store.activePath(run.threadId) : [];
    if (messageId !== undefined) return messageId === null ? undefined : path.find((message) => message.id === messageId);
    const last = path.findLast((message) => saidLine(message) && (message.turnTerminal || message.sentInTurn !== undefined));
    const turn = last?.sentInTurn;
    return (turn ? path.findLast((message) => saidLine(message) && message.turnId === turn) ?? last : last) ?? path.findLast(saidLine);
  };

  /** The files the reply's turn sent the person, in order: its attach_file lines' and the reply's own, without the
   * images its tools returned. */
  const sentWith = (run: RoutineRun, reply: Message | undefined): NonNullable<Message["attachments"]> => {
    if (!reply) return [];
    const turn = turnOfLine(reply);
    const lines = turn ? store.activePath(run.threadId!).filter((message) => saidLine(message) && turnOfLine(message) === turn) : [reply];
    return lines.flatMap((message) => message.attachments ?? []).filter((file) => file.kind !== "image" || !file.fromTool);
  };

  /** The widgets the run showed. Widget rows carry no turn, and a run that reuses a conversation shares it with
   * earlier and later runs, so the run's start and end bound them. */
  const widgetsOf = (run: RoutineRun): Message[] =>
    store.activePath(run.threadId!).filter((message) =>
      message.kind === "widget" && message.widget?.root && message.at >= (run.startedAt ?? 0) && message.at <= (run.finishedAt ?? Infinity));

  /** A run that posted into a room or another thread stays quiet here unless it asks the person, sends a file or showed a
   * widget, which reaches the person only here. */
  const read = (run: RoutineRun, message: Message | undefined): RunReply => {
    const shown = sentWith(run, message).length > 0 || widgetsOf(run).length > 0;
    const reply = readRunReply(message?.text ?? "", shown);
    return !reply.quiet && reply.question === undefined && !shown && delivered.has(run.id) && !kept.has(run.id) ? { quiet: true } : reply;
  };

  const noteQuiet = (run: RoutineRun): void => {
    deps.routines()?.noteReport(run.id, { state: "quiet", ...(delivered.has(run.id) ? { postedElsewhere: true } : {}) });
  };

  /** The automation's line before this run's in the chat, written or still waiting ahead of it, says a run failed. */
  const lastSaidFailed = (run: RoutineRun, threadId: string): boolean => {
    let queued: Waiting | undefined;
    for (const [key, line] of waiting) {
      if (key === run.id) break;
      if (line.kind !== "card" && line.run.routineId === run.routineId && destination(line.run)?.threadId === threadId) queued = line;
    }
    if (queued) return queued.kind === "failure";
    const newest = store.messagesFor(threadId).findLast((message) => message.automation?.routineId === run.routineId && !message.automation.copyOf);
    return newest?.automation?.failed === true;
  };

  const matchesSource = (executionThreadId: string, originalId: string) => (message: Message) =>
    message.automation?.executionThreadId === executionThreadId && message.automation.copyOf === originalId;
  const copyOf = (run: RoutineRun, threadId: string, originalId: string) =>
    store.messagesFor(threadId).find((message) => message.automation?.runId === run.id && message.automation.copyOf === originalId);

  const settleOptionCopy = (threadId: string, executionThreadId: string, copy: Message, card: NonNullable<Message["card"]>) => {
    const line = copy.automation;
    if (line?.executionThreadId !== executionThreadId || copy.kind !== "options"
        || !copy.card?.requestId || copy.card.requestId !== card.requestId) return;
    if (!line.needsYou && JSON.stringify(copy.card) === JSON.stringify(card)) return;
    const { needsYou: _settled, ...automation } = line;
    store.patchMessage(threadId, copy.id, { card: { ...card }, automation });
  };

  /** A copied sign-in, connection or credential line whose original card has settled. */
  const settledWaitingLine = (message: Message) =>
    (message.kind === "signin" || message.kind === "connector" || message.kind === "secret") && !message.automation && waitingCardText(message) === null;

  const clearWaitingLineCopy = (threadId: string, copy: Message) => {
    const line = copy.automation;
    if (!line?.needsYou) return;
    const { needsYou: _settled, ...automation } = line;
    store.patchMessage(threadId, copy.id, { automation });
  };

  const settleSkillCopiesWithoutRun = (copies: readonly FoundMessage[], filter: { retained: ReadonlyMap<string, unknown> } | { originalId: string; threadId: string }) => {
    for (const { threadId, message: copy } of copies) {
      const line = copy.automation;
      if (!line?.copyOf || ("originalId" in filter && line.copyOf !== filter.originalId)) continue;
      if (!copy.card?.skillRequest || !liveCardKind(copy.card)) continue;
      const request = copy.card.skillRequest;
      if (!line.needsYou || !line.runId || !request.stagedId) continue;
      const { botId, threadId: execution } = request;
      if ("retained" in filter ? filter.retained.has(line.runId) : filter.threadId !== execution) continue;
      if (line.executionThreadId !== execution || store.taskByThread(botId, execution)?.routineRunId !== line.runId
          || !destination({ botId, threadId: execution, resultsThreadId: threadId })) continue;
      const original = store.message(execution, line.copyOf);
      const card = original && settledOptionCard(original);
      const skill = card?.skillRequest;
      if (!card || !skill || skill.botId !== botId || skill.threadId !== execution || skill.stagedId !== request.stagedId) continue;
      settleOptionCopy(threadId, execution, copy, card);
    }
  };

  /** The card a copy that still needs the person was made from, while its run still reports to the conversation it is in. */
  const originalOf = (runsById: ReadonlyMap<string, RoutineRun>, threadId: string, { automation: line }: Message): Message | undefined => {
    const run = line?.needsYou && line.copyOf ? runsById.get(line.runId) : undefined;
    if (run?.target !== "bot" || !run.threadId || run.threadId !== line!.executionThreadId || !store.taskByThread(run.botId, run.threadId)) return undefined;
    return destination(run)?.threadId === threadId ? store.message(run.threadId, line!.copyOf!) : undefined;
  };

  const reconcileOptionCopies = (copies: readonly FoundMessage[], runsById: ReadonlyMap<string, RoutineRun>) => {
    for (const { threadId, message: copy } of copies) {
      const original = originalOf(runsById, threadId, copy);
      const card = original && settledOptionCard(original);
      if (card) settleOptionCopy(threadId, copy.automation!.executionThreadId, copy, card);
    }
  };

  /** The same check for copied sign-in, connection and credential lines. They are plain text lines, so they are looked
   * for from the runs' settled cards on: a chat no such card was copied to is not read. It stops for a moment every
   * ROWS_AT_ONCE rows. */
  function* reconcileWaitingLineCopies(runsById: ReadonlyMap<string, RoutineRun>): Generator<void, void, void> {
    /** The chats a run's conversation reports to, by that conversation: runs may share one. */
    const reportsTo = new Map<string, Set<string>>();
    for (const run of runsById.values()) {
      const chat = run.target === "bot" && run.threadId ? destination(run)?.threadId : undefined;
      if (chat) reportsTo.set(run.threadId!, (reportsTo.get(run.threadId!) ?? new Set()).add(chat));
    }
    const search = cardLineSearch(), settledCards = new Map<string, Message[]>();
    let rows = 0;
    for (const { read, cards } of search.cardsIn(new Set(reportsTo.keys()))) {
      for (const { threadId, message } of cards) {
        if (!settledWaitingLine(message)) continue;
        for (const chat of reportsTo.get(threadId)!) {
          const known = settledCards.get(chat);
          if (known) known.push(message);
          else settledCards.set(chat, [message]);
        }
      }
      if ((rows += read) >= ROWS_AT_ONCE) { rows = 0; yield; }
    }
    for (const [threadId, cards] of settledCards) {
      for (const { read, copies } of search.copiesIn(threadId, cards)) {
        for (const copy of copies) {
          const original = originalOf(runsById, threadId, copy);
          if (original && settledWaitingLine(original)) clearWaitingLineCopy(threadId, copy);
        }
        if ((rows += read) >= ROWS_AT_ONCE) { rows = 0; yield; }
      }
    }
  }

  /** The runs whose copied lines the next flush still has to look for. */
  let unchecked: ReadonlyMap<string, RoutineRun> | null = null, looks = 0;
  const checkLines = (runsById: ReadonlyMap<string, RoutineRun>) => {
    unchecked = null;
    looks += 1;
    inSteps(reconcileWaitingLineCopies(runsById), () => { if (looks < LOOKS_AT_MOST) unchecked = runsById; });
  };

  /** An option card is copied whole and answered through its request; any other card the run waits on is named. */
  const writeCopy = (line: Extract<Waiting, { kind: "card" }>, target: { bot: BotRecord; threadId: string }) => {
    const original = store.messagesFor(line.threadId).find((message) => message.id === line.messageId);
    const named = original ? waitingCardText(original, deps.threadLanguage?.(target.threadId)) : null;
    if (!original || (!named && !liveCardKind(original.card))) return;
    const automation = lineOf(line.run, { needsYou: true, copyOf: original.id });
    store.appendMessage(target.threadId, named ? { role: "bot", kind: "text", text: named, automation } : { role: "bot", kind: "options", card: { ...original.card! }, automation });
    if (named) deps.wrote(target.bot, target.threadId);
    store.patchTask(target.bot.id, target.threadId, { unread: true });
  };

  /** A later run with nothing new: that automation is no longer stuck, so its older questions in the chat stop waiting. */
  const settleAsks = (run: RoutineRun, threadId: string) => {
    let runs: Map<string, RoutineRun> | undefined;
    const startedAt = (runId: string) => (runs ??= new Map((deps.routines()?.listRuns() ?? []).map((one) => [one.id, one]))).get(runId)?.startedAt;
    for (const message of store.messagesFor(threadId)) {
      const line = message.automation;
      if (message.kind !== "text" || !line?.needsYou || line.copyOf || line.routineId !== run.routineId || line.runId === run.id || line.scheduledFor === undefined) continue;
      if (!ranBefore({ scheduledFor: line.scheduledFor, startedAt: line.scheduledFor === run.scheduledFor ? startedAt(line.runId) : undefined }, run)) continue;
      const { needsYou: _settled, ...automation } = line;
      store.patchMessage(threadId, message.id, { automation });
    }
    settleOlderHeld(run, threadId);
  };

  /** Older runs of the same automation still waiting for this chat no longer ask once a later run had nothing new. */
  const settleOlderHeld = (run: RoutineRun, threadId: string) => {
    for (const line of waiting.values()) {
      if (line.kind !== "card" && line.run.routineId === run.routineId && line.run.id !== run.id && ranBefore(line.run, run)
          && destination(line.run)?.threadId === threadId) settled.add(line.run.id);
    }
  };

  /** False while the chat it goes to is busy. */
  const write = (line: Waiting): boolean => {
    const { run } = line;
    const target = destination(run);
    if (!target) {
      // No chat to write to any more; a report the run sent elsewhere still counts.
      if (line.kind === "reply" && delivered.has(run.id)) noteQuiet(run);
      else if (line.kind !== "card") deps.routines()?.noteReport(run.id, undefined);
      return true;
    }
    if (deps.busy(target.bot.id, target.threadId)) return false;
    if (line.kind==="reply" && deps.allowReport?.(run)===false) {
      deps.routines()?.noteReport(run.id,{state:"quiet"});
      return true;
    }
    if (line.kind === "card") {
      writeCopy(line, target);
      return true;
    }
    const written = store.messagesFor(target.threadId).find((message) =>
      (message.automation?.runId === run.id && (message.kind === "text" ? !message.automation.copyOf : message.kind === "widget" && message.automation.copyOf))
      || message.routineRun?.runId === run.id);
    const source = line.kind === "reply" ? replyOf(run, line.messageId) : undefined;
    const postedElsewhere = delivered.has(run.id);
    if (written) {
      // A question already settled carries none on its line, so the run's own reply says what it was.
      const reply = line.kind === "reply" ? read(run, source) : undefined;
      const noteOnly = reply?.quiet === true, question = written.automation?.question !== undefined || (reply?.quiet === false && reply.question !== undefined);
      const notice = reportNotice({ failure: written.automation?.failed === true, postedElsewhere, question, recovered: written.automation?.recovered === true, noteOnly });
      deps.routines()?.noteReport(run.id, { state: "posted", threadId: target.threadId, messageId: written.id, ...(notice ? { notice } : {}) });
      return true;
    }
    const language = deps.threadLanguage?.(target.threadId);
    const own: RunReply = line.kind === "reply" ? read(run, source)
      : { quiet: false, text: line.detail ? serverLine(language, run.partial ? "server.runs.partlyDoneWhy" : "server.runs.didNotFinishWhy", { detail: line.detail }) : serverLine(language, "server.runs.didNotFinish") };
    const said: RunReply = withNote(own, deps.notes?.take(run.id, language) ?? null);
    const noteOnly = own.quiet && !said.quiet;
    const recovered = said.quiet && lastSaidFailed(run, target.threadId);
    if (said.quiet && !recovered) {
      noteQuiet(run);
      settleAsks(run, target.threadId);
      return true;
    }
    const reply: Extract<RunReply, { quiet: false }> = said.quiet ? { quiet: false, text: recoveredText(run.routineName, run.finishedAt ?? Date.now(), language) } : said;
    const asks = reply.question !== undefined && !settled.has(run.id);
    const files = recovered ? [] : sentWith(run, source);
    const widgets = line.kind === "reply" && !recovered ? widgetsOf(run).filter((widget) => !copyOf(run, target.threadId, widget.id)) : [];
    const textless = widgets.length > 0 && !reply.text && !files.length;
    const posted = textless ? undefined : store.appendMessage(target.threadId, {
      role: "bot", kind: "text", text: reply.text,
      ...(files.length ? { attachments: files } : {}),
      automation: lineOf(run, line.kind === "failure" ? { failed: true, ...(run.partial ? { partial: true as const } : {}) } : recovered ? { recovered: true } : asks ? { needsYou: true, question: reply.question! } : {}),
    });
    const copies = widgets.map((widget) => store.appendMessage(target.threadId, {
      role: "bot", kind: "widget", text: widget.text, widget: { ...widget.widget! }, automation: lineOf(run, { copyOf: widget.id }),
    }));
    const notice = reportNotice({ failure: line.kind === "failure", postedElsewhere, question: reply.question !== undefined, recovered, noteOnly });
    deps.routines()?.noteReport(run.id, { state: "posted", threadId: target.threadId, messageId: (posted ?? copies[0]!).id, ...(notice ? { notice } : {}) });
    deps.wrote(target.bot, target.threadId);
    if (line.kind === "failure" || asks || (!settled.has(run.id) && routineRunNeedsReview(run))) store.patchTask(target.bot.id, target.threadId, { unread: true });
    if (line.kind === "reply" && !recovered) deps.notify(asks ? "question" : "done", target.bot, target.threadId, `${run.routineName}: ${reply.question ?? (reply.text || widgets[0]?.text)}`, reply.question === undefined ? run : { ...run, pushLine: undefined });
    return true;
  };

  const flush = () => {
    const manager = deps.routines();
    if (flushing || !manager) return;
    flushing = true;
    try {
      if (!resumed) {
        resumed = true;
        const runs = manager.listRuns().reverse();
        const retained = new Map(runs.map((run) => [run.id, run]));
        const copies = optionCopyRows();
        reconcileOptionCopies(copies, retained);
        settleSkillCopiesWithoutRun(copies, { retained });
        checkLines(retained);
        for (const run of runs) {
          const report = run.report;
          if (report?.state !== "pending" || waiting.has(run.id)) continue;
          if (report.postedElsewhere) delivered.add(run.id);
          if (report.replyKept) kept.add(run.id);
          waiting.set(run.id, run.status === "failed" ? { kind: "failure", run, detail: run.error ?? "" } : { kind: "reply", run, ...(report.replyId !== undefined ? { messageId: report.replyId } : {}) });
        }
        for (const run of runs) {
          const target = run.report?.state === "quiet" ? destination(run) : null;
          if (target) settleOlderHeld(run, target.threadId);
        }
      } else if (unchecked) checkLines(unchecked);
      for (const [key, line] of waiting) {
        if (!write(line)) continue;
        waiting.delete(key);
        if (line.kind !== "card") {
          clearMarks(line.run.id);
          settled.delete(line.run.id);
        }
      }
    } finally {
      flushing = false;
    }
  };

  const hold = (key: string, line: Waiting) => {
    if (line.kind !== "card") {
      const report: Extract<RoutineRunReport, { state: "pending" }> = {
        state: "pending",
        ...(delivered.has(line.run.id) ? { postedElsewhere: true } : {}),
        ...(line.kind === "reply" && line.messageId !== undefined ? { replyId: line.messageId } : {}),
        ...(kept.has(line.run.id) ? { replyKept: true } : {}),
      };
      deps.routines()?.noteReport(line.run.id, report);
    }
    waiting.set(key, line);
    flush();
  };

  store.onChange((change) => {
    if (change.type !== "message" && change.type !== "message.patch") return;
    const { message } = change;
    if (change.type === "message.patch" && message.kind === "widget" && !message.automation) {
      const run = deps.routines()?.runForThread(change.threadId);
      const target = run?.target === "bot" ? destination(run) : null;
      if (!target || !run) return;
      const copies = store.messagesFor(target.threadId).filter(matchesSource(change.threadId, message.id));
      copies.sort((a, b) => Number(b.automation?.runId === run.id) - Number(a.automation?.runId === run.id));
      const failures: unknown[] = [];
      for (const copy of copies) {
        if (copy.kind !== "widget") continue;
        const settled = copy.widget?.settled;
        if (settled && (!change.reopenedQueueId || settled.queueId !== change.reopenedQueueId)) continue;
        try {
          const rev = (copy.widget?.rev ?? 0) + 1;
          store.patchMessage(target.threadId, copy.id, { text: message.text, widget: { ...message.widget!, rev } });
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length) throw new AggregateError(failures, "Widget copy updates failed");
      return;
    }
    const option = message.kind === "options" && Boolean(message.card?.requestId);
    if (message.automation || (!option && message.kind !== "signin" && message.kind !== "connector" && message.kind !== "secret")) return;
    const manager = deps.routines();
    if (!manager) return;
    const run = manager.runForThread(change.threadId);
    if (!run && change.type === "message.patch" && message.card?.skillRequest && settledOptionCard(message)
        && store.taskByThread(message.card.skillRequest.botId, change.threadId)?.routineRunId) {
      settleSkillCopiesWithoutRun(optionCopyRows(), { originalId: message.id, threadId: change.threadId });
    }
    if (run?.target !== "bot") return;
    const source = store.taskByThread(run.botId, change.threadId);
    if (!source) return;
    const settled = change.type === "message.patch" ? settledOptionCard(message) : undefined;
    // Like a settled option card, a copied waiting line follows its card after the person continued the run's conversation.
    const settledLine = change.type === "message.patch" && settledWaitingLine(message);
    if (!settled && !settledLine && source.routineRunId !== run.id) return;
    const target = destination(run);
    if (!target) return;
    if (change.type === "message") {
      if (option ? !message.card!.autoApplied : waitingCardText(message)) {
        hold(`card:${message.id}`, { kind: "card", run, threadId: change.threadId, messageId: message.id });
      }
      return;
    }
    const copy = store.messagesFor(target.threadId).find(matchesSource(change.threadId, message.id));
    if (!copy) return;
    if (settled) {
      settleOptionCopy(target.threadId, change.threadId, copy, settled);
      return;
    }
    if (option && JSON.stringify(copy.card) !== JSON.stringify(message.card)) store.patchMessage(target.threadId, copy.id, { card: { ...message.card! } });
    if (!option && copy.automation?.needsYou && !waitingCardText(message)) clearWaitingLineCopy(target.threadId, copy);
  });

  return {
    flush,
    /** Questions still held behind a busy chat, in the words they ask. */
    heldAsks(): Array<{ runId: string; text: string }> {
      return [...waiting.values()].flatMap((line) => {
        if (line.kind !== "reply" || settled.has(line.run.id)) return [];
        const reply = read(line.run, replyOf(line.run, line.messageId));
        return !reply.quiet && reply.question !== undefined ? [{ runId: line.run.id, text: reply.text }] : [];
      });
    },
    /** A held question no longer needs the person: it is written without Needs you. */
    settleHeld(runId: string): void {
      settled.add(runId);
    },
    /** The run that made a post into a room or another thread (taken when the post began): that post is its report. */
    postedElsewhere(run: RoutineRun | null): void {
      if (markable(run)) delivered.add(run.id);
    },
    /** A run's room post was refused and it was told to say it in its own reply: that reply posts. */
    keepReply(run: RoutineRun | null): void {
      if (markable(run)) kept.add(run.id);
    },
    /** A run's turn ended: once the run is complete, its reply becomes one line in the chat it reports to, or nothing. */
    runSettled(run: RoutineRun, turnId?: string): void {
      if (run.status !== "completed" && run.status !== "running" && run.status !== "waiting") clearMarks(run.id);
      if (run.target !== "bot" || run.status !== "completed" || !run.threadId) return;
      if (deps.allowReport?.(run) === false) {
        clearMarks(run.id);
        deps.routines()?.noteReport(run.id, { state: "quiet" });
        return;
      }
      if (run.deliver === "brief") {
        clearMarks(run.id);
        return deps.brief?.(run, turnId);
      }
      const path = store.activePath(run.threadId);
      const said = turnId ? path.findLast((message) => saidLine(message) && message.turnId === turnId) ?? path.findLast((message) => saidLine(message) && message.sentInTurn === turnId)
        : replyOf(run);
      const reply = read(run, said);
      const bot = store.bot(run.botId);
      const target = destination(run);
      if (target && (!reply.quiet || lastSaidFailed(run, target.threadId) || deps.notes?.has(run.id))) hold(run.id, { kind: "reply", run, messageId: said?.id ?? null });
      else {
        const noted = withNote(reply, deps.notes?.take(run.id, deps.threadLanguage?.(run.threadId)) ?? null);
        if (noted.quiet) {
          noteQuiet(run);
          if (target) settleAsks(run, target.threadId);
        }
        else {
          // The run's own report went elsewhere: a note with no chat to go to does not undo that.
          if (delivered.has(run.id)) noteQuiet(run);
          if (bot) deps.notify("done", bot, run.threadId, noted.text, noted.question === undefined ? run : { ...run, pushLine: undefined });
        }
        clearMarks(run.id);
      }
    },
    /** A run failed in a way the person is told about: one line says so where its reports go. */
    runFailed(run: RoutineRun, detail: string): void {
      clearMarks(run.id);
      if (run.target === "bot" && run.status === "failed" && run.deliver !== "brief" && run.threadId && destination(run)) hold(run.id, { kind: "failure", run, detail });
    },
    /** This run's result, questions and failure come to its bot's chat as lines of their own, or through the brief.
     * A missed run, or one that failed before it had a conversation, has no line to say so, and keeps its card,
     * unless it delivers to the brief, which lists it as missed. */
    speaksFor(run: RoutineRun): boolean {
      return run.target === "bot" && destination(run) !== null
        && (run.deliver === "brief" || (run.status !== "missed" && (run.status !== "failed" || Boolean(run.threadId))));
    },
    /** This conversation is a run's own, and only its last reply reaches the chat the run reports to. */
    reportsElsewhere(threadId: string): boolean {
      const run = deps.routines()?.runForThread(threadId);
      return run?.target === "bot" && run.deliver !== "brief" && destination(run) !== null;
    },
    /** Where an answer to this card goes: a copy of a run's card answers it in the run's own conversation. */
    answeredIn(threadId: string, requestId: string): string {
      const owner = store.botByThread(threadId);
      const execution = owner && store.messagesFor(threadId).find((message) => message.card?.requestId === requestId && message.automation)?.automation?.executionThreadId;
      return owner && execution && store.taskByThread(owner.id, execution) ? execution : threadId;
    },
  };
}
