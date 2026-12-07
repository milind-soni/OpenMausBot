import type { Message } from "../../server/store.ts";
import { parseMemoryEntries } from "../../server/memory-entries.ts";
import { mergeTopicText } from "../../server/memory-topics.ts";
import { insertMessage, type RecallHit } from "../../server/message-db.ts";
import { buildRecall } from "../../server/recall.ts";
import { skillsLibraryRoot } from "../../server/skill-library.ts";
import { recordSkillUse, skillUsageFor } from "../../server/skill-usage.ts";
import { loadMemory, memoryNotesPrompt, memoryRulesPrompt, readMemoryFile, readMemoryTopic, searchMemoryFiles, updateMemory, writeMemoryFile, writeMemoryTopic } from "../../server/workspace.ts";
import { DEFAULT_SHAPE, generateConversation, PROJECT_TOPIC, SKILLS, type Conversation, type ConversationShape, type CorrectionForm, type Fact } from "./conversation.ts";

/** English notes run about 4 bytes per token; an estimate, as no model counts them here. */
export const BYTES_PER_TOKEN = 4;
const START = Date.UTC(2026, 9, 1, 9);
const TURNS_PER_DAY = 20;
/** Upkeep's organize files project entries out of MEMORY.md this often. */
const ORGANIZE_EVERY = 150;

export type Outcome = "prompt" | "recalled" | "stale" | "searchOnly" | "lost";

export interface Answer {
  turn: number;
  fact: string;
  order: number;
  quiz: boolean;
  corrected: boolean;
  possessive: boolean;
  outcome: Outcome;
  /** Both the current and an older value reached the model from memory. */
  conflicting: boolean;
  /** An older value reached the model from a recalled conversation line, beside or instead of memory. */
  conversationStale: boolean;
  tokens: number;
}

export interface CaseResult {
  asked: number;
  current: number;
  stale: number;
  conflicting: number;
}

export interface ReplayReport {
  shape: ConversationShape;
  turns: number;
  saved: number;
  corrections: {
    total: number;
    superseded: number;
    appended: number;
    /** Corrections whose old entry had already moved to the archive. */
    ofArchived: number;
  };
  memory: { lines: number; bytes: number; movedToArchive: number; filedToTopic: number; promptTokens: number };
  quiz: Record<Outcome, number> & { asked: number; conflicting: number; conversationStale: number };
  early: { asked: number; current: number };
  corrected: { asked: number; current: number; stale: number };
  cases: Record<CorrectionForm | "possessive" | "upgrade" | "topic", CaseResult>;
  tokens: {
    /** Every turn: memory rules, MEMORY.md and what recall adds for the message. */
    perAnswer: Spread;
    perChat: Spread;
    perTurn: Spread;
  };
  forgetting: {
    /** Saved facts no turn ever asked about. */
    neverAsked: number;
    /** Asked, but the current value never reached the model in the prompt or recall. */
    neverRecalled: string[];
    skillsNeverUsed: string[];
  };
}

export interface Spread {
  median: number;
  p95: number;
  max: number;
}

const at = (turn: number) => new Date(START + Math.floor(turn / TURNS_PER_DAY) * 86_400_000 + (turn % TURNS_PER_DAY) * 60_000);
const tokens = (text: string) => Math.round(Buffer.byteLength(text, "utf8") / BYTES_PER_TOKEN);
const withoutStruck = (text: string) => text.replace(/~~[^~\n]*~~/g, "");

function spread(values: readonly number[]): Spread {
  const sorted = [...values].sort((a, b) => a - b);
  return { median: sorted[Math.floor(sorted.length / 2)] ?? 0, p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0, max: sorted.at(-1) ?? 0 };
}

/** Which of the fact's values a reader of `text` would find, newest first. */
function valuesIn(text: string, fact: Fact, values: readonly string[]): string[] {
  const live = withoutStruck(text);
  return [...new Set(values)].reverse().filter((value) => live.includes(fact.statement(value).replace(/\.$/, "")));
}

/** Replays the conversation through OMB's own memory: every save is a memory_update, every message gets the notes and
 * automatic recall a real turn would get, over the chat's own earlier messages too. A scripted writer follows OMB's memory
 * rules with only what it is shown: it supersedes an old entry it can see and appends when it cannot. No model runs. */
export function replayMemory(botId: string, shape: ConversationShape = DEFAULT_SHAPE, conversation: Conversation = generateConversation(shape)): ReplayReport {
  const thread = `${botId}-chat`;
  const current = new Map<string, string[]>();
  const forms = new Map<string, Set<CorrectionForm>>();
  const answers: Answer[] = [];
  const turnTokens: Array<{ kind: string; tokens: number }> = [];
  let superseded = 0;
  let appended = 0;
  let ofArchived = 0;
  let moved = 0;
  let filed = 0;
  let saved = 0;
  let said = 0;
  const skillsRoot = skillsLibraryRoot();
  const rules = memoryRulesPrompt(botId, { managedWrites: true });
  const recall = (message: string, conversations: boolean) => buildRecall({
    botId, message, threadIds: conversations ? [thread] : [], label: () => "this chat", author: (hit: RecallHit) => (hit.role === "user" ? "Person" : "You"),
  })?.text ?? "";
  const notes = () => memoryNotesPrompt(botId, { managedWrites: true });
  /** What a turn on `message` shows the model of its memory: the notes in the system prompt and the passages recalled for it. */
  const seen = (message: string) => `${notes()}\n${recall(message, true)}`;
  const say = (text: string, now: Date, role: Message["role"] = "user") => insertMessage(thread, { id: `m${said++}`, role, kind: "text", text, at: now.getTime() });
  const turnCost = (kind: string, message: string) => turnTokens.push({ kind, tokens: tokens(rules + notes() + recall(message, true)) });

  const upgrade = [...conversation.facts.values()].filter((fact) => fact.before);
  if (upgrade.length) {
    writeMemoryTopic(botId, "archive.md", upgrade.map((fact, n) => `- 2026-06-${String(1 + (n % 28)).padStart(2, "0")} · ${fact.statement(fact.before!)} · moved 2026-07-01\n`).join(""));
    for (const fact of upgrade) current.set(fact.id, [fact.before!]);
  }

  /** Supersedes `old` when the writer can see it, else appends. */
  const write = (fact: Fact, old: string | undefined, visible: boolean, now: Date) => {
    const next = fact.statement(current.get(fact.id)!.at(-1)!);
    const struck = old && visible ? updateMemory(botId, { action: "supersede", oldText: old, text: next }, { source: "chat", now }) : null;
    const result = struck?.ok ? struck : updateMemory(botId, { action: "append", text: next }, { source: "chat", now });
    if (result.ok) moved += result.moved.length;
    return { ok: result.ok, struck: Boolean(struck?.ok) };
  };

  conversation.turns.forEach((turn, index) => {
    const now = at(index);
    if (index && index % ORGANIZE_EVERY === 0) filed += organizeProjects(botId, conversation);
    if (turn.kind === "say") {
      const fact = conversation.facts.get(turn.fact)!;
      const message = fact.statement(fact.values[0]!);
      turnCost("say", message);
      const old = fact.before ? fact.statement(fact.before) : undefined;
      const visible = old !== undefined && withoutStruck(seen(message)).includes(old);
      current.set(fact.id, [...(current.get(fact.id) ?? []), fact.values[0]!]);
      say(message, now);
      say("Noted.", now, "bot");
      if (write(fact, old, visible, now).ok) saved += 1;
      return;
    }
    if (turn.kind === "correct") {
      const fact = conversation.facts.get(turn.fact)!;
      const history = current.get(fact.id)!;
      const old = fact.statement(history.at(-1)!);
      const message = turn.form === "paraphrase" ? fact.paraphrase(turn.value) : turn.form === "elliptical" ? `Actually make it ${turn.value}.` : `Update: ${fact.statement(turn.value)}`;
      turnCost("correct", message);
      // An elliptical correction names no fact: the writer knows which from the question just before it.
      const visible = withoutStruck(seen(turn.form === "elliptical" ? fact.question : message)).includes(old);
      if (!withoutStruck(readMemoryFile(botId).text).includes(old)) ofArchived += 1;
      history.push(turn.value);
      forms.set(fact.id, (forms.get(fact.id) ?? new Set()).add(turn.form));
      say(message, now);
      say("Noted.", now, "bot");
      const result = write(fact, old, visible, now);
      if (result.ok) {
        if (result.struck) superseded += 1; else appended += 1;
      }
      return;
    }
    if (turn.kind === "skill") {
      recordSkillUse(turn.skill, botId, now.getTime(), skillsRoot);
      return;
    }
    if (turn.kind === "chat") {
      turnCost("chat", turn.text);
      say(turn.text, now);
      return;
    }
    const fact = conversation.facts.get(turn.fact)!;
    const history = current.get(fact.id) ?? [];
    if (!history.length || history.length === 1 && fact.before) return;
    const question = turn.possessive && fact.otherQuestion ? fact.otherQuestion : fact.question;
    const shown = notes();
    const fromMemory = recall(question, false);
    const whole = recall(question, true);
    const fromNotes = valuesIn(shown, fact, history);
    const fromRecall = valuesIn(fromMemory, fact, history);
    const latest = history.at(-1)!;
    const found = [...fromNotes, ...fromRecall];
    let outcome: Outcome;
    if (fromNotes.includes(latest)) outcome = "prompt";
    else if (fromRecall.includes(latest)) outcome = "recalled";
    else if (found.length) outcome = "stale";
    else {
      const search = searchMemoryFiles(botId, question).map((hit) => hit.snippet.replace(/\[([^[\]]+)\]/g, "$1")).join("\n");
      outcome = valuesIn(search, fact, history).includes(latest) ? "searchOnly" : "lost";
    }
    const cost = tokens(rules + shown + whole);
    turnTokens.push({ kind: "ask", tokens: cost });
    answers.push({
      turn: index, fact: fact.id, order: fact.order, quiz: turn.quiz, corrected: forms.has(fact.id), possessive: Boolean(turn.possessive), outcome,
      conflicting: found.includes(latest) && found.some((value) => value !== latest),
      conversationStale: valuesIn(whole, fact, history).some((value) => value !== latest),
      tokens: cost,
    });
    say(question, now);
  });

  const quiz = answers.filter((answer) => answer.quiz);
  const count = (list: Answer[], outcome: Outcome) => list.filter((answer) => answer.outcome === outcome).length;
  const reached = (answer: Answer) => answer.outcome === "prompt" || answer.outcome === "recalled";
  const caseOf = (list: Answer[]): CaseResult => ({
    asked: list.length, current: list.filter(reached).length, stale: count(list, "stale"), conflicting: list.filter((answer) => answer.conflicting).length,
  });
  const ofFacts = (keep: (fact: Fact) => boolean) => caseOf(quiz.filter((answer) => keep(conversation.facts.get(answer.fact)!)));
  const early = quiz.filter((answer) => answer.order <= shape.earlyFacts);
  const corrected = quiz.filter((answer) => answer.corrected);
  const asked = new Set(answers.map((answer) => answer.fact));
  const everReached = new Set(answers.filter(reached).map((answer) => answer.fact));
  const usage = skillUsageFor(skillsRoot);
  const memory = loadMemory(botId);
  const raw = readMemoryFile(botId).text;
  return {
    shape,
    turns: conversation.turns.length,
    saved,
    corrections: { total: superseded + appended, superseded, appended, ofArchived },
    memory: {
      lines: raw.split("\n").filter(Boolean).length, bytes: Buffer.byteLength(raw), movedToArchive: moved, filedToTopic: filed,
      promptTokens: tokens(rules + (memory ? notes() : "")),
    },
    quiz: {
      asked: quiz.length,
      prompt: count(quiz, "prompt"), recalled: count(quiz, "recalled"), stale: count(quiz, "stale"),
      searchOnly: count(quiz, "searchOnly"), lost: count(quiz, "lost"),
      conflicting: quiz.filter((answer) => answer.conflicting).length,
      conversationStale: quiz.filter((answer) => answer.conversationStale).length,
    },
    early: { asked: early.length, current: early.filter(reached).length },
    corrected: { asked: corrected.length, current: corrected.filter(reached).length, stale: count(corrected, "stale") },
    cases: {
      plain: ofFacts((fact) => forms.get(fact.id)?.has("plain") ?? false),
      paraphrase: ofFacts((fact) => forms.get(fact.id)?.has("paraphrase") ?? false),
      elliptical: ofFacts((fact) => forms.get(fact.id)?.has("elliptical") ?? false),
      possessive: caseOf(quiz.filter((answer) => answer.possessive)),
      upgrade: ofFacts((fact) => fact.before !== undefined),
      topic: ofFacts((fact) => fact.topic !== undefined),
    },
    tokens: {
      perAnswer: spread(answers.map((answer) => answer.tokens)),
      perChat: spread(turnTokens.filter((turn) => turn.kind === "chat").map((turn) => turn.tokens)),
      perTurn: spread(turnTokens.map((turn) => turn.tokens)),
    },
    forgetting: {
      neverAsked: [...conversation.facts.keys()].filter((id) => !asked.has(id)).length,
      neverRecalled: [...asked].filter((id) => !everReached.has(id)).map((id) => conversation.facts.get(id)!.statement(current.get(id)!.at(-1)!)),
      skillsNeverUsed: SKILLS.filter((skill) => !(usage[skill]?.uses)),
    },
  };
}

/** What upkeep's organize does for one topic: live project entries leave MEMORY.md for memory/projects.md. */
function organizeProjects(botId: string, conversation: Conversation): number {
  const text = readMemoryFile(botId).text;
  const lines = text.split("\n");
  const statements = [...conversation.facts.values()].filter((fact) => fact.topic === PROJECT_TOPIC);
  const moving = parseMemoryEntries(text).filter((entry) => !entry.struck && entry.end === entry.line + 1 && statements.some((fact) => fact.values.some((value) => entry.body === fact.statement(value))));
  if (!moving.length) return 0;
  const topic = readMemoryTopic(botId, PROJECT_TOPIC);
  writeMemoryTopic(botId, PROJECT_TOPIC, mergeTopicText(topic, { title: "projects", description: "When each project ships", aliases: ["ship", "release", "launch"], lines: moving.map((entry) => entry.raw) }));
  const gone = new Set(moving.map((entry) => entry.line));
  writeMemoryFile(botId, lines.filter((_, line) => !gone.has(line)).join("\n"));
  return moving.length;
}
