import { buildRecall } from "../../server/recall.ts";
import { skillsLibraryRoot } from "../../server/skill-library.ts";
import { recordSkillUse, skillUsageFor } from "../../server/skill-usage.ts";
import { loadMemory, memoryNotesPrompt, memoryRulesPrompt, readMemoryFile, searchMemoryFiles, updateMemory } from "../../server/workspace.ts";
import { DEFAULT_SHAPE, generateConversation, SKILLS, type Conversation, type ConversationShape, type Fact } from "./conversation.ts";

/** English notes run about 4 bytes per token; an estimate, as no model counts them here. */
export const BYTES_PER_TOKEN = 4;
const START = Date.UTC(2026, 9, 1, 9);
const TURNS_PER_DAY = 20;

export type Outcome = "prompt" | "recalled" | "stale" | "searchOnly" | "lost";

export interface Answer {
  turn: number;
  fact: string;
  order: number;
  quiz: boolean;
  corrected: boolean;
  outcome: Outcome;
  /** Both the current and an older value reached the model. */
  conflicting: boolean;
  tokens: number;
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
  memory: { lines: number; bytes: number; movedToArchive: number; promptTokens: number };
  quiz: Record<Outcome, number> & { asked: number; conflicting: number };
  early: { asked: number; current: number };
  corrected: { asked: number; current: number; stale: number };
  tokensPerAnswer: { median: number; max: number };
  forgetting: {
    /** Saved facts no turn ever asked about. */
    neverAsked: number;
    /** Asked, but the current value never reached the model in the prompt or recall. */
    neverRecalled: string[];
    skillsNeverUsed: string[];
  };
}

const at = (turn: number) => new Date(START + Math.floor(turn / TURNS_PER_DAY) * 86_400_000 + (turn % TURNS_PER_DAY) * 60_000);
const tokens = (text: string) => Math.round(Buffer.byteLength(text, "utf8") / BYTES_PER_TOKEN);
const withoutStruck = (text: string) => text.replace(/~~[^~\n]*~~/g, "");

const recalled = (botId: string, message: string) => buildRecall({ botId, message, threadIds: [], label: () => "", author: () => "" })?.text ?? "";

/** What a turn on `message` shows the model of its memory: the notes in the system prompt and the passages recalled for it. */
const seen = (botId: string, message: string) => `${memoryNotesPrompt(botId, { managedWrites: true })}\n${recalled(botId, message)}`;

/** Which of the fact's values a reader of `text` would find, newest first. */
function valuesIn(text: string, fact: Fact, values: readonly string[]): string[] {
  const live = withoutStruck(text);
  return [...values].reverse().filter((value) => live.includes(fact.statement(value).replace(/\.$/, "")));
}

/** Replays the conversation through OMB's own memory: every save is a memory_update, every question gets the notes and
 * automatic recall a real turn would get. A scripted writer follows OMB's memory rules with only what it is shown: it
 * supersedes an old entry it can see and appends when it cannot. No model runs. */
export function replayMemory(botId: string, shape: ConversationShape = DEFAULT_SHAPE, conversation: Conversation = generateConversation(shape)): ReplayReport {
  const current = new Map<string, string[]>();
  const answers: Answer[] = [];
  let superseded = 0;
  let appended = 0;
  let ofArchived = 0;
  let moved = 0;
  let saved = 0;
  const skillsRoot = skillsLibraryRoot();
  const rules = memoryRulesPrompt(botId, { managedWrites: true });
  conversation.turns.forEach((turn, index) => {
    const now = at(index);
    if (turn.kind === "say") {
      const fact = conversation.facts.get(turn.fact)!;
      const value = fact.values[0]!;
      current.set(fact.id, [value]);
      const result = updateMemory(botId, { action: "append", text: fact.statement(value) }, { source: "chat", now });
      if (result.ok) { saved += 1; moved += result.moved.length; }
      return;
    }
    if (turn.kind === "correct") {
      const fact = conversation.facts.get(turn.fact)!;
      const history = current.get(fact.id)!;
      const old = fact.statement(history.at(-1)!);
      history.push(turn.value);
      const next = fact.statement(turn.value);
      if (!withoutStruck(readMemoryFile(botId).text).includes(old)) ofArchived += 1;
      const visible = withoutStruck(seen(botId, `Update: ${next}`)).includes(old);
      const struck = visible ? updateMemory(botId, { action: "supersede", oldText: old, text: next }, { source: "chat", now }) : null;
      const result = struck?.ok ? struck : updateMemory(botId, { action: "append", text: next }, { source: "chat", now });
      if (result.ok) {
        moved += result.moved.length;
        if (struck?.ok) superseded += 1; else appended += 1;
      }
      return;
    }
    if (turn.kind === "skill") {
      recordSkillUse(turn.skill, botId, now.getTime(), skillsRoot);
      return;
    }
    if (turn.kind !== "ask") return;
    const fact = conversation.facts.get(turn.fact)!;
    const history = current.get(fact.id) ?? [];
    if (!history.length) return;
    const notes = memoryNotesPrompt(botId, { managedWrites: true });
    const recall = recalled(botId, fact.question);
    const fromNotes = valuesIn(notes, fact, history);
    const fromRecall = valuesIn(recall, fact, history);
    const latest = history.at(-1)!;
    const found = [...fromNotes, ...fromRecall];
    let outcome: Outcome;
    if (fromNotes.includes(latest)) outcome = "prompt";
    else if (fromRecall.includes(latest)) outcome = "recalled";
    else if (found.length) outcome = "stale";
    else {
      const search = searchMemoryFiles(botId, fact.question).map((hit) => hit.snippet.replace(/\[([^[\]]+)\]/g, "$1")).join("\n");
      outcome = valuesIn(search, fact, history).includes(latest) ? "searchOnly" : "lost";
    }
    answers.push({
      turn: index, fact: fact.id, order: fact.order, quiz: turn.quiz, corrected: history.length > 1, outcome,
      conflicting: found.includes(latest) && found.some((value) => value !== latest),
      tokens: tokens(rules + notes + recall),
    });
  });

  const quiz = answers.filter((answer) => answer.quiz);
  const count = (list: Answer[], outcome: Outcome) => list.filter((answer) => answer.outcome === outcome).length;
  const reached = (answer: Answer) => answer.outcome === "prompt" || answer.outcome === "recalled";
  const early = quiz.filter((answer) => answer.order <= shape.earlyFacts);
  const corrected = quiz.filter((answer) => answer.corrected);
  const costs = answers.map((answer) => answer.tokens).sort((a, b) => a - b);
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
    memory: { lines: raw.split("\n").filter(Boolean).length, bytes: Buffer.byteLength(raw), movedToArchive: moved, promptTokens: tokens(rules + (memory ? memoryNotesPrompt(botId, { managedWrites: true }) : "")) },
    quiz: {
      asked: quiz.length,
      prompt: count(quiz, "prompt"), recalled: count(quiz, "recalled"), stale: count(quiz, "stale"),
      searchOnly: count(quiz, "searchOnly"), lost: count(quiz, "lost"),
      conflicting: quiz.filter((answer) => answer.conflicting).length,
    },
    early: { asked: early.length, current: early.filter(reached).length },
    corrected: { asked: corrected.length, current: corrected.filter(reached).length, stale: count(corrected, "stale") },
    tokensPerAnswer: { median: costs[Math.floor(costs.length / 2)] ?? 0, max: costs.at(-1) ?? 0 },
    forgetting: {
      neverAsked: [...conversation.facts.keys()].filter((id) => !asked.has(id)).length,
      neverRecalled: [...asked].filter((id) => !everReached.has(id)).map((id) => conversation.facts.get(id)!.statement(current.get(id)!.at(-1)!)),
      skillsNeverUsed: SKILLS.filter((skill) => !(usage[skill]?.uses)),
    },
  };
}
