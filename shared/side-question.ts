// /btw side questions: a short conversation beside a chat that reads its recent messages and is never added to it.
//   POST   /api/side-question        {botId, threadId, text, sideId?}  →  {sideId, text}
//   DELETE /api/side-question/<id>                                     →  {}
//   POST   /api/bots/<botId>/tasks/<threadId>/forks  {side: <id>}       →  the fork, with the side turns after its anchor

/** One line of a side conversation: the person's question or the bot's answer. */
export interface SideTurn {
  role: "user" | "bot";
  text: string;
}

export interface SideQuestionAnswer {
  /** Names this side conversation in a follow-up, a fork and a dismissal. */
  sideId: string;
  text: string;
}

/** The fields of a transcript row the side question reads; the server's stored rows fit. */
export interface SideContextRow {
  id: string;
  role: "user" | "bot";
  kind: string;
  text?: string;
}

export const SIDE_QUESTION_MAX_CHARS = 4_000;
/** Question and answer pairs one side conversation holds. */
export const SIDE_QUESTION_MAX_EXCHANGES = 20;
export const SIDE_CONTEXT_MESSAGES = 10;
const SIDE_CONTEXT_CHARS = 2_000;
const SIDE_ANSWER_CHARS = 20_000;
/** An earlier side answer as the next question reads it: enough to follow up on, not the whole of a long one. */
const SIDE_EARLIER_CHARS = 2_000;
/** What one answer may cost, thinking included where the provider counts it: a side answer is meant to be short. */
export const SIDE_ANSWER_MAX_TOKENS = 4_000;
const SIDE_ID = /^[\w-]{1,100}$/;

export const isSideId = (value: unknown): value is string => typeof value === "string" && SIDE_ID.test(value);

/** The text messages a side question reads: the last few on the path, up to and including the anchor when it is still
 * there. `anchorId` is the newest of them, where a fork made from this side conversation starts. */
export function sideContext(path: readonly SideContextRow[], anchorId?: string): { rows: SideTurn[]; anchorId: string } | null {
  const end = anchorId === undefined ? path.length - 1 : path.findIndex((row) => row.id === anchorId);
  // An anchor an edit moved off the path ends the side conversation rather than widening what it reads.
  if (end < 0 && anchorId !== undefined) return null;
  const upTo = path.slice(0, end + 1);
  const said = upTo.filter((row) => row.kind === "text" && row.text?.trim());
  const anchor = said.at(-1);
  if (!anchor) return null;
  return {
    anchorId: anchor.id,
    rows: said.slice(-SIDE_CONTEXT_MESSAGES).map((row) => ({ role: row.role, text: clip(row.text!.trim(), SIDE_CONTEXT_CHARS) })),
  };
}

export function clippedAnswer(text: string): string {
  return clip(text.trim(), SIDE_ANSWER_CHARS);
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

const lines = (turns: readonly SideTurn[]) =>
  turns.flatMap((turn) => turn.role === "user" ? ["<person>", turn.text, "</person>"] : ["<assistant>", turn.text, "</assistant>"]);

export function sideQuestionPrompt({ botName, context, earlier, question }: {
  botName: string;
  context: readonly SideTurn[];
  /** This side conversation's earlier questions and answers. */
  earlier: readonly SideTurn[];
  question: string;
}): string {
  return [
    `You are ${botName}, an AI assistant. The person is in the middle of a conversation with you and asks a quick side question.`,
    "Answer only the side question, briefly and directly, in the person's language. Use the recent conversation below for context.",
    "This side conversation is kept apart from the main one: you cannot use tools or take actions here, and you must not carry on with the main conversation's work.",
    "",
    "<recent-conversation>", ...lines(context), "</recent-conversation>",
    ...(earlier.length ? ["", "<side-conversation>", ...lines(earlier.map((turn) => ({ ...turn, text: clip(turn.text, SIDE_EARLIER_CHARS) }))), "</side-conversation>"] : []),
    "",
    "<side-question>", question, "</side-question>",
  ].join("\n");
}
