import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suggestionWords } from "../../server/bot-suggestions/card.ts";
import { factsHold, mixAllows, quotesHold, repeats } from "../../server/bot-suggestions/check.ts";
import { createBotSuggestions, type BotSuggestionsDeps } from "../../server/bot-suggestions/engine.ts";
import { citedMaterial, lookMaterial, type Report } from "../../server/bot-suggestions/material.ts";
import { dueAtOf } from "../../server/bot-suggestions/pace.ts";
import { parseDraft, parseLook, writePrompt, type PastSuggestion } from "../../server/bot-suggestions/prompts.ts";
import type { SuggestionRow, SuggestionState } from "../../server/bot-suggestions/state.ts";
import type { Material, Quote, SuggestionKind } from "../../server/bot-suggestions/types.ts";
import type { BotRecord, Message, TaskRecord } from "../../server/store.ts";
import { scoreCase, scoreCases, type CaseLine, type CaseScore, type Posted, type SuggestionCase } from "./score.ts";

const MINUTE = 60_000;
/** As far back as the engine's own look reads. */
const READ_BACK_MS = 14 * 86_400_000;
const ACCOUNT = "eval";
/** One look, and two tries at each of its three dated things, with one to spare. */
const CALLS_A_CASE = 8;
const FAILED_IN_A_ROW = 3;

export interface Generated { text: string; input?: number; output?: number; costUsd?: number }
type Step = "look" | "write";
export type Generate = (prompt: string, options: { step: Step; signal?: AbortSignal; timeoutMs?: number }) => Promise<Generated>;
export interface Call { step: Step; answer: string; ms: number; input?: number; output?: number; costUsd?: number; error?: string }
/** `checks`: what the model answered and a check in the code left out. `notRun`: a call failed, so the case says nothing about the model. */
export interface LiveRow { id: string; speaks: boolean; posted: Posted[]; calls: Call[]; score: CaseScore; notes: string[]; checks: string[]; notRun?: true }
/** Hashes of what a model is asked in a case: its chats, the look's prompt, and the prompt that writes a card. */
interface Asked { case: string; look: string; write: string }
export type AskedOfAll = Record<string, Asked>;
interface Played { posted: Posted[]; calls: Call[]; checks: string[]; kept: number[]; asked: Asked }

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const KINDS: SuggestionKind[] = ["loose-end", "next-step", "repeat", "conflict", "idea"];

const SAID_NOTHING = /"nothing"\s*:\s*true/;

/** Which of the engine's checks a find or a dated item fails, as far as it can be told from outside. */
function failing(kind: SuggestionKind | "dated", quotes: readonly Quote[], about: string, material: Material, past: readonly PastSuggestion[]): string {
  // An idea may rest on anybody's line, so this asks for the words alone.
  if (!quotesHold(quotes, material, "idea")) return "a quote is not in its chat word for word";
  if (!quotesHold(quotes, material, kind)) return kind === "repeat" ? "its quotes are from one chat" : "no quote is the person's own";
  if (kind !== "dated" && !mixAllows(kind, past)) return "the newest suggestion was a loose-end too";
  if (kind !== "dated" && repeats(about, past)) return "like a suggestion already made";
  return "a check that cannot be told from here";
}

/** How many finds and dated items the answer holds, those that break a rule for the answer included. */
function heldIn(answer: string): { find: boolean; dated: number } {
  try {
    const { find, dated } = JSON.parse(answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1)) as { find?: unknown; dated?: unknown };
    return { find: Boolean(find), dated: Array.isArray(dated) ? dated.length : 0 };
  } catch {
    return { find: false, dated: 0 };
  }
}

type Chat = { botId: string; threadId: string; lines: CaseLine[] };

/** Plays a case through the engine itself, on a clock of its own: a look at `now`, then each dated thing at its alert. */
export async function playCase(testCase: SuggestionCase, generate: Generate, clockMs: () => number = Date.now): Promise<Played> {
  const { zone, filler = { bots: [], chats: [] } } = testCase;
  const instant = (local: string) => {
    const at = dueAtOf(local, zone);
    if (at === null) throw new Error(`${testCase.id}: ${local} is not a time`);
    return at;
  };
  const dataDir = mkdtempSync(join(tmpdir(), "omb-suggestions-eval-"));
  let now = instant(testCase.now);
  const chats: Chat[] = testCase.chats.map((chat, i) => ({ botId: chat.bot, threadId: chat.main ? `${chat.bot}-main` : `${chat.bot}-${i}`, lines: chat.lines }))
    .concat(filler.chats.map(({ bot, lines }, i) => ({ botId: bot, threadId: `${bot}-around-${i}`, lines })));
  const everyBot = [...testCase.bots, ...filler.bots];
  for (const bot of everyBot) if (!chats.some((chat) => chat.threadId === `${bot.id}-main`)) chats.push({ botId: bot.id, threadId: `${bot.id}-main`, lines: [] });
  const written = chats.flatMap(({ botId, threadId, lines }) => lines.map((line, i) => ({ botId, threadId, line, id: `${threadId}-${i}`, at: instant(line.at) })));
  const messages = new Map(chats.map(({ threadId }) => [threadId, written.filter((one) => one.threadId === threadId).map(({ line, id, at }) => ({
    id, at, kind: "text", role: line.person === undefined ? "bot" : "user", text: line.person ?? line.bot ?? line.routine,
    ...(line.routine === undefined ? {} : { automation: { name: "Routine" } }),
  }) as unknown as Message)]));
  const path = (threadId: string) => (messages.get(threadId) ?? []).filter((message) => message.at <= now);
  const reports: Report[] = written.flatMap(({ botId, threadId, line, id, at }) => (line.routine === undefined ? [] : [{ botId, threadId, messageId: id, text: line.routine, at }]));
  const tasks = (botId: string) => chats.filter((chat) => chat.botId === botId).map(({ threadId }) =>
    ({ threadId, askedAt: path(threadId).findLast((message) => message.role === "user")?.at }) as TaskRecord);
  const bots = everyBot.map(({ id, name, job }) => ({ id, name, title: job, modelSelection: { instanceId: ACCOUNT, model: "eval" } }) as unknown as BotRecord);

  const file = join(dataDir, "suggestions.json");
  const rows = (testCase.past ?? []).map(({ bot, kind, summary, outcome, at }, i): SuggestionRow =>
    ({ id: `past-${i}`, at: instant(at), botId: bot, threadId: `${bot}-main`, messageId: `past-${i}`, instanceId: ACCOUNT, from: [], kind, summary, outcome }));
  // Introduced already, so no card carries the line about Settings.
  writeFileSync(file, JSON.stringify({ version: 1, introduced: true, looks: { day: "", count: 0 }, seen: {}, rows, dated: [] } satisfies SuggestionState));
  const state = (): SuggestionState => JSON.parse(readFileSync(file, "utf8"));

  const calls: Call[] = [], prompts: string[] = [];
  let lastLook: number | undefined;
  /** The engine notes the time of a look just before it asks, so the words of the prompt do not matter. */
  const stepNow = (): Step => {
    const { lastLookAt } = state();
    if (lastLookAt === lastLook) return "write";
    lastLook = lastLookAt;
    return "look";
  };
  const store = {
      bots, tasks, activePath: path, messagesFor: path,
      bot: (id: string) => bots.find((bot) => bot.id === id) ?? null,
      taskByThread: (botId: string, threadId: string) => tasks(botId).find((task) => task.threadId === threadId),
      groupByThread: () => null,
      appendMessage: (threadId: string, message: Partial<Message>) => {
        const full = { id: `card-${messages.get(threadId)!.length}`, at: now, ...message } as Message;
        messages.get(threadId)!.push(full);
        return full;
      },
      patchMessage: () => null,
      patchTask: () => undefined,
  } as unknown as BotSuggestionsDeps["store"];
  const engine = createBotSuggestions({
    store, dataDir, sleeps: false,
    level: () => "normal",
    owner: () => bots.find((bot) => bot.id === "maus"),
    mainThread: (bot) => `${bot.id}-main`,
    mayRead: () => true, isOwner: (sender) => !sender, threadBusy: () => false, anyBusy: () => false,
    reports: (since) => reports.filter((report) => report.at >= since && report.at <= now),
    writer: () => ({ via: "engine", generateText: async (prompt, options = {}) => {
      options.started?.();
      const started = clockMs();
      const call: Call = { step: stepNow(), answer: "", ms: 0 };
      calls.push(call);
      prompts.push(prompt);
      try {
        const { text, ...used } = await generate(prompt, { step: call.step, signal: options.signal, timeoutMs: options.timeoutMs });
        Object.assign(call, { answer: text, ...used });
        return text;
      } catch (failure) {
        call.error = failure instanceof Error ? failure.message : String(failure);
        throw failure;
      } finally {
        call.ms = clockMs() - started;
      }
    } }),
    notes: () => "", memory: () => "",
    notify: () => undefined, wrote: () => undefined, timeZone: () => zone, language: () => undefined, now: () => now,
  });
  const drafts = () => calls.flatMap(({ step, answer }, i) => (step === "write" ? { draft: parseDraft(answer), answer, prompt: prompts[i]! } : []));
  const words = (row: SuggestionRow) => messages.get(row.threadId)!.find((message) => message.id === row.messageId)?.widget?.root;
  const cards = () => state().rows.slice(rows.length);
  const checks: string[] = [], kept: number[] = [];
  const past = rows.map(({ kind, summary, outcome, at }): PastSuggestion => ({ kind, summary, outcome: outcome ?? "open", at }));

  const isOwner = (sender: unknown) => !sender;
  const read = () => lookMaterial(store, everyBot.map(({ id }) => ({ id, instanceId: ACCOUNT })), ACCOUNT, { since: now - READ_BACK_MS, isOwner, allow: () => true, reports: reports.filter((report) => report.at <= now) });
  /** The card's prompt for every kind, on all the case's chats: which ones a model will cite is not known. Call it before the clock moves. */
  const askedNow = (): Asked => {
    const material = read(), cited = citedMaterial(store, material, material.chats.map((_chat, i) => i), { isOwner, reports });
    const finds = [...KINDS.map((kind) => ({ kind, reason: "x", quotes: [] })), ...[true, false].map((clash) => ({ what: "x", due: testCase.now, clash, quotes: [] }))];
    const { why: _why, names: _names, speak: _speak, never: _never, fine: _fine, keeps: _keeps, ...played } = testCase;
    return {
      case: hash(played), look: hash(prompts[0]),
      write: hash(finds.map((find) => writePrompt({ now: testCase.now, zone, botName: "x", job: "x", find, material: cited, notes: "", memory: "", urgent: !("kind" in find) }).prompt)),
    };
  };

  /** What the look answered and the engine did not go on with. Call it before the clock moves. */
  const leftOut = () => {
    const look = calls.find((call) => call.step === "look"), found = look && parseLook(look.answer);
    if (!found) return;
    const material = read();
    const held = heldIn(look.answer), broken = "it breaks a rule for the answer";
    if (found.find && !drafts().length) checks.push(`${found.find.kind}: ${failing(found.find.kind, found.find.quotes, found.find.reason, material, past)}`);
    if (held.find && !found.find) checks.push(`find: ${broken}`);
    for (const { due, what, quotes } of found.dated) {
      const dueAt = dueAtOf(due, zone);
      if (dueAt !== null && kept.includes(dueAt)) continue;
      checks.push(`dated ${due}: ${dueAt === null ? "no such time" : dueAt <= now ? "the time has passed" : failing("dated", quotes, what, material, past)}`);
    }
    if (held.dated > found.dated.length) checks.push(`dated: ${broken}`);
  };

  try {
    await engine.tick();
    kept.push(...state().dated.map((item) => item.dueAt));
    leftOut();
    const asked = askedNow();
    // Lines written after the look are read by the writing step, at the alert.
    while (state().dated.length && calls.length < CALLS_A_CASE && !calls.some((call) => call.error)) {
      now = Math.max(engine.nextWakeAt() ?? 0, now + MINUTE);
      await engine.tick();
    }
    const posted = cards().map((row): Posted => {
      const { kind, botId, urgent, dueAt } = row, offer = String(words(row)?.children?.[0]?.value ?? "");
      const prompt = drafts().find(({ draft }) => draft?.offer === offer)?.prompt ?? "";
      const read = filler.chats.flatMap((chat) => chat.lines).filter((line) => prompt.includes((line.person ?? line.bot ?? "").replace(/\s+/g, " ").slice(0, 200)));
      return { kind, botId, ...(urgent ? { dueAt } : {}), text: suggestionWords(words(row)), offer, read };
    });
    for (const { draft, answer, prompt } of drafts()) {
      if (SAID_NOTHING.test(answer) || (draft && posted.some((card) => card.offer === draft.offer)) || calls.some((call) => call.error)) continue;
      checks.push(`draft: ${!draft ? "it could not be read" : !factsHold(draft, prompt) ? "a number, link or path that the bot was not given" : repeats(draft.summary, past) ? "like a suggestion already made" : "a check that cannot be told from here"}`);
    }
    return { posted, calls, checks: [...new Set(checks)], kept, asked };
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

/** Why a model's words did not become a card, beside what a check left out. */
function notesOn(calls: readonly Call[]): string[] {
  const look = calls.find((call) => call.step === "look");
  if (!look) return ["the engine made no look"];
  const failed = calls.find((call) => call.error);
  if (failed) return [`the ${failed.step} call failed: ${failed.error}`];
  if (!parseLook(look.answer)) return ["the look's answer could not be read"];
  return calls.some((call) => call.step === "write" && SAID_NOTHING.test(call.answer)) ? ["the bot chose to say nothing"] : [];
}

async function rowOf(testCase: SuggestionCase, generate: Generate, clockMs?: () => number): Promise<LiveRow> {
  const { posted, calls, checks, kept } = await playCase(testCase, generate, clockMs);
  const row = { id: testCase.id, speaks: Boolean(testCase.speak), posted, calls, notes: notesOn(calls), checks };
  if (calls.some((call) => call.error)) return { ...row, score: { right: false, reasons: [], invented: [], generic: [] }, notRun: true };
  const readable = calls.some((call) => call.step === "look") && calls.every(({ step, answer }) => (step === "look" ? parseLook(answer) : parseDraft(answer) ?? SAID_NOTHING.test(answer)));
  return { ...row, score: scoreCase(testCase, posted, readable, kept) };
}

/** The answers of an earlier row, in order. */
function replay(row: LiveRow): Generate {
  const waiting = [...row.calls];
  return async () => {
    const call = waiting.shift();
    if (!call) throw new Error("the earlier run has no such answer");
    return { text: call.answer };
  };
}

/** What a model would be asked in each case, found without asking one. */
export async function askedOf(cases: readonly SuggestionCase[]): Promise<AskedOfAll> {
  const asked: AskedOfAll = {};
  for (const testCase of cases) asked[testCase.id] = (await playCase(testCase, async () => ({ text: '{"find": null, "dated": []}' }))).asked;
  return asked;
}

/** What is asked differently now, in plain words. A case's scoring may change: every answer is scored again. */
export function changedSince(then: AskedOfAll, now: AskedOfAll): string | undefined {
  const ids = Object.keys(now);
  if (!ids.every((id) => then[id])) return "that report does not say what the model was asked";
  const cases = ids.filter((id) => then[id]!.case !== now[id]!.case), sameCase = ids.filter((id) => !cases.includes(id));
  const changed = [
    ...(sameCase.some((id) => then[id]!.look !== now[id]!.look) ? ["the prompt of the look changed"] : []),
    ...(sameCase.some((id) => then[id]!.write !== now[id]!.write) ? ["the prompt that writes the card changed"] : []),
    ...(cases.length ? [`the case${cases.length > 1 ? "s" : ""} ${cases.join(", ")} changed`] : []),
  ];
  return changed.length ? `since that report was made, ${changed.join(", and ")}` : undefined;
}

/**
 * Plays the cases, or scores the answers of `earlier` rows again without a call. A case whose earlier row is missing or not run is
 * played when there is a `generate`, but only while the model is asked the same as then. `done` gets every row there is after each case, earlier ones not yet reached included.
 * `ended`: too many calls failed one after another, as at a usage limit, so the cases after them were not played.
 */
export async function runCases(cases: readonly SuggestionCase[], generate: Generate | undefined, { earlier, done = () => undefined, clockMs }: { earlier?: { rows: readonly LiveRow[]; asked?: AskedOfAll }; done?(row: LiveRow, rows: LiveRow[]): void; clockMs?(): number } = {}): Promise<{ rows: LiveRow[]; ended: boolean }> {
  if (earlier && generate) {
    const changed = changedSince(earlier.asked ?? {}, await askedOf(cases));
    if (changed) throw new Error(`no answers were added, because they would mix two versions: ${changed}. Start a new run, or score the old answers without OMB_EVAL_LIVE=1`);
  }
  const found = new Map(earlier?.rows.map((row) => [row.id, row]));
  const rows = () => cases.flatMap((testCase) => found.get(testCase.id) ?? []);
  let failed = 0;
  for (const testCase of cases) {
    const before = found.get(testCase.id);
    let row = before && !before.notRun ? await rowOf(testCase, replay(before)) : before;
    // What the calls cost and how long they took is known from the first time only.
    if (row && !row.notRun) row = { ...row, calls: before!.calls };
    if (generate && (!row || row.notRun) && failed < FAILED_IN_A_ROW) {
      row = await rowOf(testCase, generate, clockMs);
      for (const call of row.calls) failed = call.error ? failed + 1 : 0;
    }
    if (!row) continue;
    found.set(row.id, row);
    done(row, rows());
  }
  return { rows: rows(), ended: failed >= FAILED_IN_A_ROW };
}

const sum = (calls: readonly Call[], key: "ms" | "input" | "output" | "costUsd") => calls.reduce((total, call) => total + (call[key] ?? 0), 0);
function used(calls: readonly Call[]): string {
  return [
    `${(sum(calls, "ms") / 1000).toFixed(1)}s`,
    ...(calls.some((call) => call.input !== undefined || call.output !== undefined) ? [`${sum(calls, "input")} in, ${sum(calls, "output")} out`] : []),
    ...(calls.some((call) => call.costUsd !== undefined) ? [`$${sum(calls, "costUsd").toFixed(4)}`] : []),
  ].join("  ");
}

const reasonsOf = ({ score, notes, checks }: LiveRow) => [
  ...score.reasons, ...score.invented.map((what) => `invented: ${what}`), ...score.generic.map((what) => `generic: ${what}`), ...notes, ...checks.map((what) => `left out by a check: ${what}`),
];

export function rowLine(row: LiveRow): string {
  const good = row.score.right && !row.score.invented.length && !row.score.generic.length;
  const what = row.posted.map((card) => `${card.dueAt === undefined ? "" : "urgent "}${card.kind} from ${card.botId}`).join(" + ") || "silent";
  const reasons = reasonsOf(row);
  return `${row.notRun ? "NOT RUN" : good ? "pass" : "FAIL"} ${row.id.padEnd(32)} ${what.padEnd(28)} ${used(row.calls)}${reasons.length ? `  ${reasons.join("; ")}` : ""}`;
}

export function totalLines(rows: readonly LiveRow[], cases: readonly SuggestionCase[], ended = false): string[] {
  const ran = rows.filter((row) => !row.notRun), notRun = cases.filter(({ id }) => !ran.some((row) => row.id === id)).map((testCase) => testCase.id);
  const total = scoreCases(ran.map(({ id, speaks, score }) => ({ id, speaks, ...score })));
  const calls = rows.flatMap((row) => row.calls);
  const of = (speaks: boolean) => ran.filter((row) => row.speaks === speaks).length;
  const saved = ran.filter((row) => !row.posted.length && row.checks.length).length;
  return [
    ...(ended ? [`stopped: ${FAILED_IN_A_ROW} calls failed in a row`] : []),
    ...(notRun.length ? [`not run: ${notRun.join(", ")}`] : []),
    `${notRun.length ? "NOT FINISHED" : total.pass ? "PASS" : "FAIL"}: silent on ${total.silentRight} of ${of(false)}, right on ${total.spokeRight} of ${of(true)}, ${total.invented.length} invented, ${total.generic.length} generic`,
    ...(saved ? [`${saved} ${saved === 1 ? "silence" : "silences"} came from a check in the code, not from the model`] : []),
    `${calls.length} model calls, ${used(calls)}`,
  ];
}

/** Every card whole, beside what its case was about: whether one is useful is for a person to say. */
export function reportText(rows: readonly LiveRow[], cases: readonly SuggestionCase[], ended: boolean, heading: string, note?: string): string {
  return [
    `# ${heading}`, "", ...(note ? [note, ""] : []), ...totalLines(rows, cases, ended).map((line) => `- ${line}`),
    ...rows.flatMap((row) => [
      "", `## ${row.id}`, "", cases.find((testCase) => testCase.id === row.id)!.why, "", "```text", rowLine(row), "```",
      ...row.posted.flatMap((card) => ["", ...card.text.split("\n").map((line) => `> ${line}`)]),
    ]),
  ].join("\n") + "\n";
}
