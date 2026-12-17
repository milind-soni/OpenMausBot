// A bot's automations report into the chat they belong to. A run still works in its own hidden conversation with a
// fresh session; when it ends with something to say, its last reply lands in that chat as one bot message named after
// the automation, and a run with nothing to tell writes nothing. A card a run waits on is copied there, and answering
// the copy answers the run. A widget the run showed is copied whole under that line. Nothing is written into a chat
// while a turn runs or settles in it: a line waits for the next flush, which the server runs whenever it releases what
// was queued behind a turn, ahead of that queue. A routine that delivers to the brief posts no line: its answer goes to
// the brief, which reads it as a small JSON result. A run that already posted into a room or another thread said its
// piece there: its closing words post no second copy here.
import { approvalModeFor } from "../shared/approval-mode.ts";
import { liveCardKind } from "../shared/live-approval.ts";
import type { AutomationLine } from "../shared/routine-run.ts";
import { ROUTINE_HANDOFF_WAIT } from "../shared/routines.ts";
import { signInWaits } from "../shared/sign-in-request.ts";
import { intlLocale } from "./language.ts";
import { openCardRows } from "./message-db.ts";
import { needsInputQuestion } from "./runtime-coordinator.ts";
import type { Routine, RoutineManager, RoutineRun } from "./routines.ts";
import { serverLine } from "./server-lines.ts";
import type { BotRecord, Message, Store } from "./store.ts";
import { hostTimeZone } from "./turn-clock.ts";
import type { Considered, UnattendedWork } from "./unattended-work.ts";
import { AUTHORITY, fromNote, routineWho } from "./provenance-label.ts";

const QUIET = /^[\s*_`"'.!-]*nothing new[\s*_`"'.!-]*$/i;
/** The answer the app's own checks give when nothing matters, which bots also put into automation instructions: alone
 * on the last line it means the same as NOTHING NEW. */
const QUIET_JSON = /^[\s`]*\{\s*"quiet"\s*:\s*true\s*\}[\s`]*$/;
const NEEDS_INPUT = /^\s*needs input:\s*/i;

export type RunReply = { quiet: true } | { quiet: false; text: string; question?: string; report?: string };

/** What a run's last reply says to the person. Its last line alone being NOTHING NEW or {"quiet": true} keeps it quiet. */
export function readRunReply(text: string, attached = false): RunReply {
  const lines = text.trim().split(/\r?\n/);
  const last = lines.at(-1) ?? "";
  if (QUIET.test(last) || QUIET_JSON.test(last) || (!text.trim() && !attached)) return { quiet: true };
  const question = needsInputQuestion(text);
  if (question === undefined) return { quiet: false, text: text.trim() };
  const at = lines.findLastIndex((line) => NEEDS_INPUT.test(line));
  return {
    quiet: false, text: [...lines.slice(0, at), lines[at]!.replace(NEEDS_INPUT, ""), ...lines.slice(at + 1)].join("\n").trim(),
    question, report: lines.slice(0, at).join("\n").trim(),
  };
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
  store: Pick<Store, "activePath" | "appendMessage" | "bot" | "botByThread" | "messagesFor" | "onChange" | "patchMessage" | "patchTask" | "taskByThread">;
  routines(): (Pick<RoutineManager, "listRuns" | "noteReport" | "runForThread"> & {
    routineHeld?(id: string): Pick<Routine, "schedule"> | undefined;
  }) | null;
  /** A turn runs or settles in this conversation. */
  busy(botId: string, threadId: string): boolean;
  /** After a line this conversation's session did not write: it reaches the next turn. The chat is marked unread here. */
  wrote(bot: BotRecord, threadId: string): void;
  /** `run`: the routine run this notice reports on. */
  notify(kind: "done" | "question", bot: BotRecord, threadId: string, detail: string, run: RoutineRun): void;
  /** Set only when unattended work is on. */
  unattended?: UnattendedWork;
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
  !note ? reply : reply.quiet ? { quiet: false, text: note } : {
    ...reply, text: `${reply.text}\n\n${note}`,
    ...(reply.report !== undefined ? { report: [reply.report, note].filter(Boolean).join("\n\n") } : {}),
  };

/** Run `a` came before run `b` of the same automation: scheduled earlier, or for the same time, started earlier. */
const ranBefore = (a: Pick<RoutineRun, "scheduledFor" | "startedAt">, b: Pick<RoutineRun, "scheduledFor" | "startedAt">) =>
  a.scheduledFor < b.scheduledFor || (a.scheduledFor === b.scheduledFor && a.startedAt !== undefined && b.startedAt !== undefined && a.startedAt < b.startedAt);

export function createAutomationReports(deps: AutomationReportDeps) {
  const { store } = deps;
  const waiting = new Map<string, Waiting>();
  /** Runs that posted into a room or another thread while they worked ("posted"), or were told to keep a refused post's
   * detail in their own reply ("kept", which wins: that reply posts). */
  const marks = new Map<string, "posted" | "kept">();
  const markable = (run: RoutineRun | null): run is RoutineRun => run?.target === "bot" && (run.status === "running" || run.status === "waiting");
  let resumed = false;
  let flushing = false;
  const postedReceipts = new Set<string>();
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

  /** The widgets the run showed. Widget rows carry no turn, and a run that reuses an older conversation shares it with
   * earlier runs, so the run's start bounds them. */
  const widgetsOf = (run: RoutineRun): Message[] =>
    store.activePath(run.threadId!).filter((message) => message.kind === "widget" && message.widget?.root && message.at >= (run.startedAt ?? 0));

  /** A run that posted into a room or another thread stays quiet here unless it asks the person, sends a file or showed a
   * widget, which reaches the person only here. */
  const read = (run: RoutineRun, message: Message | undefined): RunReply => {
    const shown = sentWith(run, message).length > 0 || widgetsOf(run).length > 0;
    const reply = readRunReply(message?.text ?? "", shown);
    return !reply.quiet && reply.question === undefined && !shown && marks.get(run.id) === "posted" ? { quiet: true } : reply;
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

  const settleSkillCopiesWithoutRun = (filter: { retained: Set<string> } | { originalId: string; threadId: string }) => {
    for (const { threadId, id, copyOf } of openCardRows()) {
      if (!copyOf || ("originalId" in filter && copyOf !== filter.originalId)) continue;
      const copy = store.messagesFor(threadId).find((row) => row.id === id);
      if (!copy?.card?.skillRequest || !liveCardKind(copy.card)) continue;
      const line = copy.automation;
      const request = copy.card.skillRequest;
      if (!line?.needsYou || line.copyOf !== copyOf || !line.runId || !request.stagedId) continue;
      const { botId, threadId: execution } = request;
      if ("retained" in filter ? filter.retained.has(line.runId) : filter.threadId !== execution) continue;
      if (line.executionThreadId !== execution || store.taskByThread(botId, execution)?.routineRunId !== line.runId
          || !destination({ botId, threadId: execution, resultsThreadId: threadId })) continue;
      const original = store.messagesFor(execution).find((row) => row.id === copyOf);
      const card = original && settledOptionCard(original);
      const skill = card?.skillRequest;
      if (!card || !skill || skill.botId !== botId || skill.threadId !== execution || skill.stagedId !== request.stagedId) continue;
      settleOptionCopy(threadId, execution, copy, card);
    }
  };

  const reconcileOptionCopies = (runs: RoutineRun[]) => {
    const runsById = new Map<string, RoutineRun>();
    const resultsThreads = new Set<string>();
    for (const run of runs) {
      if (run.target !== "bot" || !run.threadId || !store.taskByThread(run.botId, run.threadId)) continue;
      const target = destination(run);
      if (!target) continue;
      runsById.set(run.id, run);
      resultsThreads.add(target.threadId);
    }
    for (const threadId of resultsThreads) {
      for (const copy of store.messagesFor(threadId)) {
        const line = copy.automation;
        if (!line?.needsYou || !line.copyOf || copy.kind !== "options" || !copy.card?.requestId) continue;
        const run = runsById.get(line.runId);
        if (!run?.threadId || run.resultsThreadId !== threadId || run.threadId !== line.executionThreadId) continue;
        const original = store.messagesFor(run.threadId).find((message) => message.id === line.copyOf);
        const card = original && settledOptionCard(original);
        if (card) settleOptionCopy(threadId, run.threadId, copy, card);
      }
    }
  };

  /** The same check for copied sign-in, connection and credential lines, which are plain text lines. */
  const reconcileWaitingLineCopies = (runs: RoutineRun[]) => {
    for (const run of runs) {
      if (run.target !== "bot" || !run.threadId || !store.taskByThread(run.botId, run.threadId)) continue;
      const target = destination(run);
      if (!target) continue;
      for (const copy of store.messagesFor(target.threadId)) {
        const line = copy.automation;
        if (!line?.needsYou || !line.copyOf || copy.kind !== "text" || line.runId !== run.id) continue;
        if (run.threadId !== line.executionThreadId) continue;
        const original = store.messagesFor(run.threadId).find((message) => message.id === line.copyOf);
        if (original && settledWaitingLine(original)) clearWaitingLineCopy(target.threadId, copy);
      }
    }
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
      if (deps.unattended?.isOpen(message.id)) continue;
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

  const levelOf = (bot: BotRecord, threadId: string) => {
    const task = store.taskByThread(bot.id, threadId);
    return approvalModeFor(task && (task.approvalMode !== undefined || task.autoApprove !== undefined) ? task : bot);
  };

  const clearPostedReceipts = () => {
    if (!postedReceipts.size) return;
    try {
      deps.unattended?.clearReported(postedReceipts);
      postedReceipts.clear();
    } catch (error) {
      console.error("unattended work: could not clear posted receipts", error);
    }
  };

  const postUnattended = (run: RoutineRun, target: { bot: BotRecord; threadId: string }, asked: Exclude<Considered, { action: "leave" }>, files: ReturnType<typeof sentWith>, widgets: Message[], writtenReport?: Message, writtenQuestion?: Message, writtenWidget?: Message) => {
    const copyWidgets = () => {
      return widgets.map((widget) => store.appendMessage(target.threadId, { role: "bot", kind: "widget", text: widget.text, widget: { ...widget.widget! }, automation: lineOf(run, { copyOf: widget.id }) }));
    };
    if (asked.action === "decide") {
      const posted = store.appendMessage(target.threadId, {
        role: "bot", kind: "text", text: asked.text, ...(files.length ? { attachments: files } : {}), automation: lineOf(run, {}),
      });
      copyWidgets();
      deps.routines()?.noteReport(run.id, { state: "posted", threadId: target.threadId, messageId: posted.id });
      deps.wrote(target.bot, target.threadId);
      deps.notify("done", target.bot, target.threadId, `${run.routineName}: ${asked.text}`, run);
      return;
    }
    const unattendedQuestion = { blockerId: asked.blockerId, notify: asked.action === "post" || (asked.action === "update" && asked.notify) };
    const settledQuestion = asked.action === "settled" && !asked.report
      ? writtenQuestion ?? store.messagesFor(target.threadId).find((row) => row.id === asked.messageId)
      : undefined;
    const reportFiles = files.filter((file) => !settledQuestion?.attachments?.some((old) => old.path === file.path));
    const report = writtenReport ?? (asked.report || (asked.action === "settled" && reportFiles.length) ? store.appendMessage(target.threadId, {
      role: "bot", kind: "text", text: asked.report ?? "", ...(reportFiles.length ? { attachments: reportFiles } : {}), automation: lineOf(run, {}),
      unattendedQuestion,
    }) : undefined);
    const recordReport = (messageId: string | undefined) => {
      const receipt = deps.routines()?.noteReport(run.id, messageId ? { state: "posted", threadId: target.threadId, messageId } : { state: "quiet" }, true);
      if (receipt) {
        postedReceipts.add(run.id);
        clearPostedReceipts();
      }
      if (report?.text) deps.notify("done", target.bot, target.threadId, `${run.routineName}: ${report.text}`, run);
    };
    if (asked.action === "settled") {
      const copies = copyWidgets();
      const output = report ?? writtenWidget ?? copies[0];
      if (output) deps.wrote(target.bot, target.threadId);
      recordReport(output?.id ?? writtenQuestion?.id ?? asked.messageId);
      return;
    }
    let questionId = asked.action === "update" ? asked.messageId : "";
    const postQuestion = () => {
      const posted = store.appendMessage(target.threadId, {
        role: "bot", kind: "text", text: asked.text,
        ...(files.length && !report ? { attachments: files } : {}),
        automation: lineOf(run, { needsYou: true, question: asked.text }),
        unattendedQuestion,
      });
      deps.unattended?.attached(asked.blockerId, posted.id);
      return posted.id;
    };
    if (writtenQuestion) {
      questionId = writtenQuestion.id;
      deps.unattended?.attached(asked.blockerId, questionId);
    } else if (asked.action === "update") {
      const message = store.messagesFor(target.threadId).find((row) => row.id === asked.messageId);
      if (message?.automation) {
        const previous = message.attachments ?? [];
        const attachments = files.filter((file) => !previous.some((old) => old.path === file.path));
        store.patchMessage(target.threadId, message.id, {
          text: asked.text, ...(attachments.length && !report ? { attachments: [...previous, ...attachments] } : {}),
          automation: { ...message.automation, needsYou: true, question: asked.text }, unattendedQuestion,
        });
      } else questionId = postQuestion();
    } else questionId = postQuestion();
    copyWidgets();
    deps.wrote(target.bot, target.threadId);
    store.patchTask(target.bot.id, target.threadId, { unread: true });
    if (asked.action === "post" || asked.notify) {
      deps.notify("question", target.bot, target.threadId, `${run.routineName}: ${asked.text}`, { ...run, pushLine: undefined });
      deps.unattended?.notified(asked.blockerId, run.id);
    }
    recordReport(questionId);
  };

  /** False while the chat it goes to is busy. */
  const write = (line: Waiting): boolean => {
    const { run } = line;
    const target = destination(run);
    if (!target) {
      if (line.kind !== "card") deps.routines()?.noteReport(run.id, undefined);
      return true;
    }
    if (deps.busy(target.bot.id, target.threadId)) return false;
    if (line.kind === "card") {
      writeCopy(line, target);
      return true;
    }
    const messages = store.messagesFor(target.threadId);
    const resume = deps.unattended?.resumeOccurrence(run.id);
    const written = messages.find((message) =>
      (message.automation?.runId === run.id && (message.kind === "text" ? !message.automation.copyOf : message.kind === "widget" && message.automation.copyOf))
      || message.routineRun?.runId === run.id);
    if (written && !resume) {
      deps.routines()?.noteReport(run.id, { state: "posted", threadId: target.threadId, messageId: written.id });
      return true;
    }
    const source = line.kind === "reply" ? replyOf(run, line.messageId) : undefined;
    const language = deps.threadLanguage?.(target.threadId);
    const said: RunReply = line.kind === "reply" ? withNote(read(run, source), deps.notes?.take(run.id, language) ?? null)
      : withNote({ quiet: false, text: line.detail ? serverLine(language, run.partial ? "server.runs.partlyDoneWhy" : "server.runs.didNotFinishWhy", { detail: line.detail }) : serverLine(language, "server.runs.didNotFinish") }, deps.notes?.take(run.id, language) ?? null);
    const recovered = said.quiet && lastSaidFailed(run, target.threadId);
    if (said.quiet && !recovered && !resume) {
      deps.routines()?.noteReport(run.id, { state: "quiet" });
      deps.unattended?.touch(run.routineId, run.id, "idle");
      settleAsks(run, target.threadId);
      return true;
    }
    const reply: Extract<RunReply, { quiet: false }> = said.quiet ? { quiet: false, text: recovered ? recoveredText(run.routineName, run.finishedAt ?? Date.now(), language) : "" } : said;
    const asks = reply.question !== undefined && !settled.has(run.id);
    const files = recovered ? [] : sentWith(run, source);
    const widgets = line.kind === "reply" && !recovered ? widgetsOf(run).filter((widget) => !copyOf(run, target.threadId, widget.id)) : [];
    if (resume) {
      const committed = messages.filter((row) => row.automation?.runId === run.id && row.unattendedQuestion?.blockerId === resume.blockerId);
      const writtenQuestion = committed.find((row) => row.automation?.question);
      const writtenReport = committed.find((row) => !row.automation?.question);
      postUnattended(run, target, { ...resume, report: reply.report }, files, widgets, writtenReport, writtenQuestion, written?.kind === "widget" ? written : undefined);
      return true;
    }
    if (asks && reply.question && deps.unattended) {
      const asked = deps.unattended.consider({
        routineId: run.routineId, runId: run.id, taskKey: run.taskKey, schedule: deps.routines()?.routineHeld?.(run.routineId)?.schedule, botId: target.bot.id, threadId: target.threadId,
        approvalMode: levelOf(target.bot, target.threadId), question: reply.question, report: reply.report ?? "", at: Date.now(), kind: "question",
      }, () => { deps.routines()?.noteReport(run.id, { state: "pending" }, true); });
      if (asked.action !== "leave") {
        postUnattended(run, target, asked, files, widgets);
        return true;
      }
    }
    const textless = widgets.length > 0 && !reply.text && !files.length;
    const posted = textless ? undefined : store.appendMessage(target.threadId, {
      role: "bot", kind: "text", text: reply.text,
      ...(files.length ? { attachments: files } : {}),
      automation: lineOf(run, line.kind === "failure" ? { failed: true, ...(run.partial ? { partial: true as const } : {}) } : recovered ? { recovered: true } : asks ? { needsYou: true, question: reply.question! } : {}),
    });
    const copies = widgets.map((widget) => store.appendMessage(target.threadId, {
      role: "bot", kind: "widget", text: widget.text, widget: { ...widget.widget! }, automation: lineOf(run, { copyOf: widget.id }),
    }));
    deps.routines()?.noteReport(run.id, { state: "posted", threadId: target.threadId, messageId: (posted ?? copies[0]!).id });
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
        if (deps.unattended) for (const run of runs) if (run.report?.state === "posted" || run.report?.state === "quiet") postedReceipts.add(run.id);
        reconcileOptionCopies(runs);
        const retained = new Set(runs.map((run) => run.id));
        settleSkillCopiesWithoutRun({ retained });
        reconcileWaitingLineCopies(runs);
        for (const run of runs) {
          if (run.report?.state !== "pending" || waiting.has(run.id)) continue;
          waiting.set(run.id, run.status === "failed" ? { kind: "failure", run, detail: run.error ?? "" } : { kind: "reply", run });
        }
        for (const run of runs) {
          const target = run.report?.state === "quiet" ? destination(run) : null;
          if (target) settleOlderHeld(run, target.threadId);
        }
      }
      clearPostedReceipts();
      for (const [key, line] of waiting) {
        if (!write(line)) continue;
        waiting.delete(key);
        if (line.kind !== "card") {
          marks.delete(line.run.id);
          settled.delete(line.run.id);
        }
      }
    } finally {
      flushing = false;
    }
  };

  const hold = (key: string, line: Waiting) => {
    if (line.kind !== "card") {
      if (line.run.report?.state === "posted") return;
      deps.routines()?.noteReport(line.run.id, { state: "pending" });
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
      settleSkillCopiesWithoutRun({ originalId: message.id, threadId: change.threadId });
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
      if (markable(run) && marks.get(run.id) !== "kept") marks.set(run.id, "posted");
    },
    /** A run's room post was refused and it was told to say it in its own reply: that reply posts. */
    keepReply(run: RoutineRun | null): void {
      if (markable(run)) marks.set(run.id, "kept");
    },
    /** A run's turn ended: once the run is complete, its reply becomes one line in the chat it reports to, or nothing. */
    runSettled(run: RoutineRun, turnId?: string): void {
      if (run.status !== "completed" && run.status !== "running" && run.status !== "waiting") marks.delete(run.id);
      if (run.target !== "bot" || run.status !== "completed" || !run.threadId) return;
      if (run.deliver === "brief") {
        marks.delete(run.id);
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
          deps.routines()?.noteReport(run.id, { state: "quiet" });
          deps.unattended?.touch(run.routineId, run.id, "idle");
          if (target) settleAsks(run, target.threadId);
        }
        else if (bot) deps.notify("done", bot, run.threadId, noted.text, noted.question === undefined ? run : { ...run, pushLine: undefined });
        marks.delete(run.id);
      }
    },
    /** A run failed in a way the person is told about: one line says so where its reports go. */
    runFailed(run: RoutineRun, detail: string): void {
      marks.delete(run.id);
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

export type AutomationReports = ReturnType<typeof createAutomationReports>;
