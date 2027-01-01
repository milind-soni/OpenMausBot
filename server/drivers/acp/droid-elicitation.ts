import { MAX_QUESTIONS, QUESTION_DISMISS_MESSAGE, questionAnswersByQuestion } from "../../../shared/ask-question.ts";
import { decodeMultiSelectAnswer, elicitationContentFromAnswers, elicitationForm, type ElicitationField } from "../mcp-elicitation-form.ts";
import type { AcpElicitationFormResult } from "./elicitation.ts";

const INDEXED_QUESTION_ID = /^(?:q|question[_-]?)(\d+)$/i;

function questionIndex(name: string): number | null {
  const match = INDEXED_QUESTION_ID.exec(name);
  return match ? Number(match[1]) : null;
}

export function parseDroidElicitationForm(params: Record<string, unknown>): AcpElicitationFormResult | null {
  if (params.mode !== undefined && params.mode !== "form") return null;
  const fields = elicitationForm(params.requestedSchema, { maxFields: MAX_QUESTIONS * 2 });
  if (!fields) return null;
  const companions = new Map<ElicitationField, ElicitationField>();
  for (const field of fields) {
    if (!field.ask.options.length || (field.kind !== "string" && field.kind !== "array")) continue;
    const other = fields.find((candidate) => candidate.name === `${field.name}_other`);
    if (other?.kind !== "string" || !other.ask.optional || other.ask.options.length) continue;
    if (!field.ask.optional && !field.ask.options.some((option) => option.label === "Other")) continue;
    companions.set(field, other);
  }
  const hidden = new Set(companions.values());
  const visible = fields.filter((field) => !hidden.has(field));
  if (!visible.length || visible.length > MAX_QUESTIONS) return null;
  const indexed = visible.every((field) => questionIndex(field.name) !== null);
  if (indexed) {
    visible.sort((a, b) => questionIndex(a.name)! - questionIndex(b.name)!);
  } else if (!companions.size) return null;

  const baseQuestions = visible.map((field) => {
    const ask = { ...field.ask };
    if (companions.has(field)) delete ask.custom;
    return ask;
  });
  const shortened = baseQuestions.map((base, index) => {
    const key = visible[index].name.trim();
    const prefix = `${key}: `;
    if (base.header && base.question === key) {
      const { header, ...rest } = base;
      return { ...rest, question: header };
    }
    if (indexed && base.question.startsWith(prefix)) {
      return { ...base, question: base.question.slice(prefix.length) };
    }
    return base;
  });
  const counts = new Map<string, number>();
  for (const ask of shortened) counts.set(ask.question, (counts.get(ask.question) ?? 0) + 1);
  const candidate = shortened.map((ask, index) => ((counts.get(ask.question) ?? 0) > 1 ? baseQuestions[index] : ask));
  const questions = new Set(candidate.map((ask) => ask.question)).size === candidate.length ? candidate : baseQuestions;

  return {
    tool: "AskUser",
    questions,
    answered(message) {
      if (!message || message === QUESTION_DISMISS_MESSAGE) return null;
      const answers = questionAnswersByQuestion(message, questions);
      const expanded: Record<string, string> = Object.create(null);
      for (const [index, field] of visible.entries()) {
        const answer = answers[questions[index].question];
        if (!answer) continue;
        const other = companions.get(field);
        if (!other) {
          expanded[field.ask.question] = answer;
          continue;
        }
        const labels = field.ask.options.map((option) => option.label);
        const picked = field.ask.multiSelect ? decodeMultiSelectAnswer(answer, labels)
          : labels.includes(answer) ? { labels: [answer] } : { labels: [], other: answer };
        if (picked.labels.length) expanded[field.ask.question] = picked.labels.join(", ");
        if (picked.other) {
          if (!picked.labels.length && !field.ask.optional) expanded[field.ask.question] = "Other";
          expanded[other.ask.question] = picked.other;
        }
      }
      return elicitationContentFromAnswers(fields, expanded);
    },
  };
}
