// The person's side of a Claude turn: tool approvals through the SDK's `canUseTool`, the native AskUserQuestion, and
// OpenMausBot's own `ask_user` question tool, served in-process as the SDK MCP server `ogb`. Each ask becomes a card;
// the card's answer settles the SDK's callback.
import { randomUUID } from "node:crypto";
import { z } from "zod";

import type { CanUseTool, McpSdkServerConfigWithInstance, PermissionResult, PermissionUpdate } from "@anthropic-ai/claude-agent-sdk";

import { ASK_USER_QUESTION_TOOL, parseAskQuestions, questionAnswersByQuestion, type AskQuestion } from "../../shared/ask-question.ts";
import { allowsTool } from "../../shared/tool-scope.ts";
import { REFUSED_NEXT_STEP } from "../reply-habits.ts";
import type { ClaudeSdkModule } from "./claude-sdk.ts";

export interface Ask {
  id: string;
  kind: "permission" | "question";
  tool: string;
  input: Record<string, unknown>;
  at: number;
}
export type AskBehavior = "allow" | "deny" | "answer";
export type AskResolutionSource = "user" | "timeout" | "system";
interface AskAnswer { behavior: AskBehavior; message?: string; source: AskResolutionSource; always?: boolean }

export const ASK_SERVER = "ogb";
export const ASK_TOOL = "ask_user";

const DENY_TIMEOUT_NOTE =
  "OpenMausBot: nobody answered this permission request in time. Skip this action and finish what you can without it.";

function systemEndedReply(kind: Ask["kind"]): { behavior: AskBehavior; message: string } {
  return kind === "question"
    ? { behavior: "answer", message: "OpenMausBot: the turn is ending — wrap up." }
    : { behavior: "deny", message: "OpenMausBot: the turn ended" };
}

const ASK_ID = /^[\w-]{1,128}$/;

/** One process's open asks. `isActive` false (no turn running) answers a late ask at once, as the turn ended. */
export function claudeAsks(opts: {
  onAsk: (ask: Ask) => void;
  onResolve: (resolved: Ask & { behavior: AskBehavior; source: AskResolutionSource }) => void;
  isActive?: () => boolean;
  timeoutMs?: number;
}) {
  const timeoutMs = opts.timeoutMs ?? 15 * 60_000;
  const pending = new Map<string, { ask: Ask; finish: (answer: AskAnswer) => void }>();
  let closed = false;
  /** `id`: Claude's own id for the tool call, which the card then carries; a fresh one where it is missing, odd or taken. */
  const ask = (kind: Ask["kind"], tool: string, input: Record<string, unknown>, signal?: AbortSignal, id?: string): Promise<AskAnswer> => {
    if (closed || signal?.aborted || (opts.isActive && !opts.isActive())) return Promise.resolve({ ...systemEndedReply(kind), source: "system" });
    const entry: Ask = { id: id && ASK_ID.test(id) && !pending.has(id) ? id : randomUUID(), kind, tool, input, at: Date.now() };
    return new Promise((resolve) => {
      const finish = (answer: AskAnswer) => {
        if (!pending.delete(entry.id)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", withdrawn);
        resolve(answer);
        opts.onResolve({ ...entry, behavior: answer.behavior, source: answer.source });
      };
      const withdrawn = () => finish({ ...systemEndedReply(kind), source: "system" });
      const timer = kind === "question" ? undefined : setTimeout(() => finish({ behavior: "deny", message: DENY_TIMEOUT_NOTE, source: "timeout" }), timeoutMs);
      timer?.unref?.();
      signal?.addEventListener("abort", withdrawn, { once: true });
      pending.set(entry.id, { ask: entry, finish });
      opts.onAsk(entry);
    });
  };
  const drain = () => {
    for (const p of Array.from(pending.values())) p.finish({ ...systemEndedReply(p.ask.kind), source: "system" });
  };
  return {
    ask,
    answer(askId: string, behavior: AskBehavior, message?: string, always?: boolean): boolean {
      if (closed || (opts.isActive && !opts.isActive())) return false;
      const p = pending.get(askId);
      if (!p) return false;
      if (p.ask.kind === "question" ? behavior !== "answer" : behavior === "answer") return false;
      p.finish({ behavior, message, source: "user", ...(always && behavior === "allow" ? { always: true } : {}) });
      return true;
    },
    has(askId: string): boolean {
      return pending.has(askId);
    },
    /** The turn ended: every open ask is answered as ended. */
    pause(): void {
      drain();
    },
    close(): void {
      closed = true;
      drain();
    },
  };
}
export type ClaudeAsks = ReturnType<typeof claudeAsks>;

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** A bare allow makes the CLI run AskUserQuestion with no dialog ("The user did not answer the questions."), so answers
 * go in the tool's own `answers` field: keyed by question text, one comma-joined string each. */
async function answerNativeQuestions(asks: ClaudeAsks, input: Record<string, unknown>, signal: AbortSignal, id?: string): Promise<PermissionResult> {
  const questions = parseAskQuestions(input);
  if (!questions?.length) {
    return {
      behavior: "deny",
      message: "OpenMausBot: this AskUserQuestion call had no answerable question (each one needs question text), so nobody was shown it. Ask again with a well-formed call, or continue without it.",
    };
  }
  const answer = await asks.ask("question", ASK_USER_QUESTION_TOOL, { questions }, signal, id);
  // PermissionResult has no cancel behavior, so any non-user resolution denies the tool call instead of allowing empty answers.
  if (answer.behavior === "deny" || answer.source !== "user") {
    return { behavior: "deny", message: answer.message || "OpenMausBot: the turn ended" };
  }
  const answers = typeof answer.message === "string" ? questionAnswersByQuestion(answer.message, questions) : {};
  return { behavior: "allow", updatedInput: { ...input, answers } };
}

/** Tools that run any command they are given: "Allow for this session" never widens them past the CLI's own rules. */
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);

/** The SDK's permission callback: every tool call the CLI does not allow on its own becomes an approval card. */
export function claudeCanUseTool(asks: ClaudeAsks): CanUseTool {
  return async (toolName, input, options) => {
    if (toolName === ASK_USER_QUESTION_TOOL) return answerNativeQuestions(asks, input, options.signal, options.toolUseID);
    const answer = await asks.ask("permission", toolName, input, options.signal, options.toolUseID);
    if (answer.behavior === "allow") {
      // "Allow for this session" hands back the CLI's own suggestions and, for a tool that is not a shell, allows the
      // whole tool for the session. A shell keeps only the CLI's suggestions (one command prefix, or none): one yes to
      // `npm test` is not a yes to every command, and a later command still opens a card with its own checks.
      // Claude, not OpenMausBot, remembers the allow.
      const rules: PermissionUpdate[] = [
        // The CLI may suggest saving a rule to a settings file; the button says "for this session", so it stays there.
        ...(options.suggestions ?? []).map((update) => ({ ...update, destination: "session" as const })),
        ...(SHELL_TOOLS.has(toolName) ? [] : [{ type: "addRules", rules: [{ toolName }], behavior: "allow", destination: "session" } satisfies PermissionUpdate]),
      ];
      const updatedPermissions: PermissionUpdate[] | undefined = answer.always && rules.length ? rules : undefined;
      return { behavior: "allow", updatedInput: input, ...(updatedPermissions ? { updatedPermissions } : {}) };
    }
    return { behavior: "deny", message: (answer.message || "Denied from OpenMausBot") + (answer.source === "user" ? REFUSED_NEXT_STEP : "") };
  };
}

function multiSelectQuestion(args: { question: string; choices?: unknown[]; multiSelect?: boolean }): AskQuestion[] | null {
  if (args.multiSelect !== true) return null;
  return parseAskQuestions({ questions: [{ question: args.question, multiSelect: true, options: args.choices ?? [] }] });
}

const ASK_USER_DESCRIPTION =
  "Ask the human who owns this bot a question and wait for their answer. Use whenever you need a decision, a preference, missing information, or sign-off before doing something consequential — do not guess on things the owner would want to decide. Returns their answer as text.";

/** Several questions on one card, in Claude Code's AskUserQuestion shape, so a bot turn needs no second question tool. */
export const MAX_ASK_USER_QUESTIONS = 4;

function askUserQuestions(args: { question?: string; choices?: unknown[]; multiSelect?: boolean; questions?: unknown[] }): AskQuestion[] | null {
  if (args.questions?.length) return parseAskQuestions({ questions: args.questions.slice(0, MAX_ASK_USER_QUESTIONS) });
  return args.question ? multiSelectQuestion({ ...args, question: args.question }) : null;
}

/** OpenMausBot's question tool, `mcp__ogb__ask_user`. Left out (an empty server) where the bot's tool selection
 * excludes it. */
export function claudeAskServer(sdk: Pick<ClaudeSdkModule, "createSdkMcpServer" | "tool">, asks: () => ClaudeAsks | undefined, toolScope: unknown): McpSdkServerConfigWithInstance {
  const allowed = allowsTool(toolScope, { kind: "mcp", server: ASK_SERVER, name: ASK_TOOL });
  const askUser = sdk.tool(ASK_TOOL, ASK_USER_DESCRIPTION, {
    question: z.string().optional().describe("The question, with enough context to answer at a glance"),
    // Some models send AskUserQuestion-shaped rows ({label, description}); the card flattens them.
    choices: z.array(z.union([z.string(), z.object({ label: z.string(), description: z.string().optional() }).passthrough()])).optional().describe("Optional 2-5 suggested answers, shown as one-tap buttons"),
    multiSelect: z.boolean().optional().describe("Set true when the person may pick more than one of the choices. Their picks come back joined with commas."),
    questions: z.array(z.object({ question: z.string(), header: z.string().optional(), options: z.array(z.union([z.string(), z.object({ label: z.string(), description: z.string().optional() })])).optional(), multiSelect: z.boolean().optional() })).max(MAX_ASK_USER_QUESTIONS).optional()
      .describe("Instead of question: up to 4 questions on one card; answers return one per line"),
  }, async (args, extra) => {
    const reply = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], ...(isError ? { isError } : {}) });
    const open = asks();
    if (!open) return reply("OpenMausBot could not show this question to the person. Ask in your reply instead: end it with the exact question and stop there until they answer.", true);
    const picksSeveral = askUserQuestions(args);
    const question = args.question ?? picksSeveral?.[0]?.question;
    if (!question) return reply("ask_user needs question, or questions with question text in each.", true);
    const signal = asRecord(extra).signal instanceof AbortSignal ? asRecord(extra).signal as AbortSignal : undefined;
    const answer = await open.ask("question", ASK_TOOL, { question, choices: args.choices, ...(picksSeveral ? { questions: picksSeveral } : {}) }, signal);
    let text = answer.message || "No answer was given — use your best judgment.";
    if (picksSeveral && answer.source === "user" && typeof answer.message === "string") {
      const byQuestion = questionAnswersByQuestion(answer.message, picksSeveral);
      text = picksSeveral.length === 1
        ? byQuestion[picksSeveral[0]!.question] ?? text
        : picksSeveral.map((asked) => `${asked.question}: ${byQuestion[asked.question] ?? "(no answer)"}`).join("\n");
    }
    return reply(text, answer.behavior === "deny");
  });
  return sdk.createSdkMcpServer({ name: ASK_SERVER, version: "1", alwaysLoad: true, tools: allowed ? [askUser] : [] });
}
