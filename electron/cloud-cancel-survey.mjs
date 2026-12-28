// The cancel sheet's survey, as main sends it to the Admin (cloud-account.mjs cancelCloud).
/** The cancel sheet's reasons, as the Admin takes them. */
export const CLOUD_CANCEL_ANSWERS = Object.freeze(["feature", "price", "setup", "broken", "later", "other"]);
const SURVEY_TEXT_MAX = 2_000;
/**
 * The cancel sheet's survey as main sends it: one reason and each box trimmed, at most 2,000 characters. Words without a
 * reason are kept as `other`; null when nothing was said, and for anything that isn't a survey (it is never sent then).
 */
export function cancelSurvey(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const box = value => typeof value === "string" ? value.trim() : "";
  const answer = CLOUD_CANCEL_ANSWERS.includes(input.answer) ? input.answer : null, expected = box(input.expected), improve = box(input.improve);
  if ((input.answer !== undefined && input.answer !== null && !answer) || expected.length > SURVEY_TEXT_MAX || improve.length > SURVEY_TEXT_MAX) return null;
  if (!answer && !expected && !improve) return null;
  return { answer: answer ?? "other", ...(expected ? { expected } : {}), ...(improve ? { improve } : {}) };
}
