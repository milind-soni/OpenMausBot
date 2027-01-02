import {
  ANSWER_PREAMBLE,
  QUESTION_DISMISS_MESSAGE,
  pickedOptionLabels,
  type AskQuestion,
  type QuestionAnswerParts,
} from "../../shared/ask-question.ts";
import type { RuntimeEvent } from "../contracts.ts";

type OpenRequest = Extract<RuntimeEvent, { type: "request.opened" }>;

const JSON_ANSWERS_PREFIX = `${ANSWER_PREAMBLE}\n\nAnswers (JSON):\n`;
const QA_BLOCK_RE = /(?:^|\n\n)Q: ([\s\S]+?)\nA: ([\s\S]*?)(?=\n\nQ: |$)/g;

interface QuestionEntry {
  displayed: AskQuestion;
  native: AskQuestion;
  /** Displayed option label -> native option label, or null when distinct native labels collided after redaction. */
  optionMap: Map<string, string | null>;
}

interface RequestMapping {
  byQuestion: Map<string, QuestionEntry | null>;
  singleQuestion?: QuestionEntry;
  choiceMap?: Map<string, string | null>;
}

function isStructuredAnswer(value: unknown): value is QuestionAnswerParts {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Partial<QuestionAnswerParts>;
  if (!Array.isArray(candidate.picked) || !candidate.picked.every((entry) => typeof entry === "string")) return false;
  return candidate.custom === undefined || typeof candidate.custom === "string";
}

function buildOptionMap(displayed: AskQuestion, native: AskQuestion): { map: Map<string, string | null>; changed: boolean } {
  const map = new Map<string, string | null>();
  let changed = false;
  for (let i = 0; i < displayed.options.length; i += 1) {
    const dLabel = displayed.options[i]!.label.trim();
    const nLabel = native.options[i]?.label ?? displayed.options[i]!.label;
    if (displayed.options[i]!.label !== nLabel) changed = true;
    if (!map.has(dLabel)) map.set(dLabel, nLabel);
    else if (map.get(dLabel) !== nLabel) map.set(dLabel, null);
  }
  return { map, changed };
}

function buildChoiceMap(displayed: readonly string[] | undefined, native: readonly string[] | undefined): { map?: Map<string, string | null>; changed: boolean } {
  if (!displayed?.length || !native?.length || displayed.length !== native.length) return { changed: false };
  const map = new Map<string, string | null>();
  let changed = false;
  for (let i = 0; i < displayed.length; i += 1) {
    const dChoice = displayed[i]!.trim();
    const nChoice = native[i]!;
    if (displayed[i] !== nChoice) changed = true;
    if (!map.has(dChoice)) map.set(dChoice, nChoice);
    else if (map.get(dChoice) !== nChoice) map.set(dChoice, null);
  }
  return changed ? { map, changed: true } : { changed: false };
}

function translateOptionAnswer(answer: string, entry: QuestionEntry): string | null {
  const trimmed = answer.trim();
  if (!trimmed || !entry.displayed.options.length) return answer;
  if (!entry.displayed.multiSelect) {
    if (!entry.optionMap.has(trimmed)) return answer;
    return entry.optionMap.get(trimmed) ?? null;
  }
  const picked = pickedOptionLabels(trimmed, entry.displayed);
  if (!picked.labels.length) return answer;
  const translated: string[] = [];
  for (const label of picked.labels) {
    const nativeLabel = entry.optionMap.get(label.trim());
    if (nativeLabel === null) return null;
    translated.push(nativeLabel ?? label);
  }
  return picked.other ? [...translated, picked.other].join(", ") : translated.join(", ");
}

function translateStructured(parts: QuestionAnswerParts, entry: QuestionEntry): QuestionAnswerParts | null {
  const translatedPicked: string[] = [];
  for (const label of parts.picked) {
    const nativeLabel = entry.optionMap.get(label.trim());
    if (nativeLabel === null) return null;
    translatedPicked.push(nativeLabel ?? label);
  }
  return {
    picked: translatedPicked,
    ...(parts.custom !== undefined ? { custom: parts.custom } : {}),
  };
}

function lookupQuestion(byQuestion: Map<string, QuestionEntry | null>, asked: string): QuestionEntry | null | undefined {
  if (byQuestion.has(asked)) return byQuestion.get(asked);
  return byQuestion.get(asked.trim());
}

/** Keeps the displayed-to-native question and option mapping for open requests whose prompt text changed under redaction. */
export function createQuestionAnswerMap() {
  const entries = new Map<string, RequestMapping>();
  const keyOf = (threadId: string, requestId: string) => `${threadId}:${requestId}`;

  return {
    record(threadId: string, requestId: string, displayed: Pick<OpenRequest, "questions" | "choices">, native: Pick<OpenRequest, "questions" | "choices">): void {
      const key = keyOf(threadId, requestId);
      const byQuestion = new Map<string, QuestionEntry | null>();
      let changed = false;
      let singleQuestion: QuestionEntry | undefined;

      if (displayed.questions?.length && native.questions?.length && displayed.questions.length === native.questions.length) {
        for (let i = 0; i < displayed.questions.length; i += 1) {
          const dQuestion = displayed.questions[i]!;
          const nQuestion = native.questions[i]!;
          if (dQuestion.question !== nQuestion.question) changed = true;
          const options = buildOptionMap(dQuestion, nQuestion);
          if (options.changed) changed = true;
          const entry: QuestionEntry = { displayed: dQuestion, native: nQuestion, optionMap: options.map };
          if (displayed.questions.length === 1) singleQuestion = entry;
          const dKey = dQuestion.question.trim();
          if (!byQuestion.has(dKey)) byQuestion.set(dKey, entry);
          else if (byQuestion.get(dKey)?.native.question !== nQuestion.question) byQuestion.set(dKey, null);
        }
      }

      const choices = buildChoiceMap(displayed.choices, native.choices);
      if (choices.changed) changed = true;
      if (!changed) {
        entries.delete(key);
        return;
      }
      entries.set(key, { byQuestion, singleQuestion, choiceMap: choices.map });
    },

    /** Translates a card answer back to native question and option text; returns null when a redacted collision is ambiguous. */
    translate(threadId: string, requestId: string, message: string): string | null {
      if (!message || message === QUESTION_DISMISS_MESSAGE) return message;
      const mapping = entries.get(keyOf(threadId, requestId));
      if (!mapping) return message;

      if (message.startsWith(JSON_ANSWERS_PREFIX)) {
        let pairs: unknown;
        try { pairs = JSON.parse(message.slice(JSON_ANSWERS_PREFIX.length)); }
        catch { return message; }
        if (!Array.isArray(pairs)) return message;
        const translated: Array<[string, string | QuestionAnswerParts]> = [];
        for (const pair of pairs) {
          if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string") return message;
          const [asked, rawVal] = pair as [string, unknown];
          const entry = lookupQuestion(mapping.byQuestion, asked);
          if (entry === null) return null;
          if (!entry) {
            if (typeof rawVal === "string" || isStructuredAnswer(rawVal)) translated.push([asked, rawVal]);
            else return message;
            continue;
          }
          if (typeof rawVal === "string") {
            const nextVal = translateOptionAnswer(rawVal, entry);
            if (nextVal === null) return null;
            translated.push([entry.native.question, nextVal]);
          } else if (isStructuredAnswer(rawVal)) {
            const nextVal = translateStructured(rawVal, entry);
            if (nextVal === null) return null;
            translated.push([entry.native.question, nextVal]);
          } else {
            return message;
          }
        }
        return JSON_ANSWERS_PREFIX + JSON.stringify(translated);
      }

      const blocks = [...message.matchAll(QA_BLOCK_RE)];
      if (blocks.length > 0) {
        const translated: Array<[string, string]> = [];
        let needsJson = false;
        for (const match of blocks) {
          const asked = match[1]!.trim();
          const ans = match[2]!.trim();
          const entry = lookupQuestion(mapping.byQuestion, asked);
          if (entry === null) return null;
          if (!entry) {
            translated.push([asked, ans]);
            continue;
          }
          const nextVal = translateOptionAnswer(ans, entry);
          if (nextVal === null) return null;
          if (/[\r\n]/.test(entry.native.question) || /[\r\n]/.test(nextVal)) needsJson = true;
          translated.push([entry.native.question, nextVal]);
        }
        if (needsJson) return JSON_ANSWERS_PREFIX + JSON.stringify(translated);
        const body = translated.map(([q, a]) => `Q: ${q}\nA: ${a}`).join("\n\n");
        return message.startsWith(`${ANSWER_PREAMBLE}\n\n`) ? `${ANSWER_PREAMBLE}\n\n${body}` : body;
      }

      if (mapping.singleQuestion) {
        return translateOptionAnswer(message, mapping.singleQuestion);
      }
      if (mapping.choiceMap) {
        const trimmed = message.trim();
        if (mapping.choiceMap.has(trimmed)) return mapping.choiceMap.get(trimmed) ?? null;
      }
      return message;
    },

    delete(threadId: string, requestId: string): void {
      entries.delete(keyOf(threadId, requestId));
    },

    clearThread(threadId: string): void {
      const prefix = `${threadId}:`;
      for (const key of entries.keys()) if (key.startsWith(prefix)) entries.delete(key);
    },
  };
}
