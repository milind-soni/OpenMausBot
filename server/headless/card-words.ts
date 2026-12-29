import { answerWithoutPreamble, questionAnswersByQuestion } from "../../shared/ask-question.ts";
import { cardKind, toolPhrase } from "../../shared/live-approval.ts";
import { RESERVED_MCP_NAMES } from "../../shared/mcp-name.ts";
import type { OptionCardData } from "../../shared/wire.ts";

/** What a bot asks leave to do with a tool. A tool of a server the person added names that server. */
function wish(tool: string | undefined): string {
  const [, server, action] = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(tool ?? "") ?? [];
  if (!server || !action) return toolPhrase(tool).replace(/^(?=[A-Z])/, "use ");
  const words = action.replace(/_+/g, " ").trim();
  const said = words === words.toUpperCase() ? words.toLowerCase() : words;
  return RESERVED_MCP_NAMES.has(server) ? said : `use ${server}: ${said}`;
}

function outgoing({ tool, app, calls = [] }: NonNullable<OptionCardData["outboundRequest"]>, heldCode: string | undefined): string {
  const one = new Set(calls.map((call) => call.app)).size === 1 ? calls[0]!.app : null;
  if (heldCode === "approval.held.fileLink") return `get a file from ${one ?? app ?? "Composio"}`;
  if (tool === "COMPOSIO_PROXY_EXECUTE") return `run code on ${one ?? app ?? "Composio"}`;
  return one ? `send to ${one}` : "send on your behalf";
}

/** Who asks for what, in one line. */
export function cardTitle(card: OptionCardData, name: string): string {
  switch (cardKind(card)) {
    case "review": return card.title || "A request";
    case "question": return `${name} asks`;
    case "approval": return `${name} wants to ${card.outboundRequest ? outgoing(card.outboundRequest, card.heldCode) : card.yourComputer ? "use your computer" : wish(card.tool)}`;
  }
}

/** An answer without the words that carry it to the AI. */
function answerWords({ answeredText = "", questionRequest }: OptionCardData): string {
  const questions = questionRequest?.questions ?? [];
  const given = questionAnswersByQuestion(answeredText, questions);
  const words = questions.flatMap(({ header, question }) => (given[question] ? [questions.length > 1 ? `${header ?? question}: ${given[question]}` : given[question]] : []));
  return words.length ? words.join(" · ") : answerWithoutPreamble(answeredText);
}

const VERDICTS: Record<string, { words: string; good: boolean }> = {
  allow: { words: "Approved", good: true }, deny: { words: "Declined", good: false }, answer: { words: "Answered", good: true }, unavailable: { words: "Closed", good: false },
};

/** How a card was settled, or null while it is open. */
export function cardVerdict(card: OptionCardData): { words: string; good: boolean } | null {
  if (card.stopped) return { words: "Cancelled", good: false };
  if (card.expired) return { words: "No answer in time. It did not run", good: false };
  if (card.answeredText) return { words: answerWords(card), good: true };
  return card.answered ? VERDICTS[card.answered] ?? { words: card.answered, good: true } : card.dismissed ? VERDICTS.unavailable! : null;
}

/** One thing a card says, under a name when it came as the field of an object. */
export interface Detail { name?: string; text: string }

/** Closes what a cut left open in a JSON text. */
function closed(json: string): string {
  const open: string[] = [];
  let quoted = false;
  for (let at = 0; at < json.length; at++) {
    const glyph = json[at]!;
    if (quoted) {
      if (glyph === "\\") at++;
      else if (glyph === '"') quoted = false;
    } else if (glyph === '"') quoted = true;
    else if (glyph === "{" || glyph === "[") open.unshift(glyph === "{" ? "}" : "]");
    else if (glyph === "}" || glyph === "]") open.shift();
  }
  return `${json}${quoted ? '"' : ""}${open.join("")}`;
}

/** The fields of a JSON object, one cut short too; null when they would not say every character of it. */
function fieldsIn(text: string): Detail[] | null {
  if (!text.startsWith("{")) return null;
  const json = closed(text.replace(/([^\\](?:\\\\)*)\\(?:u[\da-f]{0,3})?$/i, "$1"));
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    if (JSON.stringify(parsed) !== json) return null;
    return Object.entries(parsed).map(([name, value]) => ({ name, text: typeof value === "string" ? value : JSON.stringify(value) }));
  } catch {
    return null;
  }
}

const CUT = "… [arguments truncated]";

/** Everything a card's text says, with the fields of what a tool is given one by one. */
export const detailsOf = (text: string): Detail[] => text.split("\n").flatMap((line): Detail[] => {
  const short = line.endsWith(CUT);
  const fields = fieldsIn(short ? line.slice(0, -CUT.length) : line);
  return fields ? [...fields, ...(short ? [{ text: CUT }] : [])] : [{ text: line }];
});
